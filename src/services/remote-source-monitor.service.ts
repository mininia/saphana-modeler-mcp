/**
 * hana_remote_source_monitor 服务层：remote source 公共层监控（只读系统视图）。
 *
 * Remote Source / Virtual Table 元数据是 SDA 与 SDI 共用的 HANA 对象，本工具单独承载：
 * - sources：SYS.REMOTE_SOURCES（按 LOCATION/AGENT/_SYS_ 前缀归类为 SDA / SDI / SYSTEM / OTHER）
 * - virtual_tables：SYS.VIRTUAL_TABLES（虚拟表 → remote source 的映射与远端坐标）
 * - connections：SYS.M_REMOTE_CONNECTIONS（远端连接状态总览，带 sourceKind 标注）
 *
 * SDA 专属运行时（远端语句/SDA 适配器）见 hana_sda_monitor；SDI 专属（订阅/复制统计等）见 hana_sdi_monitor。
 * 口径：监视视图按调用者权限行级过滤（缺 CATALOG READ 时空集可能是被过滤而非无数据），
 * 报告以 visibility/caveats 如实说明；不返回 CONNECTION_INFO 原始 XML。
 */

import type { HanaPool } from '../core/hana-client.js';
import { HanaBusinessError, normalizeHanaError } from '../core/errors.js';
import { isSafeRuntimeName, isSafeToolSchemaId } from '../core/sql.js';
import { probeVisibility, emptyIsAmbiguous, type Visibility } from './visibility.service.js';
import { addCaveat, reportCheckedAt, type DiagnosticReportBase } from './health.rules.js';
import {
  ALL_REMOTE_SOURCE_KINDS,
  UNMAPPED_VIRTUAL_TABLE_EXPLANATION,
  filterRemoteSourceMeta,
  listRemoteSourceMeta,
  type RemoteSourceKind,
  type RemoteSourceMeta,
} from './remote-source.service.js';
import {
  collectRemoteConnections,
  collectRemoteVirtualTables,
  monitorLimitOf,
  type RemoteConnectionItem,
  type RemoteConnectionSummary,
  type RemoteVirtualTableItem,
} from './remote-runtime.service.js';

export type RemoteSourceMonitorSection = 'sources' | 'virtual_tables' | 'connections';

export const ALL_REMOTE_SOURCE_MONITOR_SECTIONS: readonly RemoteSourceMonitorSection[] = [
  'sources',
  'virtual_tables',
  'connections',
];

export interface RemoteSourceMonitorArgs {
  sections?: string[];
  remoteSource?: string;
  schema?: string;
  sourceKind?: string;
  limit?: number;
  explain?: boolean;
}

export interface RemoteSourceMonitorRequest {
  sections: RemoteSourceMonitorSection[];
  remoteSource?: string;
  schema?: string;
  sourceKind?: RemoteSourceKind;
  limit: number;
  explain: boolean;
}

const trimmed = (v: string | undefined): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
};

/** 校验/归一化入参（工具层先调用给中文硬错误；服务层再调用兜底） */
export function normalizeRemoteSourceMonitorArgs(
  args: RemoteSourceMonitorArgs,
): { ok: true; value: RemoteSourceMonitorRequest } | { ok: false; message: string } {
  const rawSections = args.sections ?? [];
  let sections: RemoteSourceMonitorSection[];
  if (rawSections.length === 0) {
    sections = [...ALL_REMOTE_SOURCE_MONITOR_SECTIONS];
  } else {
    const invalid = rawSections.filter((s) => !(ALL_REMOTE_SOURCE_MONITOR_SECTIONS as readonly string[]).includes(s));
    if (invalid.length > 0) {
      return {
        ok: false,
        message: `未知的监控段：${invalid.join(', ')}；合法值：${ALL_REMOTE_SOURCE_MONITOR_SECTIONS.join(', ')}`,
      };
    }
    sections = [...new Set(rawSections)] as RemoteSourceMonitorSection[];
  }
  const remoteSource = trimmed(args.remoteSource);
  if (remoteSource !== undefined && (!isSafeRuntimeName(remoteSource) || remoteSource.length > 256)) {
    return { ok: false, message: `非法的 remoteSource 过滤值：${args.remoteSource}` };
  }
  const schema = trimmed(args.schema);
  if (schema !== undefined && !isSafeToolSchemaId(schema)) {
    return { ok: false, message: `非法的 schema 过滤值：${args.schema}` };
  }
  const rawKind = trimmed(args.sourceKind);
  let sourceKind: RemoteSourceKind | undefined;
  if (rawKind !== undefined) {
    const upper = rawKind.toUpperCase() as RemoteSourceKind;
    if (!(ALL_REMOTE_SOURCE_KINDS as readonly string[]).includes(upper)) {
      return {
        ok: false,
        message: `未知的 sourceKind：${args.sourceKind}；合法值：${ALL_REMOTE_SOURCE_KINDS.join(', ')}`,
      };
    }
    sourceKind = upper;
  }
  const limit = monitorLimitOf(args.limit);
  return {
    ok: true,
    value: {
      sections,
      ...(remoteSource !== undefined ? { remoteSource } : {}),
      ...(schema !== undefined ? { schema } : {}),
      ...(sourceKind !== undefined ? { sourceKind } : {}),
      limit,
      explain: args.explain === true,
    },
  };
}

export interface RemoteSourceKindSummary {
  count: number;
  byKind: Record<string, number>;
  items: RemoteSourceMeta[];
}

export interface RemoteSourceVirtualTablesReport {
  count: number;
  mappedCount: number;
  unmappedCount: number;
  bySourceKind: Record<string, number>;
  bySchema: { schema: string; count: number }[];
  items: (RemoteVirtualTableItem & { sourceKind: RemoteSourceKind | 'UNMAPPED' })[];
  truncated: boolean;
}

export interface RemoteSourceConnectionsReport {
  count: number;
  summary: (RemoteConnectionSummary & { sourceKind: RemoteSourceKind })[];
  items: (RemoteConnectionItem & { sourceKind: RemoteSourceKind })[];
  truncated: boolean;
}

export interface RemoteSourceMonitorReport extends DiagnosticReportBase {
  filters: {
    remoteSource?: string;
    schema?: string;
    sourceKind?: RemoteSourceKind;
    limit: number;
    explain: boolean;
  };
  sectionErrors?: Record<string, string>;
  /** 监控结果中出现的状态说明（如 UNMAPPED 的原因） */
  explanations?: { UNMAPPED?: string };
  sources?: RemoteSourceKindSummary;
  virtualTables?: RemoteSourceVirtualTablesReport;
  connections?: RemoteSourceConnectionsReport;
}

const SECTION_LABELS: Record<RemoteSourceMonitorSection, string> = {
  sources: 'remote source 清单',
  virtual_tables: '虚拟表元数据',
  connections: '远端连接',
};

function buildKindMap(meta: readonly RemoteSourceMeta[]): Map<string, RemoteSourceKind> {
  const map = new Map<string, RemoteSourceKind>();
  for (const m of meta) map.set(m.remoteSource.toUpperCase(), m.sourceKind);
  return map;
}

function kindOf(map: Map<string, RemoteSourceKind>, remoteSource: string): RemoteSourceKind {
  return map.get(remoteSource.toUpperCase()) ?? 'OTHER';
}

/** 执行 remote source 公共层监控（单段失败不拖垮整份报告） */
export async function runRemoteSourceMonitor(
  pool: HanaPool,
  args: RemoteSourceMonitorArgs = {},
): Promise<RemoteSourceMonitorReport> {
  const normalized = normalizeRemoteSourceMonitorArgs(args);
  if (!normalized.ok) throw new HanaBusinessError(normalized.message, 'INVALID_OBJECT_NAME');
  const req = normalized.value;
  const visibility: Visibility = await probeVisibility(pool);
  const caveats: string[] = [];
  const sectionErrors: Record<string, string> = {};
  const report: RemoteSourceMonitorReport = {
    checkedAt: reportCheckedAt(),
    visibility,
    summary: '',
    caveats,
    filters: {
      ...(req.remoteSource !== undefined ? { remoteSource: req.remoteSource } : {}),
      ...(req.schema !== undefined ? { schema: req.schema } : {}),
      ...(req.sourceKind !== undefined ? { sourceKind: req.sourceKind } : {}),
      limit: req.limit,
      explain: req.explain,
    },
  };

  let cachedMeta: RemoteSourceMeta[] | undefined;
  const getMeta = async (): Promise<RemoteSourceMeta[]> => (cachedMeta ??= await listRemoteSourceMeta(pool));

  const runSection = async <T>(
    section: RemoteSourceMonitorSection,
    fn: () => Promise<T>,
    assign: (value: T) => void,
  ): Promise<void> => {
    try {
      assign(await fn());
    } catch (e) {
      const err = normalizeHanaError(e);
      sectionErrors[section] = err.message;
      addCaveat(caveats, `${section}：查询失败（${err.message}）`);
    }
  };

  if (req.sections.includes('sources')) {
    await runSection(
      'sources',
      async () => {
        const meta = await getMeta();
        const items = filterRemoteSourceMeta(meta, {
          ...(req.remoteSource !== undefined ? { remoteSource: req.remoteSource } : {}),
          ...(req.sourceKind !== undefined ? { sourceKind: req.sourceKind } : {}),
        });
        const byKind: Record<string, number> = {};
        for (const m of items) byKind[m.sourceKind] = (byKind[m.sourceKind] ?? 0) + 1;
        return { count: items.length, byKind, items };
      },
      (v) => {
        report.sources = v as RemoteSourceKindSummary;
      },
    );
    if (report.sources) {
      addCaveat(
        caveats,
        'sources：sourceKind 按 LOCATION/AGENT_NAME 与 _SYS_ 前缀判定（agent=SDI、indexserver=SDA、_SYS_*=SYSTEM）',
      );
      if (report.sources.count === 0) addEmptyCaveat(caveats, visibility, SECTION_LABELS.sources);
    }
  }

  if (req.sections.includes('virtual_tables')) {
    await runSection(
      'virtual_tables',
      async () => {
        const meta = await getMeta();
        const kindMap = buildKindMap(meta);
        const hasSourceFilter = req.remoteSource !== undefined || req.sourceKind !== undefined;
        let sourceNames: string[] | undefined;
        if (hasSourceFilter) {
          sourceNames = filterRemoteSourceMeta(meta, {
            ...(req.remoteSource !== undefined ? { remoteSource: req.remoteSource } : {}),
            ...(req.sourceKind !== undefined ? { sourceKind: req.sourceKind } : {}),
          }).map((m) => m.remoteSource);
        }
        const result = await collectRemoteVirtualTables(pool, {
          ...(sourceNames !== undefined ? { sourceNames } : {}),
          ...(req.schema !== undefined ? { schema: req.schema } : {}),
          // 无源过滤时并入 SYS.VIRTUAL_TABLES 未映射的虚拟表（该视图可能漏行），避免漏报
          ...(hasSourceFilter ? {} : { includeUnmapped: true }),
          limit: req.limit,
        });
        const bySourceKind: Record<string, number> = {};
        for (const s of result.bySource) {
          const k = kindOf(kindMap, s.remoteSource);
          bySourceKind[k] = (bySourceKind[k] ?? 0) + s.count;
        }
        if (result.unmappedCount > 0) bySourceKind.UNMAPPED = result.unmappedCount;
        const items = result.items.map((it) => ({
          ...it,
          sourceKind: it.mapped && it.remoteSource !== null ? kindOf(kindMap, it.remoteSource) : 'UNMAPPED',
        }));
        return {
          count: result.count,
          mappedCount: result.mappedCount,
          unmappedCount: result.unmappedCount,
          bySourceKind,
          bySchema: result.bySchema,
          items,
          truncated: result.truncated,
        };
      },
      (v) => {
        report.virtualTables = v as RemoteSourceVirtualTablesReport;
      },
    );
    if (report.virtualTables) {
      addCaveat(
        caveats,
        'virtual_tables：映射来自 SYS.VIRTUAL_TABLES（虚拟表→remote source）；sourceKind 由 remote source 归类派生，无法归类的源记为 OTHER；仅出现在 SYS.TABLES 的虚拟表记为 UNMAPPED',
      );
      if (report.virtualTables.unmappedCount > 0) {
        addCaveat(
          caveats,
          `virtual_tables：有 ${report.virtualTables.unmappedCount} 张虚拟表不在 SYS.VIRTUAL_TABLES 中（sourceKind=UNMAPPED；实测部分源/适配器如 odbc 即使四段式新语法创建也无映射，并非仅旧语法）`,
        );
      }
      if (cachedMeta !== undefined && cachedMeta.length === 0 && !visibility.unfiltered) {
        addCaveat(
          caveats,
          'virtual_tables：当前账号看不到 SYS.REMOTE_SOURCES（缺少 CATALOG READ），无法判定 sourceKind（记为 OTHER/UNMAPPED）',
        );
      }
      if (report.virtualTables.truncated) {
        addCaveat(
          caveats,
          `virtual_tables：明细已按 limit=${req.limit} 截断（匹配总数 ${report.virtualTables.count}）`,
        );
      }
      if (report.virtualTables.count === 0) addEmptyCaveat(caveats, visibility, SECTION_LABELS.virtual_tables);
    }
  }

  if (req.sections.includes('connections')) {
    await runSection(
      'connections',
      async () => {
        const meta = await getMeta();
        const kindMap = buildKindMap(meta);
        const hasSourceFilter = req.remoteSource !== undefined || req.sourceKind !== undefined;
        let sourceNames: string[] | undefined;
        if (hasSourceFilter) {
          sourceNames = filterRemoteSourceMeta(meta, {
            ...(req.remoteSource !== undefined ? { remoteSource: req.remoteSource } : {}),
            ...(req.sourceKind !== undefined ? { sourceKind: req.sourceKind } : {}),
          }).map((m) => m.remoteSource);
        }
        const result = await collectRemoteConnections(pool, {
          ...(sourceNames !== undefined ? { sourceNames } : {}),
          limit: req.limit,
        });
        return {
          count: result.count,
          summary: result.summary.map((s) => ({ ...s, sourceKind: kindOf(kindMap, s.remoteSource) })),
          items: result.items.map((it) => ({ ...it, sourceKind: kindOf(kindMap, it.remoteSource) })),
          truncated: result.truncated,
        };
      },
      (v) => {
        report.connections = v as RemoteSourceConnectionsReport;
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

  if (Object.keys(sectionErrors).length > 0) report.sectionErrors = sectionErrors;
  // 状态说明仅在用户追问时（explain=true）返回，正常监控回执不带
  if (req.explain) report.explanations = { UNMAPPED: UNMAPPED_VIRTUAL_TABLE_EXPLANATION };
  report.summary = buildSummary(report);
  return report;
}

function addEmptyCaveat(caveats: string[], visibility: Visibility, label: string): void {
  const msg = emptyIsAmbiguous(0, visibility.unfiltered);
  if (msg) addCaveat(caveats, `${label}：${msg}`);
}

function kindText(byKind: Record<string, number>): string {
  const parts = Object.entries(byKind)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k} ${n}`);
  return parts.length > 0 ? `（${parts.join('/')}）` : '';
}

function buildSummary(report: RemoteSourceMonitorReport): string {
  const parts: string[] = [];
  if (report.sources) parts.push(`${report.sources.count} 个 remote source${kindText(report.sources.byKind)}`);
  if (report.virtualTables) {
    parts.push(`${report.virtualTables.count} 张虚拟表${kindText(report.virtualTables.bySourceKind)}`);
  }
  if (report.connections) {
    const byStatus = new Map<string, number>();
    for (const s of report.connections.summary) byStatus.set(s.status, (byStatus.get(s.status) ?? 0) + s.count);
    const statusText = [...byStatus.entries()].map(([k, v]) => `${k || 'UNKNOWN'} ${v}`).join('/');
    parts.push(`${report.connections.count} 条远端连接记录${statusText ? `（${statusText}）` : ''}`);
  }
  if (report.sectionErrors && Object.keys(report.sectionErrors).length > 0) {
    parts.push(`部分段失败（${Object.keys(report.sectionErrors).join(', ')}）`);
  }
  return parts.length > 0 ? `Remote Source 监控：${parts.join('；')}。` : 'Remote Source 监控：未返回任何段。';
}
