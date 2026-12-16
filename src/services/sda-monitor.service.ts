/**
 * hana_sda_monitor 服务层：SDA 数据联邦监控（只读系统视图）。
 *
 * 覆盖段（sections）：
 * - sources：REMOTE_SOURCES（adapter/location/agent/连接摘要，区分 indexserver SDA 与 agent SDI）
 * - virtual_tables：SYS.TABLES 中 TABLE_TYPE='VIRTUAL' 的清单与按 schema 分布
 * - connections：M_REMOTE_CONNECTIONS（连接状态/语句计数/最近连接）
 * - statements：M_REMOTE_STATEMENTS（最近远端语句；按源/状态汇总 + 明细；wallSeconds 兜底耗时）
 * - source_stats：M_REMOTE_SOURCE_STATISTICS（dpagent 运营统计；含 ADAPTER_ERROR 行）
 * - adapters：ADAPTERS + ADAPTER_LOCATIONS + ADAPTER_CAPABILITIES（适配器与能力计数/明细）
 * - query_stats：M_REMOTE_QUERY_STATISTICS（查询级统计；部分环境不产出）
 * - replicas：M_REMOTE_TABLE_REPLICAS（Remote Table Replication；多为 HANA Cloud 场景）
 *
 * 口径：监视视图按调用者权限行级过滤（缺 CATALOG READ 时空集会伪装成"没有问题"），
 * 因此报告复用 visibility.service 的可见性判定并在 caveats 中如实提示；不返回
 * REMOTE_SOURCES.CONNECTION_INFO 原始 XML（只解析出 dsn/connectionMode/adapterVersion/dmlMode 摘要）。
 */

import type { HanaPool } from '../core/hana-client.js';
import { HanaBusinessError, normalizeHanaError } from '../core/errors.js';
import { clampLimit, num } from '../core/num.js';
import { isSafeRuntimeName, isSafeToolSchemaId } from '../core/sql.js';
import { truncateWithNote } from '../core/text.js';
import { probeVisibility, emptyIsAmbiguous, type Visibility } from './visibility.service.js';
import { addCaveat, reportCheckedAt, type DiagnosticReportBase } from './health.rules.js';

export type SdaMonitorSection =
  | 'sources'
  | 'virtual_tables'
  | 'connections'
  | 'statements'
  | 'source_stats'
  | 'adapters'
  | 'query_stats'
  | 'replicas';

export const ALL_SDA_MONITOR_SECTIONS: readonly SdaMonitorSection[] = [
  'sources',
  'virtual_tables',
  'connections',
  'statements',
  'source_stats',
  'adapters',
  'query_stats',
  'replicas',
];

const MAX_HOURS = 24 * 30;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export interface SdaMonitorArgs {
  sections?: string[];
  remoteSource?: string;
  schema?: string;
  adapter?: string;
  hours?: number;
  limit?: number;
  includeSql?: boolean;
}

export interface SdaMonitorRequest {
  sections: SdaMonitorSection[];
  remoteSource?: string;
  schema?: string;
  adapter?: string;
  hours?: number;
  limit: number;
  includeSql: boolean;
}

/** 校验/归一化入参（工具层先调用给中文硬错误；服务层再调用兜底） */
export function normalizeSdaMonitorArgs(
  args: SdaMonitorArgs,
): { ok: true; value: SdaMonitorRequest } | { ok: false; message: string } {
  const rawSections = args.sections ?? [];
  let sections: SdaMonitorSection[];
  if (rawSections.length === 0) {
    sections = [...ALL_SDA_MONITOR_SECTIONS];
  } else {
    const invalid = rawSections.filter((s) => !(ALL_SDA_MONITOR_SECTIONS as readonly string[]).includes(s));
    if (invalid.length > 0) {
      return {
        ok: false,
        message: `未知的监控段：${invalid.join(', ')}；合法值：${ALL_SDA_MONITOR_SECTIONS.join(', ')}`,
      };
    }
    sections = [...new Set(rawSections)] as SdaMonitorSection[];
  }
  const trimmed = (v: string | undefined): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const t = v.trim();
    return t === '' ? undefined : t;
  };
  const remoteSource = trimmed(args.remoteSource);
  if (remoteSource !== undefined && (!isSafeRuntimeName(remoteSource) || remoteSource.length > 256)) {
    return { ok: false, message: `非法的 remoteSource 过滤值：${args.remoteSource}` };
  }
  const schema = trimmed(args.schema);
  if (schema !== undefined && !isSafeToolSchemaId(schema)) {
    return { ok: false, message: `非法的 schema 过滤值：${args.schema}` };
  }
  const adapter = trimmed(args.adapter);
  if (adapter !== undefined && (!isSafeRuntimeName(adapter) || adapter.length > 256)) {
    return { ok: false, message: `非法的 adapter 过滤值：${args.adapter}` };
  }
  let hours: number | undefined;
  if (args.hours !== undefined) {
    if (typeof args.hours !== 'number' || !Number.isFinite(args.hours) || args.hours < 1 || args.hours > MAX_HOURS) {
      return { ok: false, message: `hours 必须是 1..${MAX_HOURS} 的整数（当前：${String(args.hours)}）` };
    }
    hours = Math.floor(args.hours);
  }
  const limit = Math.trunc(
    clampLimit(typeof args.limit === 'number' ? args.limit : undefined, DEFAULT_LIMIT, 1, MAX_LIMIT),
  );
  return {
    ok: true,
    value: {
      sections,
      ...(remoteSource !== undefined ? { remoteSource } : {}),
      ...(schema !== undefined ? { schema } : {}),
      ...(adapter !== undefined ? { adapter } : {}),
      ...(hours !== undefined ? { hours } : {}),
      limit,
      includeSql: args.includeSql === true,
    },
  };
}

// ── 输出类型 ──────────────────────────────────────────────

export interface SdaSourceItem {
  remoteSource: string;
  adapterName: string;
  location: string;
  agentName: string | null;
  sourceKind: string;
  isCdcSupported: boolean;
  isRefreshObjectsSupported: boolean;
  isLinkedListDatabaseSupported: boolean;
  agentGroupName: string | null;
  connection?: Record<string, string>;
}

export interface SdaConnectionSummary {
  remoteSource: string;
  adapterName: string;
  status: string;
  count: number;
  statementCountSum: number;
  lastStart: string | null;
}

export interface SdaConnectionItem {
  connectionId: number | null;
  remoteSource: string;
  adapterName: string;
  remoteSourceUserName: string | null;
  startTime: string | null;
  status: string;
  details: string | null;
  statementCount: number | null;
}

export interface SdaStatementSummary {
  remoteSource: string;
  status: string;
  count: number;
  maxWallSeconds: number | null;
  fetchedRows: number | null;
}

export interface SdaStatementItem {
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

export interface SdaSourceStatItem {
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

export interface SdaAdapterLocation {
  location: string;
  agentName: string | null;
}

export interface SdaAdapterItem {
  adapterName: string;
  displayName: string | null;
  description: string | null;
  isSystemAdapter: boolean;
  isEssDefinitionSupported: boolean;
  locations: SdaAdapterLocation[];
  capabilities: { total: number; sdaSupported: number; cdcSupported: number };
}

export interface SdaAdapterCapability {
  adapterName: string;
  sourceVersion: string | null;
  capabilityName: string;
  description: string | null;
  scope: string | null;
  isSdaSupported: boolean;
  isCdcSupported: boolean;
}

export interface SdaQueryStatItem {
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

export interface SdaReplicaItem {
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

export interface SdaMonitorReport extends DiagnosticReportBase {
  filters: {
    remoteSource?: string;
    schema?: string;
    adapter?: string;
    hours?: number;
    limit: number;
    includeSql: boolean;
  };
  sectionErrors?: Record<string, string>;
  sources?: { count: number; items: SdaSourceItem[] };
  virtualTables?: {
    count: number;
    bySchema: { schema: string; count: number }[];
    items: { schema: string; table: string }[];
    truncated: boolean;
  };
  connections?: {
    count: number;
    summary: SdaConnectionSummary[];
    items: SdaConnectionItem[];
    truncated: boolean;
  };
  statements?: {
    count: number;
    summary: SdaStatementSummary[];
    items: SdaStatementItem[];
    truncated: boolean;
    windowHours?: number;
  };
  sourceStats?: { count: number; items: SdaSourceStatItem[]; truncated: boolean };
  adapters?: {
    count: number;
    items: SdaAdapterItem[];
    capabilityDetails?: SdaAdapterCapability[];
    capabilityDetailsTruncated?: boolean;
  };
  queryStats?: { count: number; items: SdaQueryStatItem[]; truncated: boolean; windowHours?: number };
  replicas?: { count: number; items: SdaReplicaItem[]; truncated: boolean };
}

// ── 小工具 ─────────────────────────────────────────────────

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

/** 只解析 CONNECTION_INFO 中的安全摘要项（不返回原始 XML 与其他属性） */
export function summarizeConnectionInfo(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  const safe: Record<string, string> = {
    dsn: 'dsn',
    connectionmode: 'connectionMode',
    adapterversion: 'adapterVersion',
    dml_mode: 'dmlMode',
  };
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(/<PropertyEntry\s+name="([^"]+)"[^>]*>([^<]*)<\/PropertyEntry>/gi)) {
    const key = safe[m[1].toLowerCase()];
    if (key !== undefined) out[key] = m[2];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseAdapterProperties(raw: unknown): { displayName: string | null; description: string | null } {
  if (typeof raw !== 'string' || raw.length === 0) return { displayName: null, description: null };
  const map: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) map[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
  }
  return { displayName: map['display_name'] ?? map['displayname'] ?? null, description: map['description'] ?? null };
}

function buildWhere(clauses: string[]): string {
  return clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
}

// ── 各段收集 ───────────────────────────────────────────────

async function collectSources(pool: HanaPool, remoteSource?: string): Promise<SdaSourceItem[]> {
  const clauses: string[] = [];
  const params: string[] = [];
  if (remoteSource) {
    clauses.push('UPPER(REMOTE_SOURCE_NAME) = UPPER(?)');
    params.push(remoteSource);
  }
  const rows = await pool.query<Record<string, unknown>>(
    `SELECT REMOTE_SOURCE_NAME, ADAPTER_NAME, LOCATION, AGENT_NAME, IS_CDC_SUPPORTED,
            IS_REFRESH_OBJECTS_SUPPORTED, IS_LINKED_DATABASE_SUPPORTED, AGENT_GROUP_NAME, CONNECTION_INFO
     FROM SYS.REMOTE_SOURCES
     ${buildWhere(clauses)}
     ORDER BY REMOTE_SOURCE_NAME`,
    params,
  );
  return rows.map((r) => {
    const location = str(r.LOCATION) || 'unknown';
    const kind = location === 'indexserver' ? 'SDA' : location === 'agent' ? 'SDI' : location;
    const connection = summarizeConnectionInfo(r.CONNECTION_INFO);
    return {
      remoteSource: str(r.REMOTE_SOURCE_NAME),
      adapterName: str(r.ADAPTER_NAME),
      location,
      agentName: strOrNull(r.AGENT_NAME),
      sourceKind: kind,
      isCdcSupported: boolOf(r.IS_CDC_SUPPORTED),
      isRefreshObjectsSupported: boolOf(r.IS_REFRESH_OBJECTS_SUPPORTED),
      isLinkedListDatabaseSupported: boolOf(r.IS_LINKED_DATABASE_SUPPORTED),
      agentGroupName: strOrNull(r.AGENT_GROUP_NAME),
      ...(connection !== undefined ? { connection } : {}),
    };
  });
}

async function collectVirtualTables(
  pool: HanaPool,
  schema: string | undefined,
  limit: number,
): Promise<SdaMonitorReport['virtualTables']> {
  const clauses = ["TABLE_TYPE = 'VIRTUAL'"];
  const params: string[] = [];
  if (schema) {
    clauses.push('SCHEMA_NAME = ?');
    params.push(schema);
  }
  const whereSql = buildWhere(clauses);
  const countRows = await pool.query<{ CNT: unknown }>(`SELECT COUNT(*) AS CNT FROM SYS.TABLES ${whereSql}`, params);
  const count = num(countRows[0]?.CNT);
  const bySchemaRows = await pool.query<{ SCHEMA_NAME: unknown; CNT: unknown }>(
    `SELECT SCHEMA_NAME, COUNT(*) AS CNT FROM SYS.TABLES ${whereSql}
     GROUP BY SCHEMA_NAME ORDER BY CNT DESC, SCHEMA_NAME`,
    params,
  );
  const rows = await pool.query<{ SCHEMA_NAME: unknown; TABLE_NAME: unknown }>(
    `SELECT SCHEMA_NAME, TABLE_NAME FROM SYS.TABLES ${whereSql}
     ORDER BY SCHEMA_NAME, TABLE_NAME LIMIT ?`,
    [...params, limit],
  );
  return {
    count,
    bySchema: bySchemaRows.map((r) => ({ schema: str(r.SCHEMA_NAME), count: num(r.CNT) })),
    items: rows.map((r) => ({ schema: str(r.SCHEMA_NAME), table: str(r.TABLE_NAME) })),
    truncated: count > rows.length,
  };
}

async function collectConnections(
  pool: HanaPool,
  remoteSource: string | undefined,
  limit: number,
): Promise<NonNullable<SdaMonitorReport['connections']>> {
  const clauses: string[] = [];
  const params: string[] = [];
  if (remoteSource) {
    clauses.push('UPPER(REMOTE_SOURCE_NAME) = UPPER(?)');
    params.push(remoteSource);
  }
  const whereSql = buildWhere(clauses);
  const summaryRows = await pool.query<Record<string, unknown>>(
    `SELECT REMOTE_SOURCE_NAME, ADAPTER_NAME, CONNECTION_STATUS, COUNT(*) AS CNT,
            SUM(STATEMENT_COUNT) AS STATEMENT_COUNT_SUM, MAX(START_TIME) AS LAST_START
     FROM SYS.M_REMOTE_CONNECTIONS ${whereSql}
     GROUP BY REMOTE_SOURCE_NAME, ADAPTER_NAME, CONNECTION_STATUS
     ORDER BY REMOTE_SOURCE_NAME, ADAPTER_NAME, CONNECTION_STATUS`,
    params,
  );
  const summary: SdaConnectionSummary[] = summaryRows.map((r) => ({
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
    [...params, limit],
  );
  const items: SdaConnectionItem[] = rows.map((r) => ({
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

async function collectStatements(
  pool: HanaPool,
  req: SdaMonitorRequest,
): Promise<NonNullable<SdaMonitorReport['statements']>> {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (req.remoteSource) {
    clauses.push('UPPER(REMOTE_SOURCE_NAME) = UPPER(?)');
    params.push(req.remoteSource);
  }
  if (req.hours !== undefined) {
    clauses.push('START_TIME >= ADD_SECONDS(CURRENT_TIMESTAMP, -?)');
    params.push(req.hours * 3600);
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
  const summary: SdaStatementSummary[] = summaryRows.map((r) => ({
    remoteSource: str(r.REMOTE_SOURCE_NAME),
    status: str(r.REMOTE_STATEMENT_STATUS),
    count: num(r.CNT),
    maxWallSeconds: numOrNull(r.MAX_WALL_SECONDS),
    fetchedRows: numOrNull(r.FETCHED_ROWS),
  }));
  const count = summary.reduce((sum, s) => sum + s.count, 0);
  const sqlCol = req.includeSql ? ', REMOTE_STATEMENT_STRING AS SQL_TEXT' : '';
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
    [...params, req.limit],
  );
  const items: SdaStatementItem[] = rows.map((r) => ({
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
    ...(req.includeSql ? { sql: strOrNull(r.SQL_TEXT) ?? undefined } : {}),
  }));
  return {
    count,
    summary,
    items,
    truncated: count > items.length,
    ...(req.hours !== undefined ? { windowHours: req.hours } : {}),
  };
}

async function collectSourceStats(
  pool: HanaPool,
  remoteSource: string | undefined,
  limit: number,
): Promise<NonNullable<SdaMonitorReport['sourceStats']>> {
  const clauses: string[] = [];
  const params: string[] = [];
  if (remoteSource) {
    clauses.push('UPPER(REMOTE_SOURCE_NAME) = UPPER(?)');
    params.push(remoteSource);
  }
  const whereSql = buildWhere(clauses);
  const countRows = await pool.query<{ CNT: unknown }>(
    `SELECT COUNT(*) AS CNT FROM SYS.M_REMOTE_SOURCE_STATISTICS ${whereSql}`,
    params,
  );
  const count = num(countRows[0]?.CNT);
  const rows = await pool.query<Record<string, unknown>>(
    `SELECT REMOTE_SOURCE_NAME, SUBSCRIPTION_SCHEMA_NAME, SUBSCRIPTION_NAME, COLLECT_TIME,
            SERVICE_NAME, COMPONENT, SUB_COMPONENT, STATISTIC_NAME, STATISTIC_VALUE, STATISTIC_ID
     FROM SYS.M_REMOTE_SOURCE_STATISTICS ${whereSql}
     ORDER BY REMOTE_SOURCE_NAME, STATISTIC_ID, SUB_COMPONENT
     LIMIT ?`,
    [...params, limit],
  );
  const items: SdaSourceStatItem[] = rows.map((r) => ({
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

async function collectAdapters(
  pool: HanaPool,
  adapterFilter: string | undefined,
  limit: number,
): Promise<NonNullable<SdaMonitorReport['adapters']>> {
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
  const locByAdapter = new Map<string, SdaAdapterLocation[]>();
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
  const wanted = adapterFilter?.toUpperCase();
  const items: SdaAdapterItem[] = adapterRows
    .filter((r) => wanted === undefined || str(r.ADAPTER_NAME).toUpperCase() === wanted)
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
        locations: locByAdapter.get(key) ?? [],
        capabilities: capByAdapter.get(key) ?? { total: 0, sdaSupported: 0, cdcSupported: 0 },
      };
    });

  if (adapterFilter === undefined) return { count: items.length, items };

  const capCountRows = await pool.query<{ CNT: unknown }>(
    `SELECT COUNT(*) AS CNT FROM SYS.ADAPTER_CAPABILITIES WHERE UPPER(ADAPTER_NAME) = UPPER(?)`,
    [adapterFilter],
  );
  const capTotal = num(capCountRows[0]?.CNT);
  const detailRows = await pool.query<Record<string, unknown>>(
    `SELECT ADAPTER_NAME, SOURCE_VERSION, CAPABILITY_NAME, DESCRIPTION, SCOPE,
            IS_SDA_SUPPORTED, IS_CDC_SUPPORTED
     FROM SYS.ADAPTER_CAPABILITIES
     WHERE UPPER(ADAPTER_NAME) = UPPER(?)
     ORDER BY SOURCE_VERSION, CAPABILITY_NAME
     LIMIT ?`,
    [adapterFilter, limit],
  );
  const capabilityDetails: SdaAdapterCapability[] = detailRows.map((r) => ({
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

async function collectQueryStats(
  pool: HanaPool,
  req: SdaMonitorRequest,
): Promise<NonNullable<SdaMonitorReport['queryStats']>> {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (req.remoteSource) {
    clauses.push('UPPER(REMOTE_SOURCE_NAME) = UPPER(?)');
    params.push(req.remoteSource);
  }
  if (req.hours !== undefined) {
    clauses.push('START_TIME >= ADD_SECONDS(CURRENT_TIMESTAMP, -?)');
    params.push(req.hours * 3600);
  }
  const whereSql = buildWhere(clauses);
  const countRows = await pool.query<{ CNT: unknown }>(
    `SELECT COUNT(*) AS CNT FROM SYS.M_REMOTE_QUERY_STATISTICS ${whereSql}`,
    params,
  );
  const count = num(countRows[0]?.CNT);
  const sqlCols = req.includeSql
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
    [...params, req.limit],
  );
  const items: SdaQueryStatItem[] = rows.map((r) => ({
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
    ...(req.includeSql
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
    ...(req.hours !== undefined ? { windowHours: req.hours } : {}),
  };
}

async function collectReplicas(
  pool: HanaPool,
  remoteSource: string | undefined,
  limit: number,
): Promise<NonNullable<SdaMonitorReport['replicas']>> {
  const clauses: string[] = [];
  const params: string[] = [];
  if (remoteSource) {
    clauses.push('UPPER(REMOTE_SOURCE_NAME) = UPPER(?)');
    params.push(remoteSource);
  }
  const whereSql = buildWhere(clauses);
  const countRows = await pool.query<{ CNT: unknown }>(
    `SELECT COUNT(*) AS CNT FROM SYS.M_REMOTE_TABLE_REPLICAS ${whereSql}`,
    params,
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
    [...params, limit],
  );
  const items: SdaReplicaItem[] = rows.map((r) => ({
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

// ── 入口 ───────────────────────────────────────────────────

const SECTION_LABELS: Record<SdaMonitorSection, string> = {
  sources: 'remote source 概览',
  virtual_tables: '虚拟表清单',
  connections: '远端连接',
  statements: '最近远端语句',
  source_stats: '源级统计',
  adapters: '适配器',
  query_stats: '查询统计',
  replicas: '远端表副本',
};

/**
 * 执行 SDA 监控。单段查询失败不拖垮整份报告：失败段写入 sectionErrors 并追加 caveat。
 */
export async function runSdaMonitor(pool: HanaPool, args: SdaMonitorArgs = {}): Promise<SdaMonitorReport> {
  const normalized = normalizeSdaMonitorArgs(args);
  if (!normalized.ok) throw new HanaBusinessError(normalized.message, 'INVALID_OBJECT_NAME');
  const req = normalized.value;
  const visibility: Visibility = await probeVisibility(pool);
  const caveats: string[] = [];
  const sectionErrors: Record<string, string> = {};
  const report: SdaMonitorReport = {
    checkedAt: reportCheckedAt(),
    visibility,
    summary: '',
    caveats,
    filters: {
      ...(req.remoteSource !== undefined ? { remoteSource: req.remoteSource } : {}),
      ...(req.schema !== undefined ? { schema: req.schema } : {}),
      ...(req.adapter !== undefined ? { adapter: req.adapter } : {}),
      ...(req.hours !== undefined ? { hours: req.hours } : {}),
      limit: req.limit,
      includeSql: req.includeSql,
    },
  };

  const runSection = async <T>(
    section: SdaMonitorSection,
    fn: () => Promise<T>,
    assign: (value: T) => void,
  ): Promise<boolean> => {
    try {
      const value = await fn();
      assign(value);
      return true;
    } catch (e) {
      const err = normalizeHanaError(e);
      sectionErrors[section] = err.message;
      addCaveat(caveats, `${section}：查询失败（${err.message}）`);
      return false;
    }
  };

  if (req.sections.includes('sources')) {
    let rows: SdaSourceItem[] = [];
    const ok = await runSection(
      'sources',
      () => collectSources(pool, req.remoteSource),
      (v) => {
        rows = v as SdaSourceItem[];
      },
    );
    if (ok) {
      report.sources = { count: rows.length, items: rows };
      if (rows.length === 0) addEmptyCaveat(caveats, visibility, SECTION_LABELS.sources);
    }
  }

  if (req.sections.includes('virtual_tables')) {
    await runSection(
      'virtual_tables',
      () => collectVirtualTables(pool, req.schema, req.limit),
      (v) => {
        report.virtualTables = v as NonNullable<SdaMonitorReport['virtualTables']>;
      },
    );
    if (report.virtualTables) {
      addCaveat(
        caveats,
        'virtual_tables：SYS.TABLES 只提供本地虚拟表清单，无法可靠判定每张虚拟表对应哪个 remote source',
      );
    }
  }

  if (req.sections.includes('connections')) {
    await runSection(
      'connections',
      () => collectConnections(pool, req.remoteSource, req.limit),
      (v) => {
        report.connections = v as NonNullable<SdaMonitorReport['connections']>;
      },
    );
    if (report.connections) {
      addCaveat(
        caveats,
        'connections：M_REMOTE_CONNECTIONS 可能包含较早建立或未清理的连接记录，不能直接等同于当前活跃连接数',
      );
      if (report.connections.count === 0) addEmptyCaveat(caveats, visibility, SECTION_LABELS.connections);
    }
  }

  if (req.sections.includes('statements')) {
    await runSection(
      'statements',
      () => collectStatements(pool, req),
      (v) => {
        report.statements = v as NonNullable<SdaMonitorReport['statements']>;
      },
    );
    if (report.statements) {
      addCaveat(
        caveats,
        'statements：M_REMOTE_STATEMENTS 仅保留最近约 100 条记录；部分适配器的 REMOTE_DURATION/REMOTE_FETCH_DURATION 恒为 0，已额外提供 END_TIME-START_TIME 的 wallSeconds',
      );
      if (report.statements.count === 0) addEmptyCaveat(caveats, visibility, SECTION_LABELS.statements);
    }
  }

  if (req.sections.includes('source_stats')) {
    await runSection(
      'source_stats',
      () => collectSourceStats(pool, req.remoteSource, req.limit),
      (v) => {
        report.sourceStats = v as NonNullable<SdaMonitorReport['sourceStats']>;
      },
    );
    if (report.sourceStats) {
      addCaveat(caveats, 'source_stats：ADAPTER_ERROR 可能包含固定提示（如无活动远程订阅），不能仅凭该统计项判定故障');
      if (report.sourceStats.count === 0) addEmptyCaveat(caveats, visibility, SECTION_LABELS.source_stats);
    }
  }

  if (req.sections.includes('adapters')) {
    await runSection(
      'adapters',
      () => collectAdapters(pool, req.adapter, req.limit),
      (v) => {
        report.adapters = v as NonNullable<SdaMonitorReport['adapters']>;
      },
    );
    if (report.adapters) {
      if (report.adapters.count === 0) addEmptyCaveat(caveats, visibility, SECTION_LABELS.adapters);
      if (report.adapters.capabilityDetailsTruncated) {
        addCaveat(caveats, `adapters：capabilityDetails 已按 limit=${req.limit} 截断`);
      }
    }
  }

  if (req.sections.includes('query_stats')) {
    await runSection(
      'query_stats',
      () => collectQueryStats(pool, req),
      (v) => {
        report.queryStats = v as NonNullable<SdaMonitorReport['queryStats']>;
      },
    );
    if (report.queryStats) {
      if (report.queryStats.count === 0) {
        addEmptyCaveat(caveats, visibility, SECTION_LABELS.query_stats);
        addCaveat(
          caveats,
          'query_stats：M_REMOTE_QUERY_STATISTICS 当前无数据（该视图在部分适配器/环境不产出记录；0 行不代表没有远端查询）',
        );
      } else if (report.queryStats.truncated) {
        addCaveat(caveats, `query_stats：明细已按 limit=${req.limit} 截断（匹配总数 ${report.queryStats.count}）`);
      }
    }
  }

  if (req.sections.includes('replicas')) {
    await runSection(
      'replicas',
      () => collectReplicas(pool, req.remoteSource, req.limit),
      (v) => {
        report.replicas = v as NonNullable<SdaMonitorReport['replicas']>;
      },
    );
    if (report.replicas) {
      if (report.replicas.count === 0) {
        addEmptyCaveat(caveats, visibility, SECTION_LABELS.replicas);
        addCaveat(
          caveats,
          'replicas：M_REMOTE_TABLE_REPLICAS 当前无数据（Remote Table Replication 主要用于 HANA Cloud 场景；空集不代表故障）',
        );
      } else if (report.replicas.truncated) {
        addCaveat(caveats, `replicas：明细已按 limit=${req.limit} 截断（匹配总数 ${report.replicas.count}）`);
      }
    }
  }

  if (Object.keys(sectionErrors).length > 0) report.sectionErrors = sectionErrors;
  report.summary = buildSummary(report);
  return report;
}

function addEmptyCaveat(caveats: string[], visibility: Visibility, label: string): void {
  const msg = emptyIsAmbiguous(0, visibility.unfiltered);
  if (msg) addCaveat(caveats, `${label}：${msg}`);
}

function buildSummary(report: SdaMonitorReport): string {
  const parts: string[] = [];
  if (report.sources) parts.push(`${report.sources.count} 个 remote source`);
  if (report.virtualTables) parts.push(`${report.virtualTables.count} 张虚拟表`);
  if (report.connections) {
    const byStatus = new Map<string, number>();
    for (const s of report.connections.summary) byStatus.set(s.status, (byStatus.get(s.status) ?? 0) + s.count);
    const statusText = [...byStatus.entries()].map(([k, v]) => `${k || 'UNKNOWN'} ${v}`).join('/');
    parts.push(`${report.connections.count} 条远端连接记录${statusText ? `（${statusText}）` : ''}`);
  }
  if (report.statements) {
    const byStatus = new Map<string, number>();
    for (const s of report.statements.summary) byStatus.set(s.status, (byStatus.get(s.status) ?? 0) + s.count);
    const statusText = [...byStatus.entries()].map(([k, v]) => `${k || 'UNKNOWN'} ${v}`).join('/');
    parts.push(`${report.statements.count} 条远端语句${statusText ? `（${statusText}）` : ''}`);
  }
  if (report.sourceStats) parts.push(`${report.sourceStats.count} 条源级统计`);
  if (report.adapters) parts.push(`${report.adapters.count} 个 adapter`);
  if (report.queryStats) parts.push(`${report.queryStats.count} 条查询统计`);
  if (report.replicas) parts.push(`${report.replicas.count} 条远端表副本`);
  if (report.sectionErrors && Object.keys(report.sectionErrors).length > 0) {
    parts.push(`部分段失败（${Object.keys(report.sectionErrors).join(', ')}）`);
  }
  return parts.length > 0 ? `SDA 监控：${parts.join('；')}。` : 'SDA 监控：未返回任何段。';
}
