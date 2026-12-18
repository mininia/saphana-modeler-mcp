/**
 * 从 HANA 激活失败文本里提取可机读的定位与原因（报错字段 / 节点 / 原因）。
 *
 * 实测报错形如（HANA SPS08）：
 * - 列引擎表达式：
 *   `Expression is not valid: Evaluator: syntax error in expression string;expected TK_RPAREN,`
 *   `'fixed(FOO_FUNC[here]("COL"), 14, 3)'(calculationNode (Join_3) -> attributes -> attribute (ZDEMO_ERRCHK) -> expression)`
 * - SQL 表达式转列存储：
 *   `SQL expression 'RAND()' cannot be converted to column store expression: Evaluation of expression failed.;`
 *   `rand function is not supported(calculationNode (Join_3))`
 *
 * 要点：完整 message / checkResult.error_msg 末尾还会拼上约 24KB 的 cubeSchema DDL XML——
 * 先截掉 `<?xml` 之后的 DDL 再解析，避免把 DDL 里的属性名误当报错字段。
 * 这里只做**提取**，不改原始 activationDetail；无法识别的文本退化为 kind='other' + reason 原文。
 */

import { functionInfo, type CalcFunctionInfo } from './calc-function-lookup.js';
import type { CalcFunctionSupport } from './calc-function-overrides.js';

export type ActivationErrorKind = 'column_engine_expression' | 'sql_expression' | 'other';

/** 激活报错的结构化解析结果（字段来源均为 HANA 报错原文，不猜测） */
export interface ActivationDiagnosis {
  /** 计算节点：`calculationNode (X)` 里的 X */
  node?: string;
  /** 报错字段：`attribute (X)` 里的 X（节点属性/计算列名） */
  attribute?: string;
  /** 主错误原因原文行（已剔除末尾 DDL XML） */
  reason: string;
  /** 归因类别：列引擎表达式错误 / SQL 表达式错误 / 其他 */
  kind: ActivationErrorKind;
  /** 期望的语法 token（如 TK_RPAREN） */
  expectedToken?: string;
  /** `[here]` 标记定位到的标识符或语法错附近的 token（如 FOO_FUNC / IF） */
  at?: string;
  /** SQL 报错里被引用的表达式原文（如 RAND()） */
  expression?: string;
  /** 疑似不可用/不可识别的函数名（如 FOO_FUNC / RAND） */
  functionName?: string;
  /** 函数在前端函数模型（SQL / COLUMN_ENGINE）中的归属、语法模板与实测修正；仅能定位函数名时产生 */
  functionModel?: {
    sql: boolean;
    columnEngine: boolean;
    sqlSyntax?: string;
    columnEngineSyntax?: string;
    testedSupport?: CalcFunctionSupport;
    note?: string;
  };
  /** 中文一句话摘要：报错字段（节点）+ 原因 */
  summary: string;
}

/** 去重后的纯错误文本：优先取 message；都无时返回 undefined */
export function activationErrorTextOf(detail: {
  message?: string;
  checkResult?: { error_msg?: string; errorMsg?: string };
}): string | undefined {
  const text = detail.message ?? detail.checkResult?.error_msg ?? detail.checkResult?.errorMsg;
  return typeof text === 'string' && text.trim() !== '' ? text : undefined;
}

function isSqlExpressionError(line: string): boolean {
  return (
    /SQL expression\b[\s\S]*?cannot be converted to column store expression/i.test(line) ||
    /sql syntax error/i.test(line)
  );
}

function isColumnEngineExpressionError(line: string): boolean {
  return /\bEvaluator\b|Expression is not valid|expected TK_[A-Z_]+/i.test(line);
}

/** 结合前端函数模型归属与实测修正，给函数名加一句可操作说明（不把「已列」说成「可用」） */
function functionModelNote(engine: 'COLUMN_ENGINE' | 'SQL', name: string, info: CalcFunctionInfo | undefined): string {
  if (info === undefined) return `（函数 ${name} 不在前端 SQL / COLUMN_ENGINE 函数模型清单中）`;
  if (info.verified?.support === 'rejected') {
    const prefix = info.frontendEngines.includes(engine)
      ? `函数 ${name} 列于前端 ${engine} 函数模型，但实测两引擎均不支持`
      : `函数 ${name} 实测两引擎均不支持`;
    return `（${prefix}：${info.verified.note}）`;
  }
  const frontendSql = info.frontendEngines.includes('SQL');
  const frontendCe = info.frontendEngines.includes('COLUMN_ENGINE');
  if (info.source === 'extended') {
    if (info.engines.length > 0) {
      return `（函数 ${name} 不在前端函数模型清单中；实测支持：${info.engines.join(' / ')}）`;
    }
    return `（函数 ${name} 不在前端函数模型清单中）`;
  }
  if (engine === 'COLUMN_ENGINE') {
    if (!frontendCe && frontendSql) {
      return `（函数 ${name} 仅列于前端 SQL 函数模型，COLUMN_ENGINE 未列出）`;
    }
    return `（函数 ${name} 在前端 COLUMN_ENGINE 函数模型中，请核对参数/写法）`;
  }
  if (!frontendSql && frontendCe) {
    return `（函数 ${name} 仅列于前端 COLUMN_ENGINE 函数模型，SQL 未列出）`;
  }
  return `（函数 ${name} 列于前端 SQL 函数模型，但激活仍拒绝，请核对参数/写法）`;
}

export function diagnoseActivationError(rawText: string | undefined): ActivationDiagnosis | undefined {
  if (typeof rawText !== 'string' || rawText.trim() === '') return undefined;
  // message/error_msg 末尾含 cubeSchema DDL：先截到 <?xml 之前，所有匹配只看纯错误文本
  const text = (rawText.split(/<\?xml/i)[0] ?? '').trim();
  if (text === '') return undefined;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return undefined;

  const reason =
    lines.find((l) => isColumnEngineExpressionError(l) || isSqlExpressionError(l)) ??
    lines.find(
      (l) =>
        !/Create Scenario failed:?$/i.test(l) &&
        !/^The following errors occurred/i.test(l) &&
        !/^Details \(Errors\):?$/i.test(l),
    ) ??
    lines[0] ??
    '';
  if (reason === '') return undefined;

  const node = /calculationNode \(([^)]+)\)/.exec(text)?.[1];
  const attribute = /\battribute \(([^)]+)\)/.exec(text)?.[1];
  const kind: ActivationErrorKind = isSqlExpressionError(reason)
    ? 'sql_expression'
    : isColumnEngineExpressionError(reason)
      ? 'column_engine_expression'
      : 'other';

  const expectedToken = /expected (TK_[A-Z_]+)/i.exec(reason)?.[1];
  const here = /([A-Za-z_][A-Za-z0-9_]*)\[here\](\()?/.exec(reason);
  const expression = /SQL expression '([^']+)' cannot be converted to column store expression/i
    .exec(reason)?.[1]
    ?.trim();
  const nearToken = /incorrect syntax near "([^"]+)"/i.exec(reason)?.[1];
  const at = here?.[1] ?? nearToken;
  const functionName =
    kind === 'sql_expression'
      ? expression !== undefined
        ? /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(expression)?.[1]
        : undefined
      : here?.[2] !== undefined
        ? here[1]
        : undefined;
  const info = functionName !== undefined ? functionInfo(functionName) : undefined;
  const functionModel =
    info !== undefined
      ? {
          sql: info.frontendEngines.includes('SQL'),
          columnEngine: info.frontendEngines.includes('COLUMN_ENGINE'),
          ...(info.syntax.SQL !== undefined ? { sqlSyntax: info.syntax.SQL } : {}),
          ...(info.syntax.COLUMN_ENGINE !== undefined ? { columnEngineSyntax: info.syntax.COLUMN_ENGINE } : {}),
          ...(info.verified !== undefined ? { testedSupport: info.verified.support, note: info.verified.note } : {}),
        }
      : undefined;

  const location =
    attribute !== undefined
      ? `字段 ${attribute}${node !== undefined ? `（节点 ${node}）` : ''}`
      : node !== undefined
        ? `节点 ${node}`
        : undefined;
  let explanation: string;
  if (kind === 'column_engine_expression') {
    const parts: string[] = [];
    if (expectedToken !== undefined) parts.push(`expected ${expectedToken}`);
    if (at !== undefined) parts.push(`位置 ${at}`);
    explanation = `COLUMN_ENGINE 表达式语法错误${parts.length > 0 ? `：${parts.join('，')}` : ''}`;
    if (functionName !== undefined) {
      explanation += functionModelNote('COLUMN_ENGINE', functionName, info);
    }
  } else if (kind === 'sql_expression') {
    if (expression !== undefined) {
      const withoutNode = reason.replace(/\(calculationNode\b[^)]*\).*$/i, '').trim();
      const tail = withoutNode.split(';').slice(1).join(';').trim();
      explanation = `SQL 表达式 ${expression} 无法通过激活${tail !== '' ? `：${tail}` : ''}`;
      if (functionName !== undefined) explanation += functionModelNote('SQL', functionName, info);
    } else {
      explanation = `SQL 表达式语法错误${at !== undefined ? `：near "${at}"` : ''}`;
      if (functionName !== undefined) explanation += functionModelNote('SQL', functionName, info);
    }
  } else {
    explanation = reason.length > 160 ? `${reason.slice(0, 157)}...` : reason;
  }
  const summary = location !== undefined ? `${location}：${explanation}` : explanation;

  return {
    ...(node !== undefined ? { node } : {}),
    ...(attribute !== undefined ? { attribute } : {}),
    reason,
    kind,
    ...(expectedToken !== undefined ? { expectedToken } : {}),
    ...(at !== undefined ? { at } : {}),
    ...(expression !== undefined ? { expression } : {}),
    ...(functionName !== undefined ? { functionName } : {}),
    ...(functionModel !== undefined ? { functionModel } : {}),
    summary,
  };
}
