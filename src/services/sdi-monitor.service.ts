/**
 * hana_sdi_monitor 服务（单一工具；按 sections 选择）——**仅 SDI 域**。
 *
 * 订阅/复制段：
 * - subscriptions：REMOTE_SUBSCRIPTIONS（定义） + M_REMOTE_SUBSCRIPTIONS（运行态）合并视图
 * - health：M_REMOTE_SUBSCRIPTION_COMPONENTS（组件状态） + REMOTE_SUBSCRIPTION_EXCEPTIONS（异常）
 * - statistics：M_REMOTE_SUBSCRIPTION_STATISTICS（消息/应用/延迟）
 *   + M_REMOTE_SOURCE_LATENCY_STATUS / HISTORY（实时复制端到端延迟 ticket）
 * SDI 源运行时与 Data Provisioning 段（仅 remote source 归类为 SDI=agent）：
 * - connections：M_REMOTE_CONNECTIONS（SDI 源）
 * - statements：M_REMOTE_STATEMENTS（SDI 源）
 * - query_stats：M_REMOTE_QUERY_STATISTICS（Data Provisioning Remote Query Statistics）
 * - source_stats：M_REMOTE_SOURCE_STATISTICS（dpagent 运营统计）
 * - adapters：ADAPTERS/ADAPTER_LOCATIONS/ADAPTER_CAPABILITIES 中 location=agent 的 SDI 适配器
 * - replicas：M_REMOTE_TABLE_REPLICAS（Remote Table Replication）
 *
 * 全部只读系统视图；监视视图按权限行级过滤，空集的歧义性由 visibility/caveats 如实说明。
 */

import type { HanaPool } from '../core/hana-client.js';
import { HanaBusinessError } from '../core/errors.js';
import { clampLimit, num } from '../core/num.js';
import { isSafeRuntimeName, isSafeToolSchemaId } from '../core/sql.js';
import { truncateWithNote } from '../core/text.js';
import { probeVisibility, emptyIsAmbiguous, type Visibility } from './visibility.service.js';
import { addCaveat, reportCheckedAt, type DiagnosticReportBase } from './health.rules.js';
import { filterRemoteSourceMeta, listRemoteSourceMeta, type RemoteSourceMeta } from './remote-source.service.js';
import {
  collectRemoteAdapters,
  collectRemoteConnections,
  collectRemoteQueryStats,
  collectRemoteSourceStats,
  collectRemoteStatements,
  collectRemoteTableReplicas,
  type RemoteAdaptersResult,
  type RemoteConnectionsResult,
  type RemoteQueryStatsResult,
  type RemoteSourceStatsResult,
  type RemoteStatementsResult,
  type RemoteTableReplicasResult,
} from './remote-runtime.service.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_HOURS = 24 * 30;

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
const trimmed = (v: string | undefined): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
};
const limitOf = (v: number | undefined): number =>
  Math.trunc(clampLimit(typeof v === 'number' ? v : undefined, DEFAULT_LIMIT, 1, MAX_LIMIT));
const hoursOf = (v: number | undefined): number | undefined => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 1 || v > MAX_HOURS) return undefined;
  return Math.floor(v);
};

export interface SdiFilterArgs {
  remoteSource?: string;
  schema?: string;
  subscriptionName?: string;
}

export interface SdiSubscriptionListArgs extends SdiFilterArgs {
  limit?: number;
}

export interface SdiSubscriptionHealthArgs extends SdiFilterArgs {
  limit?: number;
}

export interface SdiSubscriptionStatisticsArgs extends SdiFilterArgs {
  hours?: number;
  limit?: number;
}

export interface SdiSubscriptionListItem {
  subscriptionOid: number | null;
  schema: string;
  subscriptionName: string;
  remoteSource: string | null;
  owner: string | null;
  isValid: boolean;
  subscriptionType: string | null;
  virtualTable: { schema: string | null; name: string | null };
  targetObject: { type: string | null; schema: string | null; name: string | null };
  changeMode: string | null;
  schemaChanges: boolean | null;
  queryPreview: string | null;
  defined: boolean;
  state: string | null;
  runtime: Record<string, unknown> | null;
}

export interface SdiSubscriptionListReport extends DiagnosticReportBase {
  filters: { remoteSource?: string; schema?: string; subscriptionName?: string; limit: number };
  count: number;
  truncated: boolean;
  byState: Record<string, number>;
  items: SdiSubscriptionListItem[];
}

export interface SdiComponentItem {
  schema: string;
  subscriptionName: string;
  remoteSource: string | null;
  component: string;
  status: string;
  message: string | null;
}

export interface SdiExceptionItem {
  exceptionOid: number | null;
  objectType: string | null;
  objectSchemaName: string | null;
  objectName: string | null;
  exceptionTime: string | null;
  errorNumber: number | null;
  errorMessage: string | null;
  component: string | null;
}

export interface SdiSubscriptionHealthReport extends DiagnosticReportBase {
  filters: { remoteSource?: string; schema?: string; subscriptionName?: string; limit: number };
  subscriptions: {
    count: number;
    items: { schema: string; subscriptionName: string; remoteSource: string | null; state: string | null }[];
  };
  components: { count: number; items: SdiComponentItem[]; truncated: boolean };
  componentsByStatus: Record<string, number>;
  exceptions: { count: number; items: SdiExceptionItem[]; truncated: boolean };
}

export interface SdiSubscriptionStatItem {
  schema: string;
  subscriptionName: string;
  remoteSource: string | null;
  receivedMessageCount: number | null;
  receivedMessageSize: number | null;
  appliedMessageCount: number | null;
  appliedMessageSize: number | null;
  rejectedMessageCount: number | null;
  lastMessageReceived: string | null;
  lastMessageApplied: string | null;
  receiverLatency: number | null;
  applierLatency: number | null;
}

export interface SdiLatencyStatusItem {
  remoteSource: string;
  latencyTicketName: string | null;
  interval: number | null;
  status: string | null;
}

export interface SdiLatencyHistoryItem {
  remoteSource: string;
  latencyTicketName: string | null;
  startTime: string | null;
  serviceName: string | null;
  component: string | null;
  subComponent: string | null;
  statisticName: string | null;
  statisticValue: string | null;
}

export interface SdiSubscriptionStatisticsReport extends DiagnosticReportBase {
  filters: {
    remoteSource?: string;
    schema?: string;
    subscriptionName?: string;
    hours?: number;
    limit: number;
  };
  subscriptions: { count: number; items: SdiSubscriptionStatItem[]; truncated: boolean };
  latency: {
    status: { count: number; items: SdiLatencyStatusItem[]; truncated: boolean };
    history: { count: number; items: SdiLatencyHistoryItem[]; truncated: boolean };
    windowHours?: number;
  };
}

/** 订阅键：schema + subscriptionName（两张视图的关联键） */
const subKey = (schema: unknown, name: unknown): string => `${str(schema)}\u0000${str(name)}`;

/** 查询符合过滤条件的订阅键（用于给无 remote source 列的组件/统计视图做归因过滤） */
async function fetchMatchingSubscriptionKeys(
  pool: HanaPool,
  f: SdiFilterArgs,
): Promise<{ keys: Set<string>; remoteSourceByKey: Map<string, string>; stateByKey: Map<string, string> }> {
  const clauses: string[] = [];
  const params: string[] = [];
  if (f.remoteSource) {
    clauses.push('UPPER(REMOTE_SOURCE_NAME) = UPPER(?)');
    params.push(f.remoteSource);
  }
  if (f.schema) {
    clauses.push('SCHEMA_NAME = ?');
    params.push(f.schema);
  }
  if (f.subscriptionName) {
    clauses.push('UPPER(SUBSCRIPTION_NAME) = UPPER(?)');
    params.push(f.subscriptionName);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const keys = new Set<string>();
  const remoteSourceByKey = new Map<string, string>();
  const stateByKey = new Map<string, string>();

  const defined = await pool.query<Record<string, unknown>>(
    `SELECT SCHEMA_NAME, SUBSCRIPTION_NAME, REMOTE_SOURCE_NAME FROM SYS.REMOTE_SUBSCRIPTIONS ${where}`,
    params,
  );
  for (const r of defined) {
    const k = subKey(r.SCHEMA_NAME, r.SUBSCRIPTION_NAME);
    keys.add(k);
    const rs = strOrNull(r.REMOTE_SOURCE_NAME);
    if (rs) remoteSourceByKey.set(k, rs);
  }
  const runtime = await pool.query<Record<string, unknown>>(
    `SELECT SCHEMA_NAME, SUBSCRIPTION_NAME, REMOTE_SOURCE_NAME, STATE FROM SYS.M_REMOTE_SUBSCRIPTIONS ${where}`,
    params,
  );
  for (const r of runtime) {
    const k = subKey(r.SCHEMA_NAME, r.SUBSCRIPTION_NAME);
    keys.add(k);
    const rs = strOrNull(r.REMOTE_SOURCE_NAME);
    if (rs) remoteSourceByKey.set(k, rs);
    const st = strOrNull(r.STATE);
    if (st) stateByKey.set(k, st);
  }
  return { keys, remoteSourceByKey, stateByKey };
}

const hasFilter = (f: SdiFilterArgs): boolean =>
  trimmed(f.remoteSource) !== undefined || trimmed(f.schema) !== undefined || trimmed(f.subscriptionName) !== undefined;

// ── 1) 订阅清单 ─────────────────────────────────────────────

export async function listSdiSubscriptions(
  pool: HanaPool,
  args: SdiSubscriptionListArgs = {},
): Promise<SdiSubscriptionListReport> {
  const remoteSource = trimmed(args.remoteSource);
  const schema = trimmed(args.schema);
  const subscriptionName = trimmed(args.subscriptionName);
  const limit = limitOf(args.limit);
  const visibility: Visibility = await probeVisibility(pool);
  const caveats: string[] = [];

  const clauses: string[] = [];
  const params: string[] = [];
  if (remoteSource) {
    clauses.push('UPPER(REMOTE_SOURCE_NAME) = UPPER(?)');
    params.push(remoteSource);
  }
  if (schema) {
    clauses.push('SCHEMA_NAME = ?');
    params.push(schema);
  }
  if (subscriptionName) {
    clauses.push('UPPER(SUBSCRIPTION_NAME) = UPPER(?)');
    params.push(subscriptionName);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const definedRows = await pool.query<Record<string, unknown>>(
    `SELECT SUBSCRIPTION_OID, SCHEMA_NAME, SUBSCRIPTION_NAME, OWNER_NAME, REMOTE_SOURCE_NAME,
            IS_VALID, SUBSCRIPTION_TYPE, VIRTUAL_TABLE_SCHEMA_NAME, VIRTUAL_TABLE_NAME,
            TARGET_OBJECT_TYPE, TARGET_OBJECT_SCHEMA_NAME, TARGET_OBJECT_NAME,
            CHANGE_MODE, SCHEMA_CHANGES, SUBSTR(SUBSCRIPTION_QUERY_STRING, 1, 200) AS QUERY_PREVIEW
     FROM SYS.REMOTE_SUBSCRIPTIONS ${where}
     ORDER BY REMOTE_SOURCE_NAME, SCHEMA_NAME, SUBSCRIPTION_NAME`,
    params,
  );
  const runtimeRows = await pool.query<Record<string, unknown>>(
    `SELECT SCHEMA_NAME, SUBSCRIPTION_NAME, REMOTE_SOURCE_NAME, STATE, OPTIMIZED_QUERY_RESULTSET_TYPE,
            BEGIN_MARKER_TIME, END_MARKER_TIME, LAST_PROCESSED_TRANSACTION_ID, LAST_PROCESSED_TRANSACTION_TIME,
            LAST_PROCESSED_BEGIN_SEQUENCE_ID, LAST_PROCESSED_COMMIT_SEQUENCE_ID,
            LAST_RECEIVED_SEQUENCE_ID, LAST_RECEIVED_CUSTOM_ID, LAST_PROCESSED_CUSTOM_ID
     FROM SYS.M_REMOTE_SUBSCRIPTIONS ${where}
     ORDER BY REMOTE_SOURCE_NAME, SCHEMA_NAME, SUBSCRIPTION_NAME`,
    params,
  );

  const runtimeByKey = new Map<string, Record<string, unknown>>();
  for (const r of runtimeRows) runtimeByKey.set(subKey(r.SCHEMA_NAME, r.SUBSCRIPTION_NAME), r);
  const definedKeys = new Set<string>();
  let definedCount = 0;

  const items: SdiSubscriptionListItem[] = definedRows.map((r) => {
    const k = subKey(r.SCHEMA_NAME, r.SUBSCRIPTION_NAME);
    definedKeys.add(k);
    definedCount += 1;
    const rt = runtimeByKey.get(k);
    return {
      subscriptionOid: numOrNull(r.SUBSCRIPTION_OID),
      schema: str(r.SCHEMA_NAME),
      subscriptionName: str(r.SUBSCRIPTION_NAME),
      remoteSource: strOrNull(r.REMOTE_SOURCE_NAME),
      owner: strOrNull(r.OWNER_NAME),
      isValid: boolOf(r.IS_VALID),
      subscriptionType: strOrNull(r.SUBSCRIPTION_TYPE),
      virtualTable: { schema: strOrNull(r.VIRTUAL_TABLE_SCHEMA_NAME), name: strOrNull(r.VIRTUAL_TABLE_NAME) },
      targetObject: {
        type: strOrNull(r.TARGET_OBJECT_TYPE),
        schema: strOrNull(r.TARGET_OBJECT_SCHEMA_NAME),
        name: strOrNull(r.TARGET_OBJECT_NAME),
      },
      changeMode: strOrNull(r.CHANGE_MODE),
      schemaChanges: r.SCHEMA_CHANGES === null || r.SCHEMA_CHANGES === undefined ? null : boolOf(r.SCHEMA_CHANGES),
      queryPreview: strOrNull(r.QUERY_PREVIEW),
      defined: true,
      state: rt ? strOrNull(rt.STATE) : null,
      runtime: rt
        ? {
            state: strOrNull(rt.STATE),
            optimizedQueryResultSetType: strOrNull(rt.OPTIMIZED_QUERY_RESULTSET_TYPE),
            beginMarkerTime: strOrNull(rt.BEGIN_MARKER_TIME),
            endMarkerTime: strOrNull(rt.END_MARKER_TIME),
            lastProcessedTransactionId: numOrNull(rt.LAST_PROCESSED_TRANSACTION_ID),
            lastProcessedTransactionTime: strOrNull(rt.LAST_PROCESSED_TRANSACTION_TIME),
            lastProcessedBeginSequenceId: numOrNull(rt.LAST_PROCESSED_BEGIN_SEQUENCE_ID),
            lastProcessedCommitSequenceId: numOrNull(rt.LAST_PROCESSED_COMMIT_SEQUENCE_ID),
            lastReceivedSequenceId: numOrNull(rt.LAST_RECEIVED_SEQUENCE_ID),
            lastReceivedCustomId: strOrNull(rt.LAST_RECEIVED_CUSTOM_ID),
            lastProcessedCustomId: strOrNull(rt.LAST_PROCESSED_CUSTOM_ID),
          }
        : null,
    };
  });

  // 运行态有、定义表查不到的条目也列出来（defined=false），避免漏报
  for (const [k, rt] of runtimeByKey) {
    if (definedKeys.has(k)) continue;
    items.push({
      subscriptionOid: null,
      schema: str(rt.SCHEMA_NAME),
      subscriptionName: str(rt.SUBSCRIPTION_NAME),
      remoteSource: strOrNull(rt.REMOTE_SOURCE_NAME),
      owner: null,
      isValid: false,
      subscriptionType: null,
      virtualTable: { schema: null, name: null },
      targetObject: { type: null, schema: null, name: null },
      changeMode: null,
      schemaChanges: null,
      queryPreview: null,
      defined: false,
      state: strOrNull(rt.STATE),
      runtime: {
        state: strOrNull(rt.STATE),
        optimizedQueryResultSetType: strOrNull(rt.OPTIMIZED_QUERY_RESULTSET_TYPE),
        beginMarkerTime: strOrNull(rt.BEGIN_MARKER_TIME),
        endMarkerTime: strOrNull(rt.END_MARKER_TIME),
        lastProcessedTransactionId: numOrNull(rt.LAST_PROCESSED_TRANSACTION_ID),
        lastProcessedTransactionTime: strOrNull(rt.LAST_PROCESSED_TRANSACTION_TIME),
        lastProcessedBeginSequenceId: numOrNull(rt.LAST_PROCESSED_BEGIN_SEQUENCE_ID),
        lastProcessedCommitSequenceId: numOrNull(rt.LAST_PROCESSED_COMMIT_SEQUENCE_ID),
        lastReceivedSequenceId: numOrNull(rt.LAST_RECEIVED_SEQUENCE_ID),
        lastReceivedCustomId: strOrNull(rt.LAST_RECEIVED_CUSTOM_ID),
        lastProcessedCustomId: strOrNull(rt.LAST_PROCESSED_CUSTOM_ID),
      },
    });
  }

  items.sort((a, b) =>
    `${a.remoteSource ?? ''}\u0000${a.schema}\u0000${a.subscriptionName}`.localeCompare(
      `${b.remoteSource ?? ''}\u0000${b.schema}\u0000${b.subscriptionName}`,
    ),
  );
  const count = items.length;
  const byState: Record<string, number> = {};
  for (const it of items) {
    const key = it.state ?? 'NO_RUNTIME_STATE';
    byState[key] = (byState[key] ?? 0) + 1;
  }
  const shown = items.slice(0, limit);

  if (count === 0) {
    const msg = emptyIsAmbiguous(0, visibility.unfiltered);
    if (msg) addCaveat(caveats, `subscriptions：${msg}`);
  }
  if (definedCount > 0 && runtimeRows.length < definedCount) {
    addCaveat(
      caveats,
      `subscriptions：${definedCount} 个已定义订阅中只有 ${runtimeRows.length} 个有运行态记录（M_REMOTE_SUBSCRIPTIONS）`,
    );
  }
  const runtimeOnly = items.filter((i) => !i.defined).length;
  if (runtimeOnly > 0) {
    addCaveat(
      caveats,
      `subscriptions：有 ${runtimeOnly} 个运行态记录在 REMOTE_SUBSCRIPTIONS 中找不到定义（defined=false）`,
    );
  }
  if (count > shown.length) addCaveat(caveats, `subscriptions：明细已按 limit=${limit} 截断（匹配总数 ${count}）`);

  const stateText = Object.entries(byState)
    .map(([k, v]) => `${k} ${v}`)
    .join('/');
  return {
    checkedAt: reportCheckedAt(),
    visibility,
    summary: `SDI 订阅：${count} 个${stateText ? `（${stateText}）` : ''}。`,
    caveats,
    filters: {
      ...(remoteSource !== undefined ? { remoteSource } : {}),
      ...(schema !== undefined ? { schema } : {}),
      ...(subscriptionName !== undefined ? { subscriptionName } : {}),
      limit,
    },
    count,
    truncated: count > shown.length,
    byState,
    items: shown,
  };
}

// ── 2) 订阅健康（组件状态 + 异常）────────────────────────────

export async function getSdiSubscriptionHealth(
  pool: HanaPool,
  args: SdiSubscriptionHealthArgs = {},
): Promise<SdiSubscriptionHealthReport> {
  const remoteSource = trimmed(args.remoteSource);
  const schema = trimmed(args.schema);
  const subscriptionName = trimmed(args.subscriptionName);
  const limit = limitOf(args.limit);
  const visibility: Visibility = await probeVisibility(pool);
  const caveats: string[] = [];

  const filtered = hasFilter({ remoteSource, schema, subscriptionName });
  const matching = await fetchMatchingSubscriptionKeys(pool, {
    ...(remoteSource !== undefined ? { remoteSource } : {}),
    ...(schema !== undefined ? { schema } : {}),
    ...(subscriptionName !== undefined ? { subscriptionName } : {}),
  });
  const subItems = [...matching.keys].sort().map((k) => {
    const [s, n] = k.split('\u0000');
    return {
      schema: s ?? '',
      subscriptionName: n ?? '',
      remoteSource: matching.remoteSourceByKey.get(k) ?? null,
      state: matching.stateByKey.get(k) ?? null,
    };
  });

  const compClauses: string[] = [];
  const compParams: string[] = [];
  if (schema) {
    compClauses.push('SCHEMA_NAME = ?');
    compParams.push(schema);
  }
  if (subscriptionName) {
    compClauses.push('UPPER(SUBSCRIPTION_NAME) = UPPER(?)');
    compParams.push(subscriptionName);
  }
  const compWhere = compClauses.length ? `WHERE ${compClauses.join(' AND ')}` : '';
  const compRows = await pool.query<Record<string, unknown>>(
    `SELECT SCHEMA_NAME, SUBSCRIPTION_NAME, COMPONENT, STATUS, MESSAGE
     FROM SYS.M_REMOTE_SUBSCRIPTION_COMPONENTS ${compWhere}
     ORDER BY SCHEMA_NAME, SUBSCRIPTION_NAME, COMPONENT`,
    compParams,
  );
  const filteredComp = filtered
    ? compRows.filter((r) => matching.keys.has(subKey(r.SCHEMA_NAME, r.SUBSCRIPTION_NAME)))
    : compRows;
  const componentsByStatus: Record<string, number> = {};
  for (const r of filteredComp) {
    const st = str(r.STATUS) || 'UNKNOWN';
    componentsByStatus[st] = (componentsByStatus[st] ?? 0) + 1;
  }
  const compItems: SdiComponentItem[] = filteredComp.slice(0, limit).map((r) => {
    const k = subKey(r.SCHEMA_NAME, r.SUBSCRIPTION_NAME);
    return {
      schema: str(r.SCHEMA_NAME),
      subscriptionName: str(r.SUBSCRIPTION_NAME),
      remoteSource: matching.remoteSourceByKey.get(k) ?? null,
      component: str(r.COMPONENT),
      status: str(r.STATUS),
      message: truncOrNull(r.MESSAGE, 500),
    };
  });

  const excCountRows = await pool.query<{ CNT: unknown }>(
    'SELECT COUNT(*) AS CNT FROM SYS.REMOTE_SUBSCRIPTION_EXCEPTIONS',
  );
  const excCount = num(excCountRows[0]?.CNT);
  const excRows = await pool.query<Record<string, unknown>>(
    `SELECT EXCEPTION_OID, OBJECT_TYPE, OBJECT_SCHEMA_NAME, OBJECT_NAME, EXCEPTION_TIME,
            ERROR_NUMBER, ERROR_MESSAGE, COMPONENT
     FROM SYS.REMOTE_SUBSCRIPTION_EXCEPTIONS
     ORDER BY EXCEPTION_TIME DESC LIMIT ?`,
    [limit],
  );
  const excItems: SdiExceptionItem[] = excRows.map((r) => ({
    exceptionOid: numOrNull(r.EXCEPTION_OID),
    objectType: strOrNull(r.OBJECT_TYPE),
    objectSchemaName: strOrNull(r.OBJECT_SCHEMA_NAME),
    objectName: strOrNull(r.OBJECT_NAME),
    exceptionTime: strOrNull(r.EXCEPTION_TIME),
    errorNumber: numOrNull(r.ERROR_NUMBER),
    errorMessage: truncOrNull(r.ERROR_MESSAGE, 500),
    component: strOrNull(r.COMPONENT),
  }));

  const nonSuccessful = Object.entries(componentsByStatus)
    .filter(([st]) => st.toUpperCase() !== 'SUCCESSFUL')
    .reduce((sum, [, n]) => sum + n, 0);
  if (filteredComp.length === 0) {
    const msg = emptyIsAmbiguous(0, visibility.unfiltered);
    if (msg) addCaveat(caveats, `components：${msg}`);
  }
  if (excCount === 0) {
    const msg = emptyIsAmbiguous(0, visibility.unfiltered);
    if (msg) addCaveat(caveats, `exceptions：${msg}`);
  }
  if (excCount > excItems.length)
    addCaveat(caveats, `exceptions：明细已按 limit=${limit} 截断（匹配总数 ${excCount}）`);
  if (filteredComp.length > compItems.length) {
    addCaveat(caveats, `components：明细已按 limit=${limit} 截断（匹配总数 ${filteredComp.length}）`);
  }
  addCaveat(
    caveats,
    'exceptions：REMOTE_SUBSCRIPTION_EXCEPTIONS 无订阅键列，未按 remoteSource/subscription 过滤，返回最近记录',
  );

  return {
    checkedAt: reportCheckedAt(),
    visibility,
    summary:
      `SDI 订阅健康：${subItems.length} 个订阅匹配；组件 ${filteredComp.length} 个（非 SUCCESSFUL ${nonSuccessful}）；` +
      `异常 ${excCount} 条。`,
    caveats,
    filters: {
      ...(remoteSource !== undefined ? { remoteSource } : {}),
      ...(schema !== undefined ? { schema } : {}),
      ...(subscriptionName !== undefined ? { subscriptionName } : {}),
      limit,
    },
    subscriptions: { count: subItems.length, items: subItems },
    components: {
      count: filteredComp.length,
      items: compItems,
      truncated: filteredComp.length > compItems.length,
    },
    componentsByStatus,
    exceptions: { count: excCount, items: excItems, truncated: excCount > excItems.length },
  };
}

// ── 3) 订阅统计 + 延迟 ──────────────────────────────────────

export async function getSdiSubscriptionStatistics(
  pool: HanaPool,
  args: SdiSubscriptionStatisticsArgs = {},
): Promise<SdiSubscriptionStatisticsReport> {
  const remoteSource = trimmed(args.remoteSource);
  const schema = trimmed(args.schema);
  const subscriptionName = trimmed(args.subscriptionName);
  const limit = limitOf(args.limit);
  const hours = hoursOf(args.hours);
  const visibility: Visibility = await probeVisibility(pool);
  const caveats: string[] = [];

  const filtered = hasFilter({ remoteSource, schema, subscriptionName });
  const matching = await fetchMatchingSubscriptionKeys(pool, {
    ...(remoteSource !== undefined ? { remoteSource } : {}),
    ...(schema !== undefined ? { schema } : {}),
    ...(subscriptionName !== undefined ? { subscriptionName } : {}),
  });

  const statClauses: string[] = [];
  const statParams: string[] = [];
  if (schema) {
    statClauses.push('SCHEMA_NAME = ?');
    statParams.push(schema);
  }
  if (subscriptionName) {
    statClauses.push('UPPER(SUBSCRIPTION_NAME) = UPPER(?)');
    statParams.push(subscriptionName);
  }
  const statWhere = statClauses.length ? `WHERE ${statClauses.join(' AND ')}` : '';
  const statRows = await pool.query<Record<string, unknown>>(
    `SELECT SCHEMA_NAME, SUBSCRIPTION_NAME, RECEIVED_MESSAGE_COUNT, RECEIVED_MESSAGE_SIZE,
            APPLIED_MESSAGE_COUNT, APPLIED_MESSAGE_SIZE, REJECTED_MESSAGE_COUNT,
            LAST_MESSAGE_RECEIVED, LAST_MESSAGE_APPLIED, RECEIVER_LATENCY, APPLIER_LATENCY
     FROM SYS.M_REMOTE_SUBSCRIPTION_STATISTICS ${statWhere}
     ORDER BY SCHEMA_NAME, SUBSCRIPTION_NAME`,
    statParams,
  );
  const filteredStats = filtered
    ? statRows.filter((r) => matching.keys.has(subKey(r.SCHEMA_NAME, r.SUBSCRIPTION_NAME)))
    : statRows;
  const statItems: SdiSubscriptionStatItem[] = filteredStats.slice(0, limit).map((r) => {
    const k = subKey(r.SCHEMA_NAME, r.SUBSCRIPTION_NAME);
    return {
      schema: str(r.SCHEMA_NAME),
      subscriptionName: str(r.SUBSCRIPTION_NAME),
      remoteSource: matching.remoteSourceByKey.get(k) ?? null,
      receivedMessageCount: numOrNull(r.RECEIVED_MESSAGE_COUNT),
      receivedMessageSize: numOrNull(r.RECEIVED_MESSAGE_SIZE),
      appliedMessageCount: numOrNull(r.APPLIED_MESSAGE_COUNT),
      appliedMessageSize: numOrNull(r.APPLIED_MESSAGE_SIZE),
      rejectedMessageCount: numOrNull(r.REJECTED_MESSAGE_COUNT),
      lastMessageReceived: strOrNull(r.LAST_MESSAGE_RECEIVED),
      lastMessageApplied: strOrNull(r.LAST_MESSAGE_APPLIED),
      receiverLatency: numOrNull(r.RECEIVER_LATENCY),
      applierLatency: numOrNull(r.APPLIER_LATENCY),
    };
  });

  // 延迟 ticket 状态
  const latStatusClauses: string[] = [];
  const latStatusParams: string[] = [];
  if (remoteSource) {
    latStatusClauses.push('UPPER(REMOTE_SOURCE_NAME) = UPPER(?)');
    latStatusParams.push(remoteSource);
  }
  const latStatusWhere = latStatusClauses.length ? `WHERE ${latStatusClauses.join(' AND ')}` : '';
  const latStatusRows = await pool.query<Record<string, unknown>>(
    `SELECT REMOTE_SOURCE_NAME, LATENCY_TICKET_NAME, INTERVAL, STATUS
     FROM SYS.M_REMOTE_SOURCE_LATENCY_STATUS ${latStatusWhere}
     ORDER BY REMOTE_SOURCE_NAME, LATENCY_TICKET_NAME`,
    latStatusParams,
  );
  const latStatusItems: SdiLatencyStatusItem[] = latStatusRows.slice(0, limit).map((r) => ({
    remoteSource: str(r.REMOTE_SOURCE_NAME),
    latencyTicketName: strOrNull(r.LATENCY_TICKET_NAME),
    interval: numOrNull(r.INTERVAL),
    status: strOrNull(r.STATUS),
  }));

  // 延迟历史
  const latHistClauses: string[] = [];
  const latHistParams: Array<string | number> = [];
  if (remoteSource) {
    latHistClauses.push('UPPER(REMOTE_SOURCE_NAME) = UPPER(?)');
    latHistParams.push(remoteSource);
  }
  if (hours !== undefined) {
    latHistClauses.push('START_TIME >= ADD_SECONDS(CURRENT_TIMESTAMP, -?)');
    latHistParams.push(hours * 3600);
  }
  const latHistWhere = latHistClauses.length ? `WHERE ${latHistClauses.join(' AND ')}` : '';
  const latHistCountRows = await pool.query<{ CNT: unknown }>(
    `SELECT COUNT(*) AS CNT FROM SYS.M_REMOTE_SOURCE_LATENCY_HISTORY ${latHistWhere}`,
    latHistParams,
  );
  const latHistCount = num(latHistCountRows[0]?.CNT);
  const latHistRows = await pool.query<Record<string, unknown>>(
    `SELECT REMOTE_SOURCE_NAME, LATENCY_TICKET_NAME, START_TIME, SERVICE_NAME, COMPONENT,
            SUB_COMPONENT, STATISTIC_NAME, STATISTIC_VALUE
     FROM SYS.M_REMOTE_SOURCE_LATENCY_HISTORY ${latHistWhere}
     ORDER BY START_TIME DESC LIMIT ?`,
    [...latHistParams, limit],
  );
  const latHistItems: SdiLatencyHistoryItem[] = latHistRows.map((r) => ({
    remoteSource: str(r.REMOTE_SOURCE_NAME),
    latencyTicketName: strOrNull(r.LATENCY_TICKET_NAME),
    startTime: strOrNull(r.START_TIME),
    serviceName: strOrNull(r.SERVICE_NAME),
    component: strOrNull(r.COMPONENT),
    subComponent: strOrNull(r.SUB_COMPONENT),
    statisticName: strOrNull(r.STATISTIC_NAME),
    statisticValue: truncOrNull(r.STATISTIC_VALUE, 300),
  }));

  if (filteredStats.length === 0) {
    const msg = emptyIsAmbiguous(0, visibility.unfiltered);
    if (msg) addCaveat(caveats, `subscriptions：${msg}`);
    addCaveat(
      caveats,
      'subscriptions：M_REMOTE_SUBSCRIPTION_STATISTICS 当前无数据（可能未运行实时订阅或该统计未产出；0 行不代表订阅异常）',
    );
  }
  if (filteredStats.length > statItems.length) {
    addCaveat(caveats, `subscriptions：明细已按 limit=${limit} 截断（匹配总数 ${filteredStats.length}）`);
  }
  if (latStatusRows.length === 0 && latHistCount === 0) {
    const msg = emptyIsAmbiguous(0, visibility.unfiltered);
    if (msg) addCaveat(caveats, `latency：${msg}`);
    addCaveat(
      caveats,
      'latency：M_REMOTE_SOURCE_LATENCY_STATUS/HISTORY 当前无数据（延迟监控需启用 LATENCY_MONITORING 等特性；空集不代表正常或异常）',
    );
  }
  if (latStatusRows.length > latStatusItems.length) {
    addCaveat(caveats, `latency.status：明细已按 limit=${limit} 截断（匹配总数 ${latStatusRows.length}）`);
  }
  if (latHistCount > latHistItems.length) {
    addCaveat(caveats, `latency.history：明细已按 limit=${limit} 截断（匹配总数 ${latHistCount}）`);
  }

  return {
    checkedAt: reportCheckedAt(),
    visibility,
    summary: `SDI 订阅统计：${filteredStats.length} 条订阅统计；延迟 ticket ${latStatusRows.length} 个 / 历史 ${latHistCount} 条。`,
    caveats,
    filters: {
      ...(remoteSource !== undefined ? { remoteSource } : {}),
      ...(schema !== undefined ? { schema } : {}),
      ...(subscriptionName !== undefined ? { subscriptionName } : {}),
      ...(hours !== undefined ? { hours } : {}),
      limit,
    },
    subscriptions: {
      count: filteredStats.length,
      items: statItems,
      truncated: filteredStats.length > statItems.length,
    },
    latency: {
      status: {
        count: latStatusRows.length,
        items: latStatusItems,
        truncated: latStatusRows.length > latStatusItems.length,
      },
      history: { count: latHistCount, items: latHistItems, truncated: latHistCount > latHistItems.length },
      ...(hours !== undefined ? { windowHours: hours } : {}),
    },
  };
}

// ── 合并入口：hana_sdi_monitor（sections 选择）──────────────────

export type SdiMonitorSection =
  | 'subscriptions'
  | 'health'
  | 'statistics'
  | 'connections'
  | 'statements'
  | 'query_stats'
  | 'source_stats'
  | 'adapters'
  | 'replicas';

export const ALL_SDI_MONITOR_SECTIONS: readonly SdiMonitorSection[] = [
  'subscriptions',
  'health',
  'statistics',
  'connections',
  'statements',
  'query_stats',
  'source_stats',
  'adapters',
  'replicas',
];

export interface SdiMonitorArgs extends SdiFilterArgs {
  sections?: string[];
  adapter?: string;
  hours?: number;
  limit?: number;
  includeSql?: boolean;
}

export interface SdiMonitorRequest {
  sections: SdiMonitorSection[];
  remoteSource?: string;
  schema?: string;
  subscriptionName?: string;
  adapter?: string;
  hours?: number;
  limit: number;
  includeSql: boolean;
}

/** 校验/归一化入参（工具层用于中文硬错误；服务层入口再调用兜底） */
export function normalizeSdiMonitorArgs(
  args: SdiMonitorArgs = {},
): { ok: true; value: SdiMonitorRequest } | { ok: false; message: string } {
  const rawSections = args.sections ?? [];
  let sections: SdiMonitorSection[];
  if (rawSections.length === 0) {
    sections = [...ALL_SDI_MONITOR_SECTIONS];
  } else {
    const invalid = rawSections.filter((s) => !(ALL_SDI_MONITOR_SECTIONS as readonly string[]).includes(s));
    if (invalid.length > 0) {
      return {
        ok: false,
        message: `未知的监控段：${invalid.join(', ')}；合法值：${ALL_SDI_MONITOR_SECTIONS.join(', ')}`,
      };
    }
    sections = [...new Set(rawSections)] as SdiMonitorSection[];
  }
  const remoteSource = trimmed(args.remoteSource);
  if (remoteSource !== undefined && (!isSafeRuntimeName(remoteSource) || remoteSource.length > 256)) {
    return { ok: false, message: `非法的 remoteSource 过滤值：${args.remoteSource}` };
  }
  const schema = trimmed(args.schema);
  if (schema !== undefined && !isSafeToolSchemaId(schema)) {
    return { ok: false, message: `非法的 schema 过滤值：${args.schema}` };
  }
  const subscriptionName = trimmed(args.subscriptionName);
  if (subscriptionName !== undefined && subscriptionName.length > 256) {
    return { ok: false, message: 'subscriptionName 过滤值过长（最多 256 字符）' };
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
  const limit = limitOf(args.limit);
  return {
    ok: true,
    value: {
      sections,
      ...(remoteSource !== undefined ? { remoteSource } : {}),
      ...(schema !== undefined ? { schema } : {}),
      ...(subscriptionName !== undefined ? { subscriptionName } : {}),
      ...(adapter !== undefined ? { adapter } : {}),
      ...(hours !== undefined ? { hours } : {}),
      limit,
      includeSql: args.includeSql === true,
    },
  };
}

export interface SdiMonitorReport extends DiagnosticReportBase {
  filters: {
    remoteSource?: string;
    schema?: string;
    subscriptionName?: string;
    adapter?: string;
    hours?: number;
    limit: number;
    includeSql: boolean;
  };
  sectionErrors?: Record<string, string>;
  subscriptions?: {
    count: number;
    truncated: boolean;
    byState: Record<string, number>;
    items: SdiSubscriptionListItem[];
  };
  health?: {
    subscriptions: SdiSubscriptionHealthReport['subscriptions'];
    components: SdiSubscriptionHealthReport['components'];
    componentsByStatus: Record<string, number>;
    exceptions: SdiSubscriptionHealthReport['exceptions'];
  };
  statistics?: {
    subscriptions: SdiSubscriptionStatisticsReport['subscriptions'];
    latency: SdiSubscriptionStatisticsReport['latency'];
  };
  connections?: RemoteConnectionsResult;
  statements?: RemoteStatementsResult;
  queryStats?: RemoteQueryStatsResult;
  sourceStats?: RemoteSourceStatsResult;
  adapters?: RemoteAdaptersResult;
  replicas?: RemoteTableReplicasResult;
}

/** 执行 SDI 监控（单一入口；单段查询失败不拖垮整份报告） */
export async function runSdiMonitor(pool: HanaPool, args: SdiMonitorArgs = {}): Promise<SdiMonitorReport> {
  const normalized = normalizeSdiMonitorArgs(args);
  if (!normalized.ok) throw new HanaBusinessError(normalized.message, 'INVALID_OBJECT_NAME');
  const req = normalized.value;

  const visibility: Visibility = await probeVisibility(pool);
  const caveats: string[] = [];
  const seenCaveats = new Set<string>();
  const addCaveats = (list: readonly string[]): void => {
    for (const c of list) {
      if (!seenCaveats.has(c)) {
        seenCaveats.add(c);
        caveats.push(c);
      }
    }
  };
  const sectionErrors: Record<string, string> = {};
  const report: SdiMonitorReport = {
    checkedAt: reportCheckedAt(),
    visibility,
    summary: '',
    caveats,
    filters: {
      ...(req.remoteSource !== undefined ? { remoteSource: req.remoteSource } : {}),
      ...(req.schema !== undefined ? { schema: req.schema } : {}),
      ...(req.subscriptionName !== undefined ? { subscriptionName: req.subscriptionName } : {}),
      ...(req.adapter !== undefined ? { adapter: req.adapter } : {}),
      ...(req.hours !== undefined ? { hours: req.hours } : {}),
      limit: req.limit,
      includeSql: req.includeSql,
    },
  };

  let cachedMeta: RemoteSourceMeta[] | undefined;
  const getMeta = async (): Promise<RemoteSourceMeta[]> => (cachedMeta ??= await listRemoteSourceMeta(pool));

  // remoteSource 过滤值不属于 SDI 域时明确拒绝（避免 SDA / 系统内部源混入 SDI 监控）
  if (req.remoteSource !== undefined) {
    try {
      const meta = await getMeta();
      const wanted = req.remoteSource.toUpperCase();
      const hit = meta.find((m) => m.remoteSource.toUpperCase() === wanted);
      if (hit && hit.sourceKind !== 'SDI') {
        throw new HanaBusinessError(
          `remoteSource ${hit.remoteSource} 属于 ${hit.sourceKind}（不是 SDI 源），SDI 监控不包含该源；` +
            `SDA 源请用 hana_sda_monitor，remote source 公共元数据请用 hana_remote_source_monitor`,
          'INVALID_OBJECT_NAME',
        );
      }
    } catch (e) {
      if (e instanceof HanaBusinessError) throw e;
      // 元数据查询失败留给各段分别记录（sectionErrors）
    }
  }

  const sdiNames = async (): Promise<string[]> => {
    const meta = await getMeta();
    let list = filterRemoteSourceMeta(meta, { sourceKind: 'SDI' });
    if (req.remoteSource !== undefined) {
      const wanted = req.remoteSource.toUpperCase();
      list = list.filter((m) => m.remoteSource.toUpperCase() === wanted);
    }
    return list.map((m) => m.remoteSource);
  };

  const addEmpty = (section: string): void => {
    const msg = emptyIsAmbiguous(0, visibility.unfiltered);
    if (msg) addCaveats([`${section}：${msg}`]);
  };

  const runSection = async <T>(
    section: SdiMonitorSection,
    fn: () => Promise<T>,
    assign: (value: T) => void,
  ): Promise<void> => {
    try {
      assign(await fn());
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      sectionErrors[section] = msg;
      addCaveats([`${section}：查询失败（${msg}）`]);
    }
  };

  const filterArgs = {
    ...(req.remoteSource !== undefined ? { remoteSource: req.remoteSource } : {}),
    ...(req.schema !== undefined ? { schema: req.schema } : {}),
    ...(req.subscriptionName !== undefined ? { subscriptionName: req.subscriptionName } : {}),
  };

  if (req.sections.includes('subscriptions')) {
    await runSection(
      'subscriptions',
      () => listSdiSubscriptions(pool, { ...filterArgs, limit: req.limit }),
      (r) => {
        report.subscriptions = { count: r.count, truncated: r.truncated, byState: r.byState, items: r.items };
        addCaveats(r.caveats);
      },
    );
  }

  if (req.sections.includes('health')) {
    await runSection(
      'health',
      () => getSdiSubscriptionHealth(pool, { ...filterArgs, limit: req.limit }),
      (r) => {
        report.health = {
          subscriptions: r.subscriptions,
          components: r.components,
          componentsByStatus: r.componentsByStatus,
          exceptions: r.exceptions,
        };
        addCaveats(r.caveats);
      },
    );
  }

  if (req.sections.includes('statistics')) {
    await runSection(
      'statistics',
      () =>
        getSdiSubscriptionStatistics(pool, {
          ...filterArgs,
          limit: req.limit,
          ...(req.hours !== undefined ? { hours: req.hours } : {}),
        }),
      (r) => {
        report.statistics = { subscriptions: r.subscriptions, latency: r.latency };
        addCaveats(r.caveats);
      },
    );
  }

  if (req.sections.includes('connections')) {
    await runSection(
      'connections',
      async () => collectRemoteConnections(pool, { sourceNames: await sdiNames(), limit: req.limit }),
      (v) => {
        report.connections = v;
        addCaveats([
          'connections：M_REMOTE_CONNECTIONS 可能包含较早建立或未清理的连接记录，不能直接等同于当前活跃连接数',
        ]);
        if (v.count === 0) addEmpty('connections');
      },
    );
  }

  if (req.sections.includes('statements')) {
    await runSection(
      'statements',
      async () =>
        collectRemoteStatements(pool, {
          sourceNames: await sdiNames(),
          ...(req.hours !== undefined ? { hours: req.hours } : {}),
          limit: req.limit,
          includeSql: req.includeSql,
        }),
      (v) => {
        report.statements = v;
        addCaveats([
          'statements：M_REMOTE_STATEMENTS 仅保留最近约 100 条记录；部分适配器的 REMOTE_DURATION/REMOTE_FETCH_DURATION 恒为 0，已额外提供 END_TIME-START_TIME 的 wallSeconds',
        ]);
        if (v.count === 0) addEmpty('statements');
      },
    );
  }

  if (req.sections.includes('query_stats')) {
    await runSection(
      'query_stats',
      async () =>
        collectRemoteQueryStats(pool, {
          sourceNames: await sdiNames(),
          ...(req.hours !== undefined ? { hours: req.hours } : {}),
          limit: req.limit,
          includeSql: req.includeSql,
        }),
      (v) => {
        report.queryStats = v;
        if (v.count === 0) {
          addEmpty('query_stats');
          addCaveats([
            'query_stats：M_REMOTE_QUERY_STATISTICS 当前无数据（该视图在部分适配器/环境不产出记录；0 行不代表没有远端查询）',
          ]);
        } else if (v.truncated) {
          addCaveats([`query_stats：明细已按 limit=${req.limit} 截断（匹配总数 ${v.count}）`]);
        }
      },
    );
  }

  if (req.sections.includes('source_stats')) {
    await runSection(
      'source_stats',
      async () => collectRemoteSourceStats(pool, { sourceNames: await sdiNames(), limit: req.limit }),
      (v) => {
        report.sourceStats = v;
        addCaveats([
          'source_stats：M_REMOTE_SOURCE_STATISTICS 仅保留归类为 SDI 的 remote source；ADAPTER_ERROR 可能包含固定提示（如无活动远程订阅），不能仅凭该统计项判定故障',
        ]);
        if (v.count === 0) addEmpty('source_stats');
        else if (v.truncated) {
          addCaveats([`source_stats：明细已按 limit=${req.limit} 截断（匹配总数 ${v.count}）`]);
        }
      },
    );
  }

  if (req.sections.includes('adapters')) {
    await runSection(
      'adapters',
      async () =>
        collectRemoteAdapters(pool, {
          location: 'agent',
          ...(req.adapter !== undefined ? { adapterFilter: req.adapter } : {}),
          limit: req.limit,
        }),
      (v) => {
        report.adapters = v;
        addCaveats(['adapters：仅列出 location=agent 的 SDI（DP Agent）适配器；内置 SDA 适配器见 hana_sda_monitor']);
        if (v.count === 0) addEmpty('adapters');
        if (v.capabilityDetailsTruncated) {
          addCaveats([`adapters：capabilityDetails 已按 limit=${req.limit} 截断`]);
        }
      },
    );
  }

  if (req.sections.includes('replicas')) {
    await runSection(
      'replicas',
      async () => collectRemoteTableReplicas(pool, { sourceNames: await sdiNames(), limit: req.limit }),
      (v) => {
        report.replicas = v;
        if (v.count === 0) {
          addEmpty('replicas');
          addCaveats([
            'replicas：M_REMOTE_TABLE_REPLICAS 当前无数据（Remote Table Replication 主要用于 HANA Cloud 场景；空集不代表故障）',
          ]);
        } else if (v.truncated) {
          addCaveats([`replicas：明细已按 limit=${req.limit} 截断（匹配总数 ${v.count}）`]);
        }
      },
    );
  }

  if (Object.keys(sectionErrors).length > 0) report.sectionErrors = sectionErrors;
  addCaveats([
    'SDI 监控仅涵盖 SDI remote source（LOCATION=agent）相关的运行时与订阅/复制；SDA 源见 hana_sda_monitor，remote source 公共元数据见 hana_remote_source_monitor',
  ]);
  report.summary = buildSdiSummary(report);
  return report;
}

function sdiStatusText(summary: { status: string; count: number }[]): string {
  const byStatus = new Map<string, number>();
  for (const s of summary) byStatus.set(s.status, (byStatus.get(s.status) ?? 0) + s.count);
  return [...byStatus.entries()].map(([k, v]) => `${k || 'UNKNOWN'} ${v}`).join('/');
}

function buildSdiSummary(report: SdiMonitorReport): string {
  const parts: string[] = [];
  if (report.subscriptions) {
    const stateText = Object.entries(report.subscriptions.byState)
      .map(([k, v]) => `${k} ${v}`)
      .join('/');
    parts.push(`${report.subscriptions.count} 个订阅${stateText ? `（${stateText}）` : ''}`);
  }
  if (report.health) {
    const nonSuccessful = Object.entries(report.health.componentsByStatus)
      .filter(([st]) => st.toUpperCase() !== 'SUCCESSFUL')
      .reduce((sum, [, n]) => sum + n, 0);
    parts.push(
      `组件 ${report.health.components.count} 个（非 SUCCESSFUL ${nonSuccessful}）、异常 ${report.health.exceptions.count} 条`,
    );
  }
  if (report.statistics) {
    parts.push(
      `订阅统计 ${report.statistics.subscriptions.count} 条；延迟 ticket ${report.statistics.latency.status.count} 个 / 历史 ${report.statistics.latency.history.count} 条`,
    );
  }
  if (report.connections) {
    const st = sdiStatusText(report.connections.summary);
    parts.push(`${report.connections.count} 条 SDI 远端连接记录${st ? `（${st}）` : ''}`);
  }
  if (report.statements) {
    const st = sdiStatusText(report.statements.summary);
    parts.push(`${report.statements.count} 条 SDI 远端语句${st ? `（${st}）` : ''}`);
  }
  if (report.queryStats) parts.push(`${report.queryStats.count} 条查询统计`);
  if (report.sourceStats) parts.push(`${report.sourceStats.count} 条源级统计`);
  if (report.adapters) parts.push(`${report.adapters.count} 个 SDI adapter`);
  if (report.replicas) parts.push(`${report.replicas.count} 条远端表副本`);
  if (report.sectionErrors && Object.keys(report.sectionErrors).length > 0) {
    parts.push(`部分段失败（${Object.keys(report.sectionErrors).join(', ')}）`);
  }
  return parts.length > 0 ? `SDI 监控：${parts.join('；')}。` : 'SDI 监控：未返回任何段。';
}
