/**
 * SDI 监控工具（分组 admin，只读）：单一能力 `hana_sdi_monitor`（sections 选择订阅/健康/统计与
 * SDI 运行时/Data Provisioning 段）。
 * 与 SDA 监控（hana_sda_monitor）及 remote source 公共监控（hana_remote_source_monitor）分开；
 * 声明取自 capabilities/defs/sdi.ts。
 */

import type { McpServer } from '@modelcontextprotocol/server';
import { mcpErrorText, withErrorEnvelope } from '../core/errors.js';
import { normalizeSdiMonitorArgs, runSdiMonitor } from '../services/sdi-monitor.service.js';
import { capabilityRegistrar, type ToolContext } from './index.js';
import { toToolResult } from './common.js';
import { CAP } from '../capabilities/manifest.js';
import type { Envelope } from '../types/hana.js';

export function registerSdiTools(server: McpServer, ctx: ToolContext): void {
  const regCap = capabilityRegistrar(server, ctx);

  regCap(CAP.hana_sdi_monitor, async (input) => {
    const normalized = normalizeSdiMonitorArgs(input);
    if (!normalized.ok) return mcpErrorText(normalized.message);
    const envelope: Envelope = await withErrorEnvelope(() => runSdiMonitor(ctx.pool, normalized.value));
    return toToolResult(envelope);
  });
}
