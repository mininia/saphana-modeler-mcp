/**
 * 公式函数查询服务（薄封装）：纯静态目录查询，不访问 HANA 连接池。
 * 逻辑在 src/model/calc-function-lookup.ts（与写路径公式校验共用 analyzeFormula / 方言函数集）。
 */

import {
  lookupCalcFunctions,
  type CalcFunctionLookupResult,
  type CalcFunctionQuery,
} from '../model/calc-function-lookup.js';

export type { CalcFunctionLookupResult, CalcFunctionQuery };

export function getCalcFunctionLookup(query: CalcFunctionQuery): CalcFunctionLookupResult {
  return lookupCalcFunctions(query);
}
