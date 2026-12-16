/**
 * hana_sda_monitor 服务层：SDA 数据联邦监控（只读系统视图，**仅 SDA 域**）。
 *
 * SDA 与 SDI 不是简单的增强关系：remote source 元数据共用，但运行时归属不同。
 * 本工具只覆盖归类为 **SDA**（LOCATION=indexserver 且非 `_SYS_*` 系统内部源）的 remote source：
 * - virtual_tables：SYS.VIRTUAL_TABLES 中 remote source 归类为 SDA 的虚拟表（含远端坐标）
 * - connections：SYS.M_REMOTE_CONNECTIONS（仅 SDA 源）
 * - statements：SYS.M_REMOTE_STATEMENTS（仅 SDA 源；最近远端语句；wallSeconds 兜底耗时）
 * - adapters：SYS.ADAPTERS/ADAPTER_LOCATIONS/ADAPTER_CAPABILITIES 中 location=indexserver 的内置 SDA 适配器
 *
 * 不包含：remote source 公共清单（hana_remote_source_monitor）、SDI 的订阅/复制/DP Agent 统计与适配器
 * （hana_sdi_monitor）。口径：监视视图按调用者权限行级过滤，visibility/caveats 如实说明。
 */

import type { HanaPool } from '../core/hana-client.js';
import { HanaBusinessError, normalizeHanaError } from '../core/errors.js';
import { isSafeRuntimeName, isSafeToolSchemaId } from '../core/sql.js';
import { probeVisibility, emptyIsAmbiguous, type Visibility } from './visibility.service.js';
import { addCaveat, reportCheckedAt, type DiagnosticReportBase } from './health.rules.js';
import {
  UNMAPPED_VIRTUAL_TABLE_EXPLANATION,
  filterRemoteSourceMeta,
  listRemoteSourceMeta,
  type RemoteSourceMeta,
} from './remote-source.service.js';
import {
  collectRemoteAdapters,
  collectRemoteConnections,
  collectRemoteStatements,
  collectRemoteVirtualTables,
  monitorLimitOf,
  type RemoteAdaptersResult,
  type RemoteConnectionsResult,
  type RemoteStatementsResult,
  type RemoteVirtualTablesResult,
} from './remote-runtime.service.js';

export type SdaMonitorSection = 'virtual_tables' | 'connections' | 'statements' | 'adapters';

export const ALL_SDA_MONITOR_SECTIONS: readonly SdaMonitorSection[] = [
  'virtual_tables',
  'connections',
  'statements',
  'adapters',
];

const MAX_HOURS = 24 * 30;

export interface SdaMonitorArgs {
  sections?: string[];
  remoteSource?: string;
  schema?: string;
  adapter?: string;
  hours?: number;
  limit?: number;
  includeSql?: boolean;
  explain?: boolean;
}

export interface SdaMonitorRequest {
  sections: SdaMonitorSection[];
  remoteSource?: string;
  schema?: string;
  adapter?: string;
  hours?: number;
  limit: number;
  includeSql: boolean;
  explain: boolean;
}

const trimmed = (v: string | undefined): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
};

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
  const limit = monitorLimitOf(args.limit);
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
      explain: args.explain === true,
    },
  };
}

export interface SdaMonitorReport extends DiagnosticReportBase {
  filters: {
    remoteSource?: string;
    schema?: string;
    adapter?: string;
    hours?: number;
    limit: number;
    includeSql: boolean;
    explain: boolean;
  };
  sectionErrors?: Record<string, string>;
  /** 监控结果中出现的状态说明（如 UNMAPPED 的原因） */
  explanations?: { UNMAPPED?: string };
  virtualTables?: RemoteVirtualTablesResult;
  connections?: RemoteConnectionsResult;
  statements?: RemoteStatementsResult;
  adapters?: RemoteAdaptersResult;
}

const SECTION_LABELS: Record<SdaMonitorSection, string> = {
  virtual_tables: 'SDA 虚拟表',
  connections: 'SDA 远端连接',
  statements: 'SDA 最近远端语句',
  adapters: 'SDA 适配器',
};

/** 按 remoteSource（大小写不敏感）筛出 SDA 源名称集合 */
function sdaSourceNamesOf(meta: readonly RemoteSourceMeta[], remoteSource: string | undefined): string[] {
  let list = filterRemoteSourceMeta(meta, { sourceKind: 'SDA' });
  if (remoteSource !== undefined) {
    const wanted = remoteSource.toUpperCase();
    list = list.filter((m) => m.remoteSource.toUpperCase() === wanted);
  }
  return list.map((m) => m.remoteSource);
}

/**
 * 执行 SDA 监控。单段查询失败不拖垮整份报告：失败段写入 sectionErrors 并追加 caveat。
 * 指定了非 SDA（SDI/SYSTEM）remoteSource 时直接报错，避免把别的域的源混入 SDA 结果。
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
      explain: req.explain,
    },
  };

  let cachedMeta: RemoteSourceMeta[] | undefined;
  const getMeta = async (): Promise<RemoteSourceMeta[]> => (cachedMeta ??= await listRemoteSourceMeta(pool));

  // 远程源过滤值不属于 SDA 域时明确拒绝（防止 SDI / 系统内部源混入 SDA 监控）
  if (req.remoteSource !== undefined) {
    try {
      const meta = await getMeta();
      const wanted = req.remoteSource.toUpperCase();
      const hit = meta.find((m) => m.remoteSource.toUpperCase() === wanted);
      if (hit && hit.sourceKind !== 'SDA') {
        throw new HanaBusinessError(
          `remoteSource ${hit.remoteSource} 属于 ${hit.sourceKind}（不是 SDA 源），SDA 监控不包含该源；` +
            `SDI 源请用 hana_sdi_monitor，remote source 公共元数据请用 hana_remote_source_monitor`,
          'INVALID_OBJECT_NAME',
        );
      }
    } catch (e) {
      if (e instanceof HanaBusinessError) throw e;
      // 元数据查询失败留给各段分别记录（sectionErrors）
    }
  }

  const runSection = async <T>(
    section: SdaMonitorSection,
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

  const sdaNames = async (): Promise<string[]> => sdaSourceNamesOf(await getMeta(), req.remoteSource);
  let virtualTablesUnclassified = false;

  if (req.sections.includes('virtual_tables')) {
    await runSection(
      'virtual_tables',
      async () => {
        if (req.remoteSource === undefined) {
          const meta = await getMeta();
          const sdaNames = sdaSourceNamesOf(meta, undefined);
          // 元数据不可见（缺 CATALOG READ）时无法判定 SDA/SDI 归类：退回展示全部可见虚拟表并明确标注
          if (sdaNames.length === 0 && meta.length === 0 && !visibility.unfiltered) {
            virtualTablesUnclassified = true;
            return collectRemoteVirtualTables(pool, {
              ...(req.schema !== undefined ? { schema: req.schema } : {}),
              includeUnmapped: true,
              limit: req.limit,
            });
          }
          return collectRemoteVirtualTables(pool, {
            sourceNames: sdaNames,
            ...(req.schema !== undefined ? { schema: req.schema } : {}),
            // 未按 remoteSource 过滤时并入无映射虚拟表（SYS.VIRTUAL_TABLES 可能漏行：实测 SPS08 上 odbc 源即使四段式新语法创建也无映射）
            includeUnmapped: true,
            limit: req.limit,
          });
        }
        return collectRemoteVirtualTables(pool, {
          sourceNames: await sdaNames(),
          ...(req.schema !== undefined ? { schema: req.schema } : {}),
          limit: req.limit,
        });
      },
      (v) => {
        report.virtualTables = v;
      },
    );
    if (report.virtualTables) {
      if (virtualTablesUnclassified) {
        addCaveat(
          caveats,
          'virtual_tables：当前账号看不到 SYS.REMOTE_SOURCES（缺少 CATALOG READ），无法判定 SDA/SDI 归类；已返回全部可见虚拟表（可能包含 SDI 源虚拟表），仅作可见性参考',
        );
      } else {
        addCaveat(
          caveats,
          'virtual_tables：映射来自 SYS.VIRTUAL_TABLES，仅包含 remote source 归类为 SDA 的虚拟表与无映射虚拟表（sourceKind=UNMAPPED）；已映射到 SDI 源与 SYSTEM（_SYS_*）源的虚拟表不在此列表',
        );
      }
      if (report.virtualTables.unmappedCount > 0) {
        addCaveat(
          caveats,
          `virtual_tables：有 ${report.virtualTables.unmappedCount} 张虚拟表不在 SYS.VIRTUAL_TABLES 中（无 remote source 映射，实测部分源/适配器如 odbc 即使四段式新语法创建也无映射）；未指定 remoteSource 时按 UNMAPPED 计入清单`,
        );
      }
      if (req.remoteSource !== undefined) {
        addCaveat(
          caveats,
          'virtual_tables：指定 remoteSource 时仅返回 SYS.VIRTUAL_TABLES 中有映射的虚拟表；无映射（UNMAPPED）虚拟表无法归属到具体 remote source，未计入本过滤结果（可改用 schema 过滤或省略 remoteSource 查看）',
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
      async () => collectRemoteConnections(pool, { sourceNames: await sdaNames(), limit: req.limit }),
      (v) => {
        report.connections = v;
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
      async () =>
        collectRemoteStatements(pool, {
          sourceNames: await sdaNames(),
          ...(req.hours !== undefined ? { hours: req.hours } : {}),
          limit: req.limit,
          includeSql: req.includeSql,
        }),
      (v) => {
        report.statements = v;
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

  if (req.sections.includes('adapters')) {
    await runSection(
      'adapters',
      async () =>
        collectRemoteAdapters(pool, {
          location: 'indexserver',
          ...(req.adapter !== undefined ? { adapterFilter: req.adapter } : {}),
          limit: req.limit,
        }),
      (v) => {
        report.adapters = v;
      },
    );
    if (report.adapters) {
      addCaveat(
        caveats,
        'adapters：仅列出 location=indexserver 的内置 SDA 适配器；agent 侧 SDI 适配器见 hana_sdi_monitor',
      );
      if (report.adapters.count === 0) addEmptyCaveat(caveats, visibility, SECTION_LABELS.adapters);
      if (report.adapters.capabilityDetailsTruncated) {
        addCaveat(caveats, `adapters：capabilityDetails 已按 limit=${req.limit} 截断`);
      }
    }
  }

  if (Object.keys(sectionErrors).length > 0) report.sectionErrors = sectionErrors;
  // 明确监控域边界（无论本次选了哪些段）
  addCaveat(
    caveats,
    'SDA 监控仅涵盖 SDA remote source（LOCATION=indexserver 且非 _SYS_* 系统源）；SDI 源见 hana_sdi_monitor，remote source 公共元数据见 hana_remote_source_monitor',
  );
  // 状态说明仅在用户追问时（explain=true）返回，正常监控回执不带
  if (req.explain) report.explanations = { UNMAPPED: UNMAPPED_VIRTUAL_TABLE_EXPLANATION };
  report.summary = buildSummary(report, virtualTablesUnclassified);
  return report;
}

function addEmptyCaveat(caveats: string[], visibility: Visibility, label: string): void {
  const msg = emptyIsAmbiguous(0, visibility.unfiltered);
  if (msg) addCaveat(caveats, `${label}：${msg}`);
}

function statusCounts(summary: { status: string; count: number }[]): string {
  const byStatus = new Map<string, number>();
  for (const s of summary) byStatus.set(s.status, (byStatus.get(s.status) ?? 0) + s.count);
  return [...byStatus.entries()].map(([k, v]) => `${k || 'UNKNOWN'} ${v}`).join('/');
}

function buildSummary(report: SdaMonitorReport, virtualTablesUnclassified: boolean): string {
  const parts: string[] = [];
  if (report.virtualTables) {
    if (virtualTablesUnclassified) {
      parts.push(`${report.virtualTables.count} 张可见虚拟表（未能按 SDA 归类）`);
    } else {
      const unmapped =
        report.virtualTables.unmappedCount > 0
          ? `（其中 ${report.virtualTables.unmappedCount} 张未映射 remote source）`
          : '';
      parts.push(`${report.virtualTables.count} 张 SDA 虚拟表${unmapped}`);
    }
  }
  if (report.connections) {
    const st = statusCounts(report.connections.summary);
    parts.push(`${report.connections.count} 条 SDA 远端连接记录${st ? `（${st}）` : ''}`);
  }
  if (report.statements) {
    const st = statusCounts(report.statements.summary);
    parts.push(`${report.statements.count} 条 SDA 远端语句${st ? `（${st}）` : ''}`);
  }
  if (report.adapters) parts.push(`${report.adapters.count} 个 SDA adapter`);
  if (report.sectionErrors && Object.keys(report.sectionErrors).length > 0) {
    parts.push(`部分段失败（${Object.keys(report.sectionErrors).join(', ')}）`);
  }
  return parts.length > 0 ? `SDA 监控：${parts.join('；')}。` : 'SDA 监控：未返回任何段。';
}
