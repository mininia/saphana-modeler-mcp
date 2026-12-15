/**
 * SDA 服务层：`hana_virtual_table_create` 的执行实现。
 *
 * 流程：
 * 1. 规则层校验/归一化入参（与工具层共用同一实现）；
 * 2. 远端 schema（owner）未显式给出时，调 `SYS.GET_REMOTE_SOURCE_OBJECTS(?)` 按 remoteTable
 *    自动解析 owner（及可用的 database 名）；同名多 owner ⇒ 报错要求显式指定；
 * 3. 拼装并执行 `CREATE VIRTUAL TABLE <schema>.<vt> AT "<source>"."<db>"."<owner>"."<table>"`；
 * 4. 返回实际使用的坐标、SQL 与耗时。
 *
 * 权限口径：本能力归 admin 组，不经过仓库写包边界与 HANA_READ_SCHEMA 读取白名单——
 * 真正的边界是 HANA 账号权限（remote source 上的 CREATE VIRTUAL TABLE 对象权限 +
 * 目标 schema 的 CREATE/CREATE ANY；远端访问由 remote source 的技术用户权限决定）。
 */

import { execUpdateOn, type HanaPool } from '../core/hana-client.js';
import { HanaBusinessError, normalizeHanaError } from '../core/errors.js';
import { SQL_TIMEOUT_MS_DEFAULT } from '../core/limits.js';
import {
  buildCreateVirtualTableSql,
  normalizeRemoteDatabaseName,
  validateCreateVirtualTableInput,
  type CreateVirtualTableInput,
} from './sda.rules.js';

/** SYS.GET_REMOTE_SOURCE_OBJECTS 返回行（只取用到的列；驱动返回大写列名） */
interface RemoteSourceObjectRow {
  REMOTE_DATABASE_NAME?: string | null;
  REMOTE_OWNER_NAME?: string | null;
  REMOTE_OBJECT_NAME?: string | null;
}

/** 远端坐标来源（回执如实标注，调用方可据此判断是否发生了自动解析） */
export type RemoteCoordSource = 'input' | 'remote_source_objects' | 'default-null';

export interface CreateVirtualTableOptions {
  /** 语句超时 ms；缺省/非法值回落 SQL_TIMEOUT_MS_DEFAULT */
  timeoutMs?: number;
  /** true=只生成并返回 CREATE SQL，不执行任何 HANA 写入（零写入） */
  dryRun?: boolean;
}

export interface CreateVirtualTableResult {
  /** execute=已执行建表；dryRun=只生成 SQL 未执行 */
  mode: 'execute' | 'dryRun';
  /** true=已向 HANA 执行 CREATE VIRTUAL TABLE；dryRun 时恒为 false */
  executed: boolean;
  schema: string;
  virtualTableName: string;
  /** 可读的完整名 `<schema>.<virtualTableName>`（未加引号） */
  virtualTable: string;
  virtualTableNameDerived: boolean;
  remoteSource: string;
  /** 实际使用的 database 段：无 database 时为 "NULL"（SQL 中以 "NULL" 带引号出现） */
  remoteDatabase: string;
  remoteSchema: string;
  remoteTable: string;
  remoteSchemaSource: RemoteCoordSource;
  remoteDatabaseSource: RemoteCoordSource;
  /** 实际执行（或 dryRun 下生成的）DDL（标识符均已双引号转义） */
  sql: string;
  elapsedMs: number;
  notes: string[];
}

/** 解析远端对象时的候选坐标（owner + database 去重） */
interface RemoteCandidate {
  owner: string;
  database: string;
  objectName: string;
}

function positiveTimeoutMs(raw: number | undefined): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : SQL_TIMEOUT_MS_DEFAULT;
}

/**
 * 通过 remote source 对象清单（`CALL SYS.GET_REMOTE_SOURCE_OBJECTS(?)`）按表名解析远端坐标。
 * 调用方负责处理空/多命中；本函数只负责取数与归一化（失败时包装为带恢复提示的业务错误）。
 */
async function resolveRemoteCandidates(
  pool: HanaPool,
  remoteSource: string,
  remoteTable: string,
  timeoutMs: number,
): Promise<RemoteCandidate[]> {
  let rows: RemoteSourceObjectRow[];
  try {
    rows = await pool.query<RemoteSourceObjectRow>('CALL SYS.GET_REMOTE_SOURCE_OBJECTS(?)', [remoteSource], {
      timeoutMs,
    });
  } catch (e) {
    const err = normalizeHanaError(e);
    throw new HanaBusinessError(
      `读取 remote source "${remoteSource}" 的远端对象清单失败（CALL SYS.GET_REMOTE_SOURCE_OBJECTS）：${err.message}。` +
        '可直接显式提供 remoteSchema（以及必要的 remoteDatabase）后重试，跳过自动解析',
      err.code,
      err.sqlState,
      err.messages,
    );
  }

  const target = remoteTable.trim().toUpperCase();
  const seen = new Set<string>();
  const candidates: RemoteCandidate[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const objectName = typeof row.REMOTE_OBJECT_NAME === 'string' ? row.REMOTE_OBJECT_NAME.trim() : '';
    if (objectName.toUpperCase() !== target) continue;
    const owner = typeof row.REMOTE_OWNER_NAME === 'string' ? row.REMOTE_OWNER_NAME.trim() : '';
    if (owner.length === 0) continue;
    const database = normalizeRemoteDatabaseName(
      typeof row.REMOTE_DATABASE_NAME === 'string' ? row.REMOTE_DATABASE_NAME : undefined,
    );
    const key = `${database}\u0000${owner}\u0000${objectName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ owner, database, objectName });
  }
  return candidates;
}

/**
 * 基于已有 remote source 创建 HANA 虚拟表（语法 1：不建远端表、不带 WITH REMOTE）。
 *
 * 入参校验失败 / 远端对象解析不到或存在歧义 / HANA 执行失败一律抛 HanaBusinessError
 * （由工具层的 withErrorEnvelope 转成统一失败信封）。
 */
export async function createVirtualTable(
  pool: HanaPool,
  input: CreateVirtualTableInput,
  opts: CreateVirtualTableOptions = {},
): Promise<CreateVirtualTableResult> {
  const validated = validateCreateVirtualTableInput(input);
  if (!validated.ok) {
    throw new HanaBusinessError(
      validated.hint ? `${validated.message}。${validated.hint}` : validated.message,
      'INVALID_OBJECT_NAME',
    );
  }
  const v = validated.value;
  const timeoutMs = positiveTimeoutMs(opts.timeoutMs);
  const notes: string[] = [];

  let remoteSchema = v.remoteSchema;
  let remoteDatabase = v.remoteDatabase;
  let remoteTable = v.remoteTable;
  let virtualTableName = v.virtualTableName;
  let remoteSchemaSource: RemoteCoordSource = remoteSchema !== undefined ? 'input' : 'remote_source_objects';
  let remoteDatabaseSource: RemoteCoordSource = remoteDatabase !== undefined ? 'input' : 'default-null';

  const noteDerivedName = (): void => {
    notes.push(`virtualTableName 未提供，已按 <remoteSource>_<remoteTable> 派生为 ${virtualTableName}`);
  };

  if (remoteSchema === undefined) {
    const candidates = await resolveRemoteCandidates(pool, v.remoteSource, v.remoteTable, timeoutMs);
    if (candidates.length === 0) {
      throw new HanaBusinessError(
        `未能在 remote source "${v.remoteSource}" 的远端对象清单中找到表 "${v.remoteTable}"（CALL SYS.GET_REMOTE_SOURCE_OBJECTS）。` +
          '请确认 remoteSource/remoteTable 名称，或显式提供 remoteSchema（必要时同时提供 remoteDatabase）',
        'REMOTE_OBJECT_NOT_FOUND',
      );
    }
    if (candidates.length > 1) {
      const list = candidates.map((c) => `${c.database}/${c.owner}`).join('、');
      throw new HanaBusinessError(
        `远端表 "${v.remoteTable}" 在 remote source "${v.remoteSource}" 下命中多个 owner/database：${list}。` +
          '请显式提供 remoteSchema（必要时同时提供 remoteDatabase）以消除歧义',
        'REMOTE_OBJECT_AMBIGUOUS',
      );
    }
    const only = candidates[0];
    remoteSchema = only.owner;
    if (only.objectName !== remoteTable) {
      notes.push(`远端表名按 remote source 对象清单规范化为 ${only.objectName}`);
      remoteTable = only.objectName;
      if (v.virtualTableNameDerived) virtualTableName = `${v.remoteSource}_${remoteTable}`;
    }
    if (remoteDatabase === undefined) {
      remoteDatabase = only.database;
      remoteDatabaseSource = 'remote_source_objects';
    }
    notes.push(`remoteSchema 由 SYS.GET_REMOTE_SOURCE_OBJECTS 自动解析（remote source "${v.remoteSource}"）`);
  }
  if (v.virtualTableNameDerived) noteDerivedName();

  // 归一化兜底：显式传了 NULL/<NULL>/空白都落到 "NULL"；未传时默认 "NULL"
  const finalDatabase = normalizeRemoteDatabaseName(remoteDatabase);
  if (remoteDatabaseSource === 'default-null') {
    notes.push('remoteDatabase 未提供 → 使用 "NULL"（适用于无 database 名的远端源，如 Oracle）');
  }

  const sql = buildCreateVirtualTableSql({
    schema: v.schema,
    virtualTableName,
    remoteSource: v.remoteSource,
    remoteDatabase: finalDatabase,
    remoteSchema: remoteSchema as string,
    remoteTable,
  });

  const baseResult = {
    schema: v.schema,
    virtualTableName,
    virtualTable: `${v.schema}.${virtualTableName}`,
    virtualTableNameDerived: v.virtualTableNameDerived,
    remoteSource: v.remoteSource,
    remoteDatabase: finalDatabase,
    remoteSchema: remoteSchema as string,
    remoteTable,
    remoteSchemaSource,
    remoteDatabaseSource,
    sql,
    notes,
  };

  // dryRun=true：只生成 SQL，不执行任何写入（零写入）
  if (opts.dryRun === true) {
    notes.push('dryRun=true：只生成 CREATE VIRTUAL TABLE 的 SQL，未执行任何 HANA 写入');
    return { ...baseResult, mode: 'dryRun', executed: false, elapsedMs: 0 };
  }

  let elapsedMs: number;
  try {
    const res = await pool.withConnection((conn) => execUpdateOn(conn, sql, { timeoutMs }));
    elapsedMs = res.wallClockMs;
  } catch (e) {
    const err = normalizeHanaError(e);
    throw new HanaBusinessError(
      `创建虚拟表 ${v.schema}.${virtualTableName} 失败：${err.message}`,
      err.code,
      err.sqlState,
      err.messages,
    );
  }

  return { ...baseResult, mode: 'execute', executed: true, elapsedMs };
}
