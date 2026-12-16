/**
 * Remote Source 公共层服务：remote source 元数据与 SDA / SDI 归类（只读 SYS 视图）。
 *
 * 归类口径（实测 SPS08）：
 * - LOCATION = 'agent'（或带 AGENT_NAME）→ **SDI**（DP Agent 上的 SDI 适配器）
 * - 名称以 `_SYS_` 开头（如 `_SYS_SR_SITE_*`）→ **SYSTEM**（HANA 内部/系统复制远端源）
 * - LOCATION = 'indexserver'（其余）→ **SDA**（indexserver 内置 SDA 适配器）
 * - 其它 → **OTHER**
 *
 * remote source 元数据是 SDA / SDI 共用的 HANA 对象；运行时视图按 sourceKind 分区，
 * 避免 SDA 监控混入 SDI 或系统内部源（反之亦然）。
 */

import type { HanaPool } from '../core/hana-client.js';
import { truncateWithNote } from '../core/text.js';

export type RemoteSourceKind = 'SDA' | 'SDI' | 'SYSTEM' | 'OTHER';

/** 监控报告中 UNMAPPED 状态的对外说明（保持用户确认的措辞） */
export const UNMAPPED_VIRTUAL_TABLE_EXPLANATION =
  'UNMAPPED 表示虚拟表缺少可识别的 Remote Source 映射信息。该状态不一定代表虚拟表创建失败，也不意味着存在权限问题。对于使用未注册适配器（如 odbc）创建的 Remote Source，即使虚拟表已正常创建，监控仍可能将其标记为 UNMAPPED。';

export const ALL_REMOTE_SOURCE_KINDS: readonly RemoteSourceKind[] = ['SDA', 'SDI', 'SYSTEM', 'OTHER'];

export interface RemoteSourceMeta {
  remoteSource: string;
  adapterName: string;
  location: string;
  agentName: string | null;
  sourceKind: RemoteSourceKind;
  isCdcSupported: boolean;
  isRefreshObjectsSupported: boolean;
  isLinkedListDatabaseSupported: boolean;
  agentGroupName: string | null;
  connection?: Record<string, string>;
}

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const strOrNull = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v);
  return s === '' ? null : s;
};
const boolOf = (v: unknown): boolean => v === true || String(v).toUpperCase() === 'TRUE';

/** 按 remote source 元数据判定归类（SDA / SDI / SYSTEM / OTHER） */
export function classifyRemoteSource(name: string, location: string, agentName: string | null): RemoteSourceKind {
  const loc = location.trim().toLowerCase();
  if (loc === 'agent' || (agentName !== null && agentName.trim() !== '')) return 'SDI';
  if (/^_SYS_/i.test(name.trim())) return 'SYSTEM';
  if (loc === 'indexserver') return 'SDA';
  return 'OTHER';
}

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
    if (key !== undefined) out[key] = truncateWithNote(m[2], 200);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 列出全部 remote source 元数据（含连接配置安全摘要） */
export async function listRemoteSourceMeta(pool: HanaPool): Promise<RemoteSourceMeta[]> {
  const rows = await pool.query<Record<string, unknown>>(
    `SELECT REMOTE_SOURCE_NAME, ADAPTER_NAME, LOCATION, AGENT_NAME, IS_CDC_SUPPORTED,
            IS_REFRESH_OBJECTS_SUPPORTED, IS_LINKED_DATABASE_SUPPORTED, AGENT_GROUP_NAME, CONNECTION_INFO
     FROM SYS.REMOTE_SOURCES
     ORDER BY REMOTE_SOURCE_NAME`,
  );
  return rows.map((r) => {
    const name = str(r.REMOTE_SOURCE_NAME);
    const location = str(r.LOCATION) || 'unknown';
    const agentName = strOrNull(r.AGENT_NAME);
    const connection = summarizeConnectionInfo(r.CONNECTION_INFO);
    return {
      remoteSource: name,
      adapterName: str(r.ADAPTER_NAME),
      location,
      agentName,
      sourceKind: classifyRemoteSource(name, location, agentName),
      isCdcSupported: boolOf(r.IS_CDC_SUPPORTED),
      isRefreshObjectsSupported: boolOf(r.IS_REFRESH_OBJECTS_SUPPORTED),
      isLinkedListDatabaseSupported: boolOf(r.IS_LINKED_DATABASE_SUPPORTED),
      agentGroupName: strOrNull(r.AGENT_GROUP_NAME),
      ...(connection !== undefined ? { connection } : {}),
    };
  });
}

export interface RemoteSourceMetaFilter {
  remoteSource?: string;
  sourceKind?: RemoteSourceKind;
}

/** 按 remoteSource（大小写不敏感）与 sourceKind 过滤元数据 */
export function filterRemoteSourceMeta(
  meta: readonly RemoteSourceMeta[],
  f: RemoteSourceMetaFilter,
): RemoteSourceMeta[] {
  const wantedName = f.remoteSource?.toUpperCase();
  return meta.filter(
    (m) =>
      (wantedName === undefined || m.remoteSource.toUpperCase() === wantedName) &&
      (f.sourceKind === undefined || m.sourceKind === f.sourceKind),
  );
}

/** 给监控 SQL 拼出 `UPPER(REMOTE_SOURCE_NAME) IN (?, ...)` 片段（sourceNames 来自视图元数据，走绑定参数） */
export function buildSourceNameClause(
  sourceNames: readonly string[],
  column = 'REMOTE_SOURCE_NAME',
): { sql: string; params: string[] } {
  const upper = [...new Set(sourceNames.map((n) => n.toUpperCase()))];
  return {
    sql: `UPPER(${column}) IN (${upper.map(() => '?').join(', ')})`,
    params: upper,
  };
}
