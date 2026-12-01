import { open, type FileHandle } from 'node:fs/promises';
import { Zip, ZipDeflate, ZipPassThrough, strToU8 } from 'fflate';
import { toIsoInProcessTzWithMs } from '../core/datetime.js';
import { HanaBusinessError } from '../core/errors.js';
import { EXPORT_XLSX_MAX_CELL_CHARS } from '../core/limits.js';

/**
 * 数据导出的两个落盘器：CSV（流式文本）与 XLSX（流式 OOXML + 流式 ZIP）。
 *
 * 为什么自己写 XLSX 而不引 Excel 库：
 * - 导出是**逐行流式**的（结果集不缓冲），需要把行直接压进 ZIP 条目；通用 Excel 库多数要求
 *   一次拿到完整 sheet 数据，或引入十多个传递依赖（archiver/jszip/...）。这里只用 `fflate`
 *   （零传递依赖、MIT）负责 ZIP 容器，OOXML 只生成本服务用到的极小子集（inlineStr + 数值/布尔），
 *   没有共享字符串表、公式、样式引用——格式面小到可以逐字段审。
 * - 单元格值一律是数据本身（字符串/数字/布尔/日期文本），不做类型推断：数字列保持数字，
 *   字符串列保持文本（前导零不会被 Excel 吃掉）。
 *
 * 两个落盘器都提供 `abort()`：调用方在查询/写入失败时取消并删除临时文件，**不留下半成品**。
 */

/** 写盘缓冲阈值：达到后才真正 await 一次 write（避免每行一次系统调用，又不把大文件留在内存） */
const FLUSH_BYTES = 4 * 1024 * 1024;

/** 把值转成 CSV/Excel 文本（null → 空串；日期按进程时区保留毫秒；二进制按 base64） */
export function cellToText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value instanceof Date) return toIsoInProcessTzWithMs(value);
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** CSV 字段转义（RFC 4180 + 首尾空白也加引号，避免 Excel 打开时被 trim） */
function csvField(text: string): string {
  if (text === '') return '';
  if (/[",\r\n]/.test(text) || /^\s|\s$/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** 完整写出一块 Buffer（FileHandle.write 可能短写）；原生 fs 错误归一为可读的业务错误 */
async function writeAll(handle: FileHandle, buf: Buffer): Promise<void> {
  try {
    let offset = 0;
    while (offset < buf.length) {
      const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
      if (bytesWritten <= 0) {
        throw new HanaBusinessError('本地文件写入未推进（磁盘已满或句柄已关闭）', 'export_write_failed');
      }
      offset += bytesWritten;
    }
  } catch (e) {
    if (e instanceof HanaBusinessError) throw e;
    throw new HanaBusinessError(
      `本地文件写入失败：${e instanceof Error ? e.message : String(e)}`,
      'export_write_failed',
    );
  }
}

/**
 * CSV 落盘器（UTF-8 **带 BOM**，CRLF 行尾）。
 * BOM 是为了 Excel 双击打开时正确识别 UTF-8（否则中文会乱码）；其它读取器可自行跳过 BOM。
 */
export class CsvFileWriter {
  private readonly handle: FileHandle;
  private pending: string[] = [];
  private pendingBytes = 0;
  private bytesWritten = 0;
  private closed = false;

  private constructor(handle: FileHandle) {
    this.handle = handle;
  }

  static async create(tmpPath: string): Promise<CsvFileWriter> {
    const writer = new CsvFileWriter(await open(tmpPath, 'w'));
    const bom = '\uFEFF';
    await writeAll(writer.handle, Buffer.from(bom, 'utf8'));
    writer.bytesWritten += Buffer.byteLength(bom);
    return writer;
  }

  private appendLine(line: string): void {
    this.pending.push(`${line}\r\n`);
    this.pendingBytes += Buffer.byteLength(line) + 2;
  }

  private async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    const text = this.pending.join('');
    const size = this.pendingBytes;
    this.pending = [];
    this.pendingBytes = 0;
    await writeAll(this.handle, Buffer.from(text, 'utf8'));
    this.bytesWritten += size;
  }

  private async maybeFlush(): Promise<void> {
    if (this.pendingBytes >= FLUSH_BYTES) await this.flush();
  }

  async writeHeader(columns: readonly string[]): Promise<void> {
    if (columns.length > 0) this.appendLine(columns.map(csvField).join(','));
    await this.maybeFlush();
  }

  async writeRow(values: readonly unknown[]): Promise<void> {
    this.appendLine(values.map((v) => csvField(cellToText(v))).join(','));
    await this.maybeFlush();
  }

  /** 刷净并关闭；返回实际写出的字节数 */
  async close(): Promise<number> {
    if (this.closed) return this.bytesWritten;
    await this.flush();
    await this.handle.close();
    this.closed = true;
    return this.bytesWritten;
  }

  /** 失败路径：关闭句柄（临时文件由调用方删除）；不抛错、不掩盖原始错误 */
  async abort(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.handle.close();
    } catch {
      /* 关闭失败无关原始错误 */
    }
  }
}

/** OOXML 文本转义：先处理 Excel 的 `_xHHHH_` 约定，再转 XML 元字符 */
function escapeXmlText(text: string): string {
  // 字面量 `_x0041_` 会被 Excel 解码成 A：按 OOXML 约定把下划线转义成 _x005F_，保持原样
  let out = text.replace(/_x([0-9A-Fa-f]{4})_/g, '_x005F_x$1_');
  // XML 1.0 不允许的控制字符：用 Excel 的 _xHHHH_ 形式编码（否则工作簿损坏）
  out = out.replace(
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,
    (c) => `_x${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`,
  );
  return out.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** XML 属性值转义（在文本转义基础上补引号） */
function escapeXmlAttr(text: string): string {
  return escapeXmlText(text).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** 0 → A，25 → Z，26 → AA… */
function columnLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** 单元格 XML：null 跳过；数字/布尔原生；其余一律 inlineStr（无共享字符串表、无样式引用） */
function cellXml(value: unknown, col: number, row: number, sheetName: string, columnName: string | undefined): string {
  const ref = `${columnLetter(col)}${row}`;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${ref}"><v>${String(value)}</v></c>`;
  }
  if (typeof value === 'boolean') {
    return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
  }
  const text =
    typeof value === 'string'
      ? value
      : value instanceof Date
        ? toIsoInProcessTzWithMs(value)
        : Buffer.isBuffer(value)
          ? value.toString('base64')
          : cellToText(value);
  if (text.length > EXPORT_XLSX_MAX_CELL_CHARS) {
    throw new HanaBusinessError(
      `数据集 "${sheetName}" 第 ${row} 行${columnName ? `列 ${columnName}` : `第 ${col + 1} 列`}的文本长度 ` +
        `${text.length} 超过 Excel 单元格上限 ${EXPORT_XLSX_MAX_CELL_CHARS}；请改用 format=csv（CSV 无单格上限）`,
      'export_cell_too_long',
    );
  }
  const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : '';
  return `<c r="${ref}" t="inlineStr"><is><t${preserve}>${escapeXmlText(text)}</t></is></c>`;
}

function rowXml(values: readonly unknown[], rowNumber: number, sheetName: string, columns: readonly string[]): string {
  const cells = values.map((v, i) => cellXml(v, i, rowNumber, sheetName, columns[i])).join('');
  return `<row r="${rowNumber}">${cells}</row>`;
}

/* ── XLSX 包内元数据 ───────────────────────────────────────── */

function contentTypesXml(sheetCount: number): string {
  const sheetOverrides = Array.from(
    { length: sheetCount },
    (_, i) =>
      `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ` +
      'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
  ).join('');
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ' +
    'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ' +
    'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    sheetOverrides +
    '</Types>'
  );
}

function rootRelsXml(): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" ' +
    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" ' +
    'Target="xl/workbook.xml"/>' +
    '</Relationships>'
  );
}

function workbookXml(sheetNames: readonly string[]): string {
  const sheets = sheetNames
    .map((name, i) => `<sheet name="${escapeXmlAttr(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets>${sheets}</sheets>` +
    '</workbook>'
  );
}

function workbookRelsXml(sheetCount: number): string {
  const sheetRels = Array.from(
    { length: sheetCount },
    (_, i) =>
      `<Relationship Id="rId${i + 1}" ` +
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ' +
      `Target="worksheets/sheet${i + 1}.xml"/>`,
  ).join('');
  const stylesRel = `<Relationship Id="rId${sheetCount + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`;
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheetRels +
    stylesRel +
    '</Relationships>'
  );
}

function stylesXml(): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
    '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>' +
    '<borders count="1"><border/></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>'
  );
}

/** 单 sheet 的结果统计（由 writer 维护，调用方只读） */
export interface XlsxSheetStats {
  rows: number;
  columns: number;
}

/**
 * XLSX 落盘器：一个工作簿多个 sheet，行流式写入；最后 `finish()` 结束 ZIP 并关闭文件。
 * 任何一步失败由调用方 `abort()`（临时文件会被删除）。
 */
export class XlsxWorkbookWriter {
  private readonly handle: FileHandle;
  private readonly zip: Zip;
  private readonly sheetNames: readonly string[];
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private bytesWritten = 0;
  private zipError: Error | undefined;
  private currentSheet: ZipDeflate | undefined;
  private sheetName = '';
  private columns: string[] = [];
  private rowNumber = 0;
  private dataRows = 0;
  private closed = false;

  private constructor(handle: FileHandle, sheetNames: readonly string[]) {
    this.handle = handle;
    this.sheetNames = sheetNames;
    this.zip = new Zip((err, chunk) => {
      if (err) {
        this.zipError ??= err;
        return;
      }
      if (chunk.length > 0) {
        this.pending.push(chunk);
        this.pendingBytes += chunk.length;
      }
    });
  }

  static async create(tmpPath: string, sheetNames: readonly string[]): Promise<XlsxWorkbookWriter> {
    const writer = new XlsxWorkbookWriter(await open(tmpPath, 'w'), sheetNames);
    await writer.addStatic('[Content_Types].xml', contentTypesXml(sheetNames.length));
    await writer.addStatic('_rels/.rels', rootRelsXml());
    await writer.addStatic('xl/workbook.xml', workbookXml(sheetNames));
    await writer.addStatic('xl/_rels/workbook.xml.rels', workbookRelsXml(sheetNames.length));
    await writer.addStatic('xl/styles.xml', stylesXml());
    return writer;
  }

  private throwIfZipError(): void {
    if (this.zipError !== undefined) throw this.zipError;
  }

  private async addStatic(name: string, text: string): Promise<void> {
    const file = new ZipPassThrough(name);
    this.zip.add(file);
    file.push(strToU8(text), true);
    this.throwIfZipError();
    await this.maybeFlush();
  }

  private async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    const size = this.pendingBytes;
    const buf = Buffer.allocUnsafe(size);
    let offset = 0;
    for (const chunk of this.pending) {
      buf.set(chunk, offset);
      offset += chunk.length;
    }
    this.pending = [];
    this.pendingBytes = 0;
    await writeAll(this.handle, buf);
    this.bytesWritten += size;
  }

  private async maybeFlush(): Promise<void> {
    if (this.pendingBytes >= FLUSH_BYTES) await this.flush();
  }

  /** 开始第 index 个 sheet（0 起）并写表头行（Excel 行号 1） */
  async beginSheet(index: number, columns: readonly string[]): Promise<void> {
    const name = `xl/worksheets/sheet${index + 1}.xml`;
    const file = new ZipDeflate(name, { level: 6 });
    this.zip.add(file);
    this.currentSheet = file;
    this.sheetName = this.sheetNames[index] ?? name;
    this.columns = [...columns];
    this.rowNumber = 0;
    this.dataRows = 0;
    file.push(
      strToU8(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>',
      ),
    );
    this.rowNumber = 1;
    file.push(strToU8(rowXml(this.columns, 1, this.sheetName, this.columns)));
    this.throwIfZipError();
    await this.maybeFlush();
  }

  /** 写一条数据行（行号从 2 起） */
  async writeRow(values: readonly unknown[]): Promise<void> {
    const file = this.currentSheet;
    if (file === undefined) throw new HanaBusinessError('xlsx 写入顺序错误：尚未 beginSheet', 'internal');
    this.rowNumber += 1;
    file.push(strToU8(rowXml(values, this.rowNumber, this.sheetName, this.columns)));
    this.dataRows += 1;
    this.throwIfZipError();
    await this.maybeFlush();
  }

  /** 结束当前 sheet；返回该 sheet 的数据行数与列数 */
  async endSheet(): Promise<XlsxSheetStats> {
    const file = this.currentSheet;
    if (file === undefined) throw new HanaBusinessError('xlsx 写入顺序错误：尚未 beginSheet', 'internal');
    file.push(strToU8('</sheetData></worksheet>'), true);
    this.currentSheet = undefined;
    this.throwIfZipError();
    await this.flush();
    return { rows: this.dataRows, columns: this.columns.length };
  }

  /** 结束 ZIP 并关闭文件；返回工作簿字节数 */
  async finish(): Promise<number> {
    if (this.closed) return this.bytesWritten;
    if (this.currentSheet !== undefined) {
      throw new HanaBusinessError('xlsx 写入顺序错误：仍有未结束的 sheet', 'internal');
    }
    this.zip.end();
    this.throwIfZipError();
    await this.flush();
    await this.handle.close();
    this.closed = true;
    return this.bytesWritten;
  }

  /** 失败路径：终止 ZIP、关闭句柄（临时文件由调用方删除）；不抛错、不掩盖原始错误 */
  async abort(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.zip.terminate();
    } catch {
      /* 终止失败无关原始错误 */
    }
    try {
      await this.handle.close();
    } catch {
      /* 关闭失败无关原始错误 */
    }
  }
}
