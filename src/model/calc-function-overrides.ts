/**
 * 计算列表达式函数的人工实测修正（与前端生成的函数目录分层维护）。
 *
 * `calc-function-catalog.ts` 只反映 HANA IDE 前端函数树（由 scripts/sync-calc-function-catalog.mjs 生成）；
 * 前端清单 ≠ 引擎完整支持面。这里记录在 HANA 2.00.085（SPS08）强制指定
 * expressionLanguage 实测过的偏差，供方言判定、报错诊断与函数查询工具使用。
 *
 * 口径：
 * - `both`：两引擎都激活通过；
 * - `sql-only` / `ce-only`：仅该引擎激活通过；
 * - `rejected`：两引擎激活均被拒绝（前端可能列出，例如 RAND）。
 * 新增条目须带实测说明；不用猜测填「未测」函数——未列出的函数按前端模型 + 方言扩展集处理。
 */

export type CalcFunctionSupport = 'both' | 'sql-only' | 'ce-only' | 'rejected';

export interface CalcFunctionOverride {
  support: CalcFunctionSupport;
  /** 实测结论（含报错摘要/必要说明） */
  note: string;
}

/** 前端模型 + 扩展集之外的人工实测结论（函数名大写） */
export const CALC_FUNCTION_OVERRIDES: Readonly<Record<string, CalcFunctionOverride>> = {
  // ── 两引擎均通过 ────────────────────────────────────────────────
  SQRT: { support: 'both', note: '实测：前端仅列于 SQL 模型，COLUMN_ENGINE 同样激活通过' },
  CEIL: { support: 'both', note: '实测：前端仅列于 SQL 模型，COLUMN_ENGINE 同样激活通过' },
  ACOS: { support: 'both', note: '实测：前端仅列于 SQL 模型，COLUMN_ENGINE 同样激活通过' },
  ISOWEEK: { support: 'both', note: '实测：前端仅列于 SQL 模型，COLUMN_ENGINE 同样激活通过' },
  ISNULL: { support: 'both', note: '实测：前端仅列于 COLUMN_ENGINE 模型，SQL 同样激活通过' },
  SIGN: { support: 'both', note: '实测：两引擎均激活通过' },
  FLOOR: { support: 'both', note: '实测：两引擎均激活通过' },
  EXP: { support: 'both', note: '实测：两引擎均激活通过' },
  BITXOR: { support: 'both', note: '实测：两引擎均激活通过（前端模型未列）' },
  ASIN: { support: 'both', note: '实测：COLUMN_ENGINE 激活通过；SQL 前端模型列出' },
  ATAN: { support: 'both', note: '实测：COLUMN_ENGINE 激活通过；SQL 前端模型列出' },
  ATAN2: { support: 'both', note: '实测：COLUMN_ENGINE 激活通过；SQL 前端模型列出' },
  COS: { support: 'both', note: '实测：COLUMN_ENGINE 激活通过；SQL 前端模型列出' },
  COSH: { support: 'both', note: '实测：COLUMN_ENGINE 激活通过；SQL 前端模型列出' },
  SIN: { support: 'both', note: '实测：COLUMN_ENGINE 激活通过；SQL 前端模型列出' },
  SINH: { support: 'both', note: '实测：COLUMN_ENGINE 激活通过；SQL 前端模型列出' },
  TAN: { support: 'both', note: '实测：COLUMN_ENGINE 激活通过；SQL 前端模型列出' },

  // ── 仅 SQL ──────────────────────────────────────────────────────
  POWER: { support: 'sql-only', note: '实测：COLUMN_ENGINE 报 expected TK_RPAREN，SQL 激活通过' },
  UMINUS: { support: 'sql-only', note: '实测：COLUMN_ENGINE 报 expected TK_RPAREN，SQL 激活通过' },
  MOD: { support: 'sql-only', note: '实测：COLUMN_ENGINE 报 expected TK_RPAREN，SQL 激活通过' },
  LN: { support: 'sql-only', note: '实测：COLUMN_ENGINE 报 expected TK_RPAREN，SQL 激活通过' },
  LOG: { support: 'sql-only', note: '实测：COLUMN_ENGINE 报语法错误，SQL 激活通过' },
  COT: { support: 'sql-only', note: '实测：COLUMN_ENGINE 报 expected TK_RPAREN；SQL 前端模型列出' },

  // ── 仅 COLUMN_ENGINE ────────────────────────────────────────────
  INSTR: { support: 'ce-only', note: '实测：SQL 报语法错误，COLUMN_ENGINE 激活通过' },
  STRING: { support: 'ce-only', note: '实测：SQL 报无法转换，COLUMN_ENGINE 激活通过' },
  INT: { support: 'ce-only', note: '实测：SQL 报无法转换，COLUMN_ENGINE 激活通过' },
  LOG10: { support: 'ce-only', note: '实测：SQL 报无法通过激活，COLUMN_ENGINE 激活通过（前端模型未列）' },
  DOUBLE: { support: 'ce-only', note: '实测：SQL 报无法通过激活，COLUMN_ENGINE 激活通过' },
  FLOAT: { support: 'ce-only', note: '实测：SQL 报无法通过激活，COLUMN_ENGINE 激活通过' },

  // ── 两引擎均拒绝（前端模型可能列出）────────────────────────────
  RAND: {
    support: 'rejected',
    note: '前端 SQL 模型列出，但 激活期报 rand function is not supported；两引擎均失败',
  },
  TANH: { support: 'rejected', note: '实测：SQL 报 tanh function is not supported，COLUMN_ENGINE 语法错' },
  DEGREES: { support: 'rejected', note: '实测：两引擎均报语法错/不识别（前端模型未列）' },
  RADIANS: { support: 'rejected', note: '实测：两引擎均报语法错/不识别（前端模型未列）' },
  CEILING: {
    support: 'rejected',
    note: '实测：SQL 报 Unregistered function name: "ceiling"，COLUMN_ENGINE 语法错',
  },
  NUM: { support: 'rejected', note: '实测：两引擎均报语法错/不识别（前端模型未列）' },
  TOSTR: { support: 'rejected', note: '实测：两引擎均报语法错/不识别（前端模型未列）' },
  STR: { support: 'rejected', note: '实测：两引擎均报语法错/不识别（前端模型未列）' },
};
