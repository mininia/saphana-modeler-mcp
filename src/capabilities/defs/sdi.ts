/**
 * SDI 实时订阅监控清单条目（category: 'diagnostics'，kind: 'admin'）——单一工具 `hana_sdi_monitor`：
 * - sections = subscriptions：订阅定义 + 运行态清单
 * - sections = health：组件状态 + 异常
 * - sections = statistics：订阅统计 + 实时复制延迟 ticket
 *
 * 只读系统视图（effects.mutates='none'）；监视视图按权限行级过滤，回执带 visibility/caveats。
 */

import { z } from 'zod';
import { cap, type Capability } from '../types.js';
import { planSdiMonitor } from '../planners.js';
import { ALL_SDI_MONITOR_SECTIONS } from '../../services/sdi-monitor.service.js';

export const sdiCapabilities = {
  hana_sdi_monitor: cap({
    id: 'hana_sdi_monitor',
    category: 'diagnostics',
    kind: 'admin',
    effects: { plan: planSdiMonitor, destructive: false, idempotent: true, mutates: 'none' },
    routing: {
      intent: 'SDI 实时订阅监控（订阅清单/运行态、组件健康与异常、订阅统计与实时复制延迟）',
      whenToUse: [
        '查看 SDI 实时订阅清单、状态（STATE）与运行态标记',
        '排查订阅组件（DPSERVER/ADAPTER/RECEIVER/APPLIER）状态或最近异常',
        '查看订阅消息统计与实时复制延迟 ticket/历史',
      ],
      notFor: ['SDA remote source/远端语句/虚拟表监控用 hana_sda_monitor', '创建虚拟表用 hana_virtual_table_create'],
      priority: 'admin',
      exampleArgs: { sections: ['subscriptions', 'health'], limit: 50 },
      returns: [
        'data.subscriptions（sections 含 subscriptions）：订阅清单/运行态/状态计数/byState',
        'data.health（含 health）：components 组件状态与 message、componentsByStatus、exceptions 异常',
        'data.statistics（含 statistics）：订阅消息统计与 latency.status/history',
        'data.visibility / data.caveats / data.sectionErrors（权限、空集歧义与单段失败）',
      ],
      constraints: [
        '只读系统视图；不声明写包/读 schema 资源；监视视图按权限行级过滤（缺 CATALOG READ 空集可能只是看不见）',
        'exceptions 无订阅键列，未按 remoteSource/subscription 过滤，返回最近 limit 条',
        'M_REMOTE_SUBSCRIPTION_STATISTICS 与延迟视图在未运行实时订阅/未启用延迟监控时为空（空集不代表异常）',
      ],
    },
    title: 'SDI 监控（实时订阅）',
    description:
      'SDI 实时订阅监控（只读系统视图；admin 组）。sections 选择监控段（默认全部）：\n' +
      '• subscriptions：REMOTE_SUBSCRIPTIONS（定义）+ M_REMOTE_SUBSCRIPTIONS（运行态）合并清单（状态/虚拟表/目标对象/运行态标记；运行态无定义条目标 defined=false）\n' +
      '• health：M_REMOTE_SUBSCRIPTION_COMPONENTS 各组件状态与消息 + REMOTE_SUBSCRIPTION_EXCEPTIONS 最近异常\n' +
      '• statistics：M_REMOTE_SUBSCRIPTION_STATISTICS（received/applied/rejected 消息数与字节、最后消息时间、receiver/applier latency）+ M_REMOTE_SOURCE_LATENCY_STATUS/HISTORY（实时复制延迟 ticket）\n' +
      '过滤器：remoteSource（大小写不敏感）、schema、subscriptionName（大小写不敏感）；hours（仅延迟历史回溯窗口，1..720）；limit（默认 50，最大 200）。\n' +
      '口径：只读；监视视图按权限行级过滤，缺 CATALOG READ 时空集可能只是看不见（visibility/caveats 说明）；exceptions 无订阅键列，按全量最近 limit 条返回；订阅统计/延迟为空可能只是未运行订阅或未启用延迟监控。\n' +
      'SDA 联邦监控见独立工具 hana_sda_monitor。',
    inputSchema: z.object({
      sections: z
        .array(z.string())
        .optional()
        .describe(`要查询的监控段（默认全部：${ALL_SDI_MONITOR_SECTIONS.join(', ')}）`),
      remoteSource: z.string().trim().max(256).optional().describe('限定 remote source 名（大小写不敏感）'),
      schema: z.string().trim().max(127).optional().describe('限定订阅 schema（如 MYSCHEMA）'),
      subscriptionName: z.string().trim().max(256).optional().describe('限定订阅名（大小写不敏感）'),
      hours: z
        .number()
        .int()
        .min(1)
        .max(720)
        .optional()
        .describe(
          '仅 statistics 段延迟历史（M_REMOTE_SOURCE_LATENCY_HISTORY）的时间回溯窗口（小时，1..720）；省略=不过滤',
        ),
      limit: z.number().int().min(1).max(200).default(50).describe('各段明细返回条数上限（默认 50，最大 200）'),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }),
} satisfies Record<string, Capability<z.ZodType>>;
