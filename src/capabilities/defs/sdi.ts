/**
 * SDI 监控清单条目（category: 'diagnostics'，kind: 'admin'）——单一工具 `hana_sdi_monitor`（**仅 SDI 域**）：
 * - 订阅/复制段：subscriptions / health / statistics
 * - SDI 源运行时与 Data Provisioning 段：connections / statements / query_stats / source_stats / adapters / replicas
 *
 * 只读系统视图（effects.mutates='none'）；监视视图按权限行级过滤，回执带 visibility/caveats。
 * SDA 联邦监控见独立 hana_sda_monitor；remote source 公共元数据见 hana_remote_source_monitor。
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
      intent:
        'SDI 监控（仅 SDI 域：实时订阅/健康/统计延迟、SDI 源运行时、Data Provisioning 查询统计/源级统计/适配器/副本）',
      whenToUse: [
        '查看 SDI 实时订阅清单、状态（STATE）与运行态标记',
        '排查订阅组件（DPSERVER/ADAPTER/RECEIVER/APPLIER）状态或最近异常',
        '查看订阅消息统计与实时复制延迟 ticket/历史',
        '查看 SDI 源（agent）的远端连接/语句、查询统计、源级统计、DP Agent 适配器与远端表副本',
      ],
      notFor: [
        'SDA 数据联邦监控（SDA 虚拟表/SDA 连接/远端语句/SDA 适配器）用 hana_sda_monitor',
        'remote source 公共清单/归类与虚拟表元数据用 hana_remote_source_monitor',
        '创建虚拟表用 hana_virtual_table_create',
      ],
      priority: 'admin',
      exampleArgs: { sections: ['subscriptions', 'health'], limit: 50 },
      returns: [
        'data.subscriptions（subscriptions 段）：订阅清单/运行态/状态计数/byState',
        'data.health（health 段）：components 组件状态与 message、componentsByStatus、exceptions 异常',
        'data.statistics（statistics 段）：订阅消息统计与 latency.status/history',
        'data.connections / data.statements / data.queryStats / data.sourceStats / data.adapters / data.replicas：SDI 域运行时与 Data Provisioning 段',
        'data.visibility / data.caveats / data.sectionErrors（权限、空集歧义与单段失败）',
      ],
      constraints: [
        '只读系统视图；仅涵盖归类为 SDI（LOCATION=agent）的 remote source 及 SDI 订阅；不包含 SDA（indexserver）与 SYSTEM 源',
        '监视视图按权限行级过滤（缺 CATALOG READ 空集可能只是看不见）',
        'exceptions 无订阅键列，未按 remoteSource/subscription 过滤，返回最近 limit 条',
        'M_REMOTE_SUBSCRIPTION_STATISTICS 与延迟视图在未运行实时订阅/未启用延迟监控时为空（空集不代表异常）',
        'adapters 仅列出 location=agent 的 SDI（DP Agent）适配器；query_stats/replicas 当前常为空',
        'remoteSource 指向非 SDI 源会报错（SDA 源请用 hana_sda_monitor）',
      ],
    },
    title: 'SDI 监控（订阅/复制/Data Provisioning）',
    description:
      'SDI 监控（只读系统视图；admin 组；**仅 SDI 域**）。sections 选择监控段（默认全部）：\n' +
      '• subscriptions：REMOTE_SUBSCRIPTIONS（定义）+ M_REMOTE_SUBSCRIPTIONS（运行态）合并清单（运行态无定义条目标 defined=false）\n' +
      '• health：M_REMOTE_SUBSCRIPTION_COMPONENTS 各组件状态与消息 + REMOTE_SUBSCRIPTION_EXCEPTIONS 最近异常\n' +
      '• statistics：M_REMOTE_SUBSCRIPTION_STATISTICS（消息/延迟）+ M_REMOTE_SOURCE_LATENCY_STATUS/HISTORY（实时复制延迟 ticket）\n' +
      '• connections：M_REMOTE_CONNECTIONS（仅 SDI 源：汇总 + 最近连接明细）\n' +
      '• statements：M_REMOTE_STATEMENTS（仅 SDI 源：汇总 + 最近远端语句；wallSeconds 兜底耗时）\n' +
      '• query_stats：M_REMOTE_QUERY_STATISTICS（Data Provisioning Remote Query Statistics；仅 SDI 源）\n' +
      '• source_stats：M_REMOTE_SOURCE_STATISTICS（dpagent 运营统计；仅 SDI 源，含 ADAPTER_ERROR 行）\n' +
      '• adapters：ADAPTERS/ADAPTER_LOCATIONS/ADAPTER_CAPABILITIES 中 location=agent 的 SDI 适配器（adapter 过滤可钻取能力明细）\n' +
      '• replicas：M_REMOTE_TABLE_REPLICAS（Remote Table Replication；仅 SDI 源）\n' +
      `过滤器：remoteSource（仅 SDI 源；指向 SDA/SYSTEM 源会报错）；schema；subscriptionName（大小写不敏感）；adapter（adapters 段）；hours（statistics 延迟历史 + statements/query_stats 回溯窗口，1..720）；limit（默认 50，最大 200）；includeSql（statements/query_stats 是否带完整 SQL）。\n` +
      '口径：只读；监视视图按权限行级过滤，缺 CATALOG READ 时空集可能只是看不见（visibility/caveats）；订阅统计/延迟为空可能只是未运行订阅或未启用延迟监控；exceptions 无订阅键列，按最近 limit 条返回。\n' +
      'SDA 联邦监控见 hana_sda_monitor；remote source 公共元数据见 hana_remote_source_monitor。',
    inputSchema: z.object({
      sections: z
        .array(z.string())
        .optional()
        .describe(`要查询的监控段（默认全部：${ALL_SDI_MONITOR_SECTIONS.join(', ')}）`),
      remoteSource: z
        .string()
        .trim()
        .max(256)
        .optional()
        .describe('限定 SDI remote source 名（大小写不敏感）；指向 SDA/SYSTEM 源会报错'),
      schema: z.string().trim().max(127).optional().describe('限定订阅/过滤 schema（如 MYSCHEMA）'),
      subscriptionName: z.string().trim().max(256).optional().describe('限定订阅名（大小写不敏感）'),
      adapter: z
        .string()
        .trim()
        .max(256)
        .optional()
        .describe('adapters 段只返回指定 SDI（agent）适配器，并附带其能力明细（大小写不敏感）'),
      hours: z
        .number()
        .int()
        .min(1)
        .max(720)
        .optional()
        .describe(
          'statistics 延迟历史（M_REMOTE_SOURCE_LATENCY_HISTORY）与 statements/query_stats 的时间回溯窗口（小时，1..720）；省略=不过滤',
        ),
      limit: z.number().int().min(1).max(200).default(50).describe('各段明细返回条数上限（默认 50，最大 200）'),
      includeSql: z
        .boolean()
        .default(false)
        .describe('statements / query_stats 是否返回完整 SQL；默认 false 只给 200 字符预览与 hash'),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }),
} satisfies Record<string, Capability<z.ZodType>>;
