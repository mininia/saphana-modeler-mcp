/**
 * 公式与函数域工具（分组 write，与建模写工具同权限组；静态目录查询不访问 HANA）。
 */

import type { McpServer } from '@modelcontextprotocol/server';
import { withErrorEnvelope } from '../core/errors.js';
import { CAP } from '../capabilities/manifest.js';
import { getCalcFunctionLookup } from '../services/calc-function.service.js';
import { capabilityRegistrar, type ToolContext } from './index.js';
import { toToolResult } from './common.js';
import type { Envelope } from '../types/hana.js';

export function registerFormulaTools(server: McpServer, ctx: ToolContext): void {
  const regCap = capabilityRegistrar(server, ctx);
  regCap(CAP.hana_calc_function_lookup, async (params) => {
    const envelope: Envelope = await withErrorEnvelope(async () => getCalcFunctionLookup(params));
    return toToolResult(envelope);
  });
}
