/**
 * 表存储画像服务（hana_table_storage）。
 *
 * 数据源：
 * - `SYS.M_CS_TABLES`——**一行是一个分区**（行数 = 表数 × 分区数），查询必须先在 SQL 侧按
 *   (SCHEMA_NAME, TABLE_NAME) 聚合再排序，否则取到的是"最大的分区"而非"最大的表"（实测聚合约 1.3 秒）。
 * - `SYS.M_TABLE_PERSISTENCE_STATISTICS`——**磁盘占用口径**（`DISK_SIZE`）；只对 top-N 二次查询，
 *   不与主查询 join（避免两次全表扫描叠加）。
 *
 * 三个实测口径：
 * 1. `M_TABLES.TABLE_SIZE` 不是磁盘占用（与 M_CS_TABLES 内存总量相同），磁盘只能取 `DISK_SIZE`；
 * 2. 热度用 `M_CS_TABLES.READ_COUNT/WRITE_COUNT`（`M_TABLE_STATISTICS.SELECT_COUNT` 实测恒 0，未采集）；
 * 3. 碎片率 = delta/总量，小表比值是噪声（不到 1 MiB 的表可超 50%），fragmentation 模式用
 *    `minSizeMiB` 过滤，否则排行榜会被小表占满。
 *
 * 隐私/性能边界：`M_TABLE_PARTITIONS` 逐分区查询实测 13.6 秒，**不使用**；逐分区明细改从
 * `M_CS_TABLES` 取（实测 19 个分区 81ms）。
 */

import type { HanaPool } from '../core/hana-client.js';
import { MIB, num, round } from '../core/num.js';
import { truncateWithNote } from '../core/text.js';
import { isSafeToolSchemaId, isSafeToolTableName } from '../core/sql.js';
import { HanaBusinessError } from '../core/errors.js';
import { logger } from '../core/logger.js';
import { probeVisibility, emptyIsAmbiguous, type Visibility } from './visibility.service.js';
import { addCaveat, reportCheckedAt, type DiagnosticReportBase } from './health.rules.js';

/**
 * 画像口径。
 *
 * 前五种以**表**为单位（一行一张表）；`column` / `index` 下钻一层，
 * 分别以**列**和**索引**为单位，返回在 `columns` / `indexes` 字段里（形状不同，故不复用 `rows`）。
 */
export type StorageMode =
  | 'memory'
  | 'disk'
  | 'fragmentation'
  | 'hotness'
  | 'partition'
  | 'growth'
  | 'column'
  | 'index';
export const ALL_MODES: readonly StorageMode[] = [
  'memory',
  'disk',
  'fragmentation',
  'hotness',
  'partition',
  'growth',
  'column',
  'index',
];

/**
 * BW 表分类（`M_TABLE_PARTITIONS` 的 `GROUP_TYPE`/`SUBTYPE`，实测为**表级**属性：全库无表出现两种分类）。
 * 同一个 BW 对象在 HANA 上是一组物理表，光看表名分不清谁是谁（如同一 aDSO 的活动表
 * `/BIC/AZDEMO19` 与入站队列 `/BIC/AZDEMO20`）：
 *   BW_DSO / ACTIVE ← aDSO 活动数据表（业务上"真正的那张表"）；QUEUE ← 入站队列（delta 侧，随时清空）；
 *   CHANGE_LOG ← 变更日志；BW_PSA / PSA ← 持久暂存区；BW_CUBE / FACT_IMO ← InfoCube 事实表。
 * ⚠ 只看 `SUBTYPE` 不够：入站队列与活动表可能同名不同后缀，必须靠分类区分。
 */
export interface BwClass {
  /** 如 BW_DSO / BW_PSA / BW_CUBE；非 BW 表为空串 */
  groupType: string;
  /** 如 ACTIVE / QUEUE / CHANGE_LOG / PSA / FACT_IMO；非 BW 表为空串 */
  subtype: string;
  /** BW 对象名（aDSO/PSA/Cube 的业务名），如 ZDEMO19 */
  object: string;
}

/** subtype 参数取值（'ALL' = 不过滤） */
export const ALL_SUBTYPES = [
  'ALL',
  'ACTIVE',
  'QUEUE',
  'CHANGE_LOG',
  'PSA',
  'FACT_IMO',
  'FACT_E',
  'FACT_F',
  'ERROR_STACK',
] as const;

/** 默认只看活动表（含 InfoCube 事实表这类"活动数据"侧；未分类的表照常列出，非 BW 系统不受影响） */
const DEFAULT_SUBTYPE = 'ACTIVE';

/** 判定某分类是否属于"活动数据侧" */
function isActiveLike(subtype: string): boolean {
  return subtype.startsWith('ACTIVE') || subtype === 'FACT_IMO';
}

export interface StorageRequest {
  mode: StorageMode;
  /** 限定 schema（可选；不传则统计当前用户可见的全部 schema） */
  schema?: string;
  /** 限定单表（可选）。所有口径下都是过滤器 */
  table?: string;
  topN: number;
  /** fragmentation 模式下忽略小于该体积（MiB）的表，避免小表的噪声 */
  minSizeMiB: number;
  /**
   * 仅 growth 模式：回溯窗口（小时）。窗口起点取**不晚于** `CURRENT_TIMESTAMP - hours` 的最近
   * 表级磁盘快照（统计服务实测约 6 小时一个快照），终点取最新快照。
   */
  hours?: number;
  /**
   * 按 BW 分类过滤（仅 partition 模式与单表查询有意义）。省略 = 按默认 'ACTIVE' 过滤
   * （未分类/非 BW 表照常列出）；显式指定则严格匹配。'ALL' = 不过滤。其余取值见 ALL_SUBTYPES。
   */
  subtype?: string;
}

/** growth 模式默认回溯 7 天（BWP 事件的最小可用窗口；也可显式传 hours） */
export const DEFAULT_GROWTH_HOURS = 7 * 24;
/** growth 窗口上限（与趋势一致，超过保留期没有意义） */
export const MAX_GROWTH_HOURS = 24 * 90;

/** growth 模式的一行：表级磁盘占用在窗口首尾的变化（MiB） */
export interface GrowthRow {
  schema: string;
  table: string;
  /** 窗口起点快照的磁盘占用（MiB） */
  startMiB: number;
  /** 最新快照的磁盘占用（MiB） */
  endMiB: number;
  /** end - start（MiB）；仅返回 >0 的增长表 */
  deltaMiB: number;
  /** 相对起点增幅（%）；起点为 0 时为 null */
  deltaPct: number | null;
}

/** 表级画像的一行 */
export interface TableStorageRow {
  schema: string;
  table: string;
  /** 内存占用（M_CS_TABLES.MEMORY_SIZE_IN_TOTAL），**MiB** */
  memoryMiB: number;
  mainMiB: number;
  deltaMiB: number;
  /** 磁盘占用（M_TABLE_PERSISTENCE_STATISTICS.DISK_SIZE），**MiB**；取不到时为 null */
  diskMiB: number | null;
  /** delta 内存占总量之比（%）——碎片化的内存口径 */
  fragmentationPct: number;
  /** 分区数（M_CS_TABLES 里该表的行数，即 COUNT(DISTINCT PART_ID)） */
  partitions: number;
  records: number;
  readCount: number;
  writeCount: number;
  mergeCount: number;
  lastMergeTime: string | null;
  /**
   * BW 分类（仅当本次查询需要时填充——取它要查 M_TABLE_PARTITIONS，实测单 schema 批量约 1.2 秒，
   * 故排行榜类查询不带，单表查询与 partition 模式才取）。非 BW 表为 null。
   */
  bwClass: BwClass | null;
}

/** 单个分区的明细（partition 模式指定表时返回） */
export interface PartitionRow {
  partId: number;
  host: string;
  /** MiB */
  memoryMiB: number;
  deltaMiB: number;
  fragmentationPct: number;
  records: number;
  lastMergeTime: string | null;
}

/**
 * 列级明细（column 模式）。来源 `M_CS_ALL_COLUMNS`（实测百万行量级）。
 *
 * ⚠ `COMPRESSION_RATIO_IN_PERCENTAGE` **不能当"压缩质量"读**：实测出现过 361890% 这样的值
 * （口径反推为 `MEMORY_SIZE_IN_TOTAL ÷ UNCOMPRESSED_SIZE × 100`，而 `UNCOMPRESSED_SIZE` 大量为
 * NULL 且远小于内存量）。故只给**压缩类型**（取值干净：DEFAULT/INDIRECT/SPARSE/RLE/CLUSTERED/
 * PREFIXED）与实际内存量，让人自己对照。
 */
export interface ColumnRow {
  schema: string;
  table: string;
  column: string;
  /** 列内存（各分区求和），MiB */
  memoryMiB: number;
  mainMiB: number;
  deltaMiB: number;
  /** 其中**可分页加载**的部分（这部分内存可被卸载/换出而不必重新计算），MiB */
  pageLoadableMiB: number;
  /** 压缩类型（DEFAULT / INDIRECT / SPARSE / RLE / CLUSTERED / PREFIXED …） */
  compressionType: string;
  /** 列内不同值个数（**多分区表取最大分区**：字典按分区建，跨分区不能相加） */
  distinctCount: number;
  /** 该列的总行数（各分区求和——行数可跨分区累加；与 distinctCount 的"取最大分区"是两种口径） */
  count: number;
  /** 该列的索引类型（FULL / NONE / …）——索引内存见 mode=index */
  indexType: string;
  loaded: string;
  lastAccessTime: string | null;
  parts: number;
}

/**
 * 索引级明细（index 模式）。来源 `M_CS_INDEXES`（实测十万行量级）。
 *
 * **不给 `HASH_COLLISION_COUNT`**：实测该列全库只有 `-1`，没有信号。
 * **带 `占表内存`**：实测有表的单个 INVERTED VALUE 索引内存与表自身同量级——只列表内存会漏掉
 * 这一整块，让人以为"这张表才占这么多内存"。
 */
export interface IndexRow {
  schema: string;
  table: string;
  indexName: string;
  indexType: string;
  memoryMiB: number;
  /** 拼接列部分占用的内存，MiB */
  concatMiB: number;
  parts: number;
  /** 所属表的内存，MiB；取不到时 null */
  tableMemoryMiB: number | null;
  /** 索引内存占表内存的百分比（索引/表×100）；表内存取不到时 null */
  ofTablePct: number | null;
}

export interface StorageReport extends DiagnosticReportBase {
  mode: StorageMode;
  schemaFilter: string | null;
  tableFilter: string | null;
  /** 本次统计覆盖的表数（聚合后的表数，非行数） */
  tableCount: number;
  visibility: Visibility;
  rows: TableStorageRow[];
  /** 仅 partition + 指定 table 时返回：该表的逐分区明细 */
  partitions?: PartitionRow[];
  /** 仅 column 模式返回：列级明细（按列内存降序） */
  columns?: ColumnRow[];
  /** 仅 index 模式返回：索引级明细（按索引内存降序） */
  indexes?: IndexRow[];
  /** 仅 growth 模式返回：窗口首尾的磁盘增长（只含增长表，按增量降序） */
  growth?: GrowthRow[];
  /** 仅 growth 模式返回：实际使用的快照与请求窗口 */
  growthWindow?: { requestedHours: number; fromSnapshot: string; toSnapshot: string };
  summary: string;
  /** 结果可能有偏时的提示（空集 + 无全量权限，或某层取不到）；无提示时为空数组 */
  caveats: string[];
  /** partition 模式按 subtype 过滤时的说明：列出了什么、滤掉了什么、怎么切换 */
  subtypeNote?: string;
}

/*
 * 表级体量单位：**MiB（2²⁰，core/num.ts 的 MIB）**。HANA Cockpit/Studio 的容量显示全是 1024 进制
 * （实例级用 GiB），用 MB(10⁶) 会得到两个相差 4.9% 却都"看起来合理"的数字。
 * 用 MiB 不用 GiB：表级数据要保留小数分辨率（热度榜大量表在 0.2 MiB 量级，换算成 GiB 是 0.0002）。
 */

/** 各口径的排序表达式（白名单映射，不接受外部拼接） */
const ORDER_BY: Record<StorageMode, string> = {
  memory: 'MEM_BYTES DESC',
  disk: 'MEM_BYTES DESC', // 磁盘量在二次查询里取，主排序仍按内存近似（见下方注释）
  fragmentation: 'FRAG_PCT DESC, MEM_BYTES DESC',
  hotness: 'READS DESC, WRITES DESC',
  partition: 'PARTS DESC, MEM_BYTES DESC',
  // growth 不走主查询（时间窗首尾快照自连接，见 queryGrowth）；此项仅为满足类型完备。
  growth: 'MEM_BYTES DESC',
  // column / index 不走表级主查询（各自有独立的聚合视图与排序），这两项仅为满足类型完备；
  // 若有人让它们落到主查询路径，语义不对会立刻暴露。
  column: 'MEM_BYTES DESC',
  index: 'MEM_BYTES DESC',
};

/** column / index 两种下钻口径：不走 M_CS_TABLES 主查询，由各自的分支提前返回 */
function isDrilldownMode(m: StorageMode): boolean {
  return m === 'column' || m === 'index';
}

/** 各口径的 HAVING 子句（都是对聚合结果的过滤） */
function havingOf(req: StorageRequest): { sql: string; params: number[] } {
  switch (req.mode) {
    case 'fragmentation':
      return { sql: 'HAVING SUM(MEMORY_SIZE_IN_TOTAL) >= ?', params: [Math.round(req.minSizeMiB * MIB)] };
    case 'partition':
      // 「>1 个分区」是**榜单**口径（"谁被分区了"）。指定了 table 时查询对象就是那一张表
      // （可能是未分区的单分区表），不能再套这个过滤——否则该表的行被整体滤掉，
      // 表级汇总退化成「内存 ? MiB ｜ 磁盘 ? MiB」，与"返回该表完整画像"的承诺相悖。
      return req.table ? { sql: '', params: [] } : { sql: 'HAVING COUNT(DISTINCT PART_ID) > 1', params: [] };
    default:
      return { sql: '', params: [] };
  }
}

/**
 * 组织本次报告的 caveats（四份报告统一 `caveats: string[]`；无提示时为空数组，不是省略字段）。
 * 两类提示都在这里：① 空集在无全量权限时可能是被行过滤；② BW 分类没取到（与"不是 BW 表"同形，必须说明）。
 */
function buildCaveats(count: number, visibility: Visibility, bwClassFailed: readonly string[]): string[] {
  const caveats: string[] = [];
  addCaveat(caveats, emptyIsAmbiguous(count, visibility.unfiltered));
  if (bwClassFailed.length > 0) {
    caveats.push(
      `BW 分类未取到（SYS.M_TABLE_PARTITIONS 不可读，涉及 schema：${bwClassFailed.join(', ')}）——` +
        '相关行的 bwClass 为 null，**不能据此判定"不是 BW 表"**；subtype 过滤对未分类行的取舍规则见工具说明。',
    );
  }
  return caveats;
}

/** 主查询：按表聚合 M_CS_TABLES，返回所有口径共用的原始数值 */
async function queryTables(
  pool: HanaPool,
  req: StorageRequest,
  conds: string[],
  params: (string | number)[],
  orderBy: string,
  limit: number,
): Promise<TableStorageRow[]> {
  const having = havingOf(req);
  const rows = await pool.query<{
    SCHEMA_NAME: string;
    TABLE_NAME: string;
    MEM_BYTES: unknown;
    MAIN_BYTES: unknown;
    DELTA_BYTES: unknown;
    FRAG_PCT: unknown;
    RECORDS: unknown;
    READS: unknown;
    WRITES: unknown;
    MERGES: unknown;
    LAST_MERGE: string | null;
    PARTS: unknown;
  }>(
    `SELECT SCHEMA_NAME, TABLE_NAME,
            SUM(MEMORY_SIZE_IN_TOTAL) AS MEM_BYTES,
            SUM(MEMORY_SIZE_IN_MAIN) AS MAIN_BYTES,
            SUM(MEMORY_SIZE_IN_DELTA) AS DELTA_BYTES,
            SUM(MEMORY_SIZE_IN_DELTA) * 100.0 / NULLIF(SUM(MEMORY_SIZE_IN_TOTAL), 0) AS FRAG_PCT,
            SUM(RECORD_COUNT) AS RECORDS,
            SUM(READ_COUNT) AS READS, SUM(WRITE_COUNT) AS WRITES, SUM(MERGE_COUNT) AS MERGES,
            MAX(LAST_MERGE_TIME) AS LAST_MERGE,
            COUNT(DISTINCT PART_ID) AS PARTS
     FROM SYS.M_CS_TABLES
     WHERE ${conds.join(' AND ')}
     GROUP BY SCHEMA_NAME, TABLE_NAME
     ${having.sql}
     ORDER BY ${orderBy}
     LIMIT ?`,
    [...params, ...having.params, limit],
  );
  return rows.map((r) => ({
    schema: r.SCHEMA_NAME,
    table: r.TABLE_NAME,
    memoryMiB: round(num(r.MEM_BYTES) / MIB, 1),
    mainMiB: round(num(r.MAIN_BYTES) / MIB, 1),
    deltaMiB: round(num(r.DELTA_BYTES) / MIB, 1),
    diskMiB: null, // 由 attachDiskSize 补齐
    fragmentationPct: round(num(r.FRAG_PCT), 3),
    partitions: num(r.PARTS),
    records: num(r.RECORDS),
    readCount: num(r.READS),
    writeCount: num(r.WRITES),
    mergeCount: num(r.MERGES),
    lastMergeTime: r.LAST_MERGE ?? null,
    bwClass: null, // 由 attachBwClass 按需补齐
  }));
}

/**
 * 补齐 BW 分类（GROUP_TYPE / SUBTYPE / BW 对象名）。
 *
 * @returns 分类查询失败的 schema 列表（供上层写进 caveats——"没取到"与"不是 BW 表"
 *   在数据层同为 bwClass=null，只有报告里说明了才不会把前者读成后者）
 *
 * **性能关键**：必须按 schema 分组、用 `SCHEMA_NAME = ? AND TABLE_NAME IN (...)` 查询。
 * 实测（20 张表）：该写法 1.2 秒；拼接谓词 `SCHEMA_NAME||'.'||TABLE_NAME IN (...)` 8.1 秒、
 * 多分片 OR 5.6 秒、全表 GROUP BY 9.7 秒——这些视图不吃拼接谓词，剪枝会失效。
 * 故只对**已选出的 topN 行**取，排行榜类查询默认不取。
 */
async function attachBwClass(pool: HanaPool, rows: TableStorageRow[]): Promise<string[]> {
  if (rows.length === 0) return [];
  const failed: string[] = [];
  const bySchema = new Map<string, TableStorageRow[]>();
  for (const r of rows) {
    const list = bySchema.get(r.schema);
    if (list) list.push(r);
    else bySchema.set(r.schema, [r]);
  }
  for (const [schema, list] of bySchema) {
    try {
      const names = list.map((r) => r.table);
      const placeholders = names.map(() => '?').join(', ');
      const cls = await pool.query<{ TABLE_NAME: string; GROUP_TYPE: string; SUBTYPE: string; GROUP_NAME: string }>(
        `SELECT DISTINCT TABLE_NAME, GROUP_TYPE, SUBTYPE, GROUP_NAME
         FROM SYS.M_TABLE_PARTITIONS
         WHERE SCHEMA_NAME = ? AND TABLE_NAME IN (${placeholders})`,
        [schema, ...names],
      );
      const map = new Map(cls.map((c) => [c.TABLE_NAME, c]));
      for (const r of list) {
        const c = map.get(r.table);
        r.bwClass = c ? { groupType: c.GROUP_TYPE ?? '', subtype: c.SUBTYPE ?? '', object: c.GROUP_NAME ?? '' } : null;
      }
    } catch (e) {
      // M_TABLE_PARTITIONS 不可用时（该视图实测较慢且可能受权限影响）不阻断主流程：
      // 分类只是标签，缺了不影响内存/磁盘/分区数等核心读数。
      // 但**必须留痕**——否则调用方看到一片 bwClass=null 的行，无从分辨"这不是 BW 表"
      // 与"分类没取到"。行保持 bwClass=null（数据层不变），由报告层的 caveats 说明它可能是"没取到"。
      logger.warn(
        { err: e, schema, tables: list.length, view: 'SYS.M_TABLE_PARTITIONS' },
        'BW 分类未取到：相关行 bwClass 为 null，不能据此判定"不是 BW 表"',
      );
      failed.push(schema);
    }
  }
  return failed;
}

/**
 * 某行是否通过 subtype 过滤。
 *
 * 未分类的表（非 BW，如其它数据源映射过来的虚拟表）的取舍是**有意区分**的：
 * - **未显式指定 subtype**（即走默认的活动表过滤）→ 放行。否则在非 BW 系统上默认过滤会把结果清空，
 *   而 DEFAULT 的用意是"排除 delta 侧的表"，不是"只允许 BW 表"。
 * - **显式指定了 subtype**（如 QUEUE/PSA）→ 不放行。此时调用方的意图是"只要这一类"，
 *   把无分类的表混进来是噪声。
 */
function passSubtype(r: TableStorageRow, subtype: string, explicit: boolean): boolean {
  if (subtype === 'ALL') return true;
  if (!r.bwClass || (!r.bwClass.groupType && !r.bwClass.subtype)) return !explicit;
  if (subtype === 'ACTIVE') return isActiveLike(r.bwClass.subtype);
  return r.bwClass.subtype === subtype;
}

/**
 * 给已选出的表补齐磁盘占用。
 *
 * 为什么二次查询而不是 join：主查询已经在 M_CS_TABLES（与表数同量级的行数）上做过一次聚合，
 * 再 join 一张同量级的视图会把两次扫描叠在一起；而结果集只有 topN（默认 20）行，
 * 按 (schema, table) 精确回查这 20 张表是毫秒级的事。
 */
async function attachDiskSize(pool: HanaPool, rows: TableStorageRow[]): Promise<void> {
  if (rows.length === 0) return;
  // 两列分别 IN、再在 JS 侧按**精确元组**回填：不能把两列拼成一个键——
  // schema/表名里可能出现 '.'（引号标识符合法），'A.B' + 'C' 与 'A' + 'B.C' 会拼出同一个键，
  // 两条 DB 行都会命中、Map 按同键折叠后至少一行的磁盘量取自另一张表。
  // 代价说明：两列各自 IN 取到的是 (schema × table) **网格**（可能多取到不属于候选集的组合），
  // 故回填必须按精确键查 Map——多取的行只多占一点带宽，绝不会配错；换来的是仍只发一条查询、
  // 只用简单列谓词（拼接谓词在这类视图上会让剪枝失效，见 attachBwClass 的性能记录）。
  const schemas = [...new Set(rows.map((r) => r.schema))];
  const tables = [...new Set(rows.map((r) => r.table))];
  const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(', ');
  const disk = await pool.query<{ SCHEMA_NAME: string; TABLE_NAME: string; DISK_SIZE: unknown }>(
    `SELECT SCHEMA_NAME, TABLE_NAME, SUM(DISK_SIZE) AS DISK_SIZE
     FROM SYS.M_TABLE_PERSISTENCE_STATISTICS
     WHERE SCHEMA_NAME IN (${placeholders(schemas.length)})
       AND TABLE_NAME IN (${placeholders(tables.length)})
     GROUP BY SCHEMA_NAME, TABLE_NAME`,
    [...schemas, ...tables],
  );
  // NUL 作 JS 侧键的分隔符：schema/表名里不会出现它（与 attachTableMemory 同一规则）
  const byKey = new Map(disk.map((d) => [`${d.SCHEMA_NAME}\u0000${d.TABLE_NAME}`, num(d.DISK_SIZE)]));
  for (const r of rows) {
    const v = byKey.get(`${r.schema}\u0000${r.table}`);
    r.diskMiB = v === undefined ? null : round(v / MIB, 1);
  }
}

/** partition + 指定 table：该表的逐分区明细 */
async function queryPartitions(pool: HanaPool, schema: string, table: string): Promise<PartitionRow[]> {
  const rows = await pool.query<{
    PART_ID: unknown;
    HOST: string;
    MEM: unknown;
    DELTA: unknown;
    RECS: unknown;
    LAST_MERGE: string | null;
  }>(
    `SELECT PART_ID, HOST, MEMORY_SIZE_IN_TOTAL AS MEM, MEMORY_SIZE_IN_DELTA AS DELTA,
            RECORD_COUNT AS RECS, LAST_MERGE_TIME AS LAST_MERGE
     FROM SYS.M_CS_TABLES
     WHERE SCHEMA_NAME = ? AND TABLE_NAME = ? AND IS_REPLICA = 'FALSE'
     ORDER BY PART_ID`,
    [schema, table],
  );
  return rows.map((r) => ({
    partId: num(r.PART_ID),
    host: r.HOST ?? '',
    memoryMiB: round(num(r.MEM) / MIB, 2),
    deltaMiB: round(num(r.DELTA) / MIB, 2),
    fragmentationPct: num(r.MEM) > 0 ? round((num(r.DELTA) / num(r.MEM)) * 100, 3) : 0,
    records: num(r.RECS),
    lastMergeTime: r.LAST_MERGE ?? null,
  }));
}

/**
 * column 模式：列级聚合查询。`M_CS_ALL_COLUMNS` 实测**百万行量级**（列 × 分区），必须 SQL 侧聚合 + LIMIT。
 * 刻意**不返回 `COMPRESSION_RATIO_IN_PERCENTAGE`**（口径不可靠，见 ColumnRow 头注）；压缩信息改用
 * `COMPRESSION_TYPE` + 实际内存量表达——"同为 CLUSTD 列，一张用 DEFAULT 一张用 INDIRECT"才是线索。
 */
async function queryColumns(pool: HanaPool, req: StorageRequest, limit: number): Promise<ColumnRow[]> {
  const conds: string[] = [];
  const params: (string | number)[] = [];
  if (req.schema) {
    conds.push('SCHEMA_NAME = ?');
    params.push(req.schema);
  }
  if (req.table) {
    conds.push('TABLE_NAME = ?');
    params.push(req.table);
  }
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await pool.query<Record<string, unknown>>(
    `SELECT SCHEMA_NAME, TABLE_NAME, COLUMN_NAME,
            SUM(MEMORY_SIZE_IN_TOTAL) AS MEM_BYTES,
            SUM(MEMORY_SIZE_IN_MAIN) AS MAIN_BYTES,
            SUM(MEMORY_SIZE_IN_DELTA) AS DELTA_BYTES,
            SUM(MEMORY_SIZE_IN_PAGE_LOADABLE_MAIN) AS PAGELOAD_BYTES,
            MAX(COMPRESSION_TYPE) AS COMPRESSION_TYPE,
            SUM("COUNT") AS ROWS_CNT,
            MAX(DISTINCT_COUNT) AS DISTINCT_CNT,
            MAX(INDEX_TYPE) AS INDEX_TYPE,
            MAX(LOADED) AS LOADED,
            MAX(LAST_ACCESS_TIME) AS LAST_ACCESS,
            COUNT(DISTINCT PART_ID) AS PARTS
     FROM SYS.M_CS_ALL_COLUMNS
     ${where}
     GROUP BY SCHEMA_NAME, TABLE_NAME, COLUMN_NAME
     ORDER BY SUM(MEMORY_SIZE_IN_TOTAL) DESC
     LIMIT ?`,
    [...params, limit],
  );
  return rows.map((r) => ({
    schema: String(r.SCHEMA_NAME),
    table: String(r.TABLE_NAME),
    column: String(r.COLUMN_NAME),
    memoryMiB: round(num(r.MEM_BYTES) / MIB, 2),
    mainMiB: round(num(r.MAIN_BYTES) / MIB, 2),
    deltaMiB: round(num(r.DELTA_BYTES) / MIB, 2),
    pageLoadableMiB: round(num(r.PAGELOAD_BYTES) / MIB, 2),
    compressionType: String(r.COMPRESSION_TYPE ?? ''),
    count: num(r.ROWS_CNT),
    // 多分区表上这是"最大分区内"的不同值数：字典是按分区建的，跨分区不能相加
    distinctCount: num(r.DISTINCT_CNT),
    indexType: String(r.INDEX_TYPE ?? ''),
    loaded: String(r.LOADED ?? ''),
    lastAccessTime: (r.LAST_ACCESS as string) ?? null,
    parts: num(r.PARTS),
  }));
}

/**
 * index 模式：索引级聚合查询。`M_CS_INDEXES` 实测**十万行量级**，其中 `INVERTED VALUE` 占绝大多数、
 * 合计**十 GiB 量级**——列存表的隐式倒排索引是实例级内存的一块实质开销。
 * 取完后用 `attachTableMemory` 补所属表内存，给出"索引占表内存的比例"（实测可达七成以上）。
 */
async function queryIndexes(pool: HanaPool, req: StorageRequest, limit: number): Promise<IndexRow[]> {
  const conds: string[] = [];
  const params: (string | number)[] = [];
  if (req.schema) {
    conds.push('SCHEMA_NAME = ?');
    params.push(req.schema);
  }
  if (req.table) {
    conds.push('TABLE_NAME = ?');
    params.push(req.table);
  }
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await pool.query<Record<string, unknown>>(
    `SELECT SCHEMA_NAME, TABLE_NAME, INDEX_NAME,
            MAX(INDEX_TYPE) AS INDEX_TYPE,
            SUM(MEMORY_SIZE_IN_TOTAL) AS MEM_BYTES,
            SUM(MEMORY_SIZE_IN_CONCAT) AS CONCAT_BYTES,
            COUNT(DISTINCT PART_ID) AS PARTS
     FROM SYS.M_CS_INDEXES
     ${where}
     GROUP BY SCHEMA_NAME, TABLE_NAME, INDEX_NAME
     ORDER BY SUM(MEMORY_SIZE_IN_TOTAL) DESC
     LIMIT ?`,
    [...params, limit],
  );
  const out: IndexRow[] = rows.map((r) => ({
    schema: String(r.SCHEMA_NAME),
    table: String(r.TABLE_NAME),
    indexName: String(r.INDEX_NAME),
    indexType: String(r.INDEX_TYPE ?? ''),
    memoryMiB: round(num(r.MEM_BYTES) / MIB, 2),
    concatMiB: round(num(r.CONCAT_BYTES) / MIB, 2),
    parts: num(r.PARTS),
    tableMemoryMiB: null,
    ofTablePct: null,
  }));
  await attachTableMemory(pool, out);
  return out;
}

/**
 * 为索引行补上"所属表的内存"与"索引占表内存比"。
 *
 * **一次全表聚合，不做 per-schema 循环。** 实测：`M_CS_TABLES` 全表 GROUP BY 1442 ms，
 * 而 `WHERE SCHEMA_NAME = ?` GROUP BY 反而 6648 ms——谓词非但没剪枝还更贵；top-N 的 200 个索引
 * 可横跨 26 个 schema，循环就是最多 26 次这样的查询（与 `M_TABLE_PARTITIONS` 的"拼接谓词让剪枝
 * 失效"同类：这些视图不吃谓词消减）。
 * ⚠ 别高估收益：index 模式的瓶颈在 `M_CS_INDEXES` 自身聚合（实测 7.6 秒），本函数只省往返与池占用。
 */
async function attachTableMemory(pool: HanaPool, rows: IndexRow[]): Promise<void> {
  if (rows.length === 0) return;
  try {
    const mem = await pool.query<{ SCHEMA_NAME: string; TABLE_NAME: string; MEM: unknown }>(
      `SELECT SCHEMA_NAME, TABLE_NAME, SUM(MEMORY_SIZE_IN_TOTAL) AS MEM
       FROM SYS.M_CS_TABLES
       WHERE IS_REPLICA = 'FALSE'
       GROUP BY SCHEMA_NAME, TABLE_NAME`,
    );
    // 用 NUL 作分隔符：schema/表名里不会出现它，避免 '.' 在 BW 名（/BIC/A…）里造成的歧义
    const map = new Map(mem.map((m) => [`${m.SCHEMA_NAME}\u0000${m.TABLE_NAME}`, num(m.MEM)]));
    for (const r of rows) {
      const m = map.get(`${r.schema}\u0000${r.table}`);
      if (m == null || m <= 0) continue;
      r.tableMemoryMiB = round(m / MIB, 2);
      r.ofTablePct = round((r.memoryMiB / (m / MIB)) * 100, 1);
    }
  } catch (e) {
    // 表内存取不到不影响索引内存本身这个读数——两列留 null，调用方自会看到。
    // 但"取不到"这件事要留痕——否则索引行会静默少掉两列而无人知道为什么。
    logger.warn(
      { err: e, rows: rows.length, view: 'SYS.M_CS_TABLES' },
      '索引的所属表内存未取到：这些行的 tableMemoryMiB/ofTablePct 为 null，不代表该表不占内存',
    );
  }
}

/**
 * growth 口径：窗口首尾两次表级磁盘快照的差。
 *
 * 数据源：`_SYS_STATISTICS.GLOBAL_TABLE_PERSISTENCE_STATISTICS`（实测约 6 小时一个快照，
 * 每行是一张表在某个站点的 DISK_SIZE）。为什么不用 M_TABLE_STATISTICS：后者是**当前**快照，
 * 回答不了"谁在长"；而"data 卷涨了 2 TB"必须先分清是哪些表在长。
 *
 * 三个实机口径：
 * 1. **按 M_DISKS 的主机过滤**：该统计视图同时包含系统复制主站与备站（SITE_ID 1/2），
 *    不过滤会把两站的同一张表相加。M_DISKS 只返回当前库自己的主机，用它限定后数值与本机
 *    /hana/data 的增量同口径；取不到主机时退回全站点并在 caveats 里说明可能重复。
 * 2. 窗口起点取**不晚于** `CURRENT_TIMESTAMP - hours` 的最近快照：统计服务不是严格等间隔，
 *    直接加时间戳等式会取不到行。
 * 3. DISK_SIZE 是表**当前持久页**的大小，**不是** M_CS_TABLES 的内存占用，也不含数据卷里
 *    已释放但尚未回收的空洞；因此与 /hana/data 的文件增量不能逐字节对账（差额是卷内碎片/预分配）。
 */
async function queryGrowth(
  pool: HanaPool,
  req: StorageRequest,
  visibility: Visibility,
): Promise<{
  growth: GrowthRow[];
  window: { requestedHours: number; fromSnapshot: string; toSnapshot: string } | null;
  hostFiltered: boolean;
  caveats: string[];
}> {
  const hours = req.hours ?? DEFAULT_GROWTH_HOURS;
  const caveats: string[] = [];

  // 本库主机：M_DISKS 只返回当前数据库自己的主机；系统复制备站不会出现在这里。
  let hosts: string[] = [];
  let hostFiltered = false;
  try {
    const hs = await pool.query<{ HOST: string }>('SELECT DISTINCT HOST FROM SYS.M_DISKS');
    hosts = [
      ...new Set(hs.map((h) => h.HOST).filter((h): h is string => typeof h === 'string' && h.length > 0)),
    ];
  } catch (e) {
    logger.warn({ err: e }, 'growth：未能从 M_DISKS 取得主机列表，将按统计视图全站点计算');
  }

  const conds: string[] = [];
  const condParams: (string | number)[] = [];
  if (req.schema) {
    conds.push('SCHEMA_NAME = ?');
    condParams.push(req.schema);
  }
  if (req.table) {
    conds.push('TABLE_NAME = ?');
    condParams.push(req.table);
  }
  if (hosts.length > 0) {
    conds.push(`HOST IN (${hosts.map(() => '?').join(', ')})`);
    condParams.push(...hosts);
    hostFiltered = true;
  } else {
    caveats.push(
      '未能从 M_DISKS 确定本库主机（权限不足或视图不可用）：增长值汇总了统计视图内的全部站点，' +
        '若该实例是系统复制主备，同一张表会被主备各算一次，数值约翻倍。',
    );
  }
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';

  const bound = await pool.query<{ T0: unknown; T1: unknown }>(
    `SELECT MAX(CASE WHEN SNAPSHOT_ID <= ADD_SECONDS(CURRENT_TIMESTAMP, -?) THEN SNAPSHOT_ID END) AS T0,
            MAX(SNAPSHOT_ID) AS T1
     FROM _SYS_STATISTICS.GLOBAL_TABLE_PERSISTENCE_STATISTICS
     ${where}`,
    [hours * 3600, ...condParams],
  );
  const t0 = bound[0]?.T0;
  const t1 = bound[0]?.T1;
  if (t0 == null || t1 == null) {
    addCaveat(caveats, emptyIsAmbiguous(0, visibility.unfiltered));
    caveats.push(
      `表级磁盘历史（GLOBAL_TABLE_PERSISTENCE_STATISTICS）在 ${hours} 小时窗口内没有可用快照` +
        '（统计服务未收集或保留期不足）；空结果不能读作"没有表在增长"。',
    );
    return { growth: [], window: null, hostFiltered, caveats };
  }
  const fromSnapshot = String(t0);
  const toSnapshot = String(t1);
  if (fromSnapshot === toSnapshot) {
    caveats.push(
      `窗口起点与最新快照相同（${fromSnapshot}）：统计服务在该窗口内只有一个快照，无法计算增长。`,
    );
    return { growth: [], window: { requestedHours: hours, fromSnapshot, toSnapshot }, hostFiltered, caveats };
  }

  // 两个快照各自按表聚合，再做全外连接：只在其中一侧出现的表也要计入（新表/被删表）。
  const limit = Math.max(1, Math.min(200, Math.trunc(req.topN)));
  const rows = await pool.query<Record<string, unknown>>(
    `WITH B AS (SELECT ? AS T0, ? AS T1 FROM DUMMY),
     A AS (SELECT SCHEMA_NAME, TABLE_NAME, SUM(DISK_SIZE) AS SZ
           FROM _SYS_STATISTICS.GLOBAL_TABLE_PERSISTENCE_STATISTICS
           WHERE SNAPSHOT_ID = (SELECT T0 FROM B) ${conds.length > 0 ? `AND ${conds.join(' AND ')}` : ''}
           GROUP BY SCHEMA_NAME, TABLE_NAME),
     C AS (SELECT SCHEMA_NAME, TABLE_NAME, SUM(DISK_SIZE) AS SZ
           FROM _SYS_STATISTICS.GLOBAL_TABLE_PERSISTENCE_STATISTICS
           WHERE SNAPSHOT_ID = (SELECT T1 FROM B) ${conds.length > 0 ? `AND ${conds.join(' AND ')}` : ''}
           GROUP BY SCHEMA_NAME, TABLE_NAME)
     SELECT X.SCHEMA_NAME, X.TABLE_NAME, X.START_BYTES, X.END_BYTES, X.DELTA_BYTES
     FROM (
       SELECT COALESCE(C.SCHEMA_NAME, A.SCHEMA_NAME) AS SCHEMA_NAME,
              COALESCE(C.TABLE_NAME, A.TABLE_NAME) AS TABLE_NAME,
              COALESCE(A.SZ, 0) AS START_BYTES,
              COALESCE(C.SZ, 0) AS END_BYTES,
              COALESCE(C.SZ, 0) - COALESCE(A.SZ, 0) AS DELTA_BYTES
       FROM A FULL OUTER JOIN C
         ON A.SCHEMA_NAME = C.SCHEMA_NAME AND A.TABLE_NAME = C.TABLE_NAME
     ) X
     WHERE X.DELTA_BYTES > 0
     ORDER BY X.DELTA_BYTES DESC
     LIMIT ${limit}`,
    [fromSnapshot, toSnapshot, ...condParams, ...condParams],
  );

  const growth: GrowthRow[] = rows.map((r) => {
    const startMiB = round(num(r.START_BYTES) / MIB, 1);
    const endMiB = round(num(r.END_BYTES) / MIB, 1);
    const deltaMiB = round((num(r.END_BYTES) - num(r.START_BYTES)) / MIB, 1);
    return {
      schema: String(r.SCHEMA_NAME ?? ''),
      table: String(r.TABLE_NAME ?? ''),
      startMiB,
      endMiB,
      deltaMiB,
      deltaPct: startMiB > 0 ? round((deltaMiB / startMiB) * 100, 1) : null,
    };
  });

  caveats.push(
    `增长窗口取两个实际快照：${fromSnapshot} → ${toSnapshot}（请求 ${hours} 小时；` +
      '统计服务实测约 6 小时一个快照，起点取不晚于请求时刻的最近快照）。',
  );
  if (hostFiltered) {
    caveats.push(
      '已按 M_DISKS 的当前主机过滤：系统复制备站（若有）不计入，数值与本机数据卷增量同口径。',
    );
  }
  caveats.push(
    'DISK_SIZE 是表当前持久页的大小，不是内存占用，也不含数据卷里已释放但未回收的空洞；' +
      '只列增长表，缩容表未列出。它与 /hana/data 的文件增量之间还隔着卷内碎片/预分配，不能逐字节对账。',
  );
  if (growth.length === 0) {
    addCaveat(caveats, emptyIsAmbiguous(0, visibility.unfiltered));
  }
  return {
    growth,
    window: { requestedHours: hours, fromSnapshot, toSnapshot },
    hostFiltered,
    caveats,
  };
}

/**
 * 执行表存储画像。
 *
 * 两条**形状不同**的路径，不要合并：
 *  - 表级口径（memory/disk/fragmentation/hotness/partition）走 M_CS_TABLES 聚合 + 二次补齐；
 *  - 下钻口径（column/index）单元不是"表"，各查自己的视图，**提前返回**。
 * disk 与 partition 需要更宽的候选集（防漏"内存小、落盘大"的表；防非活动表挤占名次），
 * 故 baseLimit 按口径取值，不统一用 topN。
 */
export async function runTableStorage(pool: HanaPool, req: StorageRequest): Promise<StorageReport> {
  const visibility = await probeVisibility(pool);

  // growth 是时间窗口径（首尾两次快照），不参与"当前表画像"的主查询，提前返回。
  if (req.mode === 'growth') {
    const g = await queryGrowth(pool, req, visibility);
    const top = g.growth[0];
    return {
      mode: req.mode,
      checkedAt: reportCheckedAt(),
      schemaFilter: req.schema ?? null,
      tableFilter: req.table ?? null,
      tableCount: g.growth.length,
      visibility,
      rows: [],
      growth: g.growth,
      ...(g.window ? { growthWindow: g.window } : {}),
      summary:
        g.growth.length === 0
          ? '窗口内没有表的磁盘占用增长（或表级磁盘历史不可用），详见 caveats。'
          : `${g.growth.length} 张表在窗口内磁盘增长（按增量降序，已按 topN=${req.topN} 截断）：` +
            `合计 +${round(g.growth.reduce((s, r) => s + r.deltaMiB, 0) / 1024, 1)} GiB ｜ ` +
            `最大 ${top.schema}.${top.table} +${round(top.deltaMiB / 1024, 1)} GiB` +
            (top.deltaPct != null ? `（+${top.deltaPct}%）` : ''),
      caveats: g.caveats,
    };
  }

  const params: (string | number)[] = [];
  const conds = ["IS_REPLICA = 'FALSE'"]; // 实测取值仅 FALSE；显式过滤以便将来出现副本时不会重复计数
  if (req.schema) {
    conds.push('SCHEMA_NAME = ?');
    params.push(req.schema);
  }
  // table 在**所有口径**下都是一个过滤器（"只看这张表"），不只是 partition 模式的开关。
  // 每一行本来就同时带内存/磁盘/分区/碎片/读写，故单表查询用任意口径都能拿到完整画像。
  if (req.table) {
    conds.push('TABLE_NAME = ?');
    params.push(req.table);
  }

  // partition + schema + table → 升级为逐分区明细（并同时给出表级汇总，免得调用方再查一次）
  if (req.mode === 'partition' && req.schema && req.table) {
    const parts = await queryPartitions(pool, req.schema, req.table);
    const rows = await queryTables(pool, req, conds, params, ORDER_BY.partition, 1);
    await attachDiskSize(pool, rows);
    const bwFailed = await attachBwClass(pool, rows);
    const t = rows[0];
    const vacuous = parts.length === 0;
    return {
      mode: req.mode,
      checkedAt: reportCheckedAt(),
      schemaFilter: req.schema,
      tableFilter: req.table,
      tableCount: vacuous ? 0 : 1,
      visibility,
      rows,
      partitions: parts,
      summary: vacuous
        ? `${req.schema}.${req.table} 没有列存分区信息（表不存在、是行存表，或当前用户不可见）`
        : `${req.schema}.${req.table}${describeClass(t)}：内存 ${t?.memoryMiB ?? '?'} MiB ｜ 磁盘 ${t?.diskMiB ?? '?'} MiB` +
          ` ｜ ${parts.length} 个分区 ｜ 碎片 ${t?.fragmentationPct ?? '?'}%` +
          ` ｜ 记录 ${parts.reduce((s, p) => s + p.records, 0)} 条`,
      caveats: buildCaveats(parts.length, visibility, bwFailed),
    };
  }

  // column / index 是**下钻口径**：单元是"列"/"索引"而不是"表"，视图与排序都不同，
  // 故不走下面的表级主查询路径，各自提前返回（与 partition+table 的逐分区明细同一处理方式）。
  if (isDrilldownMode(req.mode)) {
    const now = reportCheckedAt();
    const head = `${req.schema ?? '全部 schema'}${req.table ? `.${req.table}` : ''}`;
    // 下钻口径不取 BW 分类（单元不是"表"），故没有"分类未取到"这一提示
    const bwFailed: string[] = [];
    if (req.mode === 'column') {
      const columns = await queryColumns(pool, req, req.topN);
      return {
        mode: req.mode,
        checkedAt: now,
        schemaFilter: req.schema ?? null,
        tableFilter: req.table ?? null,
        tableCount: new Set(columns.map((c) => `${c.schema}.${c.table}`)).size,
        visibility,
        rows: [],
        columns,
        summary:
          columns.length === 0
            ? `${head} 未找到列存列信息（对象不存在、是行存表，或该列已全部卸载）`
            : `${columns.length} 个最大的列（${head}）：合计 ${round(
                columns.reduce((s, c) => s + c.memoryMiB, 0),
                1,
              )} MiB ｜ ` +
              `最大 ${columns[0].schema}.${columns[0].table}.${truncateWithNote(columns[0].column, SHORT_ID_MAX, 'none')} ${columns[0].memoryMiB} MiB` +
              `（压缩 ${columns[0].compressionType}，${columns[0].count} 行，索引 ${columns[0].indexType}）`,
        caveats: buildCaveats(columns.length, visibility, bwFailed),
      };
    }
    const indexes = await queryIndexes(pool, req, req.topN);
    const withRatio = indexes.filter((i) => i.ofTablePct != null);
    const avgRatio =
      withRatio.length > 0 ? round(withRatio.reduce((s, i) => s + (i.ofTablePct ?? 0), 0) / withRatio.length, 1) : null;
    return {
      mode: req.mode,
      checkedAt: now,
      schemaFilter: req.schema ?? null,
      tableFilter: req.table ?? null,
      tableCount: new Set(indexes.map((i) => `${i.schema}.${i.table}`)).size,
      visibility,
      rows: [],
      indexes,
      summary:
        indexes.length === 0
          ? `${head} 未找到列存索引信息（对象不存在，或该表没有列存索引）`
          : `${indexes.length} 个最大的索引（${head}）：合计 ${round(
              indexes.reduce((s, i) => s + i.memoryMiB, 0),
              1,
            )} MiB ｜ ` +
            `最大 ${indexes[0].schema}.${indexes[0].table} ${indexes[0].memoryMiB} MiB` +
            `（${indexes[0].indexType}${indexes[0].ofTablePct != null ? `，占该表内存 ${indexes[0].ofTablePct}%` : ''}）` +
            (avgRatio != null ? ` ｜ 平均占表内存 ${avgRatio}%` : ''),
      caveats: buildCaveats(indexes.length, visibility, bwFailed),
    };
  }

  // 默认值由服务层持有：这样能区分"未指定"（走默认 ACTIVE，放行非 BW 表）与"显式指定 ACTIVE"（严格匹配）。
  // 工具层未指定时必须原样透传 undefined（见 normalizeSubtype 的 explicit），否则此处的区分不可达。
  const subtypeExplicit = req.subtype != null && req.subtype !== '';
  const subtype = req.subtype ?? DEFAULT_SUBTYPE;
  // 需要 BW 分类的场景：单表查询（看这一张是谁）、partition 模式（要按活动表过滤）
  const needBwClass = !!req.table || req.mode === 'partition';
  // disk 模式的候选集要放宽：主排序按内存近似（列存表的磁盘量与内存量大多相差 <1%），
  // 但为了不漏掉"内存小、落盘大"的少数表（实测有内存几十 MiB、磁盘数 GiB 的），
  // 先取更宽的候选再按磁盘量重排截断。
  // partition 模式的起始候选也放宽到 topN×4：实测前几名里常混着 PSA/入站队列（delta 侧），
  // 若起始只取 topN，几乎每次都要触发一轮放宽重查（实测 8.3 秒 vs 放宽后 5 秒）。
  const baseLimit =
    req.mode === 'disk'
      ? Math.max(req.topN * 10, 200)
      : req.mode === 'partition'
        ? Math.max(req.topN * 4, 20)
        : req.topN;

  let limit = baseLimit;
  let rows = await queryTables(pool, req, conds, params, ORDER_BY[req.mode], limit);
  await attachDiskSize(pool, rows);

  let finalRows: TableStorageRow[];
  let subtypeNote: string | undefined;
  // BW 分类查询失败的 schema（渐进放宽会重查多次，故按 schema 去重累积）
  const bwFailed = new Set<string>();

  if (req.mode === 'partition' && !req.table) {
    // 按 subtype 过滤会改变"前 N 张"的构成，故采用**渐进放宽**：先按 topN 取；若过滤后不足 topN，
    // 说明非活动表挤占了名次，再翻倍重取（最多 2 次翻倍）。
    // 为什么不一次性取大候选集：实测取 400 张候选取分类要 ~6.8 秒，而按 topN 取只要 ~4.8 秒——
    // 非活动表通常只占少数，绝大多数调用一轮即足，不该为极少数情况每次都付全量代价。
    let rounds = 0;
    for (;;) {
      for (const s of await attachBwClass(pool, rows)) bwFailed.add(s);
      const kept = rows.filter((r) => passSubtype(r, subtype, subtypeExplicit));
      // rows.length < limit 说明已到全量末尾，再放宽也取不到更多
      const canWiden = subtype !== 'ALL' && kept.length < req.topN && rows.length >= limit && rounds < 2;
      if (!canWiden) {
        finalRows = kept.slice(0, req.topN); // 候选集可能大于 topN，这里才截断
        if (subtype !== 'ALL') {
          const bySubtype = new Map<string, number>();
          for (const d of rows.filter((r) => !passSubtype(r, subtype, subtypeExplicit))) {
            const k = d.bwClass?.subtype ? `${d.bwClass.groupType}/${d.bwClass.subtype}` : '未分类';
            bySubtype.set(k, (bySubtype.get(k) ?? 0) + 1);
          }
          const dist = [...bySubtype.entries()].map(([k, v]) => `${k} ${v} 张`).join('、');
          // 括注按 subtype 取值生成：写死"活动数据表"在 QUEUE/PSA/… 时会与同一句里的
          // subtype 取值直接矛盾（模型会把 delta 侧结果读成活动表）
          const subtypeDesc =
            subtype === 'ACTIVE'
              ? '活动表，含 InfoCube 事实表'
              : subtype === 'QUEUE'
                ? '入站队列（delta 侧）'
                : subtype === 'CHANGE_LOG'
                  ? '变更日志'
                  : subtype === 'PSA'
                    ? 'PSA 暂存区'
                    : subtype;
          subtypeNote =
            `已按 subtype=${subtype} 过滤（只看${subtypeDesc}${subtypeExplicit ? '' : '；未分类/非 BW 表照常列出'}）；` +
            `在分区数前 ${rows.length} 张候选内` +
            `另有 ${dist || '无'} 未列出——传 subtype='ALL' 或具体值（${ALL_SUBTYPES.filter((s) => s !== 'ALL').join('/')}）可切换`;
        }
        break;
      }
      rounds++;
      limit *= 2;
      rows = await queryTables(pool, req, conds, params, ORDER_BY[req.mode], limit);
      await attachDiskSize(pool, rows);
    }
  } else {
    if (needBwClass) for (const s of await attachBwClass(pool, rows)) bwFailed.add(s);
    finalRows =
      req.mode === 'disk' ? [...rows].sort((a, b) => (b.diskMiB ?? -1) - (a.diskMiB ?? -1)).slice(0, req.topN) : rows;
  }

  // 表数按 (SCHEMA_NAME, TABLE_NAME) 元组去重：不能拼成一个键再 DISTINCT——
  // 标识符里可能出现 '.'，'A.B'+'C' 与 'A'+'B.C' 会撞成同一个键而少算
  const total = await pool.query<{ N: unknown }>(
    `WITH T AS (
       SELECT SCHEMA_NAME, TABLE_NAME FROM SYS.M_CS_TABLES
       WHERE ${conds.join(' AND ')}
       GROUP BY SCHEMA_NAME, TABLE_NAME)
     SELECT COUNT(*) AS N FROM T`,
    params,
  );

  const tableCount = num(total[0]?.N);

  return {
    mode: req.mode,
    checkedAt: reportCheckedAt(),
    schemaFilter: req.schema ?? null,
    tableFilter: req.table ?? null,
    tableCount,
    visibility,
    rows: finalRows,
    summary:
      req.table && finalRows.length === 1 ? describeTable(finalRows[0]) : buildSummary(req, finalRows, tableCount),
    // 空集口径用**取数阶段**的行数：客户端 subtype 过滤/截断只影响列表展示，不代表数据层为空。
    // 若用 finalRows.length，rows 非空却被 subtype 滤空时会误报"可能被行过滤"的权限 caveat，
    // 与同一响应的 subtypeNote（已说明空是 subtype 过滤所致）自相矛盾。
    caveats: buildCaveats(rows.length, visibility, [...bwFailed]),
    ...(subtypeNote ? { subtypeNote } : {}),
  };
}

/** BW 分类的可读后缀，如「（aDSO 活动表 ZDEMO19）」 */
function describeClass(t: TableStorageRow | undefined): string {
  const c = t?.bwClass;
  if (!c || (!c.groupType && !c.subtype)) return '';
  const label =
    c.subtype === 'ACTIVE' || c.subtype === 'ACTIVE_IMO'
      ? '活动表'
      : c.subtype === 'QUEUE'
        ? '入站队列（delta 侧）'
        : c.subtype === 'CHANGE_LOG'
          ? '变更日志'
          : c.subtype === 'PSA'
            ? 'PSA（暂存区）'
            : c.subtype || c.groupType;
  return `（${c.groupType} ${label}${c.object ? ` ${c.object}` : ''}）`;
}

/** 单表画像的一句话描述（各口径通用——每行本来就带全部字段） */
function describeTable(t: TableStorageRow): string {
  return (
    `${t.schema}.${t.table}${describeClass(t)}：内存 ${t.memoryMiB} MiB ｜ 磁盘 ${t.diskMiB ?? '未知'} MiB` +
    ` ｜ ${t.partitions} 个分区 ｜ 碎片 ${t.fragmentationPct}%` +
    ` ｜ 记录 ${t.records} 条 ｜ 读 ${t.readCount} / 写 ${t.writeCount} / merge ${t.mergeCount}` +
    ` ｜ 上次 merge ${t.lastMergeTime ?? '未知'}`
  );
}

/**
 * 摘要里的标识符截断长度。
 * BW 的合成列名可以极长（实测 `/BIC/AZDEMO001` 有一个 88 字符的 `$REQUEST$MATNR$…` 列），
 * 直接拼进一句话摘要会把整行撑爆，反而看不见结论。
 * 截断规则本身用 core/text 的唯一实现（`none` 风格：标识符只加省略号，不报总长）。
 */
const SHORT_ID_MAX = 48;

function buildSummary(req: StorageRequest, rows: TableStorageRow[], tableCount: number): string {
  if (rows.length === 0) {
    return req.mode === 'fragmentation'
      ? `没有超过 ${req.minSizeMiB} MiB 的列存表（统计范围内共 ${tableCount} 张表）`
      : `未取到表存储数据（统计范围内共 ${tableCount} 张表）`;
  }
  const top = rows[0];
  switch (req.mode) {
    case 'memory':
      return (
        `内存占用最高：${top.schema}.${top.table} ${top.memoryMiB} MiB` +
        `（delta ${top.deltaMiB} MiB / 共 ${tableCount} 张表，列出前 ${rows.length} 张）`
      );
    case 'disk':
      return (
        `磁盘占用最高：${top.schema}.${top.table} ${top.diskMiB ?? '?'} MiB` +
        `（内存 ${top.memoryMiB} MiB / 共 ${tableCount} 张表，列出前 ${rows.length} 张）`
      );
    case 'fragmentation':
      return (
        `碎片率最高：${top.schema}.${top.table} ${top.fragmentationPct}%` +
        `（delta ${top.deltaMiB} MiB，上次 merge ${top.lastMergeTime ?? '未知'}；` +
        `仅统计 >= ${req.minSizeMiB} MiB 的表）`
      );
    case 'hotness':
      return (
        `读最频繁：${top.schema}.${top.table} ${top.readCount} 次读 / ${top.writeCount} 次写` +
        `（列出前 ${rows.length} 张）`
      );
    case 'partition': {
      const cls = describeClass(top);
      return (
        `${top.partitions} 个分区：${top.schema}.${top.table}${cls}` +
        `（内存 ${top.memoryMiB} MiB / 记录 ${top.records} 条；共列出 ${rows.length} 张）`
      );
    }
    default:
      // column / index 已在 runTableStorage 里提前返回，不会走到这里。
      // 故意抛错而不是返回兜底文案：万一有人把下钻口径接到表级路径上，
      // 应当立刻炸掉，而不是安静地给出一份"用表级数字描述列级结果"的错误摘要。
      // 抛 HanaBusinessError（而非裸 Error）：裸 Error 会被 withErrorEnvelope 归入"未知错误"，
      // 对外只剩「内部错误，详情见服务端日志」——这条明确可读的原因会被整体吞掉。
      throw new HanaBusinessError(
        `buildSummary 不支持下钻口径 ${req.mode}（应由 runTableStorage 的分支提前返回）`,
        'STORAGE_MODE_MISMATCH',
      );
  }
}

/**
 * 校验 subtype 参数（工具层调用）——非法值给中文硬错误并列出合法值（工具面 schema 保持宽松）。
 *
 * `explicit` 用于区分「未指定」与「显式指定」：调用方**不得**把未指定折叠成 'ACTIVE'
 * 后透传（那会让服务层的 subtypeExplicit 恒为 true，未分类/非 BW 表的放行分支不可达）——
 * 未指定时把 subtype 原样留空交给 runTableStorage，由服务层套 DEFAULT_SUBTYPE。
 */
export function normalizeSubtype(
  subtype?: string,
): { ok: true; value: string; explicit: boolean } | { ok: false; message: string } {
  if (!subtype) return { ok: true, value: DEFAULT_SUBTYPE, explicit: false };
  const up = subtype.toUpperCase();
  if (!ALL_SUBTYPES.includes(up as (typeof ALL_SUBTYPES)[number])) {
    return { ok: false, message: `未知的 subtype：${subtype}；合法值：${ALL_SUBTYPES.join(', ')}` };
  }
  return { ok: true, value: up, explicit: true };
}

/** 校验 mode 参数（工具层调用）：非法值给中文硬错误并列出合法值（工具面 schema 保持宽松） */
export function normalizeMode(mode?: string): { ok: true; value: StorageMode } | { ok: false; message: string } {
  if (!mode) return { ok: true, value: 'memory' };
  if (!ALL_MODES.includes(mode as StorageMode)) {
    return { ok: false, message: `未知的画像口径：${mode}；合法值：${ALL_MODES.join(', ')}` };
  }
  return { ok: true, value: mode as StorageMode };
}

/**
 * schema/表名校验：只允许 HANA 标识符字符。
 *
 * 虽然查询里用的是绑定参数（无注入风险），仍做形状校验——非法值（含引号/分号/空格）几乎必然是
 * 调用方搞错了参数，早失败比返回空结果更容易排障。表名放宽到含 `/`：BW 的
 * 信息提供者对象名形如 `/BIC/AZDEMO001`，这类名字完全合法。
 *
 * 正则本身在 core/sql.ts（与其它工具入参共用一份，避免规则漂移）；
 * 这里保留 `{ok,message}` 返回形状，因为工具层按它组织错误文案。
 */
export function validateSchemaName(schema: string): { ok: true } | { ok: false; message: string } {
  if (!isSafeToolSchemaId(schema)) {
    return {
      ok: false,
      message: `非法的 schema 名：${schema}。只允许字母/数字/下划线/美元符/井号，且不以数字开头（无需加引号）`,
    };
  }
  return { ok: true };
}

export function validateTableName(table: string): { ok: true } | { ok: false; message: string } {
  if (!isSafeToolTableName(table)) {
    return {
      ok: false,
      message: `非法的表名：${table}。只允许字母/数字/下划线/美元符/井号/斜杠，且不以数字开头（无需加引号）`,
    };
  }
  return { ok: true };
}
