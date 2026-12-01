import { randomBytes } from 'node:crypto';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { HanaPool } from '../core/hana-client.js';
import { execStreamingRowsOn } from '../core/hana-client.js';
import { HanaBusinessError } from '../core/errors.js';
import { EXPORT_CSV_MAX_ROWS, EXPORT_SHEET_TIMEOUT_MS, EXPORT_XLSX_MAX_DATA_ROWS } from '../core/limits.js';
import { withKeyedLock } from '../core/keyed-mutex.js';
import { assertSafeRuntimeName, assertSchemaAllowed, quoteIdentifier, qualifyName } from '../core/sql.js';
import {
  maxDataRowsFor,
  resolveExportSheetNames,
  resolveExportSheetTarget,
  validateExportRequest,
  type ExportFormat,
  type ExportSheetInput,
  type ExportSheetTarget,
} from '../capabilities/data-export-target.js';
import { buildParameters, buildWhere } from './preview.service.js';
import { CsvFileWriter, XlsxWorkbookWriter } from './export-formats.js';
import { resolveLocalPath } from './local-path.js';

/**
 * 数据导出（hana_data_export）：把视图/表数据流式写成多 sheet Excel 或 CSV。
 *
 * 语义要点（与 hana_data_preview 的分工：那是**看**数据，这里是**导出**文件）：
 * - 逐行流式：结果集不整体进内存（`execStreamingRowsOn` 一行一行交付），CSV/Excel 落盘器按块刷盘；
 * - 目标二选一：已激活视图（packageId+objectName，直查 _SYS_BIC）或表（schema+table，
 *   schema 进读范围判定）；
 * - xlsx 单 sheet ≤ Excel 上限（1,048,575 数据行）；CSV 单 sheet 硬上限 5,000,000 行。
 *   未显式给 limit 时超过上限 ⇒ **整体失败、零输出**（不静默截断）；显式 limit 截断 ⇒
 *   `sheets[].truncated=true` 如实标注；
 * - CSV 多 sheet：`<filePath去.csv>.<sheet名>.csv` 每个数据集一个文件（CSV 没有工作表概念）；
 * - 先写临时文件、全部成功后一次 rename 到目标：中途失败不留下半成品，也不会破坏已有文件；
 * - 默认拒绝覆盖已有文件（overwrite=true 才覆盖）；本地路径限制在服务器工作目录内（见 local-path）。
 *
 * 并发：同一 base 路径的整段「存在性检查 → 写临时文件 → rename」在同一把 keyed lock 内串行。
 * 不同 base 路径但推导出同一输出文件的极端情形（如 a.csv + sheet x 与 a.x.csv）不共享锁；
 * 跨进程同样可能竞争——本地文件没有 ETag，属于已知边界（与 xfer 导入的 last-write-wins 同类）。
 */

/** 导出请求（handler 直接透传清单解析后的入参） */
export interface DataExportOptions {
  format: ExportFormat;
  filePath: string;
  overwrite?: boolean;
  sheets: ExportSheetInput[];
}

/** 结果里的目标标识（机读；与调用入参同形） */
export interface ExportTargetRef {
  type: 'view' | 'table';
  packageId?: string;
  objectName?: string;
  schema?: string;
  table?: string;
}

/** 单个 sheet 的导出结果 */
export interface ExportSheetResult {
  /** 最终使用的 sheet 名（xlsx 工作表名 / CSV 文件名片段） */
  name: string;
  target: ExportTargetRef;
  /** 该 sheet 所在文件（xlsx：工作簿；csv：该数据集的文件） */
  file: string;
  columns: number;
  rows: number;
  /** true = 显式 limit 生效且还有更多行（文件中恰好是前 limit 行） */
  truncated: boolean;
  /** csv：该文件字节数；xlsx：省略（文件级大小见 totalBytes） */
  bytes?: number;
  elapsedMs: number;
}

/** 导出总结果 */
export interface DataExportResult {
  format: ExportFormat;
  /** 实际写出的文件（xlsx 1 个；csv 每个 sheet 1 个） */
  files: string[];
  sheets: ExportSheetResult[];
  totalRows: number;
  totalBytes: number;
  elapsedMs: number;
  /** true = 至少一个 sheet 的显式 limit 生效且还有更多行（逐 sheet 明细见 sheets[].truncated） */
  truncated: boolean;
  /** 需要调用方注意的说明（如显式 limit 截断） */
  notes?: string[];
}

/** 构建导出 SQL（纯函数；测试可直接断言） */
export function buildExportSql(
  sheet: ExportSheetInput,
  limit: number,
): { sql: string; params: Array<string | number> } {
  const target = resolveExportSheetTarget(sheet);
  if (target.mode === 'invalid') throw new HanaBusinessError(target.error, 'export_invalid_target');
  const columns = (sheet.columns ?? []).map((c) => c.trim()).filter((c) => c !== '');
  for (const column of columns) assertSafeRuntimeName(column, '列名');
  const selectList = columns.length > 0 ? columns.map(quoteIdentifier).join(', ') : '*';

  let base: string;
  if (target.mode === 'view') {
    assertSafeRuntimeName(target.packageId, '包名');
    assertSafeRuntimeName(target.objectName, '对象名');
    base = `SELECT ${selectList} FROM ${qualifyName('_SYS_BIC', `${target.packageId}/${target.objectName}`)}`;
    const parameters =
      sheet.parameters !== undefined && Object.keys(sheet.parameters).length > 0 ? sheet.parameters : undefined;
    if (parameters !== undefined) base += ` WITH PARAMETERS (${buildParameters(parameters)})`;
  } else {
    if (sheet.parameters !== undefined && Object.keys(sheet.parameters).length > 0) {
      throw new HanaBusinessError(
        'parameters 只对 VIRTUAL 视图有效：表目标请去掉 parameters（或改用视图目标）',
        'export_invalid_target',
      );
    }
    assertSchemaAllowed(target.schema);
    assertSafeRuntimeName(target.table, '表/视图');
    base = `SELECT ${selectList} FROM ${qualifyName(target.schema, target.table)}`;
  }
  const where = buildWhere(sheet.filter);
  // 多取 1 行用于如实判定 truncated；取行上限由 execStreamingRowsOn 再兜一层。
  return { sql: `${base}${where.clause} LIMIT ?`, params: [...where.params, limit + 1] };
}

function targetRefOf(target: ExportSheetTarget): ExportTargetRef {
  if (target.mode === 'view') {
    return { type: 'view', packageId: target.packageId, objectName: target.objectName };
  }
  if (target.mode === 'table') {
    return { type: 'table', schema: target.schema, table: target.table };
  }
  throw new HanaBusinessError(target.error, 'export_invalid_target');
}

/** 输出文件路径：xlsx 一个工作簿；csv 单 sheet 就是 filePath，多 sheet 按 sheet 名分文件 */
function outputPathsOf(baseAbs: string, names: readonly string[], format: ExportFormat): string[] {
  if (format === 'xlsx' || names.length <= 1) return [baseAbs];
  const dir = dirname(baseAbs);
  const stem = basename(baseAbs).replace(/\.csv$/i, '');
  return names.map((name) => join(dir, `${stem}.${name}.csv`));
}

/** 临时文件路径（同目录：保证 rename 原子且不跨卷） */
function tempPathFor(target: string): string {
  return `${target}.part-${process.pid}-${randomBytes(6).toString('hex')}`;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new HanaBusinessError(
      `无法检查目标文件是否存在：${path}（${(e as Error).message}）`,
      'export_path_check_failed',
    );
  }
}

async function unlinkQuietly(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    /* 清理失败不掩盖原始错误 */
  }
}

/** 本地文件系统错误 → 可操作的中文业务错误（原生 ENOENT/EACCES 直接透出会被报成「内部错误」） */
function localFsError(action: string, e: unknown): HanaBusinessError {
  if (e instanceof HanaBusinessError) return e;
  const message = e instanceof Error ? e.message : String(e);
  return new HanaBusinessError(`${action}：${message}`, 'export_write_failed');
}

/** 覆盖检查（尽力而为的跨进程检查；同进程竞争由 keyed lock 串行化） */
async function assertTargetsFree(paths: readonly string[], overwrite: boolean): Promise<void> {
  if (overwrite) return;
  const existing: string[] = [];
  for (const path of paths) {
    if (await pathExists(path)) existing.push(path);
  }
  if (existing.length > 0) {
    throw new HanaBusinessError(
      `目标文件已存在，本次未写入：${existing.join('、')}（overwrite=true 才覆盖）`,
      'export_file_exists',
    );
  }
}

/** rename 临时文件到目标；失败时（未覆盖模式）删除已落地的本次输出，避免多文件只成功一半 */
async function finalizeFiles(temps: readonly string[], outputs: readonly string[], overwrite: boolean): Promise<void> {
  await assertTargetsFree(outputs, overwrite);
  const renamed: string[] = [];
  try {
    for (let i = 0; i < temps.length; i += 1) {
      await rename(temps[i]!, outputs[i]!);
      renamed.push(outputs[i]!);
    }
  } catch (e) {
    if (!overwrite) {
      for (const path of renamed) await unlinkQuietly(path);
    }
    throw new HanaBusinessError(
      `本地文件落盘失败：${(e as Error).message}${renamed.length > 0 ? `（已落地的 ${renamed.length} 个文件${overwrite ? '保留' : '已清理'}）` : ''}`,
      'export_write_failed',
    );
  }
}

/**
 * 执行导出。
 *
 * @param pool HANA 连接池（每个 sheet 占用一个池连接直到流式读完）
 * @param opts 已按清单 schema 解析的入参（服务层仍做一次防御性复检）
 */
export async function exportData(pool: HanaPool, opts: DataExportOptions): Promise<DataExportResult> {
  const startedAt = Date.now();
  // 防御纵深：绕过工具层直接调用本服务时同样要拦（与 preflight 同一份实现）
  const invalid = validateExportRequest(opts);
  if (invalid !== undefined) {
    const hint = invalid.hint !== undefined ? `（${invalid.hint}）` : '';
    throw new HanaBusinessError(`${invalid.issues.join('；')}${hint}`, 'export_invalid_request');
  }
  const names = resolveExportSheetNames(opts.sheets, opts.format);
  if (!names.ok) {
    throw new HanaBusinessError(names.issues.join('；'), 'export_invalid_request');
  }
  const baseAbs = resolveLocalPath(opts.filePath, 'filePath', '导出必须给出服务器工作目录内的相对路径');
  const outputs = outputPathsOf(baseAbs, names.names, opts.format);
  const overwrite = opts.overwrite === true;

  return withKeyedLock(`export:${baseAbs.toLowerCase()}`, async () => {
    try {
      await assertTargetsFree(outputs, overwrite);
      const dirs = [...new Set(outputs.map((p) => dirname(p)))];
      for (const dir of dirs) await mkdir(dir, { recursive: true });
    } catch (e) {
      throw localFsError('本地目录准备失败', e);
    }
    const temps = outputs.map(tempPathFor);

    let xlsx: XlsxWorkbookWriter | undefined;
    const csvWriters: CsvFileWriter[] = [];
    const results: ExportSheetResult[] = [];
    const notes: string[] = [];

    try {
      if (opts.format === 'xlsx') {
        xlsx = await XlsxWorkbookWriter.create(temps[0]!, names.names);
        for (let i = 0; i < opts.sheets.length; i += 1) {
          const sheet = opts.sheets[i]!;
          const name = names.names[i]!;
          const target = resolveExportSheetTarget(sheet);
          const effectiveLimit = sheet.limit ?? maxDataRowsFor('xlsx');
          const { sql, params } = buildExportSql(sheet, effectiveLimit);
          let columnCount = 0;
          const sheetStarted = Date.now();
          const stream = await pool.withConnection((conn) =>
            execStreamingRowsOn(conn, sql, params, {
              timeoutMs: EXPORT_SHEET_TIMEOUT_MS,
              maxRows: effectiveLimit,
              onColumns: async (columns) => {
                columnCount = columns.length;
                await xlsx!.beginSheet(i, columns);
              },
              onRow: (values) => xlsx!.writeRow(values),
            }),
          );
          if (stream.truncated && sheet.limit === undefined) {
            throw new HanaBusinessError(
              `数据集 "${name}" 超过 xlsx 单 sheet 上限 ${EXPORT_XLSX_MAX_DATA_ROWS} 数据行（多取 1 行确认还有更多）。` +
                `请改用 format=csv（单 sheet 硬上限 ${EXPORT_CSV_MAX_ROWS} 行），或加 filter/limit 缩小范围；本次未生成任何文件`,
              'export_rows_exceed_cap',
            );
          }
          if (stream.truncated) {
            notes.push(
              `数据集 "${name}" 的 limit=${sheet.limit} 已生效：文件中为前 ${stream.rowsFetched} 行，还有更多行未导出` +
                '（sheets[].truncated=true）',
            );
          }
          await xlsx.endSheet();
          results.push({
            name,
            target: targetRefOf(target),
            file: outputs[0]!,
            columns: columnCount,
            rows: stream.rowsFetched,
            truncated: stream.truncated,
            elapsedMs: Date.now() - sheetStarted,
          });
        }
        const bytes = await xlsx.finish();
        await finalizeFiles(temps, outputs, overwrite);
        const totalRows = results.reduce((sum, r) => sum + r.rows, 0);
        return {
          format: 'xlsx',
          files: outputs,
          sheets: results,
          totalRows,
          totalBytes: bytes,
          elapsedMs: Date.now() - startedAt,
          truncated: results.some((r) => r.truncated),
          ...(notes.length > 0 ? { notes } : {}),
        };
      }

      // CSV：每个 sheet 一个文件；单 sheet 时文件就是 filePath 本身
      for (let i = 0; i < opts.sheets.length; i += 1) {
        const sheet = opts.sheets[i]!;
        const name = names.names[i]!;
        const target = resolveExportSheetTarget(sheet);
        const effectiveLimit = sheet.limit ?? maxDataRowsFor('csv');
        const { sql, params } = buildExportSql(sheet, effectiveLimit);
        const writer = await CsvFileWriter.create(temps[i]!);
        csvWriters.push(writer);
        let columnCount = 0;
        const sheetStarted = Date.now();
        const stream = await pool.withConnection((conn) =>
          execStreamingRowsOn(conn, sql, params, {
            timeoutMs: EXPORT_SHEET_TIMEOUT_MS,
            maxRows: effectiveLimit,
            onColumns: async (columns) => {
              columnCount = columns.length;
              await writer.writeHeader(columns);
            },
            onRow: (values) => writer.writeRow(values),
          }),
        );
        if (stream.truncated && sheet.limit === undefined) {
          throw new HanaBusinessError(
            `数据集 "${name}" 超过 CSV 单 sheet 硬上限 ${EXPORT_CSV_MAX_ROWS} 行（多取 1 行确认还有更多）。` +
              '请加 filter/limit 缩小范围；本次未生成任何文件',
            'export_rows_exceed_cap',
          );
        }
        if (stream.truncated) {
          notes.push(
            `数据集 "${name}" 的 limit=${sheet.limit} 已生效：文件中为前 ${stream.rowsFetched} 行，还有更多行未导出` +
              '（sheets[].truncated=true）',
          );
        }
        const bytes = await writer.close();
        results.push({
          name,
          target: targetRefOf(target),
          file: outputs[i]!,
          columns: columnCount,
          rows: stream.rowsFetched,
          truncated: stream.truncated,
          bytes,
          elapsedMs: Date.now() - sheetStarted,
        });
      }
      await finalizeFiles(temps, outputs, overwrite);
      const totalRows = results.reduce((sum, r) => sum + r.rows, 0);
      const totalBytes = results.reduce((sum, r) => sum + (r.bytes ?? 0), 0);
      return {
        format: 'csv',
        files: outputs,
        sheets: results,
        totalRows,
        totalBytes,
        elapsedMs: Date.now() - startedAt,
        truncated: results.some((r) => r.truncated),
        ...(notes.length > 0 ? { notes } : {}),
      };
    } catch (e) {
      await xlsx?.abort();
      for (const writer of csvWriters) await writer.abort();
      await Promise.all(temps.map((p) => unlinkQuietly(p)));
      throw localFsError('本地文件写入失败', e);
    }
  });
}
