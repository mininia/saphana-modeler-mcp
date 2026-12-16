/**
 * SDA 数据联邦清单条目：
 * - `hana_remote_source_create`（modeling / admin）：新建 remote source —— **空占位**（尚未实现）；
 * - `hana_virtual_table_create`（modeling / admin）：基于已有 remote source 的远端表创建 HANA 虚拟表（SDA 语法 1）；
 * - `hana_sda_monitor`（diagnostics / admin）：SDA 监控（只读系统视图；SDI 实时订阅监控见独立 sdi.ts 工具组）。
 *
 * admin 能力不经过仓库写包边界（HANA_WRITE_PACKAGES）与 HANA_READ_SCHEMA 读取白名单，
 * 实际边界由 HANA 账号权限决定（见 CONFIG.md「直接执行 SQL / 边界」同款口径）。
 */

import { z } from 'zod';
import { cap, type Capability } from '../types.js';
import { planRemoteSourceCreatePlaceholder, planSdaMonitor, planVirtualTableCreate } from '../planners.js';
import { ALL_SDA_MONITOR_SECTIONS } from '../../services/sda-monitor.service.js';

export const sdaCapabilities = {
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
      notFor: ['已有 remote source 时创建虚拟表映射，请用 hana_virtual_table_create'],
      priority: 'admin',
      requires: '尚未实现（占位能力）',
    },
    title: '新建远程源（占位，未实现）',
    description:
      '占位能力：新建 HANA remote source（CREATE REMOTE SOURCE）当前尚未实现，调用不会对 HANA 执行任何操作，只返回未实现错误。\n' +
      '后续实现用于配置远端数据源（需要 CREATE REMOTE SOURCE 系统权限与主机侧 ODBC 驱动）。\n' +
      '已有 remote source 时，基于远端表创建虚拟表用 hana_virtual_table_create。\n' +
      '归 admin 组（默认可见，但当前为占位）。',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }),

  hana_virtual_table_create: cap({
    id: 'hana_virtual_table_create',
    category: 'modeling',
    kind: 'admin',
    effects: { plan: planVirtualTableCreate, destructive: false, idempotent: false, mutates: 'persistent' },
    routing: {
      intent: '基于已有 remote source 的远端表，在指定 schema 创建 HANA 虚拟表',
      whenToUse: [
        '用户给出 remote source + 远端表名，要把远端表映射为 HANA 虚拟表',
        '需要按 <remoteSource>_<remoteTable> 自动生成虚拟表名，或自动解析远端 owner',
        '只需要建表 SQL、不立即执行（dryRun=true）',
      ],
      notFor: [
        '创建 remote source（占位能力 hana_remote_source_create，当前未实现）',
        '修改或删除已有虚拟表（当前只提供创建）',
        '仓库计算视图建模（用 hana_view_create）',
      ],
      priority: 'admin',
      requires: 'HANA 账号具备 remote source 的 CREATE VIRTUAL TABLE 对象权限 + 目标 schema 的 CREATE/CREATE ANY',
      exampleArgs: { schema: 'MYSCHEMA', remoteSource: 'MY_REMOTE_SOURCE', remoteTable: 'MY_TABLE' },
      returns: [
        'data.mode（execute/dryRun）/ data.executed（是否已执行 DDL）',
        'data.schema / data.virtualTableName / data.remoteSource / data.remoteDatabase / data.remoteSchema / data.remoteTable：实际使用坐标',
        'data.sql：CREATE VIRTUAL TABLE 语句（dryRun 时即只返回它、不执行）；data.elapsedMs：执行耗时（dryRun 为 0）',
        'data.remoteSchemaSource / data.remoteDatabaseSource：远端坐标来源（input / remote_source_objects / default-null）',
      ],
      constraints: [
        '省略 remoteSchema 时调用 SYS.GET_REMOTE_SOURCE_OBJECTS 按 remoteTable 自动解析远端 owner；同名多 owner 会报错要求显式提供',
        '省略 remoteDatabase（或传 NULL / <NULL>）生成 "NULL"（无 database 名的远端源，如 Oracle）',
        'virtualTableName 省略时按 <remoteSource>_<remoteTable> 派生（≤127 字符）',
        'dryRun=true 只生成 SQL（零写入，data.mode=dryRun、data.executed=false）；显式给全远端坐标时零 HANA 访问',
        '不经过仓库写包边界与 HANA_READ_SCHEMA：仅由 admin 组可见性与 HANA 账号权限约束',
      ],
    },
    title: '创建虚拟表（远端表映射）',
    description:
      '基于已有 remote source 的远端表创建 HANA 虚拟表（SDA 语法 1）：\n' +
      'CREATE VIRTUAL TABLE "<schema>"."<virtualTableName>" AT "<remoteSource>"."<remoteDatabase>"."<remoteSchema>"."<remoteTable>"\n' +
      '入参只需指定用户想映射的远端表（remoteSource + remoteTable）与目标 schema。\n' +
      'remoteSchema（远端 owner）省略时执行期调用 SYS.GET_REMOTE_SOURCE_OBJECTS 自动解析；同名命中多个 owner/database 会报错并要求显式提供。\n' +
      'remoteDatabase 省略或传 NULL/<NULL> 时生成 "NULL"（无 database 名的远端源，如 Oracle）；virtualTableName 省略时按 <remoteSource>_<remoteTable> 派生。\n' +
      '权限在 HANA 侧：remote source 上的 CREATE VIRTUAL TABLE 对象权限 + 目标 schema 的 CREATE/CREATE ANY（远端读取由 remote source 技术用户的权限决定）。本能力归 admin 组；不经过仓库写包边界与 HANA_READ_SCHEMA，访问范围由数据库账号权限约束。\n' +
      'dryRun=true：只生成并返回 CREATE VIRTUAL TABLE 的 SQL，不执行任何写入（零写入，data.mode=dryRun、data.executed=false）；显式提供 remoteSchema 与 remoteDatabase 时不访问 HANA，省略 remoteSchema 时仍会只读调用 SYS.GET_REMOTE_SOURCE_OBJECTS 解析坐标。\n' +
      '当前只创建虚拟表（不建远端表、不带 WITH REMOTE，也不支持修改/删除已有虚拟表）；回执返回实际使用的远端坐标与 SQL。',
    inputSchema: z.object({
      schema: z.string().trim().min(1).max(127).describe('目标 HANA schema（新建虚拟表所在 schema，如 MYSCHEMA）'),
      virtualTableName: z
        .string()
        .trim()
        .min(1)
        .max(127)
        .optional()
        .describe('目标虚拟表名；省略时按 <remoteSource>_<remoteTable> 派生（≤127 字符）'),
      remoteSource: z.string().trim().min(1).max(256).describe('已存在的 remote source 名（如 MY_REMOTE_SOURCE）'),
      remoteSchema: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .optional()
        .describe('远端 schema/owner（如 MY_OWNER）；省略时通过 SYS.GET_REMOTE_SOURCE_OBJECTS 按 remoteTable 自动解析'),
      remoteDatabase: z
        .string()
        .trim()
        .max(256)
        .optional()
        .describe('远端 database 名；省略或传 "NULL"/"<NULL>" 表示无 database（生成 "NULL" 段）'),
      remoteTable: z.string().trim().min(1).max(256).describe('远端表/视图名（如 MY_TABLE）'),
      dryRun: z
        .boolean()
        .default(false)
        .describe(
          'true=只生成并返回 CREATE VIRTUAL TABLE 的 SQL，不执行任何 HANA 写入（零写入，回执 mode=dryRun、executed=false）；默认 false 执行建表',
        ),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }),

  hana_sda_monitor: cap({
    id: 'hana_sda_monitor',
    category: 'diagnostics',
    kind: 'admin',
    effects: { plan: planSdaMonitor, destructive: false, idempotent: true, mutates: 'none' },
    routing: {
      intent: 'SDA 数据联邦监控（remote source/虚拟表/远端连接/远端语句/源级统计/适配器/查询统计/表副本）',
      whenToUse: [
        '排查 remote source 连接、最近远端语句错误或耗时',
        '盘点 remote source、虚拟表分布、adapter 与能力',
        '查看源级统计/适配器错误、查询统计与远端表副本',
      ],
      notFor: [
        'SDI 实时订阅/复制延迟监控用独立的 hana_sdi_* 工具组',
        '创建/修改 remote source 或虚拟表用 hana_virtual_table_create',
        '实例整体健康检查用 hana_system_health',
      ],
      priority: 'admin',
      exampleArgs: { sections: ['sources', 'statements'], limit: 20 },
      returns: [
        'data.visibility / data.caveats：CATALOG READ 可见性与空集歧义说明',
        'data.sources / data.virtualTables / data.connections / data.statements / data.sourceStats / data.adapters / data.queryStats / data.replicas（按 sections 返回）',
        'data.sectionErrors：单段查询失败时的分段错误（其他段仍返回）',
      ],
      constraints: [
        '只读系统视图；不声明写包/读 schema 资源；监视视图按权限行级过滤（缺 CATALOG READ 空集可能只是看不见）',
        'M_REMOTE_STATEMENTS 仅保留最近约 100 条；部分适配器 REMOTE_DURATION 恒为 0（已额外给 wallSeconds）',
        'virtual_tables 来自 SYS.TABLES，无法可靠判定每张表对应哪个 remote source',
        'query_stats / replicas 当前常为空；空集不等于故障',
      ],
    },
    title: 'SDA 监控',
    description:
      'SDA 数据联邦监控（只读系统视图；admin 组）。sections 选择监控段（默认全部）：\n' +
      `• sources：REMOTE_SOURCES（adapter/location/agent、连接摘要；indexserver=SDA、agent=SDI）\n` +
      '• virtual_tables：SYS.TABLES 中 TABLE_TYPE=VIRTUAL 的总数、schema 分布与明细\n' +
      '• connections：M_REMOTE_CONNECTIONS（按源/适配器/状态汇总 + 最近连接明细）\n' +
      '• statements：M_REMOTE_STATEMENTS（按源/状态汇总 + 最近远端语句；wallSeconds 兜底耗时）\n' +
      '• source_stats：M_REMOTE_SOURCE_STATISTICS（dpagent 源级统计/ADAPTER_ERROR）\n' +
      '• adapters：ADAPTERS + ADAPTER_LOCATIONS + ADAPTER_CAPABILITIES（按适配器汇总；adapter 可钻取能力明细）\n' +
      '• query_stats：M_REMOTE_QUERY_STATISTICS（查询级耗时/收发量/队列统计）\n' +
      '• replicas：M_REMOTE_TABLE_REPLICAS（Remote Table Replication）\n' +
      `过滤器：remoteSource（大小写不敏感）；schema（virtual_tables 段）；adapter（adapters 段）；hours（statements/query_stats 回溯窗口，省略=不过滤）；limit；includeSql（statements/query_stats 是否带完整 SQL，默认只给 200 字符预览）。\n` +
      '口径：监视视图按权限行级过滤，缺 CATALOG READ 时空集可能是被过滤而非无数据（visibility/caveats 说明）；M_REMOTE_STATEMENTS 仅保留最近约 100 条且部分适配器 REMOTE_DURATION 恒为 0；query_stats/replicas 当前常为空。\n' +
      'SDI 实时订阅/复制延迟监控见独立 SDI 工具组。',
    inputSchema: z.object({
      sections: z
        .array(z.string())
        .optional()
        .describe(`要查询的监控段（默认全部：${ALL_SDA_MONITOR_SECTIONS.join(', ')}）`),
      remoteSource: z
        .string()
        .trim()
        .max(256)
        .optional()
        .describe('限定 remote source 名（大小写不敏感）；省略=全部可见源'),
      schema: z
        .string()
        .trim()
        .max(127)
        .optional()
        .describe('virtual_tables 段限定 schema（如 MYSCHEMA）；省略=全部可见 schema'),
      adapter: z
        .string()
        .trim()
        .max(256)
        .optional()
        .describe('adapters 段只返回指定 adapter，并附带其能力明细（大小写不敏感）'),
      hours: z
        .number()
        .int()
        .min(1)
        .max(720)
        .optional()
        .describe('statements / query_stats 段的时间回溯窗口（小时，1..720）；省略=不按时间过滤'),
      limit: z.number().int().min(1).max(200).default(50).describe('各段明细返回条数上限（默认 50，最大 200）'),
      includeSql: z
        .boolean()
        .default(false)
        .describe('statements / query_stats 段是否返回完整 SQL；默认 false 只给 200 字符预览与 statementHash'),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }),
} satisfies Record<string, Capability<z.ZodType>>;
