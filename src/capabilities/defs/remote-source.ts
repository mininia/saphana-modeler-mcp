/**
 * Remote Source 公共层清单条目（kind: admin）：
 * - `hana_remote_source_create`：新建 remote source —— **空占位**（尚未实现）；
 * - `hana_remote_source_monitor`：remote source 公共元数据监控（REMOTE_SOURCES / VIRTUAL_TABLES /
 *   M_REMOTE_CONNECTIONS），按 SDA（indexserver）/ SDI（agent）/ SYSTEM（_SYS_*）归类。
 *
 * Remote Source 与 Virtual Table 元数据是 SDA 与 SDI 共用的 HANA 对象，独立于 SDA / SDI 监控工具。
 * admin 能力不经过仓库写包边界（HANA_WRITE_PACKAGES）与 HANA_READ_SCHEMA 读取白名单。
 */

import { z } from 'zod';
import { cap, type Capability } from '../types.js';
import { planRemoteSourceCreatePlaceholder, planRemoteSourceMonitor } from '../planners.js';
import { ALL_REMOTE_SOURCE_MONITOR_SECTIONS } from '../../services/remote-source-monitor.service.js';

export const remoteSourceCapabilities = {
  hana_remote_source_create: cap({
    id: 'hana_remote_source_create',
    category: 'modeling',
    kind: 'admin',
    effects: {
      plan: planRemoteSourceCreatePlaceholder,
      destructive: false,
      idempotent: false,
      mutates: 'persistent',
    },
    routing: {
      intent: '（占位，尚未实现）新建 remote source（CREATE REMOTE SOURCE）',
      whenToUse: ['仅用于能力清单占位声明；当前版本无法执行'],
      notFor: [
        '已有 remote source 时创建虚拟表映射，请用 hana_virtual_table_create',
        '查看 remote source 清单/归类用 hana_remote_source_monitor',
      ],
      priority: 'admin',
      requires: '尚未实现（占位能力）',
    },
    title: '新建远程源（占位，未实现）',
    description:
      '占位能力：新建 HANA remote source（CREATE REMOTE SOURCE）当前尚未实现，调用不会对 HANA 执行任何操作，只返回未实现错误。\n' +
      '后续实现用于配置远端数据源（需要 CREATE REMOTE SOURCE 系统权限与主机侧 ODBC 驱动）。\n' +
      '已有 remote source 时，基于远端表创建虚拟表用 hana_virtual_table_create；查看 remote source 清单/归类用 hana_remote_source_monitor。\n' +
      '归 admin 组（默认可见，但当前为占位）。',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }),

  hana_remote_source_monitor: cap({
    id: 'hana_remote_source_monitor',
    category: 'diagnostics',
    kind: 'admin',
    effects: { plan: planRemoteSourceMonitor, destructive: false, idempotent: true, mutates: 'none' },
    routing: {
      intent: 'remote source 公共层监控（remote source 清单与 SDA/SDI/SYSTEM 归类、虚拟表元数据、远端连接总览）',
      whenToUse: [
        '盘点全部 remote source，区分 SDA（indexserver）、SDI（agent）与 SYSTEM（_SYS_*）',
        '查看虚拟表对应的 remote source 与远端坐标（SYS.VIRTUAL_TABLES）',
        '查看远端连接总览（可按 remoteSource / sourceKind / schema 过滤）',
      ],
      notFor: [
        'SDA 专属运行时（SDA 虚拟表/连接/远端语句/SDA 适配器）用 hana_sda_monitor',
        'SDI 订阅/组件/统计/延迟/DP Agent 适配器与复制用 hana_sdi_monitor',
        '创建 remote source 仍是占位（hana_remote_source_create 未实现）；建虚拟表用 hana_virtual_table_create',
      ],
      priority: 'admin',
      exampleArgs: { sections: ['sources', 'virtual_tables'], limit: 50 },
      returns: [
        'data.sources：remote source 清单（sourceKind 计数与明细，CONNECTION_INFO 仅给安全摘要）',
        'data.virtualTables：虚拟表元数据（bySourceKind/bySchema/明细含远端坐标；mappedCount/unmappedCount）',
        'data.connections：M_REMOTE_CONNECTIONS 汇总与明细（带 sourceKind）',
        'data.visibility / data.caveats / data.sectionErrors（权限、空集歧义与单段失败）',
        'data.explanations.UNMAPPED：仅 explain=true 时返回的 UNMAPPED 原因说明（用户追问状态含义时用）',
      ],
      constraints: [
        '只读系统视图；监视视图按权限行级过滤（缺 CATALOG READ 空集可能只是看不见）',
        'sourceKind 依据 SYS.REMOTE_SOURCES 的 LOCATION/AGENT_NAME 与 _SYS_ 前缀判定：agent=SDI、indexserver=SDA、_SYS_*=SYSTEM',
        'virtual_tables 映射来自 SYS.VIRTUAL_TABLES；仅出现在 SYS.TABLES 的虚拟表记为 UNMAPPED（该视图可能漏行：部分源/适配器即使新语法创建也无映射）；无法归类的源记为 OTHER',
        '不返回 CONNECTION_INFO 原始 XML；M_REMOTE_CONNECTIONS 可能包含较早或未清理的连接记录',
      ],
    },
    title: 'Remote Source 公共监控',
    description:
      'Remote Source 公共层监控（只读系统视图；admin 组）。Remote Source / Virtual Table 元数据是 SDA 与 SDI 共用的 HANA 对象，本工具独立承载。sections 选择监控段（默认全部）：\n' +
      `• sources：SYS.REMOTE_SOURCES 清单（adapter/location/agent/连接配置摘要；按 SDA/SDI/SYSTEM 归类）\n` +
      '• virtual_tables：SYS.VIRTUAL_TABLES（虚拟表→remote source 映射、远端 database/owner/object、可写性与创建时间）+ SYS.TABLES 中无映射的虚拟表（sourceKind=UNMAPPED；该视图可能漏行，部分源/适配器无映射）\n' +
      '• connections：M_REMOTE_CONNECTIONS（连接状态汇总与最近连接明细，带 sourceKind 标注）\n' +
      `过滤器：remoteSource（大小写不敏感）；sourceKind=SDA/SDI/SYSTEM/OTHER；schema（仅 virtual_tables）；limit（默认 50，最大 200）；explain（默认 false；true 时附带 explanations.UNMAPPED 状态说明，仅在用户追问 UNMAPPED 原因时使用）。\n` +
      '归类口径：LOCATION=agent 或带 AGENT_NAME → SDI；名称以 _SYS_ 开头（如 _SYS_SR_SITE_*）→ SYSTEM；LOCATION=indexserver → SDA；其余 OTHER。\n' +
      'SDA 专属运行时见 hana_sda_monitor；SDI 订阅/复制/DP Agent 见 hana_sdi_monitor。监视视图按权限行级过滤，空集歧义见 visibility/caveats。',
    inputSchema: z.object({
      sections: z
        .array(z.string())
        .optional()
        .describe(`要查询的监控段（默认全部：${ALL_REMOTE_SOURCE_MONITOR_SECTIONS.join(', ')}）`),
      remoteSource: z
        .string()
        .trim()
        .max(256)
        .optional()
        .describe('限定 remote source 名（大小写不敏感）；省略=全部可见源'),
      schema: z.string().trim().max(127).optional().describe('仅 virtual_tables 段限定 schema；省略=全部可见 schema'),
      sourceKind: z
        .string()
        .trim()
        .max(16)
        .optional()
        .describe('按归类过滤：SDA / SDI / SYSTEM / OTHER（大小写不敏感）；省略=不按归类过滤'),
      limit: z.number().int().min(1).max(200).default(50).describe('各段明细返回条数上限（默认 50，最大 200）'),
      explain: z
        .boolean()
        .default(false)
        .describe('true=附带状态说明（data.explanations.UNMAPPED），仅用户追问 UNMAPPED 原因时使用；默认 false 不返回'),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }),
} satisfies Record<string, Capability<z.ZodType>>;
