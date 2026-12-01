/**
 * 数据导出工具（分组 read）：hana_data_export。
 * 清单条目见 capabilities/defs/data-export.ts；服务实现见 services/data-export.service.ts。
 * 授权闸门由 capabilityRegistrar 统一套上（不在本文件判权限）。
 */

import type { McpServer } from '@modelcontextprotocol/server';
import { withErrorEnvelope } from '../core/errors.js';
import { CAP } from '../capabilities/manifest.js';
import { exportData } from '../services/data-export.service.js';
import { capabilityRegistrar, type ToolContext } from './index.js';
import { toToolResult } from './common.js';
import type { Envelope } from '../types/hana.js';

export function registerDataExportTools(server: McpServer, ctx: ToolContext): void {
  const regCap = capabilityRegistrar(server, ctx);

  regCap(CAP.hana_data_export, async (params) => {
    // 清单 schema + preflight 已在 hana_invoke 入口跑过；服务层仍做一次防御性复核（直调 handler 的路径）
    const envelope: Envelope = await withErrorEnvelope(() => exportData(ctx.pool, params));
    return toToolResult(envelope);
  });
}
