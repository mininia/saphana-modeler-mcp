/**
 * 计算列表达式函数目录查询 + 公式检查（写路径与查询工具共用同一份判定）。
 *
 * 数据来源：
 * - 前端函数模型快照：\`calc-function-catalog.ts\`（scripts/sync-calc-function-catalog.mjs 生成）
 * - 实测修正：\`calc-function-overrides.ts\`（人工维护，记录前端清单 ≠ 引擎支持面的偏差）
 *
 * 方言函数集由「前端模型独有 + 扩展 + 实测 overrides」派生；写路径（view-edit.ts 的公式校验）
 * 与函数查询工具（hana_calc_function_lookup）消费同一份集合与同一个 analyzeFormula，
 * 不维护第二套方言规则。
 */

import { HanaBusinessError } from '../core/errors.js';
import {
  CALC_FUNCTION_CATALOG_META,
  COLUMN_ENGINE_FRONTEND_FUNCTIONS,
  SQL_FRONTEND_FUNCTIONS,
} from './calc-function-catalog.js';
import { CALC_FUNCTION_OVERRIDES, type CalcFunctionSupport } from './calc-function-overrides.js';

/** 计算列表达式语言：COLUMN_ENGINE（列引擎函数式）或 SQL（标准 SQL 表达式） */
export type CalculatedExpressionLanguage = 'COLUMN_ENGINE' | 'SQL';

/** 引擎支持描述（写路径方言判定 / 查询工具共用） */
export const SQL_ONLY_FORMULA_FUNCTIONS = new Set<string>();
export const COLUMN_ENGINE_ONLY_FORMULA_FUNCTIONS = new Set<string>();
export const COLUMN_ENGINE_SHARED_FORMULA_FUNCTIONS = new Set<string>();

/** 函数名提取时可能被误当成函数的关键字（如 `IN (...)` / `AND (...)`） */
export const FORMULA_NON_FUNCTION_WORDS = new Set<string>([
  'AND',
  'OR',
  'NOT',
  'IN',
  'IS',
  'NULL',
  'LIKE',
  'BETWEEN',
  'EXISTS',
  'ANY',
  'ALL',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'ON',
  'USING',
  'SELECT',
  'FROM',
  'WHERE',
  'DISTINCT',
  'AS',
]);

/** 前端模型未列（或属 SQL 标准/关键字写法）但 SQL 表达式可用的函数名（大写） */
const SQL_FORMULA_EXTRAS = [
  'SUBSTR',
  'SUBSTR_REGEXPR',
  'COALESCE',
  'IFNULL',
  'NULLIF',
  'CAST',
  'REVERSE',
  'DAY',
  'DAYOFWEEK',
  'TO_CHAR',
  'TO_BOOLEAN',
  'GREATEST',
  'LEAST',
] as const;

/** 前端模型未列（或属列引擎函数表）但 COLUMN_ENGINE 可用的函数名（大写） */
const COLUMN_ENGINE_FORMULA_EXTRAS = ['JF', 'BOX', 'SQUAD', 'ADDMONTHS', 'LASTDAY'] as const;

const SQL_FRONTEND_NAMES = new Set(Object.keys(SQL_FRONTEND_FUNCTIONS));
const COLUMN_ENGINE_FRONTEND_NAMES = new Set(Object.keys(COLUMN_ENGINE_FRONTEND_FUNCTIONS));

for (const name of SQL_FRONTEND_NAMES) {
  if (!COLUMN_ENGINE_FRONTEND_NAMES.has(name)) SQL_ONLY_FORMULA_FUNCTIONS.add(name);
}
for (const name of SQL_FORMULA_EXTRAS) SQL_ONLY_FORMULA_FUNCTIONS.add(name);
for (const name of COLUMN_ENGINE_FRONTEND_NAMES) {
  if (!SQL_FRONTEND_NAMES.has(name) && name !== 'IN') COLUMN_ENGINE_ONLY_FORMULA_FUNCTIONS.add(name);
}
for (const name of COLUMN_ENGINE_FORMULA_EXTRAS) COLUMN_ENGINE_ONLY_FORMULA_FUNCTIONS.add(name);
for (const name of SQL_FRONTEND_NAMES) {
  if (COLUMN_ENGINE_FRONTEND_NAMES.has(name)) COLUMN_ENGINE_SHARED_FORMULA_FUNCTIONS.add(name);
}

// 实测修正覆盖前端归属（含「前端列出但两引擎均拒绝」与「前端未列但实测支持」）
for (const [name, override] of Object.entries(CALC_FUNCTION_OVERRIDES)) {
  SQL_ONLY_FORMULA_FUNCTIONS.delete(name);
  COLUMN_ENGINE_ONLY_FORMULA_FUNCTIONS.delete(name);
  COLUMN_ENGINE_SHARED_FORMULA_FUNCTIONS.delete(name);
  if (override.support === 'both') COLUMN_ENGINE_SHARED_FORMULA_FUNCTIONS.add(name);
  else if (override.support === 'sql-only') SQL_ONLY_FORMULA_FUNCTIONS.add(name);
  else if (override.support === 'ce-only') COLUMN_ENGINE_ONLY_FORMULA_FUNCTIONS.add(name);
  // rejected：不进任何支持集（查询项仍可见，engines=[] + verified.rejected）
}

const KNOWN_FUNCTION_NAMES: readonly string[] = [
  ...new Set([
    ...SQL_FRONTEND_NAMES,
    ...COLUMN_ENGINE_FRONTEND_NAMES,
    ...SQL_FORMULA_EXTRAS,
    ...COLUMN_ENGINE_FORMULA_EXTRAS,
    ...Object.keys(CALC_FUNCTION_OVERRIDES),
  ]),
].sort();

/** 函数条目：前端归属 + 实测归属 + 语法模板（查询工具输出与诊断复用） */
export interface CalcFunctionInfo {
  name: string;
  /** 前端函数分组（Conversion/String/Mathematical/Date/Misc；扩展函数为 Extended） */
  group: string;
  /** 前端函数模型列出的引擎 */
  frontendEngines: CalculatedExpressionLanguage[];
  /** 判定采用的支持引擎（实测修正优先；两引擎均拒绝时为空数组） */
  engines: CalculatedExpressionLanguage[];
  /** 各引擎的前端 valuehelp 语法模板 */
  syntax: Partial<Record<CalculatedExpressionLanguage, string>>;
  /** 有实测修正时的结论 */
  verified?: { support: CalcFunctionSupport; note: string };
  /** frontend=前端模型收录；extended=仅扩展/实测收录 */
  source: 'frontend' | 'extended';
}

/** 查询按名取函数信息（大小写不敏感；未知返回 undefined） */
export function functionInfo(rawName: string): CalcFunctionInfo | undefined {
  const name = rawName.trim().toUpperCase();
  if (name === '') return undefined;
  const sql = SQL_FRONTEND_FUNCTIONS[name];
  const ce = COLUMN_ENGINE_FRONTEND_FUNCTIONS[name];
  const override = CALC_FUNCTION_OVERRIDES[name];
  const known =
    sql !== undefined ||
    ce !== undefined ||
    override !== undefined ||
    SQL_ONLY_FORMULA_FUNCTIONS.has(name) ||
    COLUMN_ENGINE_ONLY_FORMULA_FUNCTIONS.has(name) ||
    COLUMN_ENGINE_SHARED_FORMULA_FUNCTIONS.has(name);
  if (!known) return undefined;
  const frontendEngines: CalculatedExpressionLanguage[] = [
    ...(sql !== undefined ? (['SQL'] as const) : []),
    ...(ce !== undefined ? (['COLUMN_ENGINE'] as const) : []),
  ];
  let engines: CalculatedExpressionLanguage[];
  if (override) {
    engines =
      override.support === 'both'
        ? ['SQL', 'COLUMN_ENGINE']
        : override.support === 'sql-only'
          ? ['SQL']
          : override.support === 'ce-only'
            ? ['COLUMN_ENGINE']
            : [];
  } else if (SQL_ONLY_FORMULA_FUNCTIONS.has(name)) engines = ['SQL'];
  else if (COLUMN_ENGINE_ONLY_FORMULA_FUNCTIONS.has(name)) engines = ['COLUMN_ENGINE'];
  else engines = ['SQL', 'COLUMN_ENGINE'];
  const entry = ce ?? sql;
  return {
    name,
    group: entry?.group ?? 'Extended',
    frontendEngines,
    engines,
    syntax: {
      ...(sql !== undefined ? { SQL: sql.syntax } : {}),
      ...(ce !== undefined ? { COLUMN_ENGINE: ce.syntax } : {}),
    },
    ...(override ? { verified: { support: override.support, note: override.note } } : {}),
    source: sql !== undefined || ce !== undefined ? 'frontend' : 'extended',
  };
}

/** 前端函数模型归属（诊断用：sql/columnEngine 是否列出 + 语法模板；未列返回 undefined） */
export function frontendFunctionEngines(
  rawName: string,
): { sql: boolean; columnEngine: boolean; sqlSyntax?: string; columnEngineSyntax?: string } | undefined {
  const name = rawName.trim().toUpperCase();
  const sql = SQL_FRONTEND_FUNCTIONS[name];
  const ce = COLUMN_ENGINE_FRONTEND_FUNCTIONS[name];
  if (sql === undefined && ce === undefined) return undefined;
  return {
    sql: sql !== undefined,
    columnEngine: ce !== undefined,
    ...(sql !== undefined ? { sqlSyntax: sql.syntax } : {}),
    ...(ce !== undefined ? { columnEngineSyntax: ce.syntax } : {}),
  };
}

/**
 * 扫描公式：剥掉单引号字符串字面量得到「代码骨架」，并收集双引号列引用（两种方言共用引号规则）。
 * 只在引号外做关键字判定（字符串里的中文/IS NULL 不该误报）；引号未闭合直接拒绝。
 */
export function scanQuotedFormula(formula: string): { code: string; refs: string[] } {
  let code = '';
  const refs: string[] = [];
  let i = 0;
  while (i < formula.length) {
    const ch = formula[i];
    if (ch === "'") {
      i++;
      let closed = false;
      while (i < formula.length) {
        if (formula[i] === "'") {
          if (formula[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new HanaBusinessError('formula 的单引号字符串字面量未闭合，拒绝变换');
      code += ' ';
      continue;
    }
    if (ch === '"') {
      i++;
      let id = '';
      let closed = false;
      while (i < formula.length) {
        if (formula[i] === '"') {
          if (formula[i + 1] === '"') {
            id += '"';
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        id += formula[i];
        i++;
      }
      if (!closed) throw new HanaBusinessError('formula 的双引号列名未闭合，拒绝变换');
      refs.push(id);
      code += ' ';
      continue;
    }
    code += ch;
    i++;
  }
  return { code, refs };
}

/** 从已剥离字面量的公式骨架中提取函数调用名（大写、去重、按出现顺序；排除 IN/AND 等关键字） */
export function extractFormulaFunctionCalls(code: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of code.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    const f = m[1].toUpperCase();
    if (FORMULA_NON_FUNCTION_WORDS.has(f) || seen.has(f)) continue;
    seen.add(f);
    out.push(f);
  }
  return out;
}

export interface FormulaAnalysis {
  /** 剥离字符串字面量后的公式骨架 */
  code: string;
  /** 双引号列引用（按出现顺序） */
  refs: string[];
  /** 识别出的函数调用（大写去重） */
  calledFunctions: string[];
  /** 既不在前端模型也不在扩展/实测集里的函数名 */
  unknownFunctions: string[];
  hasSqlSignal: boolean;
  hasColumnEngineSignal: boolean;
  mixed: boolean;
  /** 服务端写路径采用的表达式语言（mixed=true 时写路径会拒绝；仍给出非混用默认值） */
  language: CalculatedExpressionLanguage;
}

/** 分析公式：函数调用、方言归属、未知函数（写路径与查询工具共用） */
export function analyzeFormula(formula: string): FormulaAnalysis {
  const { code, refs } = scanQuotedFormula(formula);
  const calledFunctions = extractFormulaFunctionCalls(code);
  const unknownFunctions = calledFunctions.filter((f) => !f.startsWith('ST_') && functionInfo(f) === undefined);
  const sqlSyntax =
    /\bIS\s+(?:NOT\s+)?NULL\b/i.test(code) ||
    /\bWHEN\b/i.test(code) ||
    /\bCASE\b(?!\s*\()/i.test(code) ||
    /\b(?:CURRENT_(?:DATE|TIME|TIMESTAMP|UTCDATE|UTCTIME|UTCTIMESTAMP)|LOCALTIMESTAMP)\b/i.test(code) ||
    code.includes('||');
  const hasSqlSignal = sqlSyntax || calledFunctions.some((f) => SQL_ONLY_FORMULA_FUNCTIONS.has(f));
  const hasColumnEngineSignal = calledFunctions.some((f) => COLUMN_ENGINE_ONLY_FORMULA_FUNCTIONS.has(f));
  const mixed = hasSqlSignal && hasColumnEngineSignal;
  const language: CalculatedExpressionLanguage = hasSqlSignal
    ? 'SQL'
    : hasColumnEngineSignal
      ? 'COLUMN_ENGINE'
      : unknownFunctions.length > 0
        ? 'SQL'
        : 'COLUMN_ENGINE';
  return {
    code,
    refs,
    calledFunctions,
    unknownFunctions,
    hasSqlSignal,
    hasColumnEngineSignal,
    mixed,
    language,
  };
}

/** 混用 SQL 与 COLUMN_ENGINE 专有写法的错误文案（写路径抛错与查询工具 note 共用） */
export const MIXED_FORMULA_LANGUAGE_MESSAGE =
  'formula 混用了 SQL 与 COLUMN_ENGINE 的专有写法/函数（如 CASE WHEN/IS NULL/IFNULL/LEFT/CAST/TO_VARCHAR 与 ' +
  'IF(...)/LEFTSTR/ADDDAYS）：每个计算字段只能是一种表达式语言，请统一写法' +
  '（COLUMN_ENGINE 用 isNull/IF/LEFTSTR；SQL 用 CASE WHEN/IFNULL/LEFT/CAST）';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function boundedLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(Math.max(1, Math.trunc(limit)), MAX_LIMIT);
}

export interface CalcFunctionQuery {
  /** 精确函数名（大小写不敏感） */
  name?: string;
  /** 函数名子串或通配（* / ?，大小写不敏感） */
  pattern?: string;
  /** 按支持引擎过滤 */
  engine?: CalculatedExpressionLanguage;
  /** 按前端分组过滤（Conversion/String/Mathematical/Date/Misc/Extended，大小写不敏感） */
  group?: string;
  /** 直接检查公式：提取函数调用并逐项回报（不访问 HANA） */
  formula?: string;
  /** 返回条数上限（默认 20，最大 100） */
  limit?: number;
}

export interface FormulaFunctionCheck {
  formula: string;
  calledFunctions: string[];
  unknownFunctions: string[];
  /** 已收录但实测两引擎均拒绝的函数 */
  unsupportedFunctions: string[];
  mixedLanguage: boolean;
  suggestedLanguage: CalculatedExpressionLanguage | null;
  note?: string;
}

export interface CalcFunctionLookupResult {
  catalog: {
    source: string;
    hanaVersion: string;
    counts: { sql: number; columnEngine: number };
    overrides: number;
  };
  items: CalcFunctionInfo[];
  total: number;
  truncated: boolean;
  formulaCheck?: FormulaFunctionCheck;
  hint?: string;
}

function matchesPattern(name: string, pattern: string): boolean {
  const p = pattern.trim();
  if (p === '') return false;
  if (p === '*') return true;
  if (/[*?]/.test(p)) {
    const re = new RegExp(
      `^${p
        .split('')
        .map((ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        .join('')}$`,
      'i',
    );
    return re.test(name);
  }
  return name.toUpperCase().includes(p.toUpperCase());
}

/** 查询计算列表达式函数目录（静态快照 + 实测修正；不访问 HANA） */
export function lookupCalcFunctions(query: CalcFunctionQuery): CalcFunctionLookupResult {
  const limit = boundedLimit(query.limit);
  const catalog = {
    source: CALC_FUNCTION_CATALOG_META.source,
    hanaVersion: CALC_FUNCTION_CATALOG_META.hanaVersion,
    counts: {
      sql: CALC_FUNCTION_CATALOG_META.counts.sql,
      columnEngine: CALC_FUNCTION_CATALOG_META.counts.columnEngine,
    },
    overrides: Object.keys(CALC_FUNCTION_OVERRIDES).length,
  };

  if (query.formula !== undefined && query.formula.trim() !== '') {
    const analysis = analyzeFormula(query.formula);
    const infos = analysis.calledFunctions
      .map((name) => functionInfo(name))
      .filter((info): info is CalcFunctionInfo => info !== undefined);
    const items = infos.slice(0, limit);
    return {
      catalog,
      items,
      total: infos.length,
      truncated: items.length < infos.length,
      formulaCheck: {
        formula: query.formula,
        calledFunctions: analysis.calledFunctions,
        unknownFunctions: analysis.unknownFunctions,
        unsupportedFunctions: infos.filter((i) => i.engines.length === 0).map((i) => i.name),
        mixedLanguage: analysis.mixed,
        suggestedLanguage: analysis.mixed ? null : analysis.language,
        ...(analysis.mixed ? { note: MIXED_FORMULA_LANGUAGE_MESSAGE } : {}),
      },
      ...(analysis.calledFunctions.length === 0
        ? { hint: '公式里没有识别到函数调用；只需返回函数列表时请给 name/pattern/engine/group，或用 pattern="*"' }
        : {}),
    };
  }

  const nameFilter = query.name?.trim().toUpperCase();
  const pattern = query.pattern;
  const groupFilter = query.group?.trim().toLowerCase();
  let infos = KNOWN_FUNCTION_NAMES.map((name) => functionInfo(name)).filter(
    (info): info is CalcFunctionInfo => info !== undefined,
  );
  if (nameFilter !== undefined) infos = infos.filter((i) => i.name === nameFilter);
  if (pattern !== undefined) infos = infos.filter((i) => matchesPattern(i.name, pattern));
  if (query.engine !== undefined) infos = infos.filter((i) => i.engines.includes(query.engine!));
  if (groupFilter !== undefined) infos = infos.filter((i) => i.group.toLowerCase() === groupFilter);
  const total = infos.length;
  const items = infos.slice(0, limit);
  return {
    catalog,
    items,
    total,
    truncated: items.length < total,
    ...(total === 0
      ? {
          hint:
            '没有匹配项：函数名不区分大小写，pattern 支持子串或 * / ? 通配（pattern="*" 列出全部）；' +
            '函数不在前端模型/实测集中不代表一定不可用（可能是自定义函数），激活失败请看 activationDiagnosis',
        }
      : {}),
  };
}
