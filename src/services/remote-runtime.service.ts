/**
 * Remote Source 运行时公共收集器（只读系统视图）：按调用方传入的 remote source 名称集合
 * （SDA / SDI 各自归属）查询并整形监控数据，供 remote_source / SDA / SDI 三个监控入口复用。
 *
 * 约定：`sourceNames === undefined` 表示不按源过滤（remote_source 公共清单用）；
 * `sourceNames === []` 表示当前归类下没有源，直接返回空结果、不发起查询。
 */

import type { HanaPool } from '../core/hana-client.js';
import { HanaBusinessError } from '../core/errors.js';
import { clampLimit, num } from '../core/num.js';
import { truncateWithNote } from '../core/text.js';
import { buildSourceNameClause } from './remote-source.service.js';

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const strOrNull = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v);
  return s === '' ? null : s;
};
const boolOf = (v: unknown): boolean => v === true || String(v).toUpperCase() === 'TRUE';
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const truncOrNull = (v: unknown, max: number): string | null => {
  const s = strOrNull(v);
  if (s === null) return null;
  return s.length > max ? truncateWithNote(s, max) : s;
};
const buildWhere = (clauses: string[]): string => (clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '');

function sourceScope(
  sourceNames: readonly string[] | undefined,
  column = 'REMOTE_SOURCE_NAME',
): { clauses: string[]; params: string[] } {
  if (sourceNames === undefined) return { clauses: [], params: [] };
  if (sourceNames.length === 0) return { clauses: ['1 = 0'], params: [] };
  const c = buildSourceNameClause(sourceNames, column);
  return { clauses: [c.sql], params: c.params };
}

const noSources = (sourceNames: readonly string[] | undefined): boolean =>
  sourceNames !== undefined && sourceNames.length === 0;

// ── 输出类型 ──────────────────────────────────────────────

export interface RemoteVirtualTableItem {
  schema: string;
  table: string;
  /** 来自 SYS.VIRTUAL_TABLES 的 remote source 映射；未映射（mapped=false）时为 null */
  remoteSource: string | null;
  remoteDatabase: string | null;
  remoteOwner: string | null;
  remoteObject: string | null;
  isSelectable: boolean | null;
  isInsertable: boolean | null;
  isUpdatable: boolean | null;
  isDeletable: boolean | null;
  isUpsertable: boolean | null;
  isRemoteSubscriptionSupported: boolean | null;
  owner: string | null;
  createTime: string | null;
  /** true=来自 SYS.VIRTUAL_TABLES 映射；false=仅在 SYS.TABLES 中出现（无 remote source 映射） */
  mapped: boolean;
}

export interface RemoteVirtualTablesResult {
  count: number;
  mappedCount: number;
  unmappedCount: number;
  bySchema: { schema: string; count: number }[];
  bySource: { remoteSource: string; count: number }[];
  items: RemoteVirtualTableItem[];
  truncated: boolean;
}

export interface RemoteConnectionSummary {
  remoteSource: string;
  adapterName: string;
  status: string;
  count: number;
  statementCountSum: number;
  lastStart: string | null;
}

export interface RemoteConnectionItem {
  connectionId: number | null;
  remoteSource: string;
  adapterName: string;
  remoteSourceUserName: string | null;
  startTime: string | null;
  status: string;
  details: string | null;
  statementCount: number | null;
}

export interface RemoteConnectionsResult {
  count: number;
  summary: RemoteConnectionSummary[];
  items: RemoteConnectionItem[];
  truncated: boolean;
}

export interface RemoteStatementSummary {
  remoteSource: string;
  status: string;
  count: number;
  maxWallSeconds: number | null;
  fetchedRows: number | null;
}

export interface RemoteStatementItem {
  remoteSource: string;
  status: string;
  startTime: string | null;
  endTime: string | null;
  wallSeconds: number | null;
  remoteDuration: number | null;
  remoteFetchDuration: number | null;
  fetchedRecordCount: number | null;
  fetchedSize: number | null;
  networkSentSize: number | null;
  networkReceivedSize: number | null;
  remoteServerProcessingTime: number | null;
  remoteServerCpuTime: number | null;
  remoteServerMemorySize: number | null;
  userName: string | null;
  details: string | null;
  statementHash: string | null;
  sqlPreview: string | null;
  sql?: string;
}

export interface RemoteStatementsResult {
  count: number;
  summary: RemoteStatementSummary[];
  items: RemoteStatementItem[];
  truncated: boolean;
  windowHours?: number;
}

export interface RemoteQueryStatItem {
  connectionId: number | null;
  transactionId: number | null;
  statementId: string | null;
  remoteSource: string | null;
  userName: string | null;
  accessedVirtualTableNames: string | null;
  status: string | null;
  details: string | null;
  startTime: string | null;
  endTime: string | null;
  statementExecuteDuration: number | null;
  resultsetFetchDuration: number | null;
  receivedRecordCount: number | null;
  receivedSize: number | null;
  deliveredRecordCount: number | null;
  deliveredSize: number | null;
  avgRequestIdleDuration: number | null;
  avgRequestServicingDuration: number | null;
  agentName: string | null;
  prefetchQueuePeakMemoryInUse: number | null;
  statementHash: string | null;
  statementPreview: string | null;
  statement?: string;
  remoteStatement?: string;
}

export interface RemoteQueryStatsResult {
  count: number;
  items: RemoteQueryStatItem[];
  truncated: boolean;
  windowHours?: number;
}

export interface RemoteSourceStatItem {
  remoteSource: string;
  subscriptionSchemaName: string | null;
  subscriptionName: string | null;
  collectTime: string | null;
  serviceName: string | null;
  component: string | null;
  subComponent: string | null;
  statisticId: string | null;
  statisticName: string | null;
  statisticValue: string | null;
}

export interface RemoteSourceStatsResult {
  count: number;
  items: RemoteSourceStatItem[];
  truncated: boolean;
}

export interface RemoteAdapterLocation {
  location: string;
  agentName: string | null;
}

export interface RemoteAdapterItem {
  adapterName: string;
  displayName: string | null;
  description: string | null;
  isSystemAdapter: boolean;
  isEssDefinitionSupported: boolean;
  locations: RemoteAdapterLocation[];
  capabilities: { total: number; sdaSupported: number; cdcSupported: number };
}

export interface RemoteAdapterCapability {
  adapterName: string;
  sourceVersion: string | null;
  capabilityName: string;
  description: string | null;
  scope: string | null;
  isSdaSupported: boolean;
  isCdcSupported: boolean;
}

export interface RemoteAdaptersResult {
  count: number;
  items: RemoteAdapterItem[];
  capabilityDetails?: RemoteAdapterCapability[];
  capabilityDetailsTruncated?: boolean;
}

export interface RemoteTableReplicaItem {
  host: string | null;
  port: number | null;
  remoteSource: string;
  schema: string;
  table: string;
  replicaType: string | null;
  sourceRemoteSource: string | null;
  sourceSchema: string | null;
  sourceTable: string | null;
  partId: number | null;
  replicationStatus: string | null;
  lastEnableTime: string | null;
  lastDisableTime: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastErrorTime: string | null;
  insertRecordCount: number | null;
  updateRecordCount: number | null;
  deleteRecordCount: number | null;
  insertRetryCount: number | null;
  updateRetryCount: number | null;
  deleteRetryCount: number | null;
  replicationEnablingProgress: number | null;
}

export interface RemoteTableReplicasResult {
  count: number;
  items: RemoteTableReplicaItem[];
  truncated: boolean;
}

// ── 虚拟表元数据 ─────────────────────────────────────────

export async function collectRemoteVirtualTables(
  pool: HanaPool,
  opts: { sourceNames?: readonly string[]; schema?: string; includeUnmapped?: boolean; limit: number },
): Promise<RemoteVirtualTablesResult> {
  const includeUnmapped = opts.includeUnmapped === true;
  const mappedPossible = opts.sourceNames === undefined || opts.sourceNames.length > 0;

  const mappedClauses: string[] = [];
  const mappedParams: string[] = [];
  if (opts.sourceNames !== undefined && opts.sourceNames.length > 0) {
    const scope = sourceScope(opts.sourceNames);
    mappedClauses.push(...scope.clauses);
    mappedParams.push(...scope.params);
  }
  if (opts.schema) {
    mappedClauses.push('SCHEMA_NAME = ?');
    mappedParams.push(opts.schema);
  }
  const mappedWhere = buildWhere(mappedClauses);

  // 只在 SYS.TABLES 出现、SYS.VIRTUAL_TABLES 无映射的虚拟表（实测 SPS08 上 odbc 等旧式 SDA 虚拟表会出现这种缺失）
  const unmappedClauses = [
    "t.TABLE_TYPE = 'VIRTUAL'",
    'NOT EXISTS (SELECT 1 FROM SYS.VIRTUAL_TABLES v WHERE v.SCHEMA_NAME = t.SCHEMA_NAME AND v.TABLE_NAME = t.TABLE_NAME)',
  ];
  const unmappedParams: string[] = [];
  if (opts.schema) {
    unmappedClauses.push('t.SCHEMA_NAME = ?');
    unmappedParams.push(opts.schema);
  }
  const unmappedWhere = `WHERE ${unmappedClauses.join(' AND ')}`;

  let mappedCount = 0;
  const bySchemaMap = new Map<string, number>();
  let bySource: { remoteSource: string; count: number }[] = [];
  let mappedItems: RemoteVirtualTableItem[] = [];
  if (mappedPossible) {
    const countRows = await pool.query<{ CNT: unknown }>(
      `SELECT COUNT(*) AS CNT FROM SYS.VIRTUAL_TABLES ${mappedWhere}`,
      mappedParams,
    );
    mappedCount = num(countRows[0]?.CNT);
    const bySchemaRows = await pool.query<{ SCHEMA_NAME: unknown; CNT: unknown }>(
      `SELECT SCHEMA_NAME, COUNT(*) AS CNT FROM SYS.VIRTUAL_TABLES ${mappedWhere}
       GROUP BY SCHEMA_NAME ORDER BY CNT DESC, SCHEMA_NAME`,
      mappedParams,
    );
    for (const r of bySchemaRows) {
      const schema = str(r.SCHEMA_NAME);
      bySchemaMap.set(schema, (bySchemaMap.get(schema) ?? 0) + num(r.CNT));
    }
    const bySourceRows = await pool.query<{ REMOTE_SOURCE_NAME: unknown; CNT: unknown }>(
      `SELECT REMOTE_SOURCE_NAME, COUNT(*) AS CNT FROM SYS.VIRTUAL_TABLES ${mappedWhere}
       GROUP BY REMOTE_SOURCE_NAME ORDER BY CNT DESC, REMOTE_SOURCE_NAME`,
      mappedParams,
    );
    bySource = bySourceRows.map((r) => ({ remoteSource: str(r.REMOTE_SOURCE_NAME), count: num(r.CNT) }));
    const rows = await pool.query<Record<string, unknown>>(
      `SELECT SCHEMA_NAME, TABLE_NAME, REMOTE_SOURCE_NAME, REMOTE_DB_NAME, REMOTE_OWNER_NAME,
              REMOTE_OBJECT_NAME, IS_SELECTABLE, IS_INSERTABLE, IS_UPDATABLE, IS_DELETABLE,
              IS_UPSERTABLE, IS_REMOTE_SUBSCRIPTION_SUPPORTED, OWNER_NAME, CREATE_TIME
       FROM SYS.VIRTUAL_TABLES ${mappedWhere}
       ORDER BY SCHEMA_NAME, TABLE_NAME LIMIT ?`,
      [...mappedParams, opts.limit],
    );
    mappedItems = rows.map((r) => ({
      schema: str(r.SCHEMA_NAME),
      table: str(r.TABLE_NAME),
      remoteSource: str(r.REMOTE_SOURCE_NAME),
      remoteDatabase: strOrNull(r.REMOTE_DB_NAME),
      remoteOwner: strOrNull(r.REMOTE_OWNER_NAME),
      remoteObject: strOrNull(r.REMOTE_OBJECT_NAME),
      isSelectable: boolOf(r.IS_SELECTABLE),
      isInsertable: boolOf(r.IS_INSERTABLE),
      isUpdatable: boolOf(r.IS_UPDATABLE),
      isDeletable: boolOf(r.IS_DELETABLE),
      isUpsertable: boolOf(r.IS_UPSERTABLE),
      isRemoteSubscriptionSupported: boolOf(r.IS_REMOTE_SUBSCRIPTION_SUPPORTED),
      owner: strOrNull(r.OWNER_NAME),
      createTime: strOrNull(r.CREATE_TIME),
      mapped: true,
    }));
  }

  let unmappedCount = 0;
  let unmappedItems: RemoteVirtualTableItem[] = [];
  if (includeUnmapped) {
    const countRows = await pool.query<{ CNT: unknown }>(
      `SELECT COUNT(*) AS CNT FROM SYS.TABLES t ${unmappedWhere}`,
      unmappedParams,
    );
    unmappedCount = num(countRows[0]?.CNT);
    const bySchemaRows = await pool.query<{ SCHEMA_NAME: unknown; CNT: unknown }>(
      `SELECT t.SCHEMA_NAME AS SCHEMA_NAME, COUNT(*) AS CNT FROM SYS.TABLES t ${unmappedWhere}
       GROUP BY t.SCHEMA_NAME`,
      unmappedParams,
    );
    for (const r of bySchemaRows) {
      const schema = str(r.SCHEMA_NAME);
      bySchemaMap.set(schema, (bySchemaMap.get(schema) ?? 0) + num(r.CNT));
    }
    if (unmappedCount > 0) {
      const rows = await pool.query<Record<string, unknown>>(
        `SELECT t.SCHEMA_NAME AS SCHEMA_NAME, t.TABLE_NAME AS TABLE_NAME, t.CREATE_TIME AS CREATE_TIME
         FROM SYS.TABLES t ${unmappedWhere}
         ORDER BY t.SCHEMA_NAME, t.TABLE_NAME LIMIT ?`,
        [...unmappedParams, opts.limit],
      );
      unmappedItems = rows.map((r) => ({
        schema: str(r.SCHEMA_NAME),
        table: str(r.TABLE_NAME),
        remoteSource: null,
        remoteDatabase: null,
        remoteOwner: null,
        remoteObject: null,
        isSelectable: null,
        isInsertable: null,
        isUpdatable: null,
        isDeletable: null,
        isUpsertable: null,
        isRemoteSubscriptionSupported: null,
        owner: null,
        createTime: strOrNull(r.CREATE_TIME),
        mapped: false,
      }));
    }
  }

  const count = mappedCount + unmappedCount;
  const bySchema = [...bySchemaMap.entries()]
    .map(([schema, cnt]) => ({ schema, count: cnt }))
    .sort((a, b) => b.count - a.count || a.schema.localeCompare(b.schema));
  const items = [...mappedItems, ...unmappedItems]
    .sort((a, b) => a.schema.localeCompare(b.schema) || a.table.localeCompare(b.table))
    .slice(0, opts.limit);
  return {
    count,
    mappedCount,
    unmappedCount,
    bySchema,
    bySource,
    items,
    truncated: count > items.length,
  };
}

// ── 远端连接 ──────────────────────────────────────────────

export async function collectRemoteConnections(
  pool: HanaPool,
  opts: { sourceNames?: readonly string[]; limit: number },
): Promise<RemoteConnectionsResult> {
  if (noSources(opts.sourceNames)) {
    return { count: 0, summary: [], items: [], truncated: false };
  }
  const scope = sourceScope(opts.sourceNames);
  const whereSql = buildWhere(scope.clauses);
  const summaryRows = await pool.query<Record<string, unknown>>(
    `SELECT REMOTE_SOURCE_NAME, ADAPTER_NAME, CONNECTION_STATUS, COUNT(*) AS CNT,
            SUM(STATEMENT_COUNT) AS STATEMENT_COUNT_SUM, MAX(START_TIME) AS LAST_START
     FROM SYS.M_REMOTE_CONNECTIONS ${whereSql}
     GROUP BY REMOTE_SOURCE_NAME, ADAPTER_NAME, CONNECTION_STATUS
     ORDER BY REMOTE_SOURCE_NAME, ADAPTER_NAME, CONNECTION_STATUS`,
    scope.params,
  );
  const summary: RemoteConnectionSummary[] = summaryRows.map((r) => ({
    remoteSource: str(r.REMOTE_SOURCE_NAME),
    adapterName: str(r.ADAPTER_NAME),
    status: str(r.CONNECTION_STATUS),
    count: num(r.CNT),
    statementCountSum: num(r.STATEMENT_COUNT_SUM),
    lastStart: strOrNull(r.LAST_START),
  }));
  const count = summary.reduce((sum, s) => sum + s.count, 0);
  const rows = await pool.query<Record<string, unknown>>(
    `SELECT CONNECTION_ID, REMOTE_SOURCE_NAME, ADAPTER_NAME, REMOTE_SOURCE_USER_NAME,
            START_TIME, CONNECTION_STATUS, DETAILS, STATEMENT_COUNT
     FROM SYS.M_REMOTE_CONNECTIONS ${whereSql}
     ORDER BY START_TIME DESC LIMIT ?`,
    [...scope.params, opts.limit],
  );
  const items: RemoteConnectionItem[] = rows.map((r) => ({
    connectionId: numOrNull(r.CONNECTION_ID),
    remoteSource: str(r.REMOTE_SOURCE_NAME),
    adapterName: str(r.ADAPTER_NAME),
    remoteSourceUserName: strOrNull(r.REMOTE_SOURCE_USER_NAME),
    startTime: strOrNull(r.START_TIME),
    status: str(r.CONNECTION_STATUS),
    details: truncOrNull(r.DETAILS, 200),
    statementCount: numOrNull(r.STATEMENT_COUNT),
  }));
  return { count, summary, items, truncated: count > items.length };
}

// ── 远端语句 ──────────────────────────────────────────────

export async function collectRemoteStatements(
  pool: HanaPool,
  opts: { sourceNames?: readonly string[]; hours?: number; limit: number; includeSql: boolean },
): Promise<RemoteStatementsResult> {
  if (noSources(opts.sourceNames)) {
    return {
      count: 0,
      summary: [],
      items: [],
      truncated: false,
      ...(opts.hours !== undefined ? { windowHours: opts.hours } : {}),
    };
  }
  const scope = sourceScope(opts.sourceNames);
  const clauses = [...scope.clauses];
  const params: Array<string | number> = [...scope.params];
  if (opts.hours !== undefined) {
    clauses.push('START_TIME >= ADD_SECONDS(CURRENT_TIMESTAMP, -?)');
    params.push(opts.hours * 3600);
  }
  const whereSql = buildWhere(clauses);
  const summaryRows = await pool.query<Record<string, unknown>>(
    `SELECT REMOTE_SOURCE_NAME, REMOTE_STATEMENT_STATUS, COUNT(*) AS CNT,
            MAX(CASE WHEN END_TIME IS NOT NULL THEN SECONDS_BETWEEN(START_TIME, END_TIME) ELSE NULL END) AS MAX_WALL_SECONDS,
            SUM(FETCHED_RECORD_COUNT) AS FETCHED_ROWS
     FROM SYS.M_REMOTE_STATEMENTS ${whereSql}
     GROUP BY REMOTE_SOURCE_NAME, REMOTE_STATEMENT_STATUS
     ORDER BY REMOTE_SOURCE_NAME, REMOTE_STATEMENT_STATUS`,
    params,
  );
  const summary: RemoteStatementSummary[] = summaryRows.map((r) => ({
    remoteSource: str(r.REMOTE_SOURCE_NAME),
    status: str(r.REMOTE_STATEMENT_STATUS),
    count: num(r.CNT),
    maxWallSeconds: numOrNull(r.MAX_WALL_SECONDS),
    fetchedRows: numOrNull(r.FETCHED_ROWS),
  }));
  const count = summary.reduce((sum, s) => sum + s.count, 0);
  const sqlCol = opts.includeSql ? ', REMOTE_STATEMENT_STRING AS SQL_TEXT' : '';
  const rows = await pool.query<Record<string, unknown>>(
    `SELECT REMOTE_SOURCE_NAME, REMOTE_STATEMENT_STATUS, START_TIME, END_TIME,
            CASE WHEN END_TIME IS NOT NULL THEN SECONDS_BETWEEN(START_TIME, END_TIME) ELSE NULL END AS WALL_SECONDS,
            REMOTE_DURATION, REMOTE_FETCH_DURATION, FETCHED_RECORD_COUNT, FETCHED_SIZE,
            NETWORK_SENT_SIZE, NETWORK_RECEIVED_SIZE,
            REMOTE_SERVER_PROCESSING_TIME, REMOTE_SERVER_CPU_TIME, REMOTE_SERVER_MEMORY_SIZE,
            USER_NAME, REMOTE_STATEMENT_DETAILS, STATEMENT_HASH,
            SUBSTR(REMOTE_STATEMENT_STRING, 1, 200) AS SQL_PREVIEW${sqlCol}
     FROM SYS.M_REMOTE_STATEMENTS ${whereSql}
     ORDER BY START_TIME DESC LIMIT ?`,
    [...params, opts.limit],
  );
  const items: RemoteStatementItem[] = rows.map((r) => ({
    remoteSource: str(r.REMOTE_SOURCE_NAME),
    status: str(r.REMOTE_STATEMENT_STATUS),
    startTime: strOrNull(r.START_TIME),
    endTime: strOrNull(r.END_TIME),
    wallSeconds: numOrNull(r.WALL_SECONDS),
    remoteDuration: numOrNull(r.REMOTE_DURATION),
    remoteFetchDuration: numOrNull(r.REMOTE_FETCH_DURATION),
    fetchedRecordCount: numOrNull(r.FETCHED_RECORD_COUNT),
    fetchedSize: numOrNull(r.FETCHED_SIZE),
    networkSentSize: numOrNull(r.NETWORK_SENT_SIZE),
    networkReceivedSize: numOrNull(r.NETWORK_RECEIVED_SIZE),
    remoteServerProcessingTime: numOrNull(r.REMOTE_SERVER_PROCESSING_TIME),
    remoteServerCpuTime: numOrNull(r.REMOTE_SERVER_CPU_TIME),
    remoteServerMemorySize: numOrNull(r.REMOTE_SERVER_MEMORY_SIZE),
    userName: strOrNull(r.USER_NAME),
    details: truncOrNull(r.REMOTE_STATEMENT_DETAILS, 500),
    statementHash: strOrNull(r.STATEMENT_HASH),
    sqlPreview: strOrNull(r.SQL_PREVIEW),
    ...(opts.includeSql ? { sql: strOrNull(r.SQL_TEXT) ?? undefined } : {}),
  }));
  return {
    count,
    summary,
    items,
    truncated: count > items.length,
    ...(opts.hours !== undefined ? { windowHours: opts.hours } : {}),
  };
}

// ── 源级统计（Data Provisioning 运营统计）────────────────────

export async function collectRemoteSourceStats(
  pool: HanaPool,
  opts: { sourceNames?: readonly string[]; limit: number },
): Promise<RemoteSourceStatsResult> {
  if (noSources(opts.sourceNames)) return { count: 0, items: [], truncated: false };
  const scope = sourceScope(opts.sourceNames);
  const whereSql = buildWhere(scope.clauses);
  const countRows = await pool.query<{ CNT: unknown }>(
    `SELECT COUNT(*) AS CNT FROM SYS.M_REMOTE_SOURCE_STATISTICS ${whereSql}`,
    scope.params,
  );
  const count = num(countRows[0]?.CNT);
  const rows = await pool.query<Record<string, unknown>>(
    `SELECT REMOTE_SOURCE_NAME, SUBSCRIPTION_SCHEMA_NAME, SUBSCRIPTION_NAME, COLLECT_TIME,
            SERVICE_NAME, COMPONENT, SUB_COMPONENT, STATISTIC_NAME, STATISTIC_VALUE, STATISTIC_ID
     FROM SYS.M_REMOTE_SOURCE_STATISTICS ${whereSql}
     ORDER BY REMOTE_SOURCE_NAME, STATISTIC_ID, SUB_COMPONENT
     LIMIT ?`,
    [...scope.params, opts.limit],
  );
  const items: RemoteSourceStatItem[] = rows.map((r) => ({
    remoteSource: str(r.REMOTE_SOURCE_NAME),
    subscriptionSchemaName: strOrNull(r.SUBSCRIPTION_SCHEMA_NAME),
    subscriptionName: strOrNull(r.SUBSCRIPTION_NAME),
    collectTime: strOrNull(r.COLLECT_TIME),
    serviceName: strOrNull(r.SERVICE_NAME),
    component: strOrNull(r.COMPONENT),
    subComponent: strOrNull(r.SUB_COMPONENT),
    statisticId: strOrNull(r.STATISTIC_ID),
    statisticName: strOrNull(r.STATISTIC_NAME),
    statisticValue: truncOrNull(r.STATISTIC_VALUE, 500),
  }));
  return { count, items, truncated: count > items.length };
}

// ── Query 统计（Data Provisioning Remote Query Statistics）──

export async function collectRemoteQueryStats(
  pool: HanaPool,
  opts: { sourceNames?: readonly string[]; hours?: number; limit: number; includeSql: boolean },
): Promise<RemoteQueryStatsResult> {
  if (noSources(opts.sourceNames)) {
    return { count: 0, items: [], truncated: false, ...(opts.hours !== undefined ? { windowHours: opts.hours } : {}) };
  }
  const scope = sourceScope(opts.sourceNames);
  const clauses = [...scope.clauses];
  const params: Array<string | number> = [...scope.params];
  if (opts.hours !== undefined) {
    clauses.push('START_TIME >= ADD_SECONDS(CURRENT_TIMESTAMP, -?)');
    params.push(opts.hours * 3600);
  }
  const whereSql = buildWhere(clauses);
  const countRows = await pool.query<{ CNT: unknown }>(
    `SELECT COUNT(*) AS CNT FROM SYS.M_REMOTE_QUERY_STATISTICS ${whereSql}`,
    params,
  );
  const count = num(countRows[0]?.CNT);
  const sqlCols = opts.includeSql
    ? ', STATEMENT_STRING AS STATEMENT_TEXT, REMOTE_STATEMENT_STRING AS REMOTE_STATEMENT_TEXT'
    : '';
  const rows = await pool.query<Record<string, unknown>>(
    `SELECT CONNECTION_ID, TRANSACTION_ID, STATEMENT_ID, REMOTE_SOURCE_NAME, USER_NAME,
            ACCESSED_VIRTUAL_TABLE_NAMES, REMOTE_STATEMENT_STATUS, REMOTE_STATEMENT_DETAILS,
            START_TIME, END_TIME, STATEMENT_EXECUTE_DURATION, RESULTSET_FETCH_DURATION,
            RECEIVED_RECORD_COUNT, RECEIVED_SIZE, DELIVERED_RECORD_COUNT, DELIVERED_SIZE,
            AVG_REQUEST_IDLE_DURATION, AVG_REQUEST_SERVICING_DURATION, AGENT_NAME,
            PREFETCH_QUEUE_PEAK_MEMORY_IN_USE, STATEMENT_HASH,
            SUBSTR(STATEMENT_STRING, 1, 200) AS STATEMENT_PREVIEW${sqlCols}
     FROM SYS.M_REMOTE_QUERY_STATISTICS ${whereSql}
     ORDER BY START_TIME DESC LIMIT ?`,
    [...params, opts.limit],
  );
  const items: RemoteQueryStatItem[] = rows.map((r) => ({
    connectionId: numOrNull(r.CONNECTION_ID),
    transactionId: numOrNull(r.TRANSACTION_ID),
    statementId: strOrNull(r.STATEMENT_ID),
    remoteSource: strOrNull(r.REMOTE_SOURCE_NAME),
    userName: strOrNull(r.USER_NAME),
    accessedVirtualTableNames: truncOrNull(r.ACCESSED_VIRTUAL_TABLE_NAMES, 300),
    status: strOrNull(r.REMOTE_STATEMENT_STATUS),
    details: truncOrNull(r.REMOTE_STATEMENT_DETAILS, 500),
    startTime: strOrNull(r.START_TIME),
    endTime: strOrNull(r.END_TIME),
    statementExecuteDuration: numOrNull(r.STATEMENT_EXECUTE_DURATION),
    resultsetFetchDuration: numOrNull(r.RESULTSET_FETCH_DURATION),
    receivedRecordCount: numOrNull(r.RECEIVED_RECORD_COUNT),
    receivedSize: numOrNull(r.RECEIVED_SIZE),
    deliveredRecordCount: numOrNull(r.DELIVERED_RECORD_COUNT),
    deliveredSize: numOrNull(r.DELIVERED_SIZE),
    avgRequestIdleDuration: numOrNull(r.AVG_REQUEST_IDLE_DURATION),
    avgRequestServicingDuration: numOrNull(r.AVG_REQUEST_SERVICING_DURATION),
    agentName: strOrNull(r.AGENT_NAME),
    prefetchQueuePeakMemoryInUse: numOrNull(r.PREFETCH_QUEUE_PEAK_MEMORY_IN_USE),
    statementHash: strOrNull(r.STATEMENT_HASH),
    statementPreview: strOrNull(r.STATEMENT_PREVIEW),
    ...(opts.includeSql
      ? {
          statement: strOrNull(r.STATEMENT_TEXT) ?? undefined,
          remoteStatement: strOrNull(r.REMOTE_STATEMENT_TEXT) ?? undefined,
        }
      : {}),
  }));
  return {
    count,
    items,
    truncated: count > items.length,
    ...(opts.hours !== undefined ? { windowHours: opts.hours } : {}),
  };
}

// ── 适配器（按 LOCATION 分 SDA=indexserver / SDI=agent）──────

function parseAdapterProperties(raw: unknown): { displayName: string | null; description: string | null } {
  if (typeof raw !== 'string' || raw.length === 0) return { displayName: null, description: null };
  const map: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) map[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
  }
  return { displayName: map['display_name'] ?? map['displayname'] ?? null, description: map['description'] ?? null };
}

export async function collectRemoteAdapters(
  pool: HanaPool,
  opts: { location: 'indexserver' | 'agent'; adapterFilter?: string; limit: number },
): Promise<RemoteAdaptersResult> {
  const adapterRows = await pool.query<Record<string, unknown>>(
    `SELECT ADAPTER_NAME, PROPERTIES, IS_SYSTEM_ADAPTER, IS_ESS_DEFINITION_SUPPORTED
     FROM SYS.ADAPTERS ORDER BY ADAPTER_NAME`,
  );
  const locRows = await pool.query<Record<string, unknown>>(
    `SELECT ADAPTER_NAME, LOCATION, AGENT_NAME
     FROM SYS.ADAPTER_LOCATIONS ORDER BY ADAPTER_NAME, LOCATION, AGENT_NAME`,
  );
  const capRows = await pool.query<Record<string, unknown>>(
    `SELECT ADAPTER_NAME, COUNT(*) AS TOTAL,
            SUM(CASE WHEN IS_SDA_SUPPORTED = 'TRUE' THEN 1 ELSE 0 END) AS SDA_CNT,
            SUM(CASE WHEN IS_CDC_SUPPORTED = 'TRUE' THEN 1 ELSE 0 END) AS CDC_CNT
     FROM SYS.ADAPTER_CAPABILITIES GROUP BY ADAPTER_NAME`,
  );
  const wantedLocation = opts.location.toLowerCase();
  const locByAdapter = new Map<string, RemoteAdapterLocation[]>();
  for (const r of locRows) {
    const key = str(r.ADAPTER_NAME).toUpperCase();
    const arr = locByAdapter.get(key) ?? [];
    arr.push({ location: str(r.LOCATION), agentName: strOrNull(r.AGENT_NAME) });
    locByAdapter.set(key, arr);
  }
  const capByAdapter = new Map<string, { total: number; sdaSupported: number; cdcSupported: number }>();
  for (const r of capRows) {
    capByAdapter.set(str(r.ADAPTER_NAME).toUpperCase(), {
      total: num(r.TOTAL),
      sdaSupported: num(r.SDA_CNT),
      cdcSupported: num(r.CDC_CNT),
    });
  }
  const wanted = opts.adapterFilter?.toUpperCase();
  const inLocation = (key: string): boolean =>
    (locByAdapter.get(key) ?? []).some((l) => l.location.toLowerCase() === wantedLocation);

  // 指定了不属于本监控域（location 不匹配）的适配器：明确报错而不是静默返回空
  if (wanted !== undefined) {
    const raw = adapterRows.find((r) => str(r.ADAPTER_NAME).toUpperCase() === wanted);
    if (raw && !inLocation(wanted)) {
      const known = (locByAdapter.get(wanted) ?? [])
        .map((l) => l.location)
        .filter((l) => l !== '')
        .join('/');
      throw new HanaBusinessError(
        `adapter ${str(raw.ADAPTER_NAME)} 的可用位置为 ${known || '未知'}，不属于 location=${opts.location} 的监控域`,
        'INVALID_OBJECT_NAME',
      );
    }
  }

  const items: RemoteAdapterItem[] = adapterRows
    .filter((r) => {
      const key = str(r.ADAPTER_NAME).toUpperCase();
      if (!inLocation(key)) return false;
      return wanted === undefined || key === wanted;
    })
    .map((r) => {
      const name = str(r.ADAPTER_NAME);
      const key = name.toUpperCase();
      const props = parseAdapterProperties(r.PROPERTIES);
      return {
        adapterName: name,
        displayName: props.displayName,
        description: props.description,
        isSystemAdapter: boolOf(r.IS_SYSTEM_ADAPTER),
        isEssDefinitionSupported: boolOf(r.IS_ESS_DEFINITION_SUPPORTED),
        locations: (locByAdapter.get(key) ?? []).filter((l) => l.location.toLowerCase() === wantedLocation),
        capabilities: capByAdapter.get(key) ?? { total: 0, sdaSupported: 0, cdcSupported: 0 },
      };
    });

  if (opts.adapterFilter === undefined) return { count: items.length, items };

  const capCountRows = await pool.query<{ CNT: unknown }>(
    `SELECT COUNT(*) AS CNT FROM SYS.ADAPTER_CAPABILITIES WHERE UPPER(ADAPTER_NAME) = UPPER(?)`,
    [opts.adapterFilter],
  );
  const capTotal = num(capCountRows[0]?.CNT);
  if (items.length === 0) {
    return { count: 0, items, capabilityDetails: [], capabilityDetailsTruncated: capTotal > 0 };
  }
  const detailRows = await pool.query<Record<string, unknown>>(
    `SELECT ADAPTER_NAME, SOURCE_VERSION, CAPABILITY_NAME, DESCRIPTION, SCOPE,
            IS_SDA_SUPPORTED, IS_CDC_SUPPORTED
     FROM SYS.ADAPTER_CAPABILITIES
     WHERE UPPER(ADAPTER_NAME) = UPPER(?)
     ORDER BY SOURCE_VERSION, CAPABILITY_NAME
     LIMIT ?`,
    [opts.adapterFilter, opts.limit],
  );
  const capabilityDetails: RemoteAdapterCapability[] = detailRows.map((r) => ({
    adapterName: str(r.ADAPTER_NAME),
    sourceVersion: strOrNull(r.SOURCE_VERSION),
    capabilityName: str(r.CAPABILITY_NAME),
    description: strOrNull(r.DESCRIPTION),
    scope: strOrNull(r.SCOPE),
    isSdaSupported: boolOf(r.IS_SDA_SUPPORTED),
    isCdcSupported: boolOf(r.IS_CDC_SUPPORTED),
  }));
  return {
    count: items.length,
    items,
    capabilityDetails,
    capabilityDetailsTruncated: capTotal > capabilityDetails.length,
  };
}

// ── 远端表副本 ────────────────────────────────────────────

export async function collectRemoteTableReplicas(
  pool: HanaPool,
  opts: { sourceNames?: readonly string[]; limit: number },
): Promise<RemoteTableReplicasResult> {
  if (noSources(opts.sourceNames)) return { count: 0, items: [], truncated: false };
  const scope = sourceScope(opts.sourceNames);
  const whereSql = buildWhere(scope.clauses);
  const countRows = await pool.query<{ CNT: unknown }>(
    `SELECT COUNT(*) AS CNT FROM SYS.M_REMOTE_TABLE_REPLICAS ${whereSql}`,
    scope.params,
  );
  const count = num(countRows[0]?.CNT);
  const rows = await pool.query<Record<string, unknown>>(
    `SELECT HOST, PORT, REMOTE_SOURCE_NAME, SCHEMA_NAME, TABLE_NAME, REPLICA_TYPE,
            SOURCE_REMOTE_SOURCE_NAME, SOURCE_SCHEMA_NAME, SOURCE_TABLE_NAME, PART_ID,
            REPLICATION_STATUS, LAST_ENABLE_TIME, LAST_DISABLE_TIME,
            LAST_ERROR_CODE, LAST_ERROR_MESSAGE, LAST_ERROR_TIME,
            INSERT_RECORD_COUNT, UPDATE_RECORD_COUNT, DELETE_RECORD_COUNT,
            INSERT_RETRY_COUNT, UPDATE_RETRY_COUNT, DELETE_RETRY_COUNT,
            REPLICATION_ENABLING_PROGRESS
     FROM SYS.M_REMOTE_TABLE_REPLICAS ${whereSql}
     ORDER BY SCHEMA_NAME, TABLE_NAME, PART_ID
     LIMIT ?`,
    [...scope.params, opts.limit],
  );
  const items: RemoteTableReplicaItem[] = rows.map((r) => ({
    host: strOrNull(r.HOST),
    port: numOrNull(r.PORT),
    remoteSource: str(r.REMOTE_SOURCE_NAME),
    schema: str(r.SCHEMA_NAME),
    table: str(r.TABLE_NAME),
    replicaType: strOrNull(r.REPLICA_TYPE),
    sourceRemoteSource: strOrNull(r.SOURCE_REMOTE_SOURCE_NAME),
    sourceSchema: strOrNull(r.SOURCE_SCHEMA_NAME),
    sourceTable: strOrNull(r.SOURCE_TABLE_NAME),
    partId: numOrNull(r.PART_ID),
    replicationStatus: strOrNull(r.REPLICATION_STATUS),
    lastEnableTime: strOrNull(r.LAST_ENABLE_TIME),
    lastDisableTime: strOrNull(r.LAST_DISABLE_TIME),
    lastErrorCode: strOrNull(r.LAST_ERROR_CODE),
    lastErrorMessage: truncOrNull(r.LAST_ERROR_MESSAGE, 500),
    lastErrorTime: strOrNull(r.LAST_ERROR_TIME),
    insertRecordCount: numOrNull(r.INSERT_RECORD_COUNT),
    updateRecordCount: numOrNull(r.UPDATE_RECORD_COUNT),
    deleteRecordCount: numOrNull(r.DELETE_RECORD_COUNT),
    insertRetryCount: numOrNull(r.INSERT_RETRY_COUNT),
    updateRetryCount: numOrNull(r.UPDATE_RETRY_COUNT),
    deleteRetryCount: numOrNull(r.DELETE_RETRY_COUNT),
    replicationEnablingProgress: numOrNull(r.REPLICATION_ENABLING_PROGRESS),
  }));
  return { count, items, truncated: count > items.length };
}

/** 通用 limit 归一（监控段统一 1..200，默认 50） */
export const MONITOR_DEFAULT_LIMIT = 50;
export const MONITOR_MAX_LIMIT = 200;
export const monitorLimitOf = (v: number | undefined): number =>
  Math.trunc(clampLimit(typeof v === 'number' ? v : undefined, MONITOR_DEFAULT_LIMIT, 1, MONITOR_MAX_LIMIT));
