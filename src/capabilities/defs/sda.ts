/**
 * SDA 数据联邦清单条目（kind: admin）：
 * - `hana_virtual_table_create`（modeling / admin）：基于已有 remote source 的远端表创建 HANA 虚拟表（SDA 语法 1）；
 * - `hana_sda_monitor`（diagnostics / admin）：**仅 SDA 域**监控（SDA 虚拟表 / SDA 远端连接 / 远端语句 / 内置 SDA 适配器）。
 *
 * remote source 公共元数据（清单/归类/虚拟表映射/连接总览）见 remote-source.ts；
 * SDI 实时订阅与 Data Provisioning 监控见独立 sdi.ts。SDA 与 SDI 不等同，两者按 remote source 归类隔离。
 * admin 能力不经过仓库写包边界（HANA_WRITE_PACKAGES）与 HANA_READ_SCHEMA 读取白名单。
 */

import { z } from 'zod';
import { cap, type Capability } from '../types.js';
import { planSdaMonitor, planVirtualTableCreate } from '../planners.js';
import { ALL_SDA_MONITOR_SECTIONS } from '../../services/sda-monitor.service.js';

export const sdaCapabilities = {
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
        '查看 remote source 清单/归类或虚拟表元数据（用 hana_remote_source_monitor）',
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
        '只创建虚拟表映射（不建 SDI 复制订阅；remote source 为 SDI 源时是否可用于联邦查询取决于适配器能力）',
        '创建成功后是否出现在 SYS.VIRTUAL_TABLES 取决于 HANA 映射元数据：实测部分 remote source/适配器（如某些 odbc 源）即使使用本语法也可能无映射，监控会将其列为 UNMAPPED',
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
      '当前只创建虚拟表（不建远端表、不建 SDI 复制订阅、不带 WITH REMOTE，也不支持修改/删除已有虚拟表）；回执返回实际使用的远端坐标与 SQL。',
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
      intent: 'SDA 数据联邦监控（仅 SDA 域：SDA 虚拟表 / 远端连接 / 远端语句 / 内置 SDA 适配器）',
      whenToUse: [
        '排查 SDA remote source 的连接状态、最近远端语句错误或耗时',
        '查看归类为 SDA 的虚拟表分布与远端坐标',
        '查看内置 SDA（indexserver）适配器与能力',
      ],
      notFor: [
        'SDI 订阅/组件/统计/延迟/DP Agent 适配器等用 hana_sdi_monitor',
        'remote source 公共清单与归类、SDI 源连接/虚拟表用 hana_remote_source_monitor',
        '创建/修改 remote source 或虚拟表用 hana_virtual_table_create（remote source 创建为占位）',
        '实例整体健康检查用 hana_system_health',
      ],
      priority: 'admin',
      exampleArgs: { sections: ['connections', 'statements'], limit: 20 },
      returns: [
        'data.virtualTables（SDA 虚拟表：bySchema/bySource/明细含远端坐标；无映射的计入 unmappedCount）',
        'data.connections（仅 SDA 源：summary + 最近连接明细）',
        'data.statements（仅 SDA 源：summary + 最近远端语句，wallSeconds 兜底耗时）',
        'data.adapters（仅 location=indexserver 的内置 SDA 适配器与能力）',
        'data.visibility / data.caveats / data.sectionErrors（权限、空集歧义与单段失败）',
        'data.explanations.UNMAPPED：仅 explain=true 时返回的 UNMAPPED 原因说明（用户追问状态含义时用）',
      ],
      constraints: [
        '只读系统视图；仅覆盖归类为 SDA（LOCATION=indexserver 且非 _SYS_* 系统源）的 remote source；不包含 SDI（agent）与 SYSTEM 源',
        '监视视图按权限行级过滤（缺 CATALOG READ 空集可能只是看不见）',
        'M_REMOTE_STATEMENTS 仅保留最近约 100 条；部分适配器 REMOTE_DURATION 恒为 0（已额外给 wallSeconds）',
        'adapters 仅列出 location=indexserver 的内置 SDA 适配器；agent 侧 SDI 适配器见 hana_sdi_monitor',
        'remoteSource 指向非 SDA 源会报错（SDI 源请用 hana_sdi_monitor）',
        'virtual_tables：指定 remoteSource 时仅返回有 SYS.VIRTUAL_TABLES 映射的虚拟表；无映射表无法归属，需用 schema 过滤或省略 remoteSource 查看',
      ],
    },
    title: 'SDA 监控（数据联邦）',
    description:
      'SDA 数据联邦监控（只读系统视图；admin 组；**仅 SDA 域**）。SDA 与 SDI 不等同：本工具只覆盖归类为 SDA（LOCATION=indexserver 且非 _SYS_* 系统源）的 remote source，SDI（agent）源与 SYSTEM 内部源不包含。sections 选择监控段（默认全部）：\n' +
      `• virtual_tables：虚拟表映射（SCHEMA/TABLE → remoteSource/远端坐标/可写性）：SDA 源映射的虚拟表 + 无映射虚拟表（UNMAPPED，SYS.VIRTUAL_TABLES 可能漏行，部分源/适配器即使新语法也无映射）；已映射到 SDI/SYSTEM 源的虚拟表不包含\n` +
      '• connections：M_REMOTE_CONNECTIONS（仅 SDA 源：按源/适配器/状态汇总 + 最近连接明细）\n' +
      '• statements：M_REMOTE_STATEMENTS（仅 SDA 源：汇总 + 最近远端语句；wallSeconds 兜底耗时）\n' +
      '• adapters：ADAPTERS/ADAPTER_LOCATIONS/ADAPTER_CAPABILITIES 中 location=indexserver 的内置 SDA 适配器（adapter 过滤可钻取能力明细）\n' +
      `过滤器：remoteSource（仅 SDA 源；指向 SDI/SYSTEM 源会报错）；schema（virtual_tables 段）；adapter（adapters 段）；hours（statements 段回溯窗口，省略=不过滤）；limit（默认 50，最大 200）；includeSql（statements 是否带完整 SQL，默认只给 200 字符预览）；explain（默认 false；true 时附带 explanations.UNMAPPED 状态说明，仅在用户追问 UNMAPPED 原因时使用）。\n` +
      '口径：监视视图按权限行级过滤，空集可能只是看不见（visibility/caveats）；M_REMOTE_STATEMENTS 仅保留最近约 100 条且部分适配器 REMOTE_DURATION 恒为 0。\n' +
      'remote source 公共清单/归类用 hana_remote_source_monitor；SDI 监控用 hana_sdi_monitor。',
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
        .describe('限定 SDA remote source 名（大小写不敏感）；省略=全部可见 SDA 源；指向 SDI/SYSTEM 源会报错'),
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
        .describe('adapters 段只返回指定 SDA 适配器，并附带其能力明细（大小写不敏感）'),
      hours: z
        .number()
        .int()
        .min(1)
        .max(720)
        .optional()
        .describe('statements 段的时间回溯窗口（小时，1..720）；省略=不按时间过滤'),
      limit: z.number().int().min(1).max(200).default(50).describe('各段明细返回条数上限（默认 50，最大 200）'),
      includeSql: z
        .boolean()
        .default(false)
        .describe('statements 段是否返回完整 SQL；默认 false 只给 200 字符预览与 statementHash'),
      explain: z
        .boolean()
        .default(false)
        .describe('true=附带状态说明（data.explanations.UNMAPPED），仅用户追问 UNMAPPED 原因时使用；默认 false 不返回'),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }),
} satisfies Record<string, Capability<z.ZodType>>;
