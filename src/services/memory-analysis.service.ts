/**
 * 当前内存占用明细（`hana_system_health` 的 `memoryDetail=true` 附加段）。
 *
 * 与 `memory.host` 规则的分工：规则回答"内存够不够、回收是否正常"，本模块回答"被谁占着"——
 * 按服务（SYS.M_SERVICE_MEMORY）与内存对象类别（SYS.M_MEMORY_OBJECTS）给出 TOP 占用，
 * 外加可回收性梯度（SYS.M_MEMORY_OBJECT_DISPOSITIONS）。
 *
 * 三态纪律沿用稳定性诊断族：监视视图在权限不足时可能**静默返回空集**，
 * 明细层取不到时必须写进 caveats——空数组不等于"没有占用"。
 * 明细只作读数、不参与判级，故取数失败不影响 verdict（与 health 的 metrics 层同口径）。
 *
 * 口径说明（实机核对，HANA 2.00.085）：
 * - Σ M_SERVICE_MEMORY.PHYSICAL_MEMORY_SIZE = HANA Cockpit 的 "Database Resident"（实测与 Cockpit 一致）；
 * - M_MEMORY_OBJECTS.TYPE 是**层级路径**（`Persistency/DataPages/RowStore`），父行与子行同时存在；
 *   `TYPE='/'` 是每个服务的根汇总行。按类别求和必须只取顶层类型，否则父子重复计数
 *   （实测全行求和约为根行合计的 2 倍以上）；
 * - 单位统一 GiB（1024³），与 health 其余读数一致。
 */

import type { HanaPool } from '../core/hana-client.js';
import { GIB, num, round } from '../core/num.js';
import { truncateWithNote } from '../core/text.js';
import { hanaErrorMessage } from '../core/hana-errors.js';

const toGiB = (bytes: unknown, d = 2): number => round(num(bytes) / GIB, d);

/** 单个服务的物理内存占用 */
export interface MemoryServiceUsage {
  host: string;
  service: string;
  /** 服务物理内存（GiB）；各服务之和即 Cockpit 的 Database Resident */
  physicalGiB: number;
  /** 服务总已用内存（GiB，TOTAL_MEMORY_USED_SIZE） */
  usedGiB: number;
  /** 占数据库驻留内存（Σ physical）的比例（%）；合计为 0 时是 -1 */
  physicalPctOfTotal: number;
  /** 服务有效分配上限（GiB，EFFECTIVE_ALLOCATION_LIMIT）；0 = 未提供 */
  effectiveLimitGiB: number;
}

/**
 * 内存对象按 TYPE 路径第一段的归因（"谁在吃内存"）。
 *
 * 实机结构：M_MEMORY_OBJECTS 的 TYPE 是**层级路径**（如 `Persistency/DataPages/RowStore`），
 * 父行与子行同时存在；`TYPE='/'` 是每个服务的根汇总行。故这里**只取顶层 TYPE**（路径第一段），
 * 既不把父子行相加（会重复计数），也不逐叶子列出（噪声太大）。顶层各类合计 = 根行合计。
 */
export interface MemoryObjectCategory {
  /** TYPE 路径第一段：AttributeEngine / Persistency / L / TREXCache … */
  category: string;
  sizeGiB: number;
  /** 不可换出（GiB）——行存数据页天然不可换出，只作读数 */
  nonSwappableGiB: number;
  objectCount: number;
  /** 自实例启动起累计的内存分配失败次数 */
  putFailures: number;
  /** 自实例启动起累计的收缩失败次数 */
  failedShrinks: number;
  /** 占内存对象总占用（TYPE='/' 根行合计）的比例（%） */
  sizePctOfAttributed: number;
}

/** 可回收性梯度（SAP 官方内存压力口径；越靠右越"钉死"） */
export interface MemoryDispositions {
  temporaryGiB: number;
  pageLoadableColumnsGiB: number;
  earlyUnloadGiB: number;
  shortTermGiB: number;
  midTermGiB: number;
  longTermGiB: number;
  nonSwappableGiB: number;
  shrinkableGiB: number;
}

/** memoryDetail=true 时附在报告顶层的内存占用明细 */
export interface MemoryAnalysis {
  /** 对象类别明细条数上限（来自 thresholds.topN；服务明细不截断） */
  topN: number;
  /** 数据库驻留内存（Σ 各服务 PHYSICAL_MEMORY_SIZE，GiB） */
  databaseResidentGiB: number;
  /** 全部服务的占用（按物理内存降序；服务通常只有个位数，故不按 topN 截断） */
  services: MemoryServiceUsage[];
  /** 按内存对象大小降序的类别归因（最多 topN 条；按 TYPE 路径第一段聚合，父子不重复计数） */
  objectCategories: MemoryObjectCategory[];
  /** 内存对象总占用（TYPE='/' 根行合计，GiB；无根行时退回顶层类别合计） */
  attributedGiB: number;
  /** 可回收性梯度；未开启 includeDispositions 或取不到时省略 */
  dispositions?: MemoryDispositions;
  /** 一句话摘要（可直接读） */
  summary: string;
  /** 明细层的取数情况：哪一层没读到、为什么（空数组 = 全部读到） */
  caveats: string[];
}

/** 把查询异常压成一句可读原因（与 health 的留痕文案同口径） */
function errorText(e: unknown): string {
  return truncateWithNote(hanaErrorMessage(e), 120, 'none');
}

/**
 * 内存对象层的总量与计数器。
 *
 * **口径是唯一实现**：M_MEMORY_OBJECTS.TYPE 是层级路径，父行、子行与根行同时存在；
 * 全行相加会重复计数（实测全行相加可达真实值的 3 倍以上）。故优先取 `TYPE='/'` 根行
 * （每个服务一行，求和即总量），根行缺失时退回“顶层 TYPE”（不含 `/` 的路径第一段，同样不重复）。
 */
export interface MemoryObjectTotals {
  /** 实际采用的口径：root=TYPE='/' 根行；top=顶层 TYPE（根行缺失时的兜底） */
  level: 'root' | 'top';
  /** 参与聚合的行数（root/top 口径下的底层行数，不是视图总行数） */
  rows: number;
  sizeBytes: number;
  nonSwappableBytes: number;
  swappableBytes: number;
  putCount: number;
  putFailures: number;
  getHits: number;
  getMisses: number;
  evictCount: number;
  tempEvictCount: number;
  failedShrinks: number;
  shrinkCount: number;
}

interface ObjectTotalsRow {
  N: unknown;
  SIZE: unknown;
  NOSWAP: unknown;
  SWAP: unknown;
  PUTS: unknown;
  PUTFAIL: unknown;
  HIT: unknown;
  MISS: unknown;
  EVICT: unknown;
  TEVICT: unknown;
  FSHRINK: unknown;
  SHRINK: unknown;
}

function objectTotalsSql(where: string): string {
  return `SELECT SUM(OBJECT_SIZE) AS SIZE, SUM(NON_SWAPPABLE_SIZE) AS NOSWAP, SUM(SWAPPABLE_SIZE) AS SWAP,
                 SUM(PUT_COUNT) AS PUTS, SUM(PUT_FAILURE_COUNT) AS PUTFAIL,
                 SUM(GET_HIT_COUNT) AS HIT, SUM(GET_MISS_COUNT) AS MISS,
                 SUM(EVICT_COUNT) AS EVICT, SUM(TEMP_EVICT_COUNT) AS TEVICT,
                 SUM(FAILED_SHRINK_COUNT) AS FSHRINK, SUM(SHRINK_COUNT) AS SHRINK,
                 COUNT(*) AS N
          FROM SYS.M_MEMORY_OBJECTS ${where}`;
}

function mapTotals(level: 'root' | 'top', r: ObjectTotalsRow): MemoryObjectTotals {
  return {
    level,
    rows: num(r.N),
    sizeBytes: num(r.SIZE),
    nonSwappableBytes: num(r.NOSWAP),
    swappableBytes: num(r.SWAP ?? 0),
    putCount: num(r.PUTS),
    putFailures: num(r.PUTFAIL),
    getHits: num(r.HIT),
    getMisses: num(r.MISS),
    evictCount: num(r.EVICT),
    tempEvictCount: num(r.TEVICT),
    failedShrinks: num(r.FSHRINK),
    shrinkCount: num(r.SHRINK),
  };
}

/** 取内存对象层总量（根行优先，顶层 TYPE 兜底）；两层都没有数据时返回 undefined。 */
export async function readMemoryObjectTotals(pool: HanaPool): Promise<MemoryObjectTotals | undefined> {
  const root = await pool.query<ObjectTotalsRow>(objectTotalsSql(`WHERE TYPE = '/'`));
  if (num(root[0]?.N) > 0) return mapTotals('root', root[0]);
  const top = await pool.query<ObjectTotalsRow>(objectTotalsSql(`WHERE TYPE IS NULL OR TYPE NOT LIKE '%/%'`));
  if (num(top[0]?.N) > 0) return mapTotals('top', top[0]);
  return undefined;
}

async function collectServices(
  pool: HanaPool,
  caveats: string[],
): Promise<{ services: MemoryServiceUsage[]; totalGiB: number }> {
  try {
    const rows = await pool.query<{
      HOST: string;
      SERVICE_NAME: string;
      PHYSICAL_MEMORY_SIZE: unknown;
      TOTAL_MEMORY_USED_SIZE: unknown;
      EFFECTIVE_ALLOCATION_LIMIT: unknown;
    }>(
      `SELECT HOST, SERVICE_NAME, PHYSICAL_MEMORY_SIZE, TOTAL_MEMORY_USED_SIZE, EFFECTIVE_ALLOCATION_LIMIT
       FROM SYS.M_SERVICE_MEMORY
       ORDER BY PHYSICAL_MEMORY_SIZE DESC`,
    );
    if (rows.length === 0) {
      // 受限权限档实测该视图可能返回 0 行而不是报错：空集不等于"没有服务占用"。
      caveats.push('按服务内存明细为空（SYS.M_SERVICE_MEMORY 返回 0 行）——可能是权限过滤，不能据此认为没有服务占用。');
      return { services: [], totalGiB: 0 };
    }
    const totalBytes = rows.reduce((sum, r) => sum + num(r.PHYSICAL_MEMORY_SIZE), 0);
    return {
      services: rows.map((r) => ({
        host: r.HOST ?? '',
        service: r.SERVICE_NAME ?? '',
        physicalGiB: toGiB(r.PHYSICAL_MEMORY_SIZE),
        usedGiB: toGiB(r.TOTAL_MEMORY_USED_SIZE),
        physicalPctOfTotal: totalBytes > 0 ? round((num(r.PHYSICAL_MEMORY_SIZE) / totalBytes) * 100, 1) : -1,
        effectiveLimitGiB: toGiB(r.EFFECTIVE_ALLOCATION_LIMIT),
      })),
      totalGiB: toGiB(totalBytes),
    };
  } catch (e) {
    caveats.push(`按服务内存明细不可读（${errorText(e)}）。`);
    return { services: [], totalGiB: 0 };
  }
}

async function collectObjectCategories(
  pool: HanaPool,
  caveats: string[],
): Promise<{ categories: MemoryObjectCategory[]; attributedGiB: number }> {
  try {
    const rows = await pool.query<{
      TYPE: string | null;
      SIZE: unknown;
      NOSWAP: unknown;
      OBJCOUNT: unknown;
      PUTFAIL: unknown;
      FSHRINK: unknown;
    }>(
      // TYPE 是层级路径且父行、子行同时存在（实测全行求和明显高于真正的总量）。
      // 故先按 TYPE 取全量分组，再在 JS 里只保留**顶层类型**（路径第一段）——子行的大小已包含在父行里。
      // 总量取 TYPE='/' 根行合计；顶层各类之和与根行一致，可直接作为归因。
      `SELECT TYPE, SUM(OBJECT_SIZE) AS SIZE, SUM(NON_SWAPPABLE_SIZE) AS NOSWAP,
              SUM(OBJECT_COUNT) AS OBJCOUNT, SUM(PUT_FAILURE_COUNT) AS PUTFAIL,
              SUM(FAILED_SHRINK_COUNT) AS FSHRINK
       FROM SYS.M_MEMORY_OBJECTS
       GROUP BY TYPE`,
    );
    if (rows.length === 0) {
      caveats.push(
        '内存对象类别归因为空（SYS.M_MEMORY_OBJECTS 无明细行）——可能是权限过滤，不能据此认为对象层没有占用。',
      );
      return { categories: [], attributedGiB: 0 };
    }

    let rootBytes = 0;
    const topRows: Array<{
      type: string;
      size: number;
      noswap: number;
      objCount: number;
      putFail: number;
      fshrink: number;
    }> = [];
    for (const r of rows) {
      const type = r.TYPE;
      if (type === '/') {
        rootBytes += num(r.SIZE);
        continue;
      }
      if (type == null) {
        // 理论上不会出现；真出现时单独归一类，不能静默丢量
        topRows.push({
          type: '（未分类）',
          size: num(r.SIZE),
          noswap: num(r.NOSWAP),
          objCount: num(r.OBJCOUNT),
          putFail: num(r.PUTFAIL),
          fshrink: num(r.FSHRINK),
        });
        continue;
      }
      // 只留顶层类型：含 "/" 的是子行（大小已计入父行，再加会重复计数）
      if (type.includes('/')) continue;
      topRows.push({
        type,
        size: num(r.SIZE),
        noswap: num(r.NOSWAP),
        objCount: num(r.OBJCOUNT),
        putFail: num(r.PUTFAIL),
        fshrink: num(r.FSHRINK),
      });
    }

    if (topRows.length === 0) {
      caveats.push('内存对象类别归因为空（视图只有 TYPE="/" 根行或无可识别的顶层类型）。');
      return { categories: [], attributedGiB: toGiB(rootBytes) };
    }

    const topSum = topRows.reduce((sum, r) => sum + r.size, 0);
    const attributedBytes = rootBytes > 0 ? rootBytes : topSum;
    if (rootBytes === 0) {
      caveats.push('未找到 TYPE="/" 根行，内存对象合计改由顶层类别求和。');
    } else if (Math.abs(rootBytes - topSum) / rootBytes > 0.005) {
      caveats.push(
        `TYPE="/" 根行合计 ${toGiB(rootBytes)} GiB 与顶层类别合计 ${toGiB(topSum)} GiB 相差超过 0.5%；` +
          '百分比按根行合计计算，归因可能有遗漏。',
      );
    }

    topRows.sort((a, b) => b.size - a.size);
    return {
      categories: topRows.map((r) => ({
        category: r.type,
        sizeGiB: toGiB(r.size),
        nonSwappableGiB: toGiB(r.noswap),
        objectCount: r.objCount,
        putFailures: r.putFail,
        failedShrinks: r.fshrink,
        sizePctOfAttributed: attributedBytes > 0 ? round((r.size / attributedBytes) * 100, 1) : -1,
      })),
      attributedGiB: toGiB(attributedBytes),
    };
  } catch (e) {
    caveats.push(`内存对象类别归因不可读（${errorText(e)}）。`);
    return { categories: [], attributedGiB: 0 };
  }
}

async function collectDispositions(pool: HanaPool, caveats: string[]): Promise<MemoryDispositions | undefined> {
  try {
    const rows = await pool.query<Record<string, unknown>>(
      `SELECT SUM(TEMPORARY_OBJECT_SIZE) AS TEMP, SUM(PAGE_LOADABLE_COLUMNS_OBJECT_SIZE) AS PAGELOAD,
              SUM(EARLY_UNLOAD_OBJECT_SIZE) AS EARLY, SUM(SHORT_TERM_OBJECT_SIZE) AS SHORT,
              SUM(MID_TERM_OBJECT_SIZE) AS MID, SUM(LONG_TERM_OBJECT_SIZE) AS LONG,
              SUM(NON_SWAPPABLE_OBJECT_SIZE) AS NOSWAP, SUM(SHRINKABLE_OBJECT_SIZE) AS SHRINK
       FROM SYS.M_MEMORY_OBJECT_DISPOSITIONS`,
    );
    const d = rows[0];
    const keys = ['TEMP', 'PAGELOAD', 'EARLY', 'SHORT', 'MID', 'LONG', 'NOSWAP', 'SHRINK'];
    if (!d || keys.every((k) => d[k] === null || d[k] === undefined)) {
      caveats.push('内存可回收性梯度为空（SYS.M_MEMORY_OBJECT_DISPOSITIONS 无数据或全部为 NULL）。');
      return undefined;
    }
    return {
      temporaryGiB: toGiB(d.TEMP),
      pageLoadableColumnsGiB: toGiB(d.PAGELOAD),
      earlyUnloadGiB: toGiB(d.EARLY),
      shortTermGiB: toGiB(d.SHORT),
      midTermGiB: toGiB(d.MID),
      longTermGiB: toGiB(d.LONG),
      nonSwappableGiB: toGiB(d.NOSWAP),
      shrinkableGiB: toGiB(d.SHRINK),
    };
  } catch (e) {
    caveats.push(`内存可回收性梯度不可读（${errorText(e)}）。`);
    return undefined;
  }
}

/** 一句话摘要：先给数据库驻留内存与最大服务，再给对象归因的头号类别 */
function buildSummary(
  databaseResidentGiB: number,
  services: MemoryServiceUsage[],
  attributedGiB: number,
  categories: MemoryObjectCategory[],
): string {
  const parts: string[] = [];
  if (services.length > 0) {
    const top = services[0];
    const pct = top.physicalPctOfTotal >= 0 ? `，占 ${top.physicalPctOfTotal}%` : '';
    parts.push(
      `数据库驻留内存 ${databaseResidentGiB} GiB（${services.length} 个服务；最大 ${top.service} ` +
        `${top.physicalGiB} GiB${pct}）`,
    );
  } else {
    parts.push('按服务内存明细未取到');
  }
  if (categories.length > 0) {
    const top = categories[0];
    const pct = top.sizePctOfAttributed >= 0 ? `，占 ${top.sizePctOfAttributed}%` : '';
    parts.push(`内存对象总占用 ${attributedGiB} GiB（最大 ${top.category} ${top.sizeGiB} GiB${pct}）`);
  } else {
    parts.push('内存对象归因未取到');
  }
  return parts.join('；');
}

/**
 * 收集当前内存占用明细。三层各自独立取数、各自留 caveat：任一视图不可读都不影响其余层。
 *
 * @param topN 对象类别明细的条数上限（与 health 其余排行榜共用 thresholds.topN）；
 *             服务明细不截断——服务通常只有个位数，截断反而看不到小服务。
 */
/** collectMemoryAnalysis 的可选开关 */
export interface MemoryAnalysisOptions {
  /**
   * true=查询内存可回收性梯度（SYS.M_MEMORY_OBJECT_DISPOSITIONS）。
   *
   * **默认关闭**：该视图在部分实例（实测）上会长时间挂起——连 `SELECT * ... LIMIT 1`
   * 都超过 25 秒且无法被驱动的语句超时中断；在 health 的每次内存检查里默认查它会让整个
   * 工具不可用。确认目标实例可查时再显式开启。
   */
  includeDispositions?: boolean;
}

/**
 * 收集当前内存占用明细。三层各自独立取数、各自留 caveat：任一视图不可读都不影响其余层。
 *
 * @param topN 对象类别明细的条数上限（与 health 其余排行榜共用 thresholds.topN）；
 *             服务明细不截断——服务通常只有个位数，截断反而看不到小服务。
 * @param opts includeDispositions=true 才查询可回收性梯度（默认关闭，原因见选项注释）。
 */
export async function collectMemoryAnalysis(
  pool: HanaPool,
  topN: number,
  opts: MemoryAnalysisOptions = {},
): Promise<MemoryAnalysis> {
  const caveats: string[] = [];
  const { services, totalGiB } = await collectServices(pool, caveats);
  const { categories, attributedGiB } = await collectObjectCategories(pool, caveats);
  let dispositions: MemoryDispositions | undefined;
  if (opts.includeDispositions === true) {
    dispositions = await collectDispositions(pool, caveats);
  } else {
    caveats.push(
      '未查询内存可回收性梯度（SYS.M_MEMORY_OBJECT_DISPOSITIONS）：该视图在部分实例上会长时间挂起，' +
        '默认跳过；确认实例可查时用 includeDispositions=true 显式开启。',
    );
  }

  const shownCategories = categories.slice(0, topN);
  if (categories.length > shownCategories.length) {
    caveats.push(`对象类别明细已截断为前 ${topN} 个（共 ${categories.length} 个）；可用 thresholds.topN 调大。`);
  }

  return {
    topN,
    databaseResidentGiB: totalGiB,
    services,
    objectCategories: shownCategories,
    attributedGiB,
    ...(dispositions ? { dispositions } : {}),
    summary: buildSummary(totalGiB, services, attributedGiB, shownCategories),
    caveats,
  };
}
