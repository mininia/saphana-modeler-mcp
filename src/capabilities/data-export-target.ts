/**
 * `hana_data_export` 的目标形态、sheet 命名与上限的**纯判定**（无 I/O）。
 *
 * 放在 capabilities/ 叶子层：`defs/data-export.ts` 用它做派发前的跨字段预检，
 * `services/data-export.service.ts` 用它做服务层防御性复核——同一份实现，不抄第二份。
 * 本模块不得 import defs/tools/service（避免成环）。
 *
 * 与 `hana_data_preview` 的 target 判定刻意分开：导出的目标是**数组**（多 sheet），
 * 且 xlsx 的 sheet 名 / CSV 的文件名各有自己的字符集与长度约束，合并判定只会让两套语义互相污染。
 */

import { EXPORT_CSV_MAX_ROWS, EXPORT_MAX_SHEETS, EXPORT_XLSX_MAX_DATA_ROWS } from '../core/limits.js';
import type { PreviewFilter } from '../core/preview-filter.js';

/** 导出格式：xlsx（多 sheet 工作簿）/ csv（每个数据集一个文件） */
export type ExportFormat = 'xlsx' | 'csv';

/** 筛选条件（与 hana_data_preview 同形；操作符合法值单源在 core/preview-filter） */
export type ExportFilter = PreviewFilter;

/** 单个 sheet（数据集）的调用入参（schema 层已保证类型；服务层仍按宽松形状复核） */
export interface ExportSheetInput {
  name?: string;
  packageId?: string;
  objectName?: string;
  schema?: string;
  table?: string;
  columns?: string[];
  filter?: ExportFilter[];
  parameters?: Record<string, string>;
  limit?: number;
}

/** 目标形态判定结果（与 hana_data_preview 的 PreviewTarget 同风格） */
export type ExportSheetTarget =
  | { mode: 'view'; packageId: string; objectName: string }
  | { mode: 'table'; schema: string; table: string }
  | { mode: 'invalid'; error: string; hint?: string };

/** 导出请求（预检与服务层共用的最小形状） */
export interface ExportRequestInput {
  format?: string;
  filePath?: string;
  overwrite?: boolean;
  sheets?: ExportSheetInput[];
}

/** 预检结果：issues 非空 = 无效调用；hint 是恢复指引（可选） */
export interface ExportValidationResult {
  issues: string[];
  hint?: string;
}

/** 单 sheet 允许的最大数据行数（按格式取硬上限） */
export function maxDataRowsFor(format: ExportFormat): number {
  return format === 'xlsx' ? EXPORT_XLSX_MAX_DATA_ROWS : EXPORT_CSV_MAX_ROWS;
}

/**
 * 判定单个 sheet 的目标形态：两组目标参数混用即报错，不静默取舍。
 * - 视图：packageId + objectName（直查 _SYS_BIC 已激活运行时对象）；
 * - 表：schema + table（直查物理表/视图，schema 进读范围判定）。
 */
export function resolveExportSheetTarget(sheet: ExportSheetInput): ExportSheetTarget {
  const hasView = sheet.packageId !== undefined || sheet.objectName !== undefined;
  const hasTable = sheet.schema !== undefined || sheet.table !== undefined;
  if (hasView && hasTable) {
    return {
      mode: 'invalid',
      error: '目标二选一：视图（packageId + objectName）或表（schema + table），请勿混用。',
      hint: '一个 sheet 只能有一个目标；需要同时导出视图与表时，拆成两个 sheet',
    };
  }
  if (hasView) {
    if (!sheet.packageId || !sheet.objectName) {
      return {
        mode: 'invalid',
        error: '视图导出需要同时提供 packageId 与 objectName。',
        hint: '对象名不含包名；表导出请改传 schema + table',
      };
    }
    return { mode: 'view', packageId: sheet.packageId, objectName: sheet.objectName };
  }
  if (hasTable) {
    if (!sheet.schema || !sheet.table) {
      return {
        mode: 'invalid',
        error: '表导出需要同时提供 schema 与 table。',
        hint: '视图导出请改传 packageId + objectName；两者不要混用',
      };
    }
    return { mode: 'table', schema: sheet.schema, table: sheet.table };
  }
  return {
    mode: 'invalid',
    error: '每个 sheet 必须指定目标：视图（packageId + objectName）或表（schema + table）。',
  };
}

/** Excel sheet 名禁止字符（Excel UI 同样拒绝）与保留名 */
const XLSX_FORBIDDEN = /[:\\/?*[\]]/;
const XLSX_FORBIDDEN_ALL = /[:\\/?*[\]]/g;
const XLSX_CONTROL = /[\u0000-\u001F]/;
const XLSX_CONTROL_ALL = /[\u0000-\u001F]/g;
const XLSX_MAX_NAME = 31;
/** CSV 文件名禁止字符（Windows 口径；跨平台部署下也按最严的一口径） */
const CSV_FORBIDDEN = /[<>:"/\\|?*\u0000-\u001F]/;
const CSV_FORBIDDEN_ALL = /[<>:"/\\|?*\u0000-\u001F]/g;
const CSV_MAX_NAME = 100;
/** Windows 设备保留名（不带扩展名比较；跨平台统一拒绝，避免同一份输入在不同主机上表现不同） */
const WINDOWS_RESERVED = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

function codePointLength(s: string): number {
  return [...s].length;
}

/** 截到最多 n 个码点（避免把代理对切成半个字符） */
function truncateCodePoints(s: string, n: number): string {
  const chars = [...s];
  return chars.length <= n ? s : chars.slice(0, n).join('');
}

/** 显式 xlsx sheet 名校验（不静默改写；返回错误文案或 undefined） */
function validateXlsxName(name: string): string | undefined {
  if (name.trim() === '') return 'sheet 名不能为空或纯空白';
  if (codePointLength(name) > XLSX_MAX_NAME)
    return `sheet 名最多 ${XLSX_MAX_NAME} 个字符（当前 ${codePointLength(name)}）`;
  if (XLSX_FORBIDDEN.test(name)) return 'sheet 名不能包含 : \\ / ? * [ ]';
  if (XLSX_CONTROL.test(name)) return 'sheet 名不能包含控制字符';
  if (name.startsWith("'") || name.endsWith("'")) return "sheet 名不能以单引号 ' 开头或结尾";
  if (name.toLowerCase() === 'history') return 'sheet 名 "History" 是 Excel 保留名';
  return undefined;
}

/** 显式 CSV 文件名片段校验（name 在 csv 多 sheet 时进文件名） */
function validateCsvName(name: string): string | undefined {
  if (name.trim() === '') return 'name 不能为空或纯空白';
  if (codePointLength(name) > CSV_MAX_NAME) return `name 最多 ${CSV_MAX_NAME} 个字符（当前 ${codePointLength(name)}）`;
  if (CSV_FORBIDDEN.test(name)) return 'name 不能包含 < > : " / \\ | ? * 或控制字符（会作为 CSV 文件名的一部分）';
  if (name === '.' || name === '..') return 'name 不能是 . 或 ..';
  if (/[. ]$/.test(name)) return 'name 不能以点或空格结尾（Windows 文件名规则）';
  const base = name.split('.')[0]?.toUpperCase() ?? '';
  if (WINDOWS_RESERVED.has(base)) return `name "${base}" 是 Windows 保留设备名`;
  return undefined;
}

/** 目标名 → 安全的派生名（仅在调用方未给 name 时使用；显式 name 一律严格校验，不改写） */
function deriveBaseName(sheet: ExportSheetInput, index: number): string {
  const target = resolveExportSheetTarget(sheet);
  const raw = target.mode === 'view' ? target.objectName : target.mode === 'table' ? target.table : '';
  const fallback = `Sheet${index + 1}`;
  if (raw.trim() === '') return fallback;
  return raw;
}

function sanitizeXlsxName(raw: string, fallback: string): string {
  let s = raw.replace(XLSX_FORBIDDEN_ALL, '_').replace(XLSX_CONTROL_ALL, '_').trim();
  s = truncateCodePoints(s, XLSX_MAX_NAME);
  s = s.replace(/^'+|'+$/g, '_').trim();
  if (s === '') s = fallback;
  if (s.toLowerCase() === 'history') s = truncateCodePoints(`${s}_`, XLSX_MAX_NAME);
  return s;
}

function sanitizeCsvName(raw: string, fallback: string): string {
  let s = raw.replace(CSV_FORBIDDEN_ALL, '_').trim();
  s = s.replace(/[. ]+$/g, '');
  s = truncateCodePoints(s, CSV_MAX_NAME).replace(/[. ]+$/g, '');
  if (s === '' || s === '.' || s === '..') s = fallback;
  const base = s.split('.')[0]?.toUpperCase() ?? '';
  if (WINDOWS_RESERVED.has(base)) s = truncateCodePoints(`_${s}`, CSV_MAX_NAME);
  return s;
}

/** 派生名消重：显式名先占位；派生名冲突时追加 _2/_3…（返回值仍满足长度上限） */
function makeUnique(base: string, used: Set<string>, maxLen: number): string {
  let candidate = base;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = `_${n}`;
    const stem = truncateCodePoints(base, Math.max(1, maxLen - suffix.length));
    candidate = `${stem}${suffix}`;
    n += 1;
  }
  return candidate;
}

/**
 * 解析最终 sheet 名：显式 name 严格校验并优先占位；未给 name 的按目标名派生（清洗 + 截断 + 消重）。
 * 显式名重复 / 非法 → issues（不静默改名）；派生名冲突自动追加后缀（结果在 names[] 中如实返回）。
 */
export function resolveExportSheetNames(
  sheets: readonly ExportSheetInput[],
  format: ExportFormat,
): { ok: true; names: string[] } | { ok: false; issues: string[] } {
  const maxLen = format === 'xlsx' ? XLSX_MAX_NAME : CSV_MAX_NAME;
  const used = new Set<string>();
  const issues: string[] = [];
  sheets.forEach((sheet, i) => {
    if (sheet.name === undefined) return;
    const err = format === 'xlsx' ? validateXlsxName(sheet.name) : validateCsvName(sheet.name);
    if (err !== undefined) {
      issues.push(`第 ${i + 1} 个 sheet 的 name 非法：${err}`);
      return;
    }
    const key = sheet.name.toLowerCase();
    if (used.has(key)) {
      issues.push(`第 ${i + 1} 个 sheet 的 name 与前面的 sheet 重复（${format} 下名称不区分大小写）：${sheet.name}`);
      return;
    }
    used.add(key);
  });
  if (issues.length > 0) return { ok: false, issues };

  const names: string[] = sheets.map((sheet, i) => {
    if (sheet.name !== undefined) return sheet.name;
    const fallback = `Sheet${i + 1}`;
    const base =
      format === 'xlsx'
        ? sanitizeXlsxName(deriveBaseName(sheet, i), fallback)
        : sanitizeCsvName(deriveBaseName(sheet, i), fallback);
    const unique = makeUnique(base, used, maxLen);
    used.add(unique.toLowerCase());
    return unique;
  });
  return { ok: true, names };
}

/**
 * 导出请求的跨字段预检（派发前 + 服务层各跑一次）：
 * - 格式 / 文件扩展名 / sheet 数；
 * - 每个 sheet 的目标形态、表目标的 schema、视图目标的 parameters；
 * - limit 与格式硬上限；
 * - sheet 名（显式校验 + 派生消重）。
 *
 * `filePath` 的本地范围（工作目录内相对路径）无法在纯函数层判定（依赖 cwd），由服务层复核。
 */
export function validateExportRequest(args: ExportRequestInput): ExportValidationResult | undefined {
  const issues: string[] = [];
  let hint: string | undefined;
  const format = args.format ?? 'xlsx';
  if (format !== 'xlsx' && format !== 'csv') {
    issues.push(`format 非法：${String(args.format)}（只支持 xlsx / csv）`);
  }
  const fd: ExportFormat = format === 'csv' ? 'csv' : 'xlsx';

  const filePath = args.filePath;
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    issues.push('filePath 必填：导出文件落在服务器工作目录内的相对路径');
  } else {
    const lower = filePath.toLowerCase();
    if (fd === 'xlsx' && !lower.endsWith('.xlsx')) {
      issues.push('format=xlsx 时 filePath 必须以 .xlsx 结尾');
      hint = '多 sheet Excel 用 .xlsx；大文件导出改 format=csv（filePath 用 .csv）';
    }
    if (fd === 'csv' && !lower.endsWith('.csv')) {
      issues.push('format=csv 时 filePath 必须以 .csv 结尾');
      hint = 'CSV 导出用 .csv；多 sheet 时会在同目录生成 <filePath去后缀>.<sheet名>.csv';
    }
    // 只有扩展名的路径（如 .xlsx / .csv）在 Windows 上是隐藏文件、在 CSV 多 sheet 下前缀为空：明确拒绝
    const fileName = filePath.split(/[\\/]/).pop() ?? '';
    if ((fd === 'xlsx' && fileName.toLowerCase() === '.xlsx') || (fd === 'csv' && fileName.toLowerCase() === '.csv')) {
      issues.push('filePath 缺少文件名（不能只有扩展名）');
    }
  }

  const sheets = args.sheets;
  if (!Array.isArray(sheets) || sheets.length === 0) {
    issues.push('sheets 必填：至少 1 个数据集');
    return { issues, ...(hint !== undefined ? { hint } : {}) };
  }
  if (sheets.length > EXPORT_MAX_SHEETS) {
    issues.push(`sheets 最多 ${EXPORT_MAX_SHEETS} 个（当前 ${sheets.length}）`);
  }

  sheets.forEach((sheet, i) => {
    const target = resolveExportSheetTarget(sheet);
    if (target.mode === 'invalid') {
      issues.push(`第 ${i + 1} 个 sheet：${target.error}`);
      hint = target.hint ?? hint;
    } else if (target.mode === 'table' && sheet.parameters !== undefined && Object.keys(sheet.parameters).length > 0) {
      issues.push(`第 ${i + 1} 个 sheet 是表目标：parameters 只对 VIRTUAL 视图有效，表的导出不使用它`);
    }
    if (sheet.limit !== undefined) {
      if (fd === 'xlsx' && sheet.limit > EXPORT_XLSX_MAX_DATA_ROWS) {
        issues.push(
          `第 ${i + 1} 个 sheet 的 limit=${sheet.limit} 超过 xlsx 单表上限 ${EXPORT_XLSX_MAX_DATA_ROWS} 数据行`,
        );
        hint = '改用 format=csv（单 sheet 硬上限 ' + EXPORT_CSV_MAX_ROWS + ' 行）';
      } else if (fd === 'csv' && sheet.limit > EXPORT_CSV_MAX_ROWS) {
        issues.push(`第 ${i + 1} 个 sheet 的 limit=${sheet.limit} 超过 CSV 单 sheet 硬上限 ${EXPORT_CSV_MAX_ROWS} 行`);
      }
    }
  });

  const names = resolveExportSheetNames(sheets, fd);
  if (!names.ok) issues.push(...names.issues);

  // issues 为空即通过；hint 只在有 issues 时随回执返回
  return issues.length > 0 ? { issues, ...(hint !== undefined ? { hint } : {}) } : undefined;
}
