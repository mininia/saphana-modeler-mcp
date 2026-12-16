/**
 * SDA 数据联邦工具（分组 admin）：`hana_virtual_table_create`（基于已有 remote source 的远端表创建虚拟表）
 * 与 `hana_sda_monitor`（只读、仅 SDA 域的监控）。
 * remote source 公共层工具在 remote-source.tools.ts；SDI 监控在独立的 sdi.tools.ts。
 *
 * 声明取自 capabilities/defs/sda.ts；handler 经 capabilityRegistrar 统一套调用期闸门。
 * 资源维度：均不声明写包/读 schema——admin 组的额外权限能力，访问边界由 HANA 账号权限约束；
 * hana_sda_monitor 为只读系统视图（mutates=none），同样无写包/读 schema 资源维度。
 */

import type { McpServer } from '@modelcontextprotocol/server';
import { mcpErrorText, withErrorEnvelope } from '../core/errors.js';
import { createVirtualTable } from '../services/sda.service.js';
import { validateCreateVirtualTableInput } from '../services/sda.rules.js';
import { normalizeSdaMonitorArgs, runSdaMonitor } from '../services/sda-monitor.service.js';
import { capabilityRegistrar, type ToolContext } from './index.js';
import { toToolResult } from './common.js';
import { CAP } from '../capabilities/manifest.js';
import type { Envelope } from '../types/hana.js';

export function registerSdaTools(server: McpServer, ctx: ToolContext): void {
  const regCap = capabilityRegistrar(server, ctx);

  regCap(CAP.hana_virtual_table_create, async (input) => {
    // 规则层先校验（零 I/O），把非法标识符/过长派生名变成可恢复的中文硬错误
    const validated = validateCreateVirtualTableInput(input);
    if (!validated.ok) return mcpErrorText(validated.message, validated.hint);
    const envelope: Envelope = await withErrorEnvelope(() =>
      createVirtualTable(ctx.pool, input, { timeoutMs: ctx.config.sqlTimeoutMs, dryRun: input.dryRun }),
    );
    return toToolResult(envelope);
  });

  regCap(CAP.hana_sda_monitor, async (input) => {
    const normalized = normalizeSdaMonitorArgs(input);
    if (!normalized.ok) return mcpErrorText(normalized.message);
    const envelope: Envelope = await withErrorEnvelope(() => runSdaMonitor(ctx.pool, normalized.value));
    return toToolResult(envelope);
  });
}
