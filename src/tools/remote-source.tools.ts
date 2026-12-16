/**
 * Remote Source 公共层工具（分组 admin）：`hana_remote_source_create`（空占位）与
 * `hana_remote_source_monitor`（只读公共监控：remote source 清单/归类、虚拟表元数据、连接总览）。
 * 声明取自 capabilities/defs/remote-source.ts；资源维度同其它 admin 能力（无写包/读 schema 声明）。
 */

import type { McpServer } from '@modelcontextprotocol/server';
import { mcpErrorText, withErrorEnvelope } from '../core/errors.js';
import { normalizeRemoteSourceMonitorArgs, runRemoteSourceMonitor } from '../services/remote-source-monitor.service.js';
import { capabilityRegistrar, type ToolContext } from './index.js';
import { toToolResult } from './common.js';
import { CAP } from '../capabilities/manifest.js';
import type { Envelope } from '../types/hana.js';

export function registerRemoteSourceTools(server: McpServer, ctx: ToolContext): void {
  const regCap = capabilityRegistrar(server, ctx);

  // 空占位：不触达 HANA，只返回未实现硬错误（未来实现 CREATE REMOTE SOURCE 时替换本 handler）
  regCap(CAP.hana_remote_source_create, async () =>
    mcpErrorText(
      'hana_remote_source_create 尚未实现（占位能力），未执行任何操作。',
      '当前仅提供占位声明；查看 remote source 清单/归类用 hana_remote_source_monitor；已有 remote source 时创建虚拟表映射请使用 hana_virtual_table_create',
    ),
  );

  regCap(CAP.hana_remote_source_monitor, async (input) => {
    const normalized = normalizeRemoteSourceMonitorArgs(input);
    if (!normalized.ok) return mcpErrorText(normalized.message);
    const envelope: Envelope = await withErrorEnvelope(() => runRemoteSourceMonitor(ctx.pool, normalized.value));
    return toToolResult(envelope);
  });
}
