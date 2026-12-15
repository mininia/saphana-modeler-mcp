/**
 * SDA / 数据联邦工具（分组 admin）：`hana_remote_source_create`（空占位）与
 * `hana_virtual_table_create`（基于已有 remote source 的远端表创建虚拟表）。
 *
 * 声明取自 capabilities/defs/sda.ts；handler 经 capabilityRegistrar 统一套调用期闸门。
 * 资源维度：两者均不声明写包/读 schema——admin 组的额外权限能力，访问边界由 HANA 账号权限约束。
 */

import type { McpServer } from '@modelcontextprotocol/server';
import { mcpErrorText, withErrorEnvelope } from '../core/errors.js';
import { createVirtualTable } from '../services/sda.service.js';
import { validateCreateVirtualTableInput } from '../services/sda.rules.js';
import { capabilityRegistrar, type ToolContext } from './index.js';
import { toToolResult } from './common.js';
import { CAP } from '../capabilities/manifest.js';
import type { Envelope } from '../types/hana.js';

export function registerSdaTools(server: McpServer, ctx: ToolContext): void {
  const regCap = capabilityRegistrar(server, ctx);

  // 空占位：不触达 HANA，只返回未实现硬错误（未来实现 CREATE REMOTE SOURCE 时替换本 handler）
  regCap(CAP.hana_remote_source_create, async () =>
    mcpErrorText(
      'hana_remote_source_create 尚未实现（占位能力），未执行任何操作。',
      '当前仅提供占位声明；已有 remote source 时，创建虚拟表映射请使用 hana_virtual_table_create',
    ),
  );

  regCap(CAP.hana_virtual_table_create, async (input) => {
    // 规则层先校验（零 I/O），把非法标识符/过长派生名变成可恢复的中文硬错误
    const validated = validateCreateVirtualTableInput(input);
    if (!validated.ok) return mcpErrorText(validated.message, validated.hint);
    const envelope: Envelope = await withErrorEnvelope(() =>
      createVirtualTable(ctx.pool, input, { timeoutMs: ctx.config.sqlTimeoutMs, dryRun: input.dryRun }),
    );
    return toToolResult(envelope);
  });
}
