/**
 * SDA 数据联邦清单条目（category: 'modeling'，kind: 'admin'）：
 * - `hana_remote_source_create`：新建 remote source —— **空占位**（尚未实现，调用返回未实现硬错误）；
 * - `hana_virtual_table_create`：基于已有 remote source 的远端表创建 HANA 虚拟表（SDA 语法 1）。
 *
 * 两者归 admin 权限组：不经过仓库写包边界（HANA_WRITE_PACKAGES）与 HANA_READ_SCHEMA 读取白名单，
 * 实际边界由 HANA 账号权限决定（见 CONFIG.md「直接执行 SQL / 边界」同款口径）。
 */

import { z } from 'zod';
import { cap, type Capability } from '../types.js';
import { planRemoteSourceCreatePlaceholder, planVirtualTableCreate } from '../planners.js';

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
} satisfies Record<string, Capability<z.ZodType>>;
