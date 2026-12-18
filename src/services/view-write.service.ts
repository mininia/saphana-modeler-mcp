import { createHash, randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { HanaPool } from '../core/hana-client.js';
import { HanaBusinessError } from '../core/errors.js';
import { currentDatabaseScopeKey } from '../core/environment-context.js';
import { withKeyedLock } from '../core/keyed-mutex.js';
import { ACTIVATION_CONCURRENCY_DEFAULT, ACTIVATION_SEMAPHORE } from '../core/limits.js';
import { logger, redactSensitive } from '../core/logger.js';
import { clampLimit } from '../core/num.js';
import { withSemaphore } from '../core/semaphore.js';
import { assertSafeObjectName, assertSafeRuntimeName, qualifyName, quoteIdentifier } from '../core/sql.js';
import { type EtagSource, type FileMeta, type WriteCheckResult, XsRestClient } from '../core/xs-rest.js';
import { MAX_XML_PAYLOAD_BYTES, decodeXmlBytes, decodeXmlGzipBase64 } from '../core/xml-payload.js';
import type { HanaConfig } from '../config/config.js';
import {
  type ActivationDiagnosis,
  activationErrorTextOf,
  diagnoseActivationError,
} from '../model/activation-diagnosis.js';
import { CALC_COLUMN_DOC_LINKS, type KnowledgeLink } from '../model/calc-column-docs.js';
import { type ScriptedCalcViewSpec, buildMinCalcViewXml, buildScriptedCalcViewXml } from '../model/view-builder.js';
import { type ViewDiff, diffViewDefinitions } from '../model/view-diff.js';
import {
  type AddAggregationSpec,
  type AddProjectionSpec,
  type AddRankSpec,
  type AutoLayoutSpec,
  type CalculatedExpressionLanguage,
  type FullXmlGuardResult,
  type OutputFieldKind,
  type SetScriptSpec,
  addAggregationToViewXml,
  addCalculatedColumnToViewXml,
  addJoinToViewXml,
  addProjectionToViewXml,
  addRankToViewXml,
  addUnionToViewXml,
  autoLayoutViewXml,
  chooseDefaultJoinFields,
  dropFieldFromViewXml,
  getJoinTargetAttrs,
  guardFullXmlUpdate,
  renameFieldInViewXml,
  setAttributeFilterInViewXml,
  setDescriptionInViewXml,
  setFieldDescriptionsInViewXml,
  setOutputOrderInViewXml,
  setCalculatedColumnInViewXml,
  setScriptInViewXml,
  setVariableInViewXml,
} from '../model/view-edit.js';
import { type ViewDefinition, isNumericType } from '../model/view-types.js';
import { parseViewDefinition } from '../model/view-xml.js';
import {
  type GraphPatch,
  type GraphSourceSpec,
  type GraphSpec,
  type ResolvedSource,
  buildGraphViewXml,
  mergeGraphIntoViewXml,
  mergeGraphPatch,
  parseGraphFromViewXml,
  resolveGraph,
} from '../model/view-graph.js';
import { type ClosureResult, type GraphEdge, impact } from './catalog.service.js';
import {
  type BreakingAssessment,
  type MigrationDeclaration,
  assessBreaking,
  assessViewDeletion,
} from './migrate.rules.js';
import { TABLE_COLUMNS_LIMIT_MAX, getTableColumns, getViewDefinition } from './metadata.service.js';
import { resolveLocalPath } from './local-path.js';
import { assembleStagedXml, discardPayloadStage } from './payload-stage.service.js';
import { slicePage } from './preview.service.js';
import { getViewOp, type ViewOpId } from './view-ops.rules.js';
import {
  type ActivationDetail,
  type RepoRestResponse,
  VERSION_CONCURRENCY_CAVEAT,
  activateViaRest,
  activationDetailOf,
  activationSummary,
  assertNoRepoRestError,
  assertWritePackageAllowed,
  deleteViaRest,
  designTimeFile,
  designTimeTarget,
  invalidateViewCache,
  noIfMatchNote,
  normalizeObjectName,
  repositoryRest,
  stripInternalMeta,
  updateViaRest,
  writeLockKey,
  writeReceiptBaseline,
  writeViaInactiveObject,
  writeViaRepoRest,
} from './repo-transport.service.js';

/** 新建 Calculation View 的输入规格 */
export interface CreateCalcViewInput {
  /** 包名（须在 HANA_WRITE_PACKAGES 配置的写边界内；示例值 ZDEMO*，留空 = 写请求被运行期闸门拒绝） */
  packageId: string;
  /** 对象名（不含包名，如 ZDEMO15） */
  objectName: string;
  description?: string;
  /**
   * 视图形态：
   * - projection（默认）：图形化最小形态 = 单 Projection 节点；初始源可为物理表或 CV，
   *   并可通过 operations 追加 join/union/projection/aggregation/rank 节点。
   * - sql：SQL 模式 = 单个 SqlScriptView 节点 + <definition> SQL（scripted 必填，source 不使用）。
   */
  mode?: 'projection' | 'sql';
  /** 源：**物理表**（schema+name）或 **CV**（packageId+objectName），二选一；mode=projection 时必填 */
  source?: {
    /** 物理表源（与 packageId/objectName 二选一） */
    schema?: string;
    name?: string;
    /** CV 初始源（与 schema/name 二选一）：生成 CALCULATION_VIEW + resourceUri */
    packageId?: string;
    objectName?: string;
    /** 显式指定映射列（仅需 columnName，dataTypeName 用于度量判定；description=描述/Label（缺省继承源对象描述）） */
    columns?: Array<{ columnName: string; dataTypeName?: string; description?: string }>;
    measureMode?: 'SUM_NUMERIC' | 'ALL_ATTRIBUTES';
  };
  /**
   * 图形化 create 的声明式操作（复用 hana_view_update 的 operations）：在内存中应用到刚生成的
   * 基础 XML 后再一次性 PUT。典型用途：CV 初始源 + 多个 add_join 一条调用闭合。
   * mode=sql 不接受。
   */
  operations?: ViewUpdateOperation[];
  /**
   * 图形化模块图（sources + nodes + output）：从零构建计算视图。
   * 与 source* / operations 互斥；节点按 id/inputs 声明，同一模块可实例化多次。
   */
  graph?: GraphSpec;
  /** graph 构建后是否写自动布局（默认 true）；单 Projection 形态同样适用 */
  layout?: boolean;
  /** SQL 模式：SQL 脚本 + 输出列清单（mode=sql 时必填；对象名/描述取自本次创建的入参） */
  scripted?: Omit<ScriptedCalcViewSpec, 'objectName' | 'description'>;
  /** 激活开关：true=写后立即尝试激活；false/缺省=仅写设计时对象 */
  activate?: boolean;
  /**
   * 传输通道：
   * - xs_rest（默认）：XS Classic 设计时 REST API（Orion，官方写路径，推荐用于写/激活）
   * - repo_rest：SYS.REPOSITORY_REST 裸 repoV2 JSON（读侧稳定；写侧在部分环境会 40106）
   * - inactive_object：直写 _SYS_REPO.INACTIVE_OBJECT 兜底（需特权账号）
   */
  transport?: 'repo_rest' | 'xs_rest' | 'inactive_object';
  /** 激活成功后探测的行数上限（0=不探测，默认 10）：让「0 行」当场可见，而不是留到人工预览才发现 */
  probeRows?: number;
}

/** 激活后行探测结果：让「激活成功但 0 行」当场可见，而不是靠人工再预览一次 */
export interface RowProbe {
  /** 实际取回的行数（≤ probeRows） */
  sampledRows: number;
  /** true = 命中 probeRows 上限，还有更多行 */
  truncated: boolean;
  columns: string[];
  rows: Record<string, unknown>[];
  /** 0 行时的排查提示（键值补零 / 号码列语义 / 数据所在表与分区） */
  emptyHint?: string;
  /** 探测失败原因（未激活、无 SELECT 权限等）；探测失败不影响写入结果 */
  error?: string;
}

/** 0 行提示：直接给出"下一步查什么"，避免把「激活成功」误当成「逻辑正确」 */
const EMPTY_ROWS_HINT =
  '视图可执行但返回 0 行——这不等于逻辑正确。排查顺序：' +
  '① 用 hana_data_preview 的基表勘察模式（schema+table）核对源表**实际值**与行数，确认数据在哪个表/分区（ADSO 变更日志表 vs 活动数据表）；' +
  '② 核对关联键的**补零/前导零格式**（BW 体系 ID 常见 15 位零填充 vs 不补零，两侧长度不一致会静默丢结果）；' +
  '③ 核对**号码列语义**是否选错（如单据编号可能在 /BIC/Z* 客户字段而非 *NUM 标准字段）。';

/** 新建视图结果 */
export interface CreateCalcViewResult {
  object: { packageId: string; objectName: string; objectSuffix: 'calculationview' };
  xml: string;
  wrote: boolean;
  activated?: boolean;
  /** 激活未通过的一行摘要（首行 + 错误码）；完整明细见 activationDetail */
  activationErrors?: unknown;
  /** 激活未通过的完整明细（含 DDL 全文）：无需再调 hana_view_validate 即可定位 */
  activationDetail?: ActivationDetail;
  /** 激活报错的结构化解析（报错字段/节点/原因；由 activationDetail 文本提取，不改原始报错） */
  activationDiagnosis?: ActivationDiagnosis;
  /**
   * 外置知识入口：激活失败时附带的官方文档链接（计算列表达式/函数）。
   * 自动方言纠错重试仍无果（或报错不在可自动纠正范围内）时，按链接核对官方语法与函数支持。
   */
  knowledgeLinks?: KnowledgeLink[];
  /** 度量数量（本环境激活要求 ≥1 个度量；0 时 activationNote 说明） */
  measureCount: number;
  /** measureCount=0 时的实测边界提示（激活会被 40117 "No measures defined" 拒绝） */
  activationNote?: string;
  /** inactive_object 通道专用：需要用户在 Studio 手工激活的提示 */
  manualActivateHint?: string;
  /**
   * 回执警告（仅在确有需要如实标注的事实时产生，不制造恒为空噪音）：
   * 目前来源 = 自动取列超过上限（源表列数 > 500，仅映射前 500 列）与显式列类型未解析
   * （源表列目录被同一上限截断）。命中时不许再按「全列 / 类型齐全」口径读回执。
   */
  warnings?: string[];
  /** 视图形态：projection（图形化最小形态）/ sql（SQL 模式，单 SqlScriptView） */
  mode?: 'projection' | 'sql';
  /** 图形化 create 的 operations 逐条应用明细（仅当入参带 operations 时出现） */
  operationsResult?: AppliedOperationResult[];
  /** 激活后的行探测（probeRows>0 且对象已激活时才有） */
  rowProbe?: RowProbe;
  /** 写入回执的新基线（写响应头 ETag；可能缺省——响应头没给就不补读拼装，语义见 etagSource） */
  etag?: string;
  /**
   * etag 的来源（见 EtagSource）。写入成功即填充：'response-header'=响应头同刻读数；
   * 'unavailable'=响应头未带 ETag，本次回执没有可用基线——**不许**把补读值冒充成响应头基线。
   */
  etagSource?: EtagSource;
  /** 写入后的服务端版本号（SapBackPack.Version；与 etag 同一次写响应读取，不拼装） */
  version?: number;
  /**
   * 跨进程并发迹象（只有实测到时才产生该字段，不制造恒为空噪音）：
   * PUT 是 create-or-update、服务端不返回 409；锁内检查说「不存在」而写入后 Version > 1
   * ⇒ 本次调用期间有他人写过同名对象（last-write-wins 的已知例外）。
   * 需要并发保护时：写入前读基线，更新时显式传 ifMatch。
   */
  concurrencyNote?: string;
}

/** 行探测默认/上限（工具层 zod 默认值与服务层共用同一常量，避免多处各写一遍） */
export const DEFAULT_PROBE_ROWS = 10;

export const MAX_PROBE_ROWS = 100;

/**
 * 激活后的行探测：对刚写入/激活的视图取前 N 行，让「0 行」当场可见。
 * - 只走运行时对象（_SYS_BIC.<包>/<对象>）；视图未激活时不做猜测，直接回报原因
 * - LIMIT probeRows+1 探测是否被截断（不跑 COUNT(*)：大视图上代价不可控）
 * - 任何失败都只进 rowProbe.error，不影响写入结果本身（探测是附加信息，不是前置条件）
 */
export async function probeRuntimeRows(
  pool: HanaPool,
  packageId: string,
  objectName: string,
  probeRows: number,
): Promise<RowProbe> {
  const empty: RowProbe = { sampledRows: 0, truncated: false, columns: [], rows: [] };
  const limit = clampLimit(Math.trunc(probeRows), 1, 1, MAX_PROBE_ROWS);
  try {
    // 写路径 SQL 超时：行探测跟在写后，超时值取自池（假池/旧调用点 undefined = 不加超时）
    const rows = await pool.query<Record<string, unknown>>(
      `SELECT * FROM ${qualifyName('_SYS_BIC', `${packageId}/${objectName}`)} LIMIT ?`,
      [limit + 1],
      { timeoutMs: pool.statementTimeoutMs },
    );
    const { rows: sliced, truncated } = slicePage(rows, limit);
    return {
      sampledRows: sliced.length,
      truncated,
      columns: sliced[0] ? Object.keys(sliced[0]) : [],
      rows: sliced,
      ...(sliced.length === 0 ? { emptyHint: EMPTY_ROWS_HINT } : {}),
    };
  } catch (e) {
    return {
      ...empty,
      error:
        `行探测失败（不影响写入结果）：${e instanceof Error ? e.message : String(e)}。` +
        '对象可能未激活，或当前用户缺少 _SYS_BIC 下该对象的 SELECT 权限（可用 hana_data_preview 复核）',
    };
  }
}

/**
 * 行探测的唯一守卫：仅当「对象确实激活」且「probeRows > 0」时探测，否则返回 undefined。
 * create 与 update 共用同一守卫：各写一份时，改默认值/加守卫要同时找多处，漏一处即行为不一致。
 */
async function probeIfActivated(
  pool: HanaPool,
  packageId: string,
  objectName: string,
  activated: boolean,
  probeRows?: number,
): Promise<RowProbe | undefined> {
  const rows = probeRows ?? DEFAULT_PROBE_ROWS;
  if (!activated || rows <= 0) return undefined;
  return probeRuntimeRows(pool, packageId, objectName, rows);
}

/** 检查对象是否已存在（ACTIVE_OBJECT 或 INACTIVE_OBJECT） */
async function objectExists(pool: HanaPool, packageId: string, objectName: string): Promise<boolean> {
  for (const table of ['ACTIVE_OBJECT', 'INACTIVE_OBJECT']) {
    // 表名来自本函数内的字面量常量，仍统一走 quoteIdentifier（纵深防御：标识符引用只此一种拼法）。
    // 写路径 SQL 超时：存在性检查是写前必经腿，超时值取自池（假池/旧调用点 undefined = 不加超时）
    const rows = await pool.query<{ C: number }>(
      `SELECT COUNT(*) AS C FROM "_SYS_REPO".${quoteIdentifier(table)}
       WHERE PACKAGE_ID = ? AND OBJECT_NAME = ? AND OBJECT_SUFFIX = 'calculationview'`,
      [packageId, objectName],
      { timeoutMs: pool.statementTimeoutMs },
    );
    if ((rows[0]?.C ?? 0) > 0) return true;
  }
  return false;
}

/**
 * 是否存在**已激活版本**（ACTIVE_OBJECT 命中行）。
 *
 * 用途：写侧影响半径/破坏性判定只查 ACTIVE_OBJECTCROSSREF——目标没有已激活版本时，该图里没有
 * 本对象节点，判定结果天然为空，且不含未激活侧（INACTIVE_OBJECTCROSSREF）的下游引用。
 * 本函数只负责把这一事实查出来供回执如实标注，**不改变判定口径**（不自动改查 inactive 图）。
 */
async function hasActiveVersion(pool: HanaPool, packageId: string, objectName: string): Promise<boolean> {
  // 表名是字面量；写路径 SQL 超时（与 objectExists 同为写前必经腿）
  const rows = await pool.query<{ C: number }>(
    `SELECT COUNT(*) AS C FROM "_SYS_REPO"."ACTIVE_OBJECT"
     WHERE PACKAGE_ID = ? AND OBJECT_NAME = ? AND OBJECT_SUFFIX = 'calculationview'`,
    [packageId, objectName],
    { timeoutMs: pool.statementTimeoutMs },
  );
  return (rows[0]?.C ?? 0) > 0;
}

/**
 * 「仅 404（OBJECT_NOT_FOUND）才算不存在、其余错误 rethrow」的 fail-closed 判定（全文单点实现）。
 * 多处用它守「把读异常当成『不存在』会静默覆盖/删除他人对象」的语义（导入存在性守卫、临时副本
 * 探测/清理、三个补偿函数的探测）——各写一份时，任一处被顺手放松都不会在别处显形。
 */
export function isObjectNotFoundError(e: unknown): boolean {
  return e instanceof HanaBusinessError && e.code === 'OBJECT_NOT_FOUND';
}

/**
 * 自动取列的硬上限（**单点数值定义**在 metadata.service 的 TABLE_COLUMNS_LIMIT_MAX——它就是
 * getTableColumns 的 clampLimit 上限；本文件引用同一常量，不再手抄 500）：命中即视为**截断**——
 * 源表列数超过上限时只能映射前 N 列，回执必须如实标注（不许按「全列」口径静默建视图）。
 * 截断判定用 getTableColumns 回执的 `truncated`（count > limit，精确），不再用「取满 N 行」推测。
 */
const AUTO_COLUMN_LIMIT = TABLE_COLUMNS_LIMIT_MAX;

/**
 * 生成数据源定义所需的列信息（缺省从表元数据取全列）。
 *
 * 两条分支的口径：
 * - 省略 columns：按表元数据取全列，命中 AUTO_COLUMN_LIMIT 即 truncated=true（回执标注，不静默丢列）；
 * - 显式 columns：调用方**未给 dataTypeName** 的列按列名回查表元数据补齐（度量判定依赖类型——
 *   缺类型会被 isNumericType 判成非数值 ⇒ 默认 SUM_NUMERIC 下 0 度量 ⇒ 激活 40117）；
 *   列名在源表列目录中不存在时报可修正的中文错误（拼错的列名不应写进 PUT）。
 *   元数据目录自身触达上限时可能出现「列存在但落在目录之外」，此时不退化为硬错误（宽表是真实场景），
 *   只保留未解析的类型（由调用方在回执 warnings 标注）。
 *
 * Label 默认继承（2026-12 增补）：显式 description 优先；缺省时按「源 CV 输出描述（descriptionByColumn）
 * → 源表列注释（SYS.TABLE_COLUMNS.COMMENTS）」的顺序补，仍是空才回落列名（由生成器负责）。
 * 外部文档（字段对照表）里的名字不在 HANA 目录里，调用方应显式传 description。
 */
async function resolveColumns(
  pool: HanaPool,
  source: {
    schema: string;
    name: string;
    columns?: Array<{ columnName: string; dataTypeName?: string; description?: string }>;
    /** 源 CV 的输出字段描述（id → description）；物理表源不设置 */
    descriptionByColumn?: ReadonlyMap<string, string>;
  },
): Promise<{
  columns: Array<{ columnName: string; dataTypeName?: string; description?: string }>;
  truncated: boolean;
  unresolvedTypes: string[];
}> {
  const sourceDescription = (column: string): string | undefined => {
    const v = source.descriptionByColumn?.get(column);
    return v !== undefined && v.trim() !== '' ? v : undefined;
  };
  const catalogDescription = (comments: string | null | undefined): string | undefined =>
    comments !== undefined && comments !== null && comments.trim() !== '' ? comments : undefined;
  if (source.columns && source.columns.length > 0) {
    // 显式列：类型缺失必须查目录（度量判定依赖它）；描述缺失时，CV 源可由 descriptionByColumn
    // 直接补，物理表源才需要目录里的列注释（多一次只读，换取默认 Label）。
    const needsType = source.columns.some((c) => !c.dataTypeName);
    const needsComment =
      source.descriptionByColumn === undefined && source.columns.some((c) => c.description === undefined);
    if (!needsType && !needsComment) {
      return {
        columns: source.columns.map((c) => {
          const description = c.description ?? sourceDescription(c.columnName);
          return { columnName: c.columnName, dataTypeName: c.dataTypeName, ...(description ? { description } : {}) };
        }),
        truncated: false,
        unresolvedTypes: [],
      };
    }
    // 只查一次表列目录（与省略分支共用同一助手/上限）
    let page: Awaited<ReturnType<typeof getTableColumns>>;
    try {
      page = await getTableColumns(pool, source.schema, source.name, { limit: AUTO_COLUMN_LIMIT });
    } catch (e) {
      // 仅补描述时目录不可读（权限/缓存/对象刚创建）不阻断创建：Label 回落列名。
      // 类型缺失时仍需目录，保持原样抛出（否则度量判定会静默走错）。
      if (needsType) throw e;
      return {
        columns: source.columns.map((c) => {
          const description = c.description ?? sourceDescription(c.columnName);
          return { columnName: c.columnName, dataTypeName: c.dataTypeName, ...(description ? { description } : {}) };
        }),
        truncated: false,
        unresolvedTypes: [],
      };
    }
    const catalog = page.columns.filter((c) => typeof c.columnName === 'string' && c.columnName.length > 0);
    const catalogByName = new Map(catalog.map((c) => [c.columnName.toUpperCase(), c]));
    const unresolvedTypes: string[] = [];
    const columns = source.columns.map((c) => {
      const hit = catalogByName.get(c.columnName.toUpperCase());
      const description = c.description ?? sourceDescription(c.columnName) ?? catalogDescription(hit?.comments);
      if (c.dataTypeName) {
        return { columnName: c.columnName, dataTypeName: c.dataTypeName, ...(description ? { description } : {}) };
      }
      if (hit) {
        return {
          columnName: c.columnName,
          dataTypeName: hit.dataTypeName,
          ...(description ? { description } : {}),
        };
      }
      if (page.truncated) {
        // 目录被截断，无法判定「列不存在」还是「列在上限之外」——不误拒，如实记录待回执标注
        unresolvedTypes.push(c.columnName);
        return { columnName: c.columnName, ...(description ? { description } : {}) };
      }
      throw new HanaBusinessError(
        `显式列 "${c.columnName}" 不存在于源 ${source.schema}/${source.name}。` +
          `可用列：${catalog.map((k) => k.columnName).join(', ')}`,
      );
    });
    return { columns, truncated: false, unresolvedTypes };
  }
  const page = await getTableColumns(pool, source.schema, source.name, { limit: AUTO_COLUMN_LIMIT });
  return {
    columns: page.columns.map((c) => {
      const description = sourceDescription(c.columnName) ?? catalogDescription(c.comments);
      return { columnName: c.columnName, dataTypeName: c.dataTypeName, ...(description ? { description } : {}) };
    }),
    truncated: page.truncated,
    unresolvedTypes: [],
  };
}

/**
 * view_update 的声明式操作补丁（op=add_join：给当前视图追加一个 join；op=set_script：替换 SQL 模式脚本；
 * op=set_description：改视图描述/显示名——只动展示属性，不碰结构）
 */
/**
 * add_join 的带出字段：
 * - 字符串 = 字段名，按 join 源视图的输出分类自动判定属性/度量；
 * - 对象 = 显式声明（kind=measure 需给 aggregationType，缺省 sum）。
 */
export type JoinOutputFieldInput =
  | string
  | {
      id: string;
      kind?: 'attribute' | 'measure';
      aggregationType?: string;
      description?: string;
    };

export interface AddJoinOperation {
  op: 'add_join';
  /** join 源视图（仓库对象；BW query 视图/普通 CV/AV 均可，只读即可） */
  sourcePackageId: string;
  sourceObjectName: string;
  /** join 类型（默认 leftOuter） */
  joinType?: 'inner' | 'leftOuter' | 'rightOuter' | 'fullOuter';
  /** join 条件：leftField=当前输出节点已有字段；rightField=源视图字段（可不同名，自动重命名接线） */
  conditions: Array<{ leftField: string; rightField: string }>;
  /** 要透出到输出的源视图字段；缺省=源视图全部可见属性 − join 条件字段 − 左侧已有字段 */
  fields?: JoinOutputFieldInput[];
}

/** op=add_aggregation：在输出链尾追加 Aggregation 节点（重建列集合为 groupBy + measures） */
export interface AddAggregationOperation extends AddAggregationSpec {
  op: 'add_aggregation';
}

/** op=add_projection：在输出链尾追加 Projection 节点（可重命名节点列，输出字段 id 不变） */
export interface AddProjectionOperation extends AddProjectionSpec {
  op: 'add_projection';
}

/** op=add_rank：在输出链尾追加 Rank 节点（每组取前 threshold 条） */
export interface AddRankOperation extends AddRankSpec {
  op: 'add_rank';
}

/** op=add_union：在输出链尾追加 Union 节点（右输入为源视图的 Projection） */
export interface AddUnionOperation {
  op: 'add_union';
  /** 右侧源视图（仓库对象；只读即可） */
  sourcePackageId: string;
  sourceObjectName: string;
  /**
   * 输出字段对齐：id=当前输出字段，rightField=源视图字段（缺省同名）。
   * 省略 = 当前输出节点的全部基础属性/度量按同名字段对齐（源视图须同名）。
   */
  fields?: Array<{ id: string; rightField?: string }>;
}

/** op=auto_layout：按节点 DAG 自动分层重写 <layout><shapes>（纯展示，不影响激活） */
export interface AutoLayoutOperation extends AutoLayoutSpec {
  op: 'auto_layout';
}

/** op=set_script：替换 SQL 模式视图（SqlScriptView）的脚本与输出列（模型零 XML） */
export interface SetScriptOperation extends SetScriptSpec {
  op: 'set_script';
}

/**
 * op=set_description：改视图描述与/或显示名（模型零 XML）。
 * 真实语料里两者是**同一个** XML 锚点（根元素下的 `<descriptions defaultDescription="…"/>`）——
 * 两个字段都给时必须一致（否则见 setDescriptionInViewXml 的中文硬错误：一个锚点写不进两个值）。
 */
export interface SetDescriptionOperation {
  op: 'set_description';
  /** 视图描述（与 displayName 同锚点；见 view-edit 的 setDescriptionInViewXml 头注） */
  description?: string;
  /** 显示名 / Studio 语义的 Label（与 description 同锚点） */
  displayName?: string;
}

/** op=set_field_description：批量设置输出字段的描述/Label（只动展示属性） */
export interface SetFieldDescriptionOperation {
  op: 'set_field_description';
  fields: Array<{ field: string; description: string }>;
}

/** op=set_output_order：按给定顺序重排输出字段（只改 order 属性；fields=现有输出字段的全排列） */
export interface SetOutputOrderOperation {
  op: 'set_output_order';
  fields: string[];
}

export type ViewUpdateOperation =
  | AddJoinOperation
  | AddUnionOperation
  | AddProjectionOperation
  | AddAggregationOperation
  | AddRankOperation
  | AutoLayoutOperation
  | SetScriptOperation
  | SetDescriptionOperation
  | SetFieldDescriptionOperation
  | SetOutputOrderOperation
  | RenameFieldOperation
  | DropFieldOperation
  | AddCalculatedColumnOperation
  | SetCalculatedColumnOperation
  | SetAttributeFilterOperation
  | SetVariableOperation;

/** op=rename_field：改输出字段名（输出别名——keyMapping 的节点列不动；见 view-edit 的 renameFieldInViewXml） */
export interface RenameFieldOperation {
  op: 'rename_field';
  field: string;
  newName: string;
}

/** op=drop_field：删输出字段（删后视图须仍有 ≥1 度量，否则写入前即拒） */
export interface DropFieldOperation {
  op: 'drop_field';
  field: string;
}

/** op=add_calculated_column：在节点上新增计算列（公式 + 类型），映射为输出属性或度量（field 给出时套一层重绑既有基字段） */
export interface AddCalculatedColumnOperation {
  op: 'add_calculated_column';
  name: string;
  formula: string;
  datatype: string;
  length?: string;
  scale?: string;
  description?: string;
  node?: string;
  kind?: 'attribute' | 'measure';
  aggregationType?: string;
  field?: string;
}

/** op=set_calculated_column：修改已有节点计算列的公式与/或类型（见 view-edit 的 setCalculatedColumnInViewXml） */
export interface SetCalculatedColumnOperation {
  op: 'set_calculated_column';
  name: string;
  formula?: string;
  datatype?: string;
  length?: string;
  scale?: string;
  node?: string;
}

/** op=set_attribute_filter：给节点已有属性设置单值过滤器（口径面变更，破坏性判定按 attribute_filter_changed） */
export interface SetAttributeFilterOperation {
  op: 'set_attribute_filter';
  attribute: string;
  value: string;
  including?: boolean;
  node?: string;
}

/** op=set_variable：修改已有输入参数（口径面变更，破坏性判定按 variable_changed） */
export interface SetVariableOperation {
  op: 'set_variable';
  variableId: string;
  defaultValue?: string;
  description?: string;
  mandatory?: boolean;
}

/** 单条 add_join 操作的应用明细 */
export interface AddJoinOperationResult {
  op: 'add_join';
  source: { packageId: string; objectName: string; kind: string; resourceUri: string };
  join: {
    joinType: string;
    conditions: Array<{ leftField: string; rightField: string }>;
    joinAttributeNames: string[];
    /** 原输出节点（join 左侧输入） */
    previousFinalNode: string;
    /** 新输出节点（本次新增） */
    newJoinNode: string;
    newProjectionNode: string;
    dataSourceId: string;
  };
  /** 新增的输出字段（id + logicalModel order） */
  addedOutputFields: Array<{ id: string; order: number; description?: string }>;
  /** 默认带出字段的说明（显式传 fields 时无） */
  fieldSelectionNote?: string;
}

/** 单条 add_union 操作的应用明细 */
export interface AddUnionOperationResult {
  op: 'add_union';
  source: { packageId: string; objectName: string; kind: string; resourceUri: string };
  /** 原输出节点（union 左输入） */
  previousFinalNode: string;
  /** 新输出节点 */
  newUnionNode: string;
  /** 右侧源视图的投影节点 */
  newProjectionNode: string;
  dataSourceId: string;
  mappings: Array<{ id: string; rightField: string }>;
}

/** 单条 add_projection 操作的应用明细 */
export interface AddProjectionOperationResult {
  op: 'add_projection';
  previousFinalNode: string;
  newProjectionNode: string;
  fields: Array<{ id: string; source: string }>;
}

/** 单条 add_aggregation 操作的应用明细 */
export interface AddAggregationOperationResult {
  op: 'add_aggregation';
  previousFinalNode: string;
  newAggregationNode: string;
  groupBy: string[];
  measures: Array<{ field: string; aggregationType: string }>;
}

/** 单条 add_rank 操作的应用明细 */
export interface AddRankOperationResult {
  op: 'add_rank';
  previousFinalNode: string;
  newRankNode: string;
  partitionBy: string[];
  orderBy: Array<{ field: string; direction?: string }>;
  threshold: number;
}

/** 单条 auto_layout 操作的应用明细（纯展示） */
export interface AutoLayoutOperationResult {
  op: 'auto_layout';
  nodeCount: number;
  layerCount: number;
}

/** 单条 set_script 操作的应用明细 */
export interface SetScriptOperationResult {
  op: 'set_script';
  /** 被替换脚本的节点 id（SqlScript_1） */
  scriptNodeId: string;
  /** 重建后的输出属性/度量数 */
  attributeCount: number;
  measureCount: number;
  /** 脚本字符数（替换前 → 后） */
  scriptBytes: { before: number; after: number };
}

/** 单条 set_description 操作的应用明细 */
export interface SetDescriptionOperationResult {
  op: 'set_description';
  /** 实际写入的字段名（['description','displayName'] 的子集；目标值本就相同 ⇒ []，一个字节未动） */
  changed: string[];
}

/** 单条 set_field_description 操作的应用明细 */
export interface SetFieldDescriptionOperationResult {
  op: 'set_field_description';
  /** 实际写入的字段（值本就相同的不列） */
  changed: string[];
  /** 值本就相同、一个字节未动的字段 */
  unchanged: string[];
}

/** 单条 set_output_order 操作的应用明细 */
export interface SetOutputOrderOperationResult {
  op: 'set_output_order';
  /** 实际改写了 order 的字段（按新顺序） */
  changed: string[];
  /** order 值本就一致、一个字节未动的字段 */
  unchanged: string[];
  /** 本次写入后的完整输出顺序（= 入参 fields 的回显，便于回执直接核对） */
  order: string[];
}

/** 单条 rename_field 操作的应用明细 */
export interface RenameFieldOperationResult {
  op: 'rename_field';
  field: string;
  newName: string;
  /** 输出字段种类（属性 / 计算属性 / 度量 / 计算度量 / 限制度量） */
  kind: OutputFieldKind;
}

/** 单条 drop_field 操作的应用明细 */
export interface DropFieldOperationResult {
  op: 'drop_field';
  field: string;
  kind: OutputFieldKind;
  /** 删除后的输出字段计数（度量恒 ≥1——不满足在写入前即拒） */
  remaining: { attributes: number; measures: number };
  /** 随同清理的节点计算列（仅当它不再被引用） */
  removedCalculatedColumn?: { node: string; column: string };
}

/** 单条 add_calculated_column 操作的应用明细 */
export interface AddCalculatedColumnOperationResult {
  op: 'add_calculated_column';
  node: string;
  name: string;
  /** 输出字段 order（新增时 logicalModel 顺延；套用既有输出字段时为其原 order） */
  order: number;
  /** 输出分类（attribute / measure） */
  kind: 'attribute' | 'measure';
  /** 输出字段 id（新增时 = name；套用既有输出字段时 = field） */
  field: string;
  /** 写入的表达式语言 */
  expressionLanguage: 'COLUMN_ENGINE' | 'SQL';
  /** true=重绑了既有输出字段（套一层）；false=新增输出字段 */
  rewired: boolean;
}

/** 单条 set_calculated_column 操作的应用明细 */
export interface SetCalculatedColumnOperationResult {
  op: 'set_calculated_column';
  node: string;
  name: string;
  /** 实际改动的字段（formula / datatype / length / scale / expressionLanguage 的子集） */
  changed: string[];
  /** 当前/新写入的表达式语言 */
  expressionLanguage?: 'COLUMN_ENGINE' | 'SQL';
}

/** 单条 set_attribute_filter 操作的应用明细 */
export interface SetAttributeFilterOperationResult {
  op: 'set_attribute_filter';
  node: string;
  attribute: string;
  including: boolean;
  /** true=替换了该属性上原有的过滤器；false=新增 */
  replaced: boolean;
}

/** 单条 set_variable 操作的应用明细 */
export interface SetVariableOperationResult {
  op: 'set_variable';
  variableId: string;
  changed: string[];
}

/** 任一 operation 的应用明细（按 op 判别） */
export type AppliedOperationResult =
  | AddJoinOperationResult
  | AddUnionOperationResult
  | AddProjectionOperationResult
  | AddAggregationOperationResult
  | AddRankOperationResult
  | AutoLayoutOperationResult
  | SetScriptOperationResult
  | SetDescriptionOperationResult
  | SetFieldDescriptionOperationResult
  | SetOutputOrderOperationResult
  | RenameFieldOperationResult
  | DropFieldOperationResult
  | AddCalculatedColumnOperationResult
  | SetCalculatedColumnOperationResult
  | SetAttributeFilterOperationResult
  | SetVariableOperationResult;

/**
 * 迁移声明闸门的结果记录（回执审计字段，与 DryRunReport.migration 同一形状）。
 * `required` = 本次变更被判定为破坏性（必须声明才放行）；`provided` = 调用方声明的策略；
 * `accepted` = 闸门结论。**不做任何自动迁移动作**：migration 只是「调用方显式承认破坏并声明策略」
 * 的声明位，对下游视图的实际处理由编排层按影响半径决定。
 */
export interface MigrationGateRecord {
  required: boolean;
  provided?: string;
  accepted: boolean;
  /** 声明附注（调用方随声明提供；仅记录，不参与判定） */
  note?: string;
}

/**
 * dryRun 预演回执：只读预演——一次 PUT、一次 probe、一次缓存失效、一次信号量都不发生。
 * 与 UpdateCalculationViewResult 用 `mode` 字段判别（联合返回类型）。
 */
export interface DryRunReport {
  mode: 'dryRun';
  /** 设计时基线，与判定同源（同一次锁内 fileMeta 读）；etag 缺省 = 该次读取没拿到 ETag（不补读拼装） */
  base: { versionId?: string; etag?: string };
  /** 归一化后的结构 diff；baselineUnavailable=true 时是「未判」的空壳占位（empty=true、各集合为空），不是比较结果 */
  diff: ViewDiff;
  /**
   * 破坏性判定（**直接下游（单跳）** × diff；level: none=非破坏, breaking=破坏,
   * unknown=**未判**——unknown ≠ 非破坏，须配合 baselineUnavailable 读）。
   * 下游只计**设计时引用**（运行时目录引用已过滤，见 designTimeDownstream）。
   */
  breaking: BreakingAssessment;
  /**
   * 影响半径：**直接下游（单跳）**（impact() 默认 depth=1；传递影响面请用 hana_metadata_where_used 的 depth>1）。
   * truncated=true 时 downstream 与 downstreamCount 只是下界。runtimeOnly（>0 才出现）=被过滤掉的运行时
   * 引用条数：downstream.length + runtimeOnly = 本次单跳检索的原始节点数，过滤可复核、不静默。
   */
  impact: { downstream: GraphEdge[]; truncated: boolean; asOf: string; runtimeOnly?: number };
  /** 闸门在预演里的投影：accepted=false 表示「同样的调用去掉 dryRun 会被拒绝」；未判时不拦（required=false/accepted=true） */
  migration: MigrationGateRecord;
  /**
   * 设计时内容为空/缺失（基线不可用，仅在该情形产生）：本次**未做破坏性判定**——diff 是空壳占位、
   * breaking.level='unknown'（未判 ≠ 非破坏）、migration.required 如实为 false。
   * fail-open 的理由：空串基线会被 diff 视作「全部新增」，据以拦截会误拦合法写入；宁可放行 + 响亮标注
   * （warnings 里有一句），也不拿假基线拦人。
   */
  baselineUnavailable?: boolean;
  /** 目标对象**没有已激活版本**（仅在该情形产生）：判定基于 ACTIVE_OBJECTCROSSREF，未含 inactive 侧下游引用 */
  noActiveVersion?: boolean;
  /** 诚实性提示（有则列、无则空数组）：影响半径被截断、归一化后文本差异不判为变更、基线不可用 */
  warnings: string[];
}

export interface UpdateCalculationViewResult {
  object: { packageId: string; objectName: string; objectSuffix: 'calculationview' };
  updated: boolean;
  /** 实测激活状态（本 SPS 合法模型写入即激活） */
  activated: boolean;
  /** 激活检查失败的一行摘要 */
  activationErrors?: string;
  /** 激活未通过的完整明细（含 DDL 全文）：无需再调 hana_view_validate 即可定位 */
  activationDetail?: ActivationDetail;
  /** 激活报错的结构化解析（报错字段/节点/原因；由 activationDetail 文本提取，不改原始报错） */
  activationDiagnosis?: ActivationDiagnosis;
  /**
   * 外置知识入口：激活失败时附带的官方文档链接（计算列表达式/函数）。
   * 自动方言纠错重写一次后仍未激活（多次尝试无果）或报错不在可自动纠正范围内时，
   * 按这些官方链接核对语法/函数支持，而不是继续盲试。
   */
  knowledgeLinks?: KnowledgeLink[];
  meta?: FileMeta;
  /** operations 模式：逐条应用明细（xml 全量模式无此字段） */
  operationsResult?: {
    applied: AppliedOperationResult[];
    xmlBytes: { before: number; after: number };
  };
  /** xml 全量模式：护栏校验摘要（operations 模式无此字段），供模型免回读自检 */
  xmlVerification?: FullXmlGuardResult;
  /** 激活后的行探测（probeRows>0 且对象已激活时才有）——与 create 回执同形 */
  rowProbe?: RowProbe;
  /** 写入回执的新基线（写响应头 ETag）；缺省 = 响应头没给，不补读拼装（语义见 etagSource） */
  etag?: string;
  /** etag 来源：'response-header'=写响应头同刻读数；'unavailable'=响应头未带 ETag */
  etagSource?: EtagSource;
  /** 写入后的服务端版本号（与 etag 同一次写响应读取，不拼装） */
  version?: number;
  /** ETag 基线缺失、本次更新退回无 If-Match 路径时的如实说明（正常路径不产生该字段） */
  updateNote?: string;
  /**
   * 破坏性判定（**直接下游（单跳）** × 结构 diff；成功回执必然带出，非破坏时 level='none'、items=[]）。
   * 基线不可用时是「未判」空壳（level='unknown'、items=[]）——unknown ≠ 非破坏，由 baselineUnavailable 标注。
   */
  breaking?: BreakingAssessment;
  /** 迁移声明闸门记录（只报告，不阻断）。成功回执必然带出 */
  migration?: MigrationGateRecord;
  /** 判定输入中被过滤掉的**运行时目录引用**条数（>0 才出现；downstreamCount + runtimeOnly = 原始节点数） */
  runtimeOnly?: number;
  /** 设计时内容为空/缺失：本次**未做破坏性判定**（diff 空壳、breaking.level='unknown'、闸门跳过；仅该情形产生） */
  baselineUnavailable?: boolean;
  /** 目标对象在本次写入**之前没有已激活版本**（判定未含 inactive 侧下游；本字段反映写前事实） */
  noActiveVersion?: boolean;
  /** 诚实性提示（仅在有值得标注的事实时产生）：基线不可用 / 影响半径被截断 / 无已激活版本 */
  warnings?: string[];
  /** 端到端耗时（operations 模式含读取与确定性变换；xml 模式无意义故不返回） */
  elapsedMs?: number;
  /**
   * 写入激活失败后依据 HANA 报错自动修正表达式语言并重试的记录（add_calculated_column / set_calculated_column 命中方言错配时产生）：
   * from/to 为被切换的表达式语言，activated 为重试后的实际激活状态。
   */
  autoCorrected?: Array<{
    node: string;
    name: string;
    field: string;
    from: CalculatedExpressionLanguage;
    to: CalculatedExpressionLanguage;
    activated: boolean;
  }>;
}

/**
 * 更新写临界区的产出（锁内一次算完，锁外只做回执组装）：
 * - dryRun 分支直接返回只读预演回执（不写库、不发 probe、不改缓存、不取信号量）；
 * - write 分支带回写响应与判定材料——回执的 breaking/warnings/baselineUnavailable 由它们组装。
 * 判定材料只在锁内产出，锁外拿不到；故随返回值一并带出，而不是锁外重算（重算必然漂移）。
 */
type UpdateLockOutcome =
  | { kind: 'dryRun'; report: DryRunReport }
  | {
      kind: 'write';
      meta: FileMeta;
      ifMatch?: string;
      operationsResult: UpdateCalculationViewResult['operationsResult'];
      xmlVerification?: FullXmlGuardResult;
      breaking: BreakingAssessment;
      /** 判定输入中过滤掉的运行时目录引用条数（>0 时随回执带出；见 designTimeDownstream） */
      runtimeOnly: number;
      /** 基线不可用（未做判定）——写路径据此在回执里给 warnings 并（隐含）跳过闸门 */
      baselineUnavailable: boolean;
      /** 目标对象写前没有已激活版本（回执标注；不改变判定口径） */
      noActiveVersion: boolean;
      /** 激活报错驱动的计算列表达式语言自动纠正记录（add/set_calculated_column；未触发则缺省） */
      autoCorrected?: UpdateCalculationViewResult['autoCorrected'];
    };

/**
 * 读取 xmlFile（全量 XML 的文件载荷）——用于整段 XML 超出客户端工具参数上限、且客户端与
 * 服务端共享文件系统（或服务器本机有该文件）的场景；HTTP/远程 MCP 请改用 xmlGzipBase64。
 *
 * 路径口径与 `hana_repo_import` 的 filePath **完全一致**：只接受服务器工作目录内的相对路径
 * （resolveLocalPath；绝对路径与 '..' 逃逸一律拒绝）。编码/空白口径与压缩载荷共用
 * decodeXmlBytes（UTF-8 可带 BOM；UTF-16 明确拒绝）；读不到/不是文件/空文件/超上限都归一为
 * **可修正的中文业务错误**（原生 ENOENT 经信封会变成「内部错误」，调用方无从据此改路径）。
 *
 * 创建/更新动作不执行取数，文件里的 schema 引用不触发 HANA_READ_SCHEMA（实际取数由读/执行侧
 * 的权限管理负责）。
 */
async function readXmlFileContent(filePath: string): Promise<string> {
  const abs = resolveLocalPath(filePath, 'xmlFile', '或改用 xmlGzipBase64（gzip+base64 内联，不依赖服务器本地文件）');
  let fileStat;
  try {
    fileStat = await stat(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new HanaBusinessError(
      `xmlFile 指向的本地文件不存在或不可读：${filePath}（按服务器工作目录 ${process.cwd()} 解析；` +
        `${code ?? (e instanceof Error ? e.message : String(e))}）。HTTP/远程 MCP 请改用 xmlGzipBase64`,
    );
  }
  if (!fileStat.isFile()) throw new HanaBusinessError(`xmlFile 不是普通文件：${filePath}`);
  if (fileStat.size === 0) throw new HanaBusinessError(`xmlFile 是空文件：${filePath}`);
  if (fileStat.size > MAX_XML_PAYLOAD_BYTES) {
    throw new HanaBusinessError(
      `xmlFile 超过上限（${fileStat.size} > ${MAX_XML_PAYLOAD_BYTES} 字节）：${filePath}。` +
        '设计时 CV XML 通常几百 KB；请确认没有选错文件',
    );
  }
  return decodeXmlBytes(await readFile(abs), `xmlFile（${filePath}）`);
}

/**
 * 依据激活失败报错，规划 add_calculated_column / set_calculated_column 的表达式语言自动纠正（内部纠错机制，不是工具入参）：
 * - HANA 报 SQL 表达式无法转列存储表达式 / sql syntax error → 把当前写 SQL 的命中字段切到 COLUMN_ENGINE；
 * - HANA 报列引擎表达式语法错误（Expression is not valid / Evaluator / expected TK_*）→ 切到 SQL；
 * - 优先按报错里的 attribute 名或公式文本定位单个字段；定位不到时只在本次恰好 1 个候选时纠正；
 * - 其他错误（类型不匹配、缺列、权限等）不纠正，原样回传。
 */
function planFormulaDialectRetry(
  meta: FileMeta,
  operations: readonly ViewUpdateOperation[],
  applied: readonly AppliedOperationResult[],
):
  | {
      overrides: Map<number, CalculatedExpressionLanguage>;
      corrections: Array<{
        node: string;
        name: string;
        field: string;
        from: CalculatedExpressionLanguage;
        to: CalculatedExpressionLanguage;
      }>;
    }
  | undefined {
  const detail = activationDetailOf(meta);
  if (!detail) return undefined;
  const errorText = activationErrorTextOf(detail) ?? '';
  if (errorText === '') return undefined;
  // HANA 报错自带报错字段（attribute (X)）与计算节点（calculationNode (Y)）：优先按它们定位命中的计算列
  const diagnosis = diagnoseActivationError(errorText);
  const sqlFailed = /SQL expression\b[\s\S]*?cannot be converted to column store expression|sql syntax error/i.test(
    errorText,
  );
  const ceFailed = /\bEvaluator\b|Expression is not valid|expected TK_[A-Z_]+/i.test(errorText);
  if (sqlFailed === ceFailed) return undefined;
  const from: CalculatedExpressionLanguage = sqlFailed ? 'SQL' : 'COLUMN_ENGINE';
  const to: CalculatedExpressionLanguage = sqlFailed ? 'COLUMN_ENGINE' : 'SQL';
  const candidates: Array<{ index: number; name: string; formula: string; node: string; field: string }> = [];
  for (let i = 0; i < operations.length; i++) {
    const op = operations[i];
    const entry = applied[i];
    if (op.op === 'add_calculated_column') {
      if (!entry || entry.op !== 'add_calculated_column') continue;
      if (entry.expressionLanguage !== from) continue;
      candidates.push({ index: i, name: op.name, formula: op.formula, node: entry.node, field: entry.field });
    } else if (op.op === 'set_calculated_column') {
      if (!entry || entry.op !== 'set_calculated_column') continue;
      if (op.formula === undefined || op.formula.trim() === '') continue;
      if (entry.expressionLanguage !== from) continue;
      candidates.push({ index: i, name: op.name, formula: op.formula, node: entry.node, field: op.name });
    }
  }
  if (candidates.length === 0) return undefined;
  const byLocation = candidates.filter(
    (c) =>
      diagnosis?.attribute !== undefined &&
      (c.name === diagnosis.attribute || c.field === diagnosis.attribute) &&
      (diagnosis.node === undefined || c.node === diagnosis.node),
  );
  const mentioned =
    byLocation.length > 0
      ? byLocation
      : candidates.filter(
          (c) => errorText.includes(`(${c.name})`) || (c.formula !== '' && errorText.includes(c.formula)),
        );
  const chosen = mentioned.length > 0 ? mentioned : candidates.length === 1 ? candidates : [];
  if (chosen.length === 0) return undefined;
  const overrides = new Map<number, CalculatedExpressionLanguage>();
  for (const c of chosen) overrides.set(c.index, to);
  return {
    overrides,
    corrections: chosen.map((c) => ({ node: c.node, name: c.name, field: c.field, from, to })),
  };
}

/**
 * 更新 Calculation View 设计时定义（XS REST：PUT + If-Match ETag 乐观锁；冲突 → 业务失败信封 + 机读码 412）。
 * 更新方式：全量 XML 覆盖（xml 内联 / xmlFile 文件 / xmlGzipBase64 压缩内联，三选一）与 operations 补丁互斥；
 * - input.xml：全量 XML 覆盖（复杂改造用）；
 * - input.xmlFile：全量 XML 的本地文件载荷（服务器工作目录内的相对路径）——需要共享文件系统；
 * - input.xmlGzipBase64：完整 XML 的 gzip+base64（参数体积约为原文 1/5–1/4）——HTTP/远程 MCP 或
 *   客户端工具参数上限时的首选；三种载荷的解码都在任何 HANA 访问之前完成；
 * - input.xmlStage：分片暂存载荷（先经 stage 协议上传）；内容在服务端组装，规划期不可见；
 * - input.operations：声明式操作补丁——读设计时当前内容，逐条确定性变换（view-edit，BW 方言同款）后
 *   走同一 PUT 路径；多条按序应用。模型无需读取也不生成 XML。
 * 并发：整段「取基线 → 读内容/变换 → PUT」同一把 keyed lock（与 create/activate/delete/import 同键）；
 * 锁内取基线 ⇒ 锁内不再有他人写入（消除「锁外取基线 + 锁内写新内容」的伪 412）。调用方显式传 ifMatch
 * 时以传入值为准（空串/纯空白已在入口归一为未提供），那次 fileMeta 读仍保留为存在性检查。
 * 破坏性判定：PUT 之前做「结构 diff（before=设计时当前内容，两模式同源）→ 直接下游（单跳）影响半径 →
 * 破坏性判定」，两分支共用同一份计算（下游只计设计时引用、运行时 __RT_* 过滤，见 designTimeDownstream）：
 * - dryRun=true ⇒ 返回 DryRunReport 即收尾（不写库、不 probe、不改缓存、不取信号量）；
 * - 否则破坏性变更必须有 migration 声明才放行，未声明以 migration_required 拒绝（发生在 PUT 之前 ⇒ 零写入）；
 *   声明只记录、不触发自动迁移；
 * - 设计时内容为空/缺失 ⇒ 基线不可用：不做判定（breaking.level='unknown'、闸门跳过）+ 响亮标注
 *   （fail-open，见 baselineUnavailable 注释）——未判 ≠ 判为非破坏。
 */
export async function updateCalculationView(
  config: HanaConfig,
  pool: HanaPool,
  packageId: string,
  objectName: string,
  input: {
    xml?: string;
    xmlFile?: string;
    xmlGzipBase64?: string;
    /** 分片暂存载荷（先经 stage 协议上传）；与 xml/xmlFile/xmlGzipBase64 四选一 */
    xmlStage?: string;
    operations?: ViewUpdateOperation[];
    graph?: GraphPatch;
    layout?: boolean;
  },
  opts: {
    ifMatch?: string;
    activate?: boolean;
    probeRows?: number;
    /** true=只读预演：算 diff/影响半径/破坏性判定后返回 DryRunReport，不发起任何写入 */
    dryRun?: boolean;
    /** 破坏性变更的显式声明位：未声明时破坏性变更被拒绝。
     *  取值 = 字段级迁移策略（cast/preserve_column/move）或 acknowledge_dependents（显式承担、不做字段级迁移）。 */
    migration?: { strategy: MigrationDeclaration; note?: string };
  } = {},
  client?: XsRestClient,
): Promise<UpdateCalculationViewResult | DryRunReport> {
  assertWritePackageAllowed(packageId, objectName);
  assertSafeObjectName(objectName, '视图');
  const xmlFile = input.xmlFile?.trim() ? input.xmlFile : undefined;
  const xmlGzipBase64 = input.xmlGzipBase64?.trim() ? input.xmlGzipBase64 : undefined;
  const xmlStageId = input.xmlStage?.trim() ? input.xmlStage : undefined;
  const payloadInputs = [
    input.xml !== undefined ? 'xml' : undefined,
    xmlFile !== undefined ? 'xmlFile' : undefined,
    xmlGzipBase64 !== undefined ? 'xmlGzipBase64' : undefined,
    xmlStageId !== undefined ? 'xmlStage' : undefined,
  ].filter((x): x is string => x !== undefined);
  if (payloadInputs.length > 1) {
    throw new HanaBusinessError(
      `xml / xmlFile / xmlGzipBase64 / xmlStage 四选一，请勿同时提供（本次同时收到：${payloadInputs.join(' + ')}）`,
    );
  }
  // 文件载荷：本地读取；压缩载荷：纯内存解码；分片载荷：服务端暂存区组装。
  // 三条都在任何 HANA 访问之前完成——解码/读取/组装失败时一次 HANA 操作都不发生。
  const xmlFromFile = xmlFile !== undefined ? await readXmlFileContent(xmlFile) : undefined;
  const xmlFromGzip = xmlGzipBase64 !== undefined ? decodeXmlGzipBase64(xmlGzipBase64) : undefined;
  let xmlFromStage: string | undefined;
  if (xmlStageId !== undefined) {
    xmlFromStage = assembleStagedXml(xmlStageId, { packageId, objectName }).text;
  }
  const effectiveXml = input.xml ?? xmlFromFile ?? xmlFromGzip ?? xmlFromStage;
  const hasOperations = input.operations !== undefined && input.operations.length > 0;
  const hasGraph = input.graph !== undefined;
  const modeCount = Number(hasOperations) + Number(effectiveXml !== undefined) + Number(hasGraph);
  if (modeCount > 1)
    throw new HanaBusinessError(
      '全量 XML 载荷（xml / xmlFile / xmlGzipBase64 / xmlStage）/ operations / graph 三选一，请勿同时提供',
    );
  if (modeCount === 0) {
    throw new HanaBusinessError(
      '需要提供全量 XML 载荷（xml / xmlFile / xmlGzipBase64 / xmlStage）、operations（声明式操作补丁）或 graph（模块图增量合并）之一',
    );
  }
  // 入口统一归一：显式传空串/纯空白不能当「有基线」——否则会静默退化成「无 If-Match 写」，
  // 且因 ifMatch !== undefined 而不产生 updateNote（「是否带 If-Match」与「无基线」的说明字段必须同口径）。
  // 归一后空串与未提供完全同路径：能带 If-Match 时才带，带不了必有 updateNote。
  const baseline = opts.ifMatch?.trim() || undefined;

  const startedAt = Date.now();
  // 写入全程复用同一 XS 会话（读基线 → 变换 → PUT）：省掉一次登录往返，也让读到的基线
  // 与写出的 If-Match 出自同一会话视角
  const { rest, file: designFile } = designTimeTarget(config, objectName, client);
  // 写临界区（keyed lock）覆盖「基线读 → 内容读/变换 → 判定 → PUT」整段：基线读与写同源
  // （不会出现两个并发 update 各读基线再互相覆盖）；operations 的源视图读取与 diff/影响半径也在锁内，
  // 判定材料与 PUT 同源（dryRun 只读，取锁只是与写路径同序排队）。
  // 锁序 keyed lock → 网络/DB；激活信号量在 writeFile 内部取（晚于本锁，不反转）；锁不可重入。
  // 全量 xml 由调用方给出，若其基于更早的读取服务端无从得知——412 是唯一冲突信号，需要更强保证请传 ifMatch。
  const outcome = await withKeyedLock(
    writeLockKey(packageId, normalizeObjectName(objectName)),
    async (): Promise<UpdateLockOutcome> => {
      const baseMeta = await rest.fileMeta(packageId, designFile);
      // 判定输入的事实（写前取）：目标没有已激活版本时，impact() 的 active 图里没有本对象节点，
      // 回执需如实标注「本次影响面未含 inactive 侧下游」。必须在 PUT 之前取——本 SPS 写入即激活，
      // 写后再查会得到「有激活版本」，把写前的事实抹掉。
      const noActiveVersion = !(await hasActiveVersion(pool, packageId, objectName));
      // 设计时读取的 ETag 同样归一（空串/纯空白不当有值）：与入口归一同一口径，updateNote 的
      // === undefined 判断才不会漏报「本次没带 If-Match」
      const ifMatch = baseline ?? (baseMeta.ETag?.trim() || undefined);
      let xml: string;
      let beforeXml: string;
      let operationsResult: UpdateCalculationViewResult['operationsResult'];
      let xmlVerification: FullXmlGuardResult | undefined;
      if (hasOperations) {
        // 变换基线取设计时文件当前内容（与 ETag 同会话读取），而非已激活版本（ACTIVE_OBJECT）：
        // 存在未激活的挂起改动时，若以激活版为基线变换再覆盖设计时文件会静默丢失挂起工作。
        const designTimeXml = await rest.fileContent(packageId, designFile);
        if (!designTimeXml || designTimeXml.trim() === '') {
          throw new HanaBusinessError(`视图 ${packageId}/${objectName} 无设计时内容，无法应用 operations`);
        }
        const { xml: updatedXml, applied } = await applyViewUpdateOperations(pool, input.operations!, designTimeXml);
        operationsResult = {
          applied,
          xmlBytes: { before: designTimeXml.length, after: updatedXml.length },
        };
        // diff 基线与变换基线同源（设计时当前内容）；operations 分支无需额外读取
        beforeXml = designTimeXml;
        xml = updatedXml;
      } else if (hasGraph) {
        // graph 增量合并：以设计时当前内容为基线，按 id 合并 sources/nodes，重建结构段后走同一写路径。
        const designTimeXml = await rest.fileContent(packageId, designFile);
        if (!designTimeXml || designTimeXml.trim() === '') {
          throw new HanaBusinessError(`视图 ${packageId}/${objectName} 无设计时内容，无法应用 graph`);
        }
        const parsed = parseGraphFromViewXml(designTimeXml);
        const merged = mergeGraphPatch(parsed, input.graph!);
        const resolvedSources = await resolveGraphSources(pool, merged.sources);
        const mergedXml = mergeGraphIntoViewXml(designTimeXml, input.graph!, resolvedSources, {
          layout: input.layout !== false,
        });
        xmlVerification = guardFullXmlUpdate(mergedXml, objectName);
        beforeXml = designTimeXml;
        xml = mergedXml;
      } else {
        // 全量通道护栏：解析性 + scenario id 一致性 + logicalModel 重接线（手工改 XML 两大高频事故，激活前拦下）
        xmlVerification = guardFullXmlUpdate(effectiveXml!, objectName);
        // xml 模式的判定/预演基线同样取设计时当前内容（与 operations 分支同源），故在同一锁临界区内
        // 补一次**纯读**（基线读 → 内容读 → 判定 → PUT 仍同临界区，锁序不反转）
        beforeXml = await rest.fileContent(packageId, designFile);
        xml = effectiveXml!;
      }

      // 判定三件套（dryRun 与闸门共用同一份计算）：影响半径 → 设计时下游过滤 → 结构 diff → 破坏性判定。
      // 影响半径 seed 用**调用方原名**（本通道 objectName 就是裸对象名），不复用锁键的 normalizeObjectName：
      // 图节点名必须与 ACTIVE_OBJECTCROSSREF.OBJECT_NAME 精确等值，归一会把「本身以设计时后缀结尾的
      // 合法对象名」剥成别的节点 ⇒ downstream 判空、闸门静默放行。锁键归一是「同一设计时文件」的另一回事。
      // depth: 1 显式写死（= impact() 默认值）——防止有人改默认值让判定口径静默变化；传递影响面用 where_used(depth>1)。
      const impactResult = await impact(
        pool,
        {
          packageId,
          objectName,
          objectSuffix: 'calculationview',
        },
        { depth: 1 },
      );
      const { diff, breaking, downstream, runtimeOnly, baselineUnavailable } = assessUpdateBreaking(
        beforeXml,
        xml,
        impactResult,
      );

      if (opts.dryRun) {
        // 预演的**唯一**出口：此返回之后不写库、不发 probe、不改缓存、不取信号量（本函数在锁外直接返回报告）
        return {
          kind: 'dryRun' as const,
          report: buildDryRunReport({
            baseMeta,
            beforeXml,
            afterXml: xml,
            diff,
            breaking,
            impactResult,
            downstream,
            runtimeOnly,
            baselineUnavailable,
            noActiveVersion,
            migration: opts.migration,
          }),
        };
      }
      // 迁移声明闸门：破坏性变更必须有声明才放行；拒绝发生在 PUT **之前** ⇒ 一次写都不发生。
      // 基线不可用时 breaking 是「未判」（level='unknown'，unknown ≠ 'breaking'）⇒ 本行自然跳过——
      // 这正是基线不可用时的 fail-open 落点。
      assertMigrationDeclared(breaking, opts.migration, `更新 ${packageId}/${objectName}`);

      // 显式挑字段：opts 还带 probeRows（供行探测用），不得作为写参数透传给 updateViaRest
      let meta = await updateViaRest(config, packageId, objectName, xml, { ifMatch, activate: opts.activate }, rest);
      // 激活报错驱动的内部纠错：仅针对 add/set_calculated_column 的表达式语言错配（SQL↔COLUMN_ENGINE），
      // 依据 HANA 报错识别失败方言，从原始设计时基线重做变换并重写一次；其他错误原样回传。
      let autoCorrected: UpdateCalculationViewResult['autoCorrected'];
      if (hasOperations && meta.Attributes?.SapBackPack?.Activated !== true) {
        const plan = planFormulaDialectRetry(meta, input.operations!, operationsResult?.applied ?? []);
        if (plan) {
          const retryTransform = await applyViewUpdateOperations(pool, input.operations!, beforeXml, plan.overrides);
          let retryIfMatch: string | undefined;
          try {
            const currentMeta = await rest.fileMeta(packageId, designFile);
            retryIfMatch = currentMeta.ETag?.trim() || undefined;
          } catch {
            retryIfMatch = undefined;
          }
          meta = await updateViaRest(
            config,
            packageId,
            objectName,
            retryTransform.xml,
            { ifMatch: retryIfMatch, activate: opts.activate },
            rest,
          );
          operationsResult = {
            applied: retryTransform.applied,
            xmlBytes: { before: beforeXml.length, after: retryTransform.xml.length },
          };
          const retryActivated = meta.Attributes?.SapBackPack?.Activated === true;
          autoCorrected = plan.corrections.map((c) => ({ ...c, activated: retryActivated }));
        }
      }
      // 分片载荷的消费点在**写成功之后**：dryRun/校验/冲突失败保留 stage（可重试），成功后一次性消费。
      // 清理失败不升级成写失败（TTL 会兜底），故丢弃返回值。
      if (xmlStageId !== undefined) discardPayloadStage(xmlStageId);
      // ifMatch 一并带出锁体：基线缺失（既没显式传、设计时读取也没拿到 ETag）要让回执如实说明，
      // 不能只留在锁内（与 activate 的 activateNote 同形）
      return {
        kind: 'write' as const,
        meta,
        ifMatch,
        operationsResult,
        xmlVerification,
        breaking,
        runtimeOnly,
        baselineUnavailable,
        noActiveVersion,
        ...(autoCorrected ? { autoCorrected } : {}),
      };
    },
  );

  if (outcome.kind === 'dryRun') {
    // 预演到此为止：零副作用——缓存不失效（没写）、行探测不发起（没有「刚写入并激活」的前提）
    return outcome.report;
  }
  const {
    meta,
    ifMatch,
    operationsResult,
    xmlVerification,
    breaking,
    runtimeOnly,
    baselineUnavailable,
    noActiveVersion,
    autoCorrected,
  } = outcome;
  const activated = meta.Attributes?.SapBackPack?.Activated === true;
  const detail = activationDetailOf(meta);
  const activationDiagnosis = detail ? diagnoseActivationError(activationErrorTextOf(detail)) : undefined;
  // 回执的诚实性提示（与 dryRun 回执共用同一份文案常量——两处各写一遍必然漂移）：
  // - 基线不可用：未判（breaking.level='unknown'，unknown ≠ 非破坏）；
  // - 影响半径截断：breaking.impactTruncated 为真时附同一句警告（与 dryRun 回执一字不差）；
  // - 目标没有已激活版本：判定基于 active 图，未含 inactive 侧下游。
  const warnings: string[] = [];
  if (baselineUnavailable) warnings.push(BASELINE_UNAVAILABLE_WARNING);
  if (breaking.impactTruncated) warnings.push(IMPACT_TRUNCATED_WARNING);
  if (noActiveVersion) warnings.push(NO_ACTIVE_VERSION_WARNING);
  if (autoCorrected && autoCorrected.length > 0) {
    const detailText = autoCorrected
      .map((c) => `${c.name}（${c.from}→${c.to}，${c.activated ? '重试激活成功' : '重试后仍未激活'}）`)
      .join('；');
    const retryExhausted = autoCorrected.every((c) => !c.activated);
    const why = activationDiagnosis
      ? `${activationDiagnosis.summary}；可对照回执 knowledgeLinks 中的官方文档核对表达式与函数支持`
      : '请对照回执 knowledgeLinks 中的官方文档核对表达式与函数支持';
    warnings.push(
      `依据激活报错自动切换计算列表达式语言并重写一次：${detailText}` +
        (retryExhausted ? `（多次尝试仍失败：${why}）` : ''),
    );
  }
  // 写后失效视图缓存：紧贴写路径，把「最多 60s 后自愈」变成「立即」
  invalidateViewCache(packageId, objectName);
  // 基线缺失是**静默退化**吗？不——与 activate 同形：回执给 updateNote + 日志留痕（仅该情形产生字段，
  // 不制造恒为空噪音）。说明句与 delete/activate 两处共用同一骨架（noIfMatchNote），只有补救指引按动作传入。
  let updateNote: string | undefined;
  if (ifMatch === undefined) {
    updateNote = noIfMatchNote(
      '设计时元数据读取未返回 ETag（且未显式提供 ifMatch）',
      '更新',
      '需要并发保护请先自行读取基线并显式传 ifMatch',
    );
    logger.warn({ packageId, objectName }, updateNote);
  }
  // 行探测：对象确实激活后才探（同 create，让"激活成功但 0 行"当场可见）
  const rowProbe = await probeIfActivated(pool, packageId, objectName, activated, opts.probeRows);
  return {
    object: { packageId, objectName, objectSuffix: 'calculationview' },
    updated: true,
    activated,
    ...(detail ? { activationErrors: activationSummary(detail), activationDetail: detail } : {}),
    ...(activationDiagnosis ? { activationDiagnosis } : {}),
    // 外置知识入口：激活失败时附官方文档链接（自动纠错重试仍无果时的兜底；激活成功不制造噪音）
    ...(activated ? {} : { knowledgeLinks: [...CALC_COLUMN_DOC_LINKS] }),
    meta: stripInternalMeta(meta),
    // 回执基线：etag/etagSource/version 与 meta 同一次写响应（响应头 ETag + SapBackPack），不二次读取不拼装。
    // meta 仍按现状 stripInternalMeta 后透出——它现在会带上响应头 ETag 与 etagSource，这是有意的新基线。
    ...writeReceiptBaseline(meta),
    // 成功回执必带上判定与闸门记录（非破坏时只报告：level='none'、required=false）；
    // 基线不可用时 breaking 是「未判」空壳（level='unknown'）、闸门已跳过（migration.required 如实为 false，
    // unknown 不等于判定为非破坏），由 baselineUnavailable + warnings 响亮标注。
    breaking,
    migration: migrationGateRecord(breaking, opts.migration),
    // 被过滤掉的运行时目录引用条数照实带出（>0 才产生，不制造恒为空噪音）：与删除回执同口径，不许静默过滤。
    ...(runtimeOnly > 0 ? { runtimeOnly } : {}),
    ...(baselineUnavailable ? { baselineUnavailable: true } : {}),
    ...(noActiveVersion ? { noActiveVersion: true } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(operationsResult ? { operationsResult, elapsedMs: Date.now() - startedAt } : {}),
    ...(xmlVerification ? { xmlVerification } : {}),
    ...(rowProbe ? { rowProbe } : {}),
    ...(updateNote ? { updateNote } : {}),
    ...(autoCorrected ? { autoCorrected } : {}),
  };
}

/* ── 破坏性判定与迁移闸门（update 与 delete 共用的判定/拒绝/回执组装）────── */

/**
 * 设计时下游引用（**直接下游单跳**，impact() 默认 depth=1）与运行时引用条数——update 闸门与删除闸门
 * **共用同一份过滤**（一处实现，别写两遍）。判定只认单跳：每次写都要跑，全闭包代价太大。
 *
 * 实测事实（真实库只读核证）：全库 2277 个 calculationview 无一例外都带一条 `__RT_CATALOG_VIEW__`
 * 后继行（运行时目录视图引用本对象自身，isRuntime 判定见 catalog.service.ts:81 与
 * metadata.service.ts:290）。因此 impact() 的 nodes 对**任何已激活对象恒非空**；不过滤则「已激活视图的
 * 普通删除」与「任何已激活对象的 DryRun」会被一律判成破坏，拦下本可正常执行的删除。
 * 过滤理由：下游只认**设计时引用**——它才会因 schema/定义变更而断；运行时目录视图是激活链自动生成的
 * 伴生品，不构成「下游消费者」。runtimeOnly = 被过滤掉的条数，调用方如实上报、不许静默过滤。
 */
function designTimeDownstream(impactResult: ClosureResult): { downstream: GraphEdge[]; runtimeOnly: number } {
  const downstream = impactResult.nodes.filter((e) => !e.isRuntime);
  return { downstream, runtimeOnly: impactResult.nodes.length - downstream.length };
}

/**
 * 删除闸门的**判定件**（impact → 运行时引用过滤 → assessViewDeletion）——`deleteCalculationView` 与
 * `applyChangeset` 的整体预检**共用同一实现**（两处各写一份时，「这次删除会不会被拦」的判定
 * 必然漂移成两种行为）。
 * 只判定、不抛错：拒绝由调用点施加（单对象路径走 assertMigrationDeclared；批次预检要一次收齐
 * 全部被拦项，不能在第一项上被异常打断）。
 */
export interface DeletionGateAssessment {
  breaking: BreakingAssessment;
  /** 被过滤掉的运行时目录引用条数（回执如实带出，不许静默过滤；见 designTimeDownstream） */
  runtimeOnly: number;
  /** 判定读取时点（impact().asOf）：判定与 DELETE 之间存在依赖新增窗口，调用方据此核对 */
  asOf: string;
  /** 目标没有已激活版本（判定基于 active 图，未含 inactive 侧下游） */
  noActiveVersion: boolean;
}

/**
 * 评估「删除某个对象」是否命中破坏性判定表的删除行。
 * 判定用**调用方原名**：图节点名必须与 ACTIVE_OBJECTCROSSREF 的 OBJECT_NAME 精确等值，归一会把
 * 「本身以设计时后缀结尾的合法对象名」（如 A.calculationview）剥成 A ⇒ downstream 判空
 * （锁键归一与图节点名是两件事）。depth: 1 写死 = 只认**直接下游（单跳）**，见 designTimeDownstream。
 */
export async function assessDeletionGate(
  pool: HanaPool,
  packageId: string,
  objectName: string,
): Promise<DeletionGateAssessment> {
  const impactResult = await impact(pool, { packageId, objectName, objectSuffix: 'calculationview' }, { depth: 1 });
  const { downstream, runtimeOnly } = designTimeDownstream(impactResult);
  const breaking = assessViewDeletion({ packageId, objectName }, { downstream, truncated: impactResult.truncated });
  // 判定输入的事实：没有已激活版本 ⇒ active 图里没有本对象节点，判定不含 inactive 侧下游（只标注，不改口径）
  const noActiveVersion = !(await hasActiveVersion(pool, packageId, objectName));
  return { breaking, runtimeOnly, asOf: impactResult.asOf, noActiveVersion };
}

/**
 * 基线不可用时的统一告警句（dryRun 与写路径回执共用同一句——两处各写一遍必然漂移）。
 * 口径：**不做判定 + 响亮标注**（fail-open）——空串设计时内容是**假基线**，拿它判 diff 会把
 * 「无基线」读成「全部新增」，据此拦截会误拦合法写入；宁可放行并如实标注，也不拿假基线拦人。
 */
const BASELINE_UNAVAILABLE_WARNING = '设计时内容为空，无法建立 diff 基线：本次未做破坏性判定';

/**
 * 影响半径被截断时的统一告警句（dryRun 与写路径共用）。截断 = 达到 impact() 节点上限：
 * 级别照判，但 downstream 列表与 downstreamCount 只是下界，判定可能低估影响面。两通道一字不差。
 */
const IMPACT_TRUNCATED_WARNING =
  '影响半径检索被截断（达到节点上限）：downstream 列表与 downstreamCount 只是下界，破坏性判定可能低估影响面';

/**
 * 目标对象没有已激活版本时的统一提示（update / dryRun / delete 三处共用）。
 * 只标注事实、不改判定口径：影响半径仍只查 ACTIVE_OBJECTCROSSREF，未激活侧的下游引用不在本次判定内。
 */
const NO_ACTIVE_VERSION_WARNING =
  '目标对象没有已激活版本：影响半径与破坏性判定基于 ACTIVE_OBJECTCROSSREF（该图中没有本对象节点），' +
  '结果不含未激活侧 INACTIVE_OBJECTCROSSREF 的下游引用';

/**
 * 无基线时的**空壳占位** diff 工厂（每次返回新对象，避免共享常量被就地改坏）。它**不是比较结果**，
 * 必须与 baselineUnavailable + warnings 一起读；刻意不产出「空定义 vs 新 XML」的真 diff
 * （那会把「无基线」显示成「全部新增」）。
 */
function emptyViewDiff(): ViewDiff {
  return {
    empty: true,
    dataSources: { added: [], removed: [], changed: [] },
    nodes: { added: [], removed: [], changed: [] },
    output: { changed: false },
    outputs: { added: [], removed: [], changed: [] },
    variables: { added: [], removed: [], changed: [] },
    root: { changed: [] },
  };
}

/**
 * 判定用的解析：解析失败转成可读业务错误，不裸抛（裸抛会被工具层当成未知内部错误）。
 * 「判不了」不等于「不是破坏性」——**基线存在但解析不了**时 fail-closed（不写入），而不是静默跳过闸门；
 * 与「基线不可用」（不存在可信基线，fail-open + 标注）刻意区别：这里基线和内容都在，只有解析层失败。
 */
function parseForAssessment(xml: string, label: string): ViewDefinition {
  try {
    return parseViewDefinition(xml);
  } catch (e) {
    throw new HanaBusinessError(
      `${label}无法解析，破坏性判定无法执行（未发起写入）：${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * 更新判定的核心件（dryRun 与写路径共用同一份计算——两处各算一遍必然漂移）：
 * 设计时下游过滤 → 基线可用性 → 结构 diff → 破坏性判定；downstream/runtimeOnly 一并返回供回执引用。
 * 基线不可用（设计时内容为空/纯空白）时**不做判定**：拿空定义当 diff 基线会把「无基线」读成
 * 「全部新增」、误拦本可放行的写——宁可 fail-open + 响亮标注，也不拿假基线拦人。
 */
function assessUpdateBreaking(
  beforeXml: string,
  xml: string,
  impactResult: ClosureResult,
): {
  diff: ViewDiff;
  breaking: BreakingAssessment;
  downstream: GraphEdge[];
  runtimeOnly: number;
  baselineUnavailable: boolean;
} {
  // 下游判定只认设计时引用：运行时 __RT_* 目录引用在这里被过滤（实测事实与理由见 designTimeDownstream）；
  // 删除闸门走同一个助手——一处实现，两个闸门的过滤口径不会漂移。
  const { downstream, runtimeOnly } = designTimeDownstream(impactResult);
  const baselineUnavailable = beforeXml.trim() === '';
  let diff: ViewDiff;
  let breaking: BreakingAssessment;
  if (baselineUnavailable) {
    // 不做判定：diff 只给**空壳占位**（不可当真）；breaking.level='unknown' 把「未判」钉进形状
    // （unknown ≠ 非破坏：判定从未执行必须与「判为非破坏」在形状上可区分）；migration.required 因此如实为
    // false——**不做判定 ≠ 判定为非破坏**（unknown 不是 breaking，不判就不拦）。
    // level='unknown' 由 migrate.rules.BreakingAssessment 承载（跨代理冻结接口：none | breaking | unknown）。
    diff = emptyViewDiff();
    breaking = {
      level: 'unknown',
      items: [],
      downstreamCount: downstream.length,
      impactTruncated: impactResult.truncated,
    };
  } else {
    diff = diffViewDefinitions(parseForAssessment(beforeXml, '当前设计时内容'), parseForAssessment(xml, '新的 XML'));
    breaking = assessBreaking(diff, { downstream, truncated: impactResult.truncated });
  }
  return { diff, breaking, downstream, runtimeOnly, baselineUnavailable };
}

/**
 * 闸门谓词（**单一实现**）：破坏性且未声明 ⇒ 该动作会被拒。
 * `assertMigrationDeclared`（单对象路径：判到即抛）与 `applyChangeset` 的整体预检（批次：判而不抛，
 * 把整批被拦项一次收齐再统一拒绝）共用同一谓词——两处各写一份时，预检与执行期闸门的口径必然漂移。
 */
export function migrationGateRejected(
  breaking: BreakingAssessment,
  migration: { strategy: string; note?: string } | undefined,
): boolean {
  return breaking.level === 'breaking' && migration === undefined;
}

/**
 * 迁移声明闸门：破坏性变更必须有显式 migration 声明才放行；只判定与拒绝，**不做任何自动迁移动作**
 * （自动改下游视图超出本服务边界）。拒绝点在任何写动作之前 ⇒ 零写入；消息只陈述事实（命中哪几条
 * rule/target），**不给补救指引**（写明怎么放行等于教调用方绕过）；机读材料在 rawDetail.breaking.items。
 * level='unknown'（基线不可用 ⇒ 未判）不是 breaking ⇒ 不拦（不判就不拦；unknown ≠ 非破坏，由回执标注）。
 */
function assertMigrationDeclared(
  breaking: BreakingAssessment,
  migration: { strategy: string; note?: string } | undefined,
  actionLabel: string,
): void {
  if (!migrationGateRejected(breaking, migration)) return;
  throw HanaBusinessError.withRawDetail(
    `${actionLabel} 被拒绝：本次变更命中 ${breaking.items.length} 项破坏性规则` +
      `（${summarizeBreakingItems(breaking.items)}），调用方未声明 migration 迁移策略。` +
      `该限制由服务端在写入之前判定施加，本次未发生任何写入。`,
    'migration_required',
    // 机读载荷：调用方据此逐条决定策略；形状与成功回执的 breaking 字段一致
    { breaking },
  );
}

/** 破坏项一行摘要（消息里的人读部分；机读部分在 rawDetail/回执的 items）：超过 5 条折为「等共 N 项」 */
export function summarizeBreakingItems(items: BreakingAssessment['items']): string {
  const shown = items.slice(0, 5).map((item) => `${item.rule}(${item.target})`);
  return items.length > shown.length ? `${shown.join('、')}、等共 ${items.length} 项` : shown.join('、');
}

/**
 * 闸门结果记录（回执审计）。`accepted` = 闸门结论：写路径走到回执时必为 true；
 * dryRun 里它回答「同样的调用去掉 dryRun 会不会被放行」。未判（level='unknown'）⇒ required=false /
 * accepted=true：不判就不拦（unknown ≠ 非破坏）。与单对象路径的闸门谓词**同一实现**。
 */
function migrationGateRecord(
  breaking: BreakingAssessment,
  migration: { strategy: string; note?: string } | undefined,
): MigrationGateRecord {
  return {
    required: breaking.level === 'breaking',
    ...(migration ? { provided: migration.strategy } : {}),
    // 与单对象路径的闸门谓词**同一实现**（`accepted = !rejected`）：两处各写一份必然漂移。
    accepted: !migrationGateRejected(breaking, migration),
    ...(migration?.note ? { note: migration.note } : {}),
  };
}

/**
 * 组装 dryRun 回执。
 * base/impact 都必须与判定同源：base 取自锁内那次 fileMeta 读，impact 就是本次判定的那次影响半径查询
 * （两处各查一次会给出互相矛盾的版本/半径，预演就不可信了）。
 * 两处过滤/占位在组装期如实标注、不静默：下游列表已剔运行时引用（runtimeOnly 给条数）；
 * 基线不可用时 warnings 给一句、baselineUnavailable 置位（diff/breaking 是空壳占位，别当真）。
 */
function buildDryRunReport(args: {
  baseMeta: FileMeta;
  beforeXml: string;
  afterXml: string;
  diff: ViewDiff;
  breaking: BreakingAssessment;
  impactResult: ClosureResult;
  /** 已过滤运行时引用的下游列表（与 breaking 判定同源：同一份 designTimeDownstream 结果，直接下游单跳） */
  downstream: GraphEdge[];
  /** 被过滤掉的运行时引用条数（>0 才在回执里产生该字段） */
  runtimeOnly: number;
  /** 基线不可用（未做判定；diff/breaking 为空壳占位） */
  baselineUnavailable: boolean;
  /** 目标对象没有已激活版本（回执标注；不改变判定口径） */
  noActiveVersion: boolean;
  migration: { strategy: string; note?: string } | undefined;
}): DryRunReport {
  const base: DryRunReport['base'] = {};
  const version = args.baseMeta.SapBackPack?.Version;
  if (version !== undefined) base.versionId = String(version);
  const etag = args.baseMeta.ETag?.trim();
  if (etag) base.etag = etag;
  // 诚实性提示（有则列、无则空数组）：只列「调用方可能误读回执」的几类事实
  const warnings: string[] = [];
  if (args.baselineUnavailable) {
    warnings.push(BASELINE_UNAVAILABLE_WARNING);
  }
  if (args.impactResult.truncated) {
    warnings.push(IMPACT_TRUNCATED_WARNING);
  }
  // 目标没有已激活版本：影响半径/判定基于 active 图，未含 inactive 侧下游——如实标注（不改变判定口径）
  if (args.noActiveVersion) {
    warnings.push(NO_ACTIVE_VERSION_WARNING);
  }
  // 基线不可用时 diff 是空壳占位（empty=true 而非「比较结果」）：此时不许给出「文本有变化但不判为变更」的提示
  // （那句只在真的比较过、结论为「无结构差异」时才成立）——否则会把「未判」误读成「已判为无变更」。
  if (!args.baselineUnavailable && args.diff.empty && args.beforeXml !== args.afterXml) {
    warnings.push('归一化比较后无结构差异：原始 XML 文本有变化（布局/文档序/聚合方言等写法差异），这些差异不判为变更');
  }
  return {
    mode: 'dryRun',
    base,
    diff: args.diff,
    breaking: args.breaking,
    impact: {
      downstream: args.downstream,
      truncated: args.impactResult.truncated,
      asOf: args.impactResult.asOf,
      ...(args.runtimeOnly > 0 ? { runtimeOnly: args.runtimeOnly } : {}),
    },
    migration: migrationGateRecord(args.breaking, args.migration),
    warnings,
    ...(args.baselineUnavailable ? { baselineUnavailable: true } : {}),
    ...(args.noActiveVersion ? { noActiveVersion: true } : {}),
  };
}

/** 删除结果（回执基线是**删除前**读到的 ETag/版本——对象删掉后没有可读的基线） */
export interface DeleteCalculationViewResult {
  object: { packageId: string; objectName: string; objectSuffix: 'calculationview' };
  deleted: boolean;
  /** 删除前读到的基线 ETag（缺省 = 删除前读也没拿到，回执如实缺省，不拼装） */
  etag?: string;
  /** 基线来源：删除前读（'read-back'）；删除前读未拿到 ETag 时为 'unavailable' */
  etagSource?: EtagSource;
  /** 删除前读到的服务端版本号（与 etag 同一次读取） */
  version?: number;
  /** ETag 基线缺失、本次删除退回无 If-Match 路径时的如实说明（正常路径不产生该字段） */
  deleteNote?: string;
  /**
   * 破坏性判定（**直接下游（单跳）**有引用 ⇒ level='breaking'；无引用 ⇒ 'none'；判定/回执都用
   * impact() 的默认 depth=1 口径，需要传递影响面请用 hana_metadata_where_used 的 depth>1）。
   * 成功回执必然带出（只报告，不阻断）。
   * 下游只计**设计时引用**：运行时 __RT_* 目录引用已在判定输入处过滤（见 designTimeDownstream 的实测说明，
   * 不过滤的话任何已激活对象的删除都会被误拦）。
   */
  breaking?: BreakingAssessment;
  /** 迁移声明闸门记录（删除通道的声明位 strategy 固定为 acknowledge_dependents；形状见 MigrationGateRecord） */
  migration?: MigrationGateRecord;
  /**
   * 判定读取时点（impact().asOf，进程时区 ISO 秒级）：删除闸门的判定发生在锁**外**，判定与 DELETE
   * 之间存在依赖新增窗口（见 deleteCalculationView 头注）——本字段是下游集合的读取时点，调用方据此
   * 判断窗口大小（判定之后新增的依赖不会体现在 breaking/下游计数里）。
   */
  impactAsOf: string;
  /**
   * 判定输入中被过滤掉的**运行时目录引用**条数（>0 才产生该字段，不制造恒为空噪音；见 designTimeDownstream）。
   * 与 update 回执同口径：downstreamCount + runtimeOnly = 本次单跳检索的原始节点数，过滤可复核、不静默。
   */
  runtimeOnly?: number;
  /**
   * 目标对象在删除前**没有已激活版本**（仅在该情形产生）：删除闸门的判定基于 ACTIVE_OBJECTCROSSREF，
   * 该图中没有本对象节点，结果不含未激活侧（INACTIVE_OBJECTCROSSREF）的下游引用。
   */
  noActiveVersion?: boolean;
  /**
   * 诚实性提示（仅在有值得标注的事实时产生该字段，不制造恒为空噪音）：
   * 目标没有已激活版本时给 NO_ACTIVE_VERSION_WARNING 一句（与 update/dryRun 共用同一份文案常量）。
   */
  warnings?: string[];
}

/**
 * 删除 Calculation View 设计时对象（XS REST：锁内取基线 + If-Match DELETE；412/404 以机读码透出）。
 *
 * 破坏性判定（判定表「删除整个视图」行 + 迁移声明闸门）：
 * 判定把「删除整个视图（下游有引用）」列为破坏、处置口径是「先解除依赖或调用方显式承担」，
 * 破坏性变更必须在写入前阻断 ⇒ 删除同样进闸门，声明位 strategy 固定为 acknowledge_dependents
 * （删除没有可自动化的迁移策略）。
 * 下游无引用 ⇒ 不阻断，回执带 breaking.level='none'。
 * 「下游」= **直接下游（单跳）的设计时下游**（impact() 默认 depth=1）：运行时 __RT_* 目录引用在判定
 * 输入处过滤（与 update 闸门共用 designTimeDownstream）——实测每个已激活对象都带一条
 * __RT_CATALOG_VIEW__ 自引用行，不过滤则本闸门会拦截所有已激活对象的删除。
 * 影响半径查询放在锁**外**（deleteViaRest 自持锁且锁不可重入；更根本地，**本对象的锁挡不住别人加依赖**——
 * 加依赖是去写「依赖方」对象，取的是依赖方的锁。放锁内只会拉长临界区、买不到任何保护；跨进程真相
 * 仍是 ETag + 服务端语义）。判定与 DELETE 之间的依赖新增窗口由此如实存在——回执带
 * impactAsOf（判定读取时点），调用方据此核对窗口；判定刻意只认单跳（每次写都跑全闭包代价太大），
 * 需要传递影响面请用 hana_metadata_where_used(depth>1)。
 *
 * `opts.ifMatch`（可选）：调用方传入**预读**的删除基线（变更集 delete 项用），
 * 使「预读 → 删除」之间的第三方写入以 412 暴露（该项 conflict_external）；不传 = 锁内自取删除前基线。
 */
export async function deleteCalculationView(
  config: HanaConfig,
  pool: HanaPool,
  packageId: string,
  objectName: string,
  opts: {
    migration?: { strategy: 'acknowledge_dependents'; note?: string };
    /**
     * 调用方**预读**的删除基线（可选、向后兼容）：透传给 deleteViaRest 作为 DELETE 的
     * If-Match ⇒ 「预读 → 删除」之间的第三方写入必得 412（不再被锁内重取的基线吸收）。
     * 不传 = 锁内自取删除前基线（单对象通道语义）。
     */
    ifMatch?: string;
  } = {},
  client?: XsRestClient,
): Promise<DeleteCalculationViewResult> {
  assertWritePackageAllowed(packageId, objectName);
  assertSafeObjectName(objectName, '视图');
  // 判定件与变更集整体预检共用（assessDeletionGate：impact → 运行时引用过滤 → assessViewDeletion）——
  // 两处各写一份时「这次删除会不会被拦」的判定必然漂移（见该函数头注）。
  const gate = await assessDeletionGate(pool, packageId, objectName);
  // 迁移声明闸门：下游有引用且未声明 ⇒ 在 DELETE 之前拒绝（一次写都不发生；deleteViaRest 尚未被调用）
  assertMigrationDeclared(gate.breaking, opts.migration, `删除 ${packageId}/${objectName}`);
  const baseline = await deleteViaRest(config, packageId, objectName, client, opts.ifMatch);
  // 写后失效视图缓存：删除也是写（运行时对象下线由服务端激活链处理，缓存立即失效更诚实）
  invalidateViewCache(packageId, objectName);
  const result: DeleteCalculationViewResult = {
    object: { packageId, objectName, objectSuffix: 'calculationview' },
    deleted: true,
    etag: baseline.etag,
    etagSource: baseline.etag !== undefined ? 'read-back' : 'unavailable',
    version: baseline.version,
    // 成功回执必带上判定与闸门记录（无下游时只报告：level='none'、required=false）
    breaking: gate.breaking,
    migration: migrationGateRecord(gate.breaking, opts.migration),
    // 判定读取时点（impact().asOf）：判定在锁外、与 DELETE 之间有依赖新增窗口（见函数头注）——
    // 如实带出「下游集合是什么时刻读的」，调用方据此核对窗口（判定之后新增的依赖不体现在本次判定里）。
    impactAsOf: gate.asOf,
    // 被过滤掉的运行时目录引用条数照实带出（>0 才产生）：与 update 回执同口径，不许静默过滤。
    ...(gate.runtimeOnly > 0 ? { runtimeOnly: gate.runtimeOnly } : {}),
    // 目标没有已激活版本：判定基于 active 图，未含 inactive 侧下游——机读位 + 同一句可读提示
    ...(gate.noActiveVersion ? { noActiveVersion: true as const, warnings: [NO_ACTIVE_VERSION_WARNING] } : {}),
  };
  // 基线缺失是**静默退化**吗？不——与 activate 同形：回执给 deleteNote + 日志留痕（仅该情形产生字段）。
  if (baseline.ifMatchMissing) {
    result.deleteNote = noIfMatchNote(
      '删除前元数据读取未返回 ETag',
      '删除',
      '需要并发保护请先自行读取基线（读取 → 核对 → 再删除）',
    );
    logger.warn({ packageId, objectName }, result.deleteNote);
  }
  return result;
}

/* ── operations 声明式补丁（修改 CV 零 XML）──────────────────
 * 由 updateCalculationView 的 operations 模式调用：读当前定义 → 逐条确定性变换 → 复用原 PUT 路径。
 * 变换规则与 BW query 视图生成器同款（范本：ZDEMO/ZDEMO20 的 join 链），
 * 全部在服务端确定性完成——模型只传声明式参数，不读也不生成 XML。 */

/** 视图类型 → DataSource resourceUri 的目录段名 */
const KIND_URI_SEGMENT: Record<string, string> = {
  calculationview: 'calculationviews',
  attributeview: 'attributeviews',
  analyticview: 'analyticviews',
};

/**
 * operations 模式的逐条变换（由 updateCalculationView 在写临界区内调用）：以设计时当前内容为基线，
 * 按声明顺序应用操作，返回变换后的 XML 与逐条明细。除 add_join 要读 join 源视图外，其余 op 都只改
 * 当前视图自身（无跨包读取）。创建/更新动作不执行取数，脚本与 XML 里的 schema 引用不做
 * HANA_READ_SCHEMA 判定（实际取数由读/执行侧的权限管理负责）。
 * 任一条失败即抛错、不产出半成品——变换全部在 PUT 之前完成，失败时一次写都不发生。
 */
async function applyViewUpdateOperations(
  pool: HanaPool,
  operations: readonly ViewUpdateOperation[],
  designTimeXml: string,
  /** 激活报错驱动的内部重试：按操作下标强制指定 add/set_calculated_column 的表达式语言（非工具入参） */
  languageOverrides?: ReadonlyMap<number, CalculatedExpressionLanguage>,
): Promise<{ xml: string; applied: AppliedOperationResult[] }> {
  const applied: AppliedOperationResult[] = [];
  let currentXml = designTimeXml;
  for (let opIndex = 0; opIndex < operations.length; opIndex++) {
    const op = operations[opIndex];
    // 未知 op id 的兜底（工具层 zod 之外的脚本/内部调用）：getViewOp 未命中即抛中文硬错误并列出合法值；
    // 不加这一道，拼错的 id 会落进链尾的 add_join 分支被当 add_join 处理。
    getViewOp(op.op as ViewOpId);
    // 按 op 分派：add_join 读源视图定义后接线；其余 op 都只改当前视图自身（无跨包读取），
    // 口径面对（set_attribute_filter / set_variable）同样零跨对象访问——读取范围声明是空的。
    if (op.op === 'set_script') {
      const r = setScriptInViewXml(currentXml, op);
      applied.push({
        op: 'set_script',
        scriptNodeId: r.scriptNodeId,
        attributeCount: r.attributeCount,
        measureCount: r.measureCount,
        scriptBytes: r.scriptBytes,
      });
      currentXml = r.xml;
    } else if (op.op === 'set_description') {
      // 形状校验（别静默无操作）：两个字段都没给 = 调用方漏参，入口即拒（与 view-edit 的守卫同义）
      if (op.description === undefined && op.displayName === undefined) {
        throw new HanaBusinessError(
          'set_description 需要至少给出 description 或 displayName 之一（两者都没给 = 无操作，已拒绝）',
        );
      }
      const r = setDescriptionInViewXml(currentXml, op);
      applied.push({ op: 'set_description', changed: r.changed });
      currentXml = r.xml;
    } else if (op.op === 'set_field_description') {
      const r = setFieldDescriptionsInViewXml(currentXml, op);
      applied.push({ op: 'set_field_description', changed: r.changed, unchanged: r.unchanged });
      currentXml = r.xml;
    } else if (op.op === 'set_output_order') {
      const r = setOutputOrderInViewXml(currentXml, op);
      applied.push({ op: 'set_output_order', changed: r.changed, unchanged: r.unchanged, order: [...op.fields] });
      currentXml = r.xml;
    } else if (op.op === 'rename_field') {
      const r = renameFieldInViewXml(currentXml, op);
      applied.push({ op: 'rename_field', field: r.field, newName: r.newName, kind: r.kind });
      currentXml = r.xml;
    } else if (op.op === 'drop_field') {
      const r = dropFieldFromViewXml(currentXml, op.field);
      applied.push({
        op: 'drop_field',
        field: r.field,
        kind: r.kind,
        remaining: r.remaining,
        ...(r.removedCalculatedColumn ? { removedCalculatedColumn: r.removedCalculatedColumn } : {}),
      });
      currentXml = r.xml;
    } else if (op.op === 'add_calculated_column') {
      const forced = languageOverrides?.get(opIndex);
      const r = addCalculatedColumnToViewXml(currentXml, op, forced ? { expressionLanguage: forced } : {});
      applied.push({
        op: 'add_calculated_column',
        node: r.node,
        name: r.name,
        order: r.order,
        kind: r.kind,
        field: r.field,
        expressionLanguage: r.expressionLanguage,
        rewired: r.rewired,
      });
      currentXml = r.xml;
    } else if (op.op === 'set_calculated_column') {
      const forced = languageOverrides?.get(opIndex);
      const r = setCalculatedColumnInViewXml(currentXml, op, forced ? { expressionLanguage: forced } : {});
      applied.push({
        op: 'set_calculated_column',
        node: r.node,
        name: r.name,
        changed: r.changed,
        ...(r.expressionLanguage ? { expressionLanguage: r.expressionLanguage } : {}),
      });
      currentXml = r.xml;
    } else if (op.op === 'set_attribute_filter') {
      const r = setAttributeFilterInViewXml(currentXml, op);
      applied.push({
        op: 'set_attribute_filter',
        node: r.node,
        attribute: r.attribute,
        including: r.including,
        replaced: r.replaced,
      });
      currentXml = r.xml;
    } else if (op.op === 'set_variable') {
      const r = setVariableInViewXml(currentXml, op);
      applied.push({ op: 'set_variable', variableId: r.variableId, changed: r.changed });
      currentXml = r.xml;
    } else if (op.op === 'add_union') {
      const r = await applyAddUnionOperation(pool, op, currentXml);
      applied.push(r.result);
      currentXml = r.xml;
    } else if (op.op === 'add_projection') {
      const r = addProjectionToViewXml(currentXml, op);
      applied.push({
        op: 'add_projection',
        previousFinalNode: r.previousFinalNodeId,
        newProjectionNode: r.newProjectionNodeId,
        fields: op.fields.map((f) => ({ id: f.id, source: f.source ?? f.id })),
      });
      currentXml = r.xml;
    } else if (op.op === 'add_aggregation') {
      const r = addAggregationToViewXml(currentXml, op);
      applied.push({
        op: 'add_aggregation',
        previousFinalNode: r.previousFinalNodeId,
        newAggregationNode: r.newAggregationNodeId,
        groupBy: [...op.groupBy],
        measures: op.measures.map((m) => ({ ...m })),
      });
      currentXml = r.xml;
    } else if (op.op === 'add_rank') {
      const r = addRankToViewXml(currentXml, op);
      applied.push({
        op: 'add_rank',
        previousFinalNode: r.previousFinalNodeId,
        newRankNode: r.newRankNodeId,
        partitionBy: [...op.partitionBy],
        orderBy: op.orderBy.map((o) => ({ ...o })),
        threshold: op.threshold,
      });
      currentXml = r.xml;
    } else if (op.op === 'auto_layout') {
      const r = autoLayoutViewXml(currentXml, op);
      applied.push({ op: 'auto_layout', nodeCount: r.nodeCount, layerCount: r.layerCount });
      currentXml = r.xml;
    } else {
      const r = await applyAddJoinOperation(pool, op, currentXml);
      applied.push(r.result);
      currentXml = r.xml;
    }
  }
  return { xml: currentXml, applied };
}

/**
 * 应用一条 add_join 操作（读源视图定义 + 确定性变换；不写库）：
 * 1. 校验条件/字段名（join 条件左字段必须是当前输出节点已有字段；右字段必须是源视图输出字段）
 * 2. 读源视图定义取可用字段目录（1 次 SQL）
 * 3. 解析带出字段（显式校验，缺省自动选择）
 * 4. view-edit 变换：新增 DataSource + Projection + Join，logicalModel 重接线（字符串手术零损耗）
 */
async function applyAddJoinOperation(
  pool: HanaPool,
  op: AddJoinOperation,
  currentXml: string,
): Promise<{ xml: string; result: AddJoinOperationResult }> {
  assertSafeObjectName(op.sourcePackageId, 'join 源包');
  assertSafeObjectName(op.sourceObjectName, 'join 源视图');
  // 条件数与条件字段的守卫留在本层：本函数是服务层公共 API（脚本/内部调用不经过工具面 zod），
  // 非法输入应在读 join 源（1 次 SQL）之前失败。工具面 schema 对条件数有同一上限（.max(10)），
  // 两处同值是有意的重复——放宽其一必须同步另一个，否则工具面能过、服务层拒。
  if (op.conditions.length === 0) {
    throw new HanaBusinessError('join 条件不能为空：至少提供一组 {leftField, rightField}');
  }
  if (op.conditions.length > 10) {
    throw new HanaBusinessError('join 条件过多（>10 组），请确认建模意图');
  }
  for (const c of op.conditions) {
    assertSafeRuntimeName(c.leftField, 'join 条件左字段');
    assertSafeRuntimeName(c.rightField, 'join 条件右字段');
  }
  for (const f of op.fields ?? []) {
    assertSafeRuntimeName(typeof f === 'string' ? f : f.id, '带出字段');
  }
  const joinType = op.joinType ?? 'leftOuter';
  const target = getJoinTargetAttrs(currentXml);

  // 源视图定义（可用字段目录）
  const source = await getViewDefinition(pool, op.sourcePackageId, op.sourceObjectName);
  const sourceKind = source.definition?.kind ?? source.object.objectSuffix;
  if (!source.definition) {
    throw new HanaBusinessError(`join 源 ${op.sourcePackageId}/${op.sourceObjectName} 无可解析定义（无 CDATA）`);
  }
  const sourceAttrs = source.definition.outputs.attributes;
  if (sourceAttrs.length === 0) {
    throw new HanaBusinessError(
      `join 源 ${op.sourcePackageId}/${op.sourceObjectName} 没有输出属性字段，无法作为 join 源`,
    );
  }
  const sourceAttrById = new Map(sourceAttrs.map((a) => [a.id, a]));
  // 源视图输出分类（属性/度量）：带出字段缺省按源视图的语义判定，显式 kind 必须与之一致
  // （度量的 aggregationType 是 logicalModel 的输出分类，不是 Join 节点的属性）。
  const sourceFieldKindById = new Map<string, 'attribute' | 'measure'>();
  const sourceFieldById = new Map<string, { id: string; description?: string }>();
  const registerSourceFields = (list: typeof sourceAttrs, kind: 'attribute' | 'measure'): void => {
    for (const f of list) {
      sourceFieldById.set(f.id, f);
      sourceFieldKindById.set(f.id, kind);
    }
  };
  registerSourceFields(sourceAttrs, 'attribute');
  registerSourceFields(source.definition.outputs.calculatedAttributes, 'attribute');
  registerSourceFields(source.definition.outputs.measures, 'measure');
  registerSourceFields(source.definition.outputs.calculatedMeasures, 'measure');
  registerSourceFields(source.definition.outputs.restrictedMeasures, 'measure');
  const uriSegment = KIND_URI_SEGMENT[sourceKind];
  if (!uriSegment) {
    throw new HanaBusinessError(`join 源类型 ${sourceKind} 不受支持（仅 calculationview/attributeview/analyticview）`);
  }

  // join 条件右字段必须是源视图的**输出字段**：右字段拼错也要在写入前拦下——引用不存在列的 XML
  // 一旦覆盖设计时文件，只能靠服务端激活兜底/再写一次修正。
  // 可选目录并入全部输出类别（属性/计算属性/度量）：它们都是源视图对外暴露的列，join on 计算键
  // 在 BW 场景真实存在；只收 attributes 会把合法调用误拒。
  const sourceOutputIds = new Set<string>([
    ...sourceAttrs.map((a) => a.id),
    ...source.definition.outputs.calculatedAttributes.map((a) => a.id),
    ...source.definition.outputs.measures.map((m) => m.id),
    ...source.definition.outputs.calculatedMeasures.map((m) => m.id),
    ...source.definition.outputs.restrictedMeasures.map((m) => m.id),
  ]);
  for (const c of op.conditions) {
    if (!sourceOutputIds.has(c.rightField)) {
      throw new HanaBusinessError(
        `join 条件右字段 "${c.rightField}" 不存在于 join 源 ${op.sourceObjectName}。` +
          `可用字段：${[...sourceOutputIds].join(', ')}`,
      );
    }
  }

  // 解析带出字段（显式校验，缺省自动选择）。
  // 本循环只做「需要源视图目录/当前输出节点目录」的校验（存在性、与条件右字段重复、与左侧字段重名）；
  // 变换层不变量（条件非空、带出字段重复、与左侧字段重名）由 view-edit 兜底硬拒——本层同判的只有
  // 「条件非空」与「与左侧字段重名」两项，属纵深防御（服务层被直接调用时不把正确性押在 model 层）；
  // 「带出字段重复」本层**不判**（唯一硬拒在 view-edit）。**不去重**：重复字段是要报错的输入，
  // 静默收敛会让「带了却少带」无从察觉（与变更集载荷「静默忽略比报错更难查」同一口径）。
  const conditionRightFields = op.conditions.map((c) => c.rightField);
  interface ResolvedJoinField {
    id: string;
    kind: 'attribute' | 'measure';
    aggregationType?: string;
    description?: string;
  }
  let joinFields: ResolvedJoinField[];
  let fieldSelectionNote: string | undefined;
  if (op.fields && op.fields.length > 0) {
    joinFields = op.fields.map((raw): ResolvedJoinField => {
      const spec = typeof raw === 'string' ? { id: raw } : raw;
      const id = spec.id;
      const sourceKindOfField = sourceFieldKindById.get(id);
      if (!sourceKindOfField) {
        throw new HanaBusinessError(
          `带出字段 "${id}" 不存在于 join 源 ${op.sourceObjectName}。` +
            `可用字段：${[...sourceFieldKindById.keys()].join(', ')}`,
        );
      }
      if (conditionRightFields.includes(id)) {
        throw new HanaBusinessError(
          `带出字段 "${id}" 同时是 join 条件右字段：该字段已通过条件映射进入 join，无需重复带出`,
        );
      }
      if (target.attributes.includes(id)) {
        throw new HanaBusinessError(
          `带出字段 "${id}" 与当前视图已有字段同名（输出节点 ${target.nodeId}），会产生冲突；请去除该字段`,
        );
      }
      const kind = typeof raw === 'string' || raw.kind === undefined ? sourceKindOfField : raw.kind;
      if (kind !== sourceKindOfField) {
        throw new HanaBusinessError(
          `带出字段 "${id}" 在 join 源中是${sourceKindOfField === 'measure' ? '度量' : '属性'}，` +
            `不能按${kind === 'measure' ? '度量' : '属性'}声明；请去掉 kind 或改为 "${sourceKindOfField}"`,
        );
      }
      return {
        id,
        kind,
        aggregationType: kind === 'measure' && typeof raw === 'object' ? raw.aggregationType : undefined,
        description: (typeof raw === 'object' ? raw.description : undefined) ?? sourceFieldById.get(id)?.description,
      };
    });
  } else {
    const ids = chooseDefaultJoinFields(sourceAttrs, conditionRightFields, target.attributes);
    joinFields = ids.map((id) => ({
      id,
      kind: 'attribute' as const,
      description: sourceAttrById.get(id)?.description,
    }));
    fieldSelectionNote =
      `fields 未指定：已自动带出源视图可见属性中可新增的 ${ids.length} 个字段` +
      `（排除 join 条件字段与左侧已有字段；hidden 字段不带出；度量需显式列出）`;
  }

  const sourceResourceUri = `/${source.object.packageId}/${uriSegment}/${source.object.objectName}`;
  const edit = addJoinToViewXml(currentXml, {
    sourceId: source.object.objectName,
    sourceResourceUri,
    joinType,
    conditions: op.conditions,
    fields: joinFields,
  });

  return {
    xml: edit.xml,
    result: {
      op: 'add_join',
      source: {
        packageId: source.object.packageId,
        objectName: source.object.objectName,
        kind: sourceKind,
        resourceUri: sourceResourceUri,
      },
      join: {
        joinType,
        conditions: op.conditions,
        joinAttributeNames: edit.joinAttributeNames,
        previousFinalNode: edit.previousFinalNodeId,
        newJoinNode: edit.newJoinNodeId,
        newProjectionNode: edit.newProjectionNodeId,
        dataSourceId: edit.newDataSourceId,
      },
      addedOutputFields: edit.addedOutputFields.map((f) => ({
        ...f,
        description: sourceFieldById.get(f.id)?.description,
      })),
      ...(fieldSelectionNote ? { fieldSelectionNote } : {}),
    },
  };
}

/**
 * 应用一条 add_union 操作（读源视图定义 + 确定性变换；不写库）：
 * 左输入=当前输出节点，右输入=源视图的 Projection；输出字段按 id 对齐（右字段可不同名）。
 */
async function applyAddUnionOperation(
  pool: HanaPool,
  op: AddUnionOperation,
  currentXml: string,
): Promise<{ xml: string; result: AddUnionOperationResult }> {
  assertSafeObjectName(op.sourcePackageId, 'union 源包');
  assertSafeObjectName(op.sourceObjectName, 'union 源视图');
  for (const f of op.fields ?? []) {
    assertSafeRuntimeName(f.id, 'union 输出字段');
    if (f.rightField !== undefined) assertSafeRuntimeName(f.rightField, 'union 右字段');
  }
  const target = getJoinTargetAttrs(currentXml);
  const def = parseViewDefinition(currentXml, 'calculationview');
  const baseFields = [
    ...def.outputs.attributes
      .filter((f) => f.sourceObject === target.nodeId)
      .map((f) => ({ id: f.id, kind: 'attribute' as const })),
    ...def.outputs.measures
      .filter((f) => f.sourceObject === target.nodeId)
      .map((f) => ({ id: f.id, kind: 'measure' as const })),
  ];
  if (baseFields.length === 0) {
    throw new HanaBusinessError(`视图 ${target.nodeId} 没有可对齐的基础输出字段，无法追加 union`);
  }
  const source = await getViewDefinition(pool, op.sourcePackageId, op.sourceObjectName);
  const sourceKind = source.definition?.kind ?? source.object.objectSuffix;
  if (!source.definition) {
    throw new HanaBusinessError(`union 源 ${op.sourcePackageId}/${op.sourceObjectName} 无可解析定义（无 CDATA）`);
  }
  const uriSegment = KIND_URI_SEGMENT[sourceKind];
  if (!uriSegment) {
    throw new HanaBusinessError(`union 源类型 ${sourceKind} 不受支持（仅 calculationview/attributeview/analyticview）`);
  }
  const sourceOutputIds = new Set<string>([
    ...source.definition.outputs.attributes.map((f) => f.id),
    ...source.definition.outputs.calculatedAttributes.map((f) => f.id),
    ...source.definition.outputs.measures.map((f) => f.id),
    ...source.definition.outputs.calculatedMeasures.map((f) => f.id),
    ...source.definition.outputs.restrictedMeasures.map((f) => f.id),
  ]);
  const requested =
    op.fields && op.fields.length > 0 ? op.fields : baseFields.map((f) => ({ id: f.id, rightField: f.id }));
  const seen = new Set<string>();
  const mappings = requested.map((f) => {
    if (!baseFields.some((x) => x.id === f.id)) {
      throw new HanaBusinessError(
        `union 输出字段 "${f.id}" 不是当前输出节点 ${target.nodeId} 的基础输出字段。` +
          `可用字段：${baseFields.map((x) => x.id).join(', ')}`,
      );
    }
    if (seen.has(f.id)) throw new HanaBusinessError(`union 输出字段 "${f.id}" 重复`);
    seen.add(f.id);
    const rightField = f.rightField ?? f.id;
    if (!sourceOutputIds.has(rightField)) {
      throw new HanaBusinessError(
        `union 右字段 "${rightField}" 不存在于源视图 ${op.sourceObjectName}。` +
          `可用字段：${[...sourceOutputIds].join(', ')}`,
      );
    }
    return { id: f.id, rightField };
  });
  const missing = baseFields.filter((f) => !seen.has(f.id)).map((f) => f.id);
  if (missing.length > 0) {
    throw new HanaBusinessError(`union 会重建输出节点的列集合，全部基础输出字段都必须对齐：${missing.join(', ')}`);
  }
  const sourceFields = [...new Set(mappings.map((m) => m.rightField))];
  const sourceResourceUri = `/${source.object.packageId}/${uriSegment}/${source.object.objectName}`;
  const edit = addUnionToViewXml(currentXml, {
    sourceId: source.object.objectName,
    sourceResourceUri,
    sourceFields,
    mappings,
  });
  return {
    xml: edit.xml,
    result: {
      op: 'add_union',
      source: {
        packageId: source.object.packageId,
        objectName: source.object.objectName,
        kind: sourceKind,
        resourceUri: sourceResourceUri,
      },
      previousFinalNode: edit.previousFinalNodeId,
      newUnionNode: edit.newUnionNodeId,
      newProjectionNode: edit.newProjectionNodeId,
      dataSourceId: edit.newDataSourceId,
      mappings,
    },
  };
}

/**
 * 解析模块图的 source 字段（属性/度量分类）：
 * - table：SYS.TABLE_COLUMNS / VIEW_COLUMNS（getTableColumns），数值类型=度量；
 * - calculationview：读设计时定义，按 attributes/measures/calculated/restricted 分类。
 * 纯读，不写库；同一批内按声明顺序解析。
 */
async function resolveGraphSources(pool: HanaPool, sources: readonly GraphSourceSpec[]): Promise<ResolvedSource[]> {
  const out: ResolvedSource[] = [];
  for (const spec of sources) {
    if (spec.type === 'table') {
      assertSafeRuntimeName(spec.name, '图源表');
      const page = await getTableColumns(pool, spec.schema, spec.name, { limit: AUTO_COLUMN_LIMIT });
      out.push({
        spec,
        fields: page.columns.map((c) => {
          const numeric = isNumericType(c.dataTypeName);
          return {
            id: c.columnName,
            kind: numeric ? ('measure' as const) : ('attribute' as const),
            ...(numeric ? { aggregationType: 'sum' } : {}),
            ...(c.comments ? { description: c.comments } : {}),
            dataType: c.dataTypeName,
          };
        }),
      });
      continue;
    }
    assertSafeObjectName(spec.packageId, '图源包');
    assertSafeObjectName(spec.objectName, '图源视图');
    const def = await getViewDefinition(pool, spec.packageId, spec.objectName);
    if (!def.definition) {
      throw new HanaBusinessError(`图源 ${spec.packageId}/${spec.objectName} 无可解析定义（无 CDATA）`);
    }
    const segment = KIND_URI_SEGMENT[def.definition.kind];
    if (!segment) {
      throw new HanaBusinessError(
        `图源类型 ${def.definition.kind} 不受支持（仅 calculationview/attributeview/analyticview）`,
      );
    }
    const fields = new Map<string, ResolvedSource['fields'][number]>();
    const add = (list: typeof def.definition.outputs.attributes, kind: 'attribute' | 'measure'): void => {
      for (const f of list) {
        if (!fields.has(f.id)) {
          fields.set(f.id, {
            id: f.id,
            kind,
            ...(kind === 'measure' && f.aggregationType ? { aggregationType: f.aggregationType } : {}),
            ...(f.description ? { description: f.description } : {}),
          });
        }
      }
    };
    add(def.definition.outputs.attributes, 'attribute');
    add(def.definition.outputs.calculatedAttributes, 'attribute');
    add(def.definition.outputs.measures, 'measure');
    add(def.definition.outputs.calculatedMeasures, 'measure');
    add(def.definition.outputs.restrictedMeasures, 'measure');
    out.push({
      spec,
      fields: [...fields.values()],
      resourceUri: `/${def.object.packageId}/${segment}/${def.object.objectName}`,
    });
  }
  return out;
}

/**
 * 新建 Calculation View：
 * 1. 校验包（写边界由 HANA_WRITE_PACKAGES 配置）/对象名/源 schema
 * 2. 检查对象不存在
 * 3. 取源列 → 生成设计时 XML
 * 4. 按通道写入仓库（repo_rest 直通 REST；inactive_object 直写 INACTIVE_OBJECT）—— 与存在性检查一起
 *    构成串行临界区（见下）
 * 5.（可选）激活
 * 注：client 为**可选共享会话**（与 updateCalculationView/deleteCalculationView 的既有形状对齐）——
 * 变更集内多对象批复用一个会话（省掉逐对象登录往返），单测也可注入桩。
 */
export async function createCalculationView(
  config: HanaConfig,
  pool: HanaPool,
  input: CreateCalcViewInput,
  client?: XsRestClient,
): Promise<CreateCalcViewResult> {
  assertWritePackageAllowed(input.packageId, input.objectName);
  assertSafeObjectName(input.objectName, '视图');

  const mode = input.mode ?? 'projection';

  // 快速失败（权威检查在下方临界区内复核）：对象已存在时不必再取源列、生成 XML
  if (await objectExists(pool, input.packageId, input.objectName)) {
    throw new HanaBusinessError(
      `对象 ${input.packageId}/${input.objectName} 已存在，拒绝覆盖。请换一个对象名或先删除旧对象`,
    );
  }

  let xml: string;
  let measureCount: number;
  /** 回执警告（仅在确有需要如实标注的事实时产生；projection 取列分支填充，见 resolveColumns） */
  const columnWarnings: string[] = [];
  /** projection 分支实际使用的 measureMode（0 度量时的回执文案要按它区分原因，不许再建议"用 SUM_NUMERIC 重建"） */
  let measureModeUsed: 'SUM_NUMERIC' | 'ALL_ATTRIBUTES' | undefined;
  /** CV 初始源的 resourceUri（物理表源不设置） */
  let sourceResourceUri: string | undefined;
  if (input.graph) {
    if (mode === 'sql') throw new HanaBusinessError('graph 仅用于 graphical/projection 模式；mode=sql 不接受');
    if (input.source) throw new HanaBusinessError('graph 与 source* 互斥；图源请写在 graph.sources 中');
    if (input.operations !== undefined && input.operations.length > 0) {
      throw new HanaBusinessError('graph 与 operations 互斥；节点组合请写在 graph.nodes 中');
    }
    const resolvedSources = await resolveGraphSources(pool, input.graph.sources);
    const resolved = resolveGraph(resolvedSources, input.graph.nodes, input.graph.output, input.graph.outputFields);
    xml = buildGraphViewXml(input.objectName, input.description ?? input.objectName, resolved, {
      layout: input.layout !== false,
    });
    measureCount = resolved.outputFields.filter((f) => f.kind === 'measure').length;
  } else if (mode === 'sql') {
    // SQL 模式：单 SqlScriptView + <definition> SQL，输出列由调用方声明（datatype 必填）
    if (!input.scripted) {
      throw new HanaBusinessError('mode=sql 需要提供 scripted（script + columns），或改用 mode=projection');
    }
    xml = buildScriptedCalcViewXml({
      ...input.scripted,
      objectName: input.objectName,
      description: input.description,
    });
    measureCount = input.scripted.columns.filter((c) => c.isMeasure === true).length;
  } else {
    if (!input.source) {
      throw new HanaBusinessError(
        'mode=projection 需要提供 source（物理表 schema+name，或 CV packageId+objectName），或改用 mode=sql',
      );
    }
    const src = input.source;
    const hasCvSource = src.packageId !== undefined || src.objectName !== undefined;
    let resolvedSource: {
      schema: string;
      name: string;
      columns?: Array<{ columnName: string; dataTypeName?: string; description?: string }>;
      measureMode?: 'SUM_NUMERIC' | 'ALL_ATTRIBUTES';
      /** 源 CV 输出字段描述（id → description）：Label 默认继承的来源之一 */
      descriptionByColumn?: ReadonlyMap<string, string>;
    };
    let sourceLabel: string;
    if (hasCvSource) {
      // CV 初始源：生成 CALCULATION_VIEW + resourceUri。先读源定义确认类型与存在性；
      // 运行时列目录取 _SYS_BIC 的 SYS.VIEW_COLUMNS（getTableColumns 的 VIEW_COLUMNS 回退）。
      if (!src.packageId || !src.objectName) {
        throw new HanaBusinessError(
          'CV 初始源需要同时提供 source.packageId 与 source.objectName（与物理表 source.schema/source.name 二选一）',
        );
      }
      assertSafeObjectName(src.packageId, '源包');
      assertSafeObjectName(src.objectName, '源视图');
      const sourceDef = await getViewDefinition(pool, src.packageId, src.objectName);
      const sourceKind = sourceDef.definition?.kind ?? sourceDef.object.objectSuffix;
      if (sourceKind !== 'calculationview') {
        throw new HanaBusinessError(
          `CV 初始源 ${src.packageId}/${src.objectName} 的类型是 ${sourceKind}；当前只支持 calculationview 作为初始源`,
        );
      }
      const uriSegment = KIND_URI_SEGMENT[sourceKind];
      if (!uriSegment) {
        throw new HanaBusinessError(`CV 初始源类型 ${sourceKind} 不受支持`);
      }
      sourceResourceUri = `/${src.packageId}/${uriSegment}/${src.objectName}`;
      // 源 CV 的输出描述作为新视图字段的默认 Label（BW query/CV 通常带中英文描述；不一定是中文）。
      const descriptionByColumn = new Map<string, string>();
      if (sourceDef.definition) {
        const o = sourceDef.definition.outputs;
        for (const f of [
          ...o.attributes,
          ...o.calculatedAttributes,
          ...o.measures,
          ...o.calculatedMeasures,
          ...o.restrictedMeasures,
        ]) {
          if (f.id && f.description && f.description.trim() !== '' && !descriptionByColumn.has(f.id)) {
            descriptionByColumn.set(f.id, f.description);
          }
        }
      }
      resolvedSource = {
        schema: '_SYS_BIC',
        name: `${src.packageId}/${src.objectName}`,
        columns: src.columns,
        measureMode: src.measureMode,
        ...(descriptionByColumn.size > 0 ? { descriptionByColumn } : {}),
      };
      sourceLabel = `CV ${src.packageId}/${src.objectName}`;
    } else {
      if (!src.schema || !src.name) {
        throw new HanaBusinessError(
          '物理表初始源需要同时提供 sourceSchema 与 sourceName（或改用 CV 源 sourcePackageId/sourceObjectName）',
        );
      }
      resolvedSource = {
        schema: src.schema,
        name: src.name,
        columns: src.columns,
        measureMode: src.measureMode,
      };
      sourceLabel = `${src.schema}/${src.name}`;
    }
    const resolved = await resolveColumns(pool, resolvedSource);
    const columns = resolved.columns;
    // 显式列中类型未解析（元数据目录被 500 列上限截断，无法确认列是否存在）：如实进回执 warnings，
    // 并说明它对度量判定的影响（缺类型 = 非数值 ⇒ SUM_NUMERIC 下不计入度量）
    if (resolved.unresolvedTypes.length > 0) {
      columnWarnings.push(
        `显式列 ${resolved.unresolvedTypes.join(', ')} 的类型未能从 ${sourceLabel} 列目录解析` +
          `（目录超过 ${AUTO_COLUMN_LIMIT} 列上限被截断，无法确认列是否存在）：这些列按「非数值」参与度量判定；` +
          '如需要它们在 SUM_NUMERIC 下成为度量，请先确认源表列类型',
      );
    }
    if (resolved.truncated) {
      // 源表列数超上限时只映射前 500 列——绝不按「全列」口径静默建视图（缺列要到查询出数才暴露）
      columnWarnings.push(
        `源 ${sourceLabel} 的列数超过自动取列上限（${AUTO_COLUMN_LIMIT}）：` +
          `本次仅映射前 ${AUTO_COLUMN_LIMIT} 列（measureCount 也只按这些列统计）；` +
          '需要完整列清单请显式传 columns（或改用 mode=sql 指定输出列）',
      );
    }
    const measureMode = resolvedSource.measureMode ?? 'ALL_ATTRIBUTES';
    xml = buildMinCalcViewXml({
      objectName: input.objectName,
      description: input.description,
      schema: resolvedSource.schema,
      table: resolvedSource.name,
      ...(sourceResourceUri ? { resourceUri: sourceResourceUri } : {}),
      columns: columns.map((c) => ({
        columnName: c.columnName,
        dataTypeName: c.dataTypeName,
        ...(c.description !== undefined ? { description: c.description } : {}),
      })),
      measureMode,
    });
    // 单 Projection 形态同样写自动布局（与 graph 创建口径一致）：不写的话只有 HANA 激活器生成的
    // 默认坐标（Output 与节点挤在同一个 x 上），用户侧看到的就是「没排版」。
    if (input.layout !== false) xml = autoLayoutViewXml(xml).xml;

    // 度量计数（与 builder 的 SUM_NUMERIC 判定一致：数值类型进 baseMeasures）
    // 类型表单点定义在 model/view-types（与 view-builder 共用同一份），
    // 回执里的度量数必须与生成的 XML 用同一判定，否则两边都"看起来对"却互相矛盾。
    measureCount = measureMode === 'SUM_NUMERIC' ? columns.filter((c) => isNumericType(c.dataTypeName)).length : 0;
    measureModeUsed = measureMode;
  }

  // 图形化 create 的声明式操作：在内存里应用到基础 XML，最后一次性 PUT（不产生中间对象）。
  let operationsResult: AppliedOperationResult[] | undefined;
  if (input.operations !== undefined && input.operations.length > 0) {
    if (mode !== 'projection') {
      throw new HanaBusinessError('operations 仅适用于 projection/graphical 模式；mode=sql 不接受 operations');
    }
    const applied = await applyViewUpdateOperations(pool, input.operations, xml);
    xml = applied.xml;
    operationsResult = applied.applied;
    // 度量数按最终 XML 重算（add_join 可能从源视图带入度量）；回执与激活提示必须与最终定义一致。
    const finalDef = parseViewDefinition(xml);
    measureCount =
      finalDef.outputs.measures.length +
      finalDef.outputs.calculatedMeasures.length +
      finalDef.outputs.restrictedMeasures.length;
  }

  const result: CreateCalcViewResult = {
    object: { packageId: input.packageId, objectName: input.objectName, objectSuffix: 'calculationview' },
    xml,
    wrote: false,
    measureCount,
    mode,
    ...(operationsResult !== undefined ? { operationsResult } : {}),
    ...(columnWarnings.length > 0 ? { warnings: columnWarnings } : {}),
  };
  if (measureCount === 0) {
    result.activationNote =
      '本环境（SPS08 实测）激活要求视图至少包含 1 个度量（40117 "No measures defined"）。' +
      (mode === 'sql'
        ? '当前 SQL 模式视图无度量列：把至少一个数值输出列的 columns[].isMeasure 置为 true，否则只能保存设计时对象'
        : measureModeUsed === 'SUM_NUMERIC'
          ? // measureMode 本来就是 SUM_NUMERIC 时不许再「建议用 SUM_NUMERIC 重建」（空转建议）；
            // 真因是源表（或显式列）里没有被判为数值的列，如实指出即可
            '当前视图在 measureMode=SUM_NUMERIC 下没有数值类型的列（类型取自源表列目录）：' +
            '请核对源表与显式列名（显式列的类型由源表列目录补齐；类型缺失的列按非数值处理），' +
            '或改用 measureMode=ALL_ATTRIBUTES 明确只要属性'
          : '当前视图无度量，仅可保存设计时对象；measureMode=ALL_ATTRIBUTES 下所有列都是属性，' +
            '如需度量请改用 measureMode=SUM_NUMERIC（需源表含数值列）');
  }

  const transport = input.transport ?? 'xs_rest';
  // 写临界区（keyed lock，key=包/归一后的对象名）：存在性复核 + 写入必须原子。
  // 仓库 PUT 是 create-or-update（服务端不会返回 409），两个并发同名 create 会双双通过入口检查，
  // 后者静默覆盖前者；ETag 乐观锁覆盖不到这条路径，故进程内按对象互斥。
  // 锁不可重入：本临界区内不再取同一把锁——后面的「非 xs_rest 后置激活」在锁外调用
  // activateCalculationView（它自己会取同一把锁），锁先释放再取，不成重入。
  await withKeyedLock(writeLockKey(input.packageId, normalizeObjectName(input.objectName)), async () => {
    if (await objectExists(pool, input.packageId, input.objectName)) {
      throw new HanaBusinessError(
        `对象 ${input.packageId}/${input.objectName} 已存在，拒绝覆盖` +
          `（并发创建冲突：本次请求处理期间已有同名对象建成）。请换一个对象名或先删除旧对象`,
      );
    }
    if (transport === 'xs_rest') {
      // 官方 REST 写路径（PUT create-or-update）。实测：合法模型「写入即激活」，
      // activated 为写入后的实测状态（非请求参数）；激活检查失败明细从响应体 CheckResult 透出。
      // 激活失败（HTTP 555 + Write:true）时 writeFile 按非致命结果返回——文件已写入、只是没激活，
      // 这里照常回报 activated=false + 完整明细，调用方一次调用即可定位。
      const meta = await updateViaRest(
        config,
        input.packageId,
        input.objectName,
        xml,
        {
          activate: input.activate ?? false,
        },
        client,
      );
      result.wrote = true;
      result.activated = meta.Attributes?.SapBackPack?.Activated === true;
      const detail = activationDetailOf(meta);
      if (detail) {
        result.activationErrors = activationSummary(detail);
        result.activationDetail = detail;
        const diagnosis = diagnoseActivationError(activationErrorTextOf(detail));
        if (diagnosis) result.activationDiagnosis = diagnosis;
      }
      // 回执基线：etag/etagSource/version 与 activated 读数取自**同一次写响应**（响应头 ETag + SapBackPack），
      // 不二次读取不拼装（回执里的读数必须来自同一时刻的同一次读取）
      const receiptBaseline = writeReceiptBaseline(meta);
      const version = receiptBaseline.version;
      result.etag = receiptBaseline.etag;
      result.etagSource = receiptBaseline.etagSource;
      result.version = receiptBaseline.version;
      // 跨进程并发迹象（诚实化）：写入前锁内检查为「不存在」而写后版本号 > 1 ⇒ **通常**意味着期间有他人写过。
      // 措辞刻意写成可证伪的推断（免责句见 VERSION_CONCURRENCY_CAVEAT）。没有并发迹象时不产生该字段（不制造恒为空噪音）。
      if (version !== undefined && version > 1) {
        result.concurrencyNote =
          `写入后版本号为 ${version}（>1）：这通常意味着本次调用期间有他人写过同名对象，` +
          `本次写入可能覆盖了对方的内容（PUT 为 create-or-update、服务端没有 409 前置，` +
          `跨进程同名创建属 last-write-wins 的已知例外）；${VERSION_CONCURRENCY_CAVEAT}。` +
          `需要并发保护请在写入前读取基线并显式传 ifMatch`;
      }
    } else if (transport === 'inactive_object') {
      await writeViaInactiveObject(pool, input.packageId, input.objectName, xml, config.timezone);
      result.wrote = true;
      result.manualActivateHint =
        `设计时对象已写入 _SYS_REPO.INACTIVE_OBJECT（${input.packageId}/${input.objectName}），` +
        `请在 HANA Studio 中打开该对象并执行「激活」（直写内部表非官方支持，供 ZDEMO 验证用）`;
    } else {
      await writeViaRepoRest(pool, input.packageId, input.objectName, xml);
      result.wrote = true;
    }
  });

  // 写后失效视图缓存：写成功才失效；失败路径整段抛出，缓存本就未被本次写入污染
  if (result.wrote) invalidateViewCache(input.packageId, input.objectName);

  if (result.wrote && input.activate && transport !== 'xs_rest') {
    result.activated = await activateCalculationView(config, pool, input.packageId, input.objectName, 'repo_rest').then(
      () => true,
      (e) => {
        result.activationErrors = e instanceof HanaBusinessError ? e.message : String(e);
        return false;
      },
    );
  }

  // 外置知识入口：激活失败时附官方文档链接（自动纠错重试仍无果时的兜底；激活成功不制造噪音）
  if (result.activated === false) {
    result.knowledgeLinks = [...CALC_COLUMN_DOC_LINKS];
  }

  // 行探测：对象确实激活后才探，避免在未激活对象上做无意义查询
  const rowProbe = await probeIfActivated(
    pool,
    input.packageId,
    input.objectName,
    result.activated === true,
    input.probeRows,
  );
  if (rowProbe) result.rowProbe = rowProbe;

  return result;
}

/** 激活回执（transport + 写响应 meta + 回执基线；repo_rest 通道不产生 etag/version） */
export interface ActivateCalculationViewResult {
  transport: string;
  meta?: FileMeta;
  repoResp?: RepoRestResponse;
  /** 激活写回执的新基线（xs_rest：写响应头 ETag；缺省 = 响应头没给，语义见 etagSource） */
  etag?: string;
  /** etag 的来源（见 EtagSource；'response-header'=写响应头同刻读数，'unavailable'=响应头未带 ETag） */
  etagSource?: EtagSource;
  /** 激活后的服务端版本号（SapBackPack.Version；与 etag 同一次写响应读取，不拼装） */
  version?: number;
  /** ETag 基线缺失、退回无 If-Match 路径时的如实说明（正常路径不产生该字段） */
  activateNote?: string;
}

/**
 * 激活 Calculation View：xs_rest=PUT+SapBackPack.Activate+If-Match（官方写路径）；repo_rest=裸 repoV2（兼容，部分环境会 40106）。
 * 临界区（keyed lock，与 update/create/delete/validate/import 同键）包住 activateViaRest 的锁内三步；
 * create 的「非 xs_rest 后置激活」也经本函数走同一条锁 + 同一条错误语义
 * （create 的锁在调用它之前已释放，不存在重入——withKeyedLock 不是可重入锁）。
 */
export async function activateCalculationView(
  config: HanaConfig,
  pool: HanaPool,
  packageId: string,
  objectName: string,
  transport: 'xs_rest' | 'repo_rest' = 'xs_rest',
  client?: XsRestClient,
): Promise<ActivateCalculationViewResult> {
  assertWritePackageAllowed(packageId, objectName);
  // 对象名守卫：与 create/update/delete/import/validate 同形——含 '/' 或 '..' 的对象名会直达
  // XS REST URL 路径拼接（encodePath 的纵深防御之外，入口守卫集合必须一致）。
  // 工具面 zod 虽已挡，脚本/内部调用不经过它。
  assertSafeObjectName(objectName, '视图');
  const lockKey = writeLockKey(packageId, normalizeObjectName(objectName));
  if (transport === 'xs_rest') {
    const { meta, ifMatch } = await withKeyedLock(lockKey, () =>
      activateViaRest(config, packageId, objectName, client),
    );
    // 显式激活的语义就是「必须激活成功」：writeFile 对 555（写成功/激活失败）按非致命返回，
    // 这里必须把失败重新显性化——否则调用方拿到 success:true 却面对一个未激活的对象
    // （工具描述承诺「失败会透传编译错误明细（不误报成功）」）。
    if (meta.Attributes?.SapBackPack?.Activated !== true) {
      const detail = activationDetailOf(meta);
      const errDetail = detail?.message ?? describeActivationFailure(meta);
      // 原始载荷与 create/update 路径同形（envelope.raw.errorDetail）；只填有值的槽，构造函数签名不变
      throw HanaBusinessError.withRawDetail(
        `激活失败：${packageId}/${objectName} 写入成功但未激活。${errDetail}`,
        detail?.errorCode,
        { httpStatus: meta['_httpStatus'], ...(detail ?? {}) },
      );
    }
    // 写后失效视图缓存：激活成功即运行时对象换版，立即失效比等 TTL 更诚实
    invalidateViewCache(packageId, objectName);
    const result: ActivateCalculationViewResult = { transport: 'xs_rest', meta };
    // 回执基线：etag/etagSource/version 与 meta 同一次写响应（响应头 ETag + SapBackPack），不拼装
    const receiptBaseline = writeReceiptBaseline(meta);
    result.etag = receiptBaseline.etag;
    result.etagSource = receiptBaseline.etagSource;
    result.version = receiptBaseline.version;
    // **先**读 etag/version 再剥仅供进程内判定的内部字段（`_httpStatus`）：与 create/update 的成功回执
    // 同形（那两处都走 stripInternalMeta），不把内部字段泄漏给调用方
    result.meta = stripInternalMeta(meta);
    if (!ifMatch) {
      // 基线缺失（理论上不该发生）：本次激活退回无 If-Match 路径——并发第三方修改不会被 412 拦截。
      // 如实体现（回执 + 日志），不静默。本通道没有可传入基线的参数，故不给补救指引。
      result.activateNote = noIfMatchNote('fileMeta 未返回 ETag，无法建立 If-Match 基线', '激活');
      logger.warn({ packageId, objectName }, result.activateNote);
    }
    return result;
  }
  // repo_rest：信号量在锁内取（全局锁序 keyed lock → 信号量 → DB）。xs_rest 的激活信号量已在
  // writeFile 内部取——此处绝不重复取，也不在函数顶层包裹（limit=1 时会自锁死）。
  const resp = await withKeyedLock(lockKey, () =>
    withSemaphore(ACTIVATION_SEMAPHORE, config.activationConcurrency ?? ACTIVATION_CONCURRENCY_DEFAULT, () =>
      repositoryRest(pool, {
        action: 'activate',
        what: 'objects',
        activationMode: 'activate',
        objects: [{ package: packageId, name: objectName, suffix: 'calculationview' }],
      }),
    ),
  );
  assertNoRepoRestError(resp, 'activate');
  // 写后失效视图缓存
  invalidateViewCache(packageId, objectName);
  return { transport: 'repo_rest', repoResp: resp };
}

/** 激活检查未通过但响应体没有 CheckResult 时的兜底说明 */
function describeActivationFailure(meta: FileMeta & { CheckResult?: WriteCheckResult }): string {
  return meta.CheckResult
    ? '激活检查未通过（响应体 CheckResult 明细见 raw.errorDetail）'
    : '服务端未返回 Activated=true（未见 CheckResult 明细；可用 hana_view_validate 复核）';
}

/* ── 设计时校验（激活前 Check）────────────────────────
 * 实测定案（SPS08）：本 SPS 上所有写动词对合法模型
 * 一律「写入即激活」（裸 PUT / Activate / Workspace / Check 全相同），Check 只是能把激活检查
 * 结果放进响应体。因此「无副作用的设计时校验」= 临时副本方案：
 *   内容写到 <截断基名>_<短哈希>_CHKTMP 临时对象（附 Check，读 CheckResult 判定）→ 删除临时对象。
 * 短哈希掺入**进程随机 nonce**（见 tempCheckName）：进程内同名恒定（残片可自愈）、跨进程永不撞名
 * （互不干扰）；副本归属由「不可猜的名字 + 进程内登记表」证明（不按对象实例验身份，理由见
 * checkCalculationViewDesignTime 头注）。
 * 校验通过与否，原对象的激活状态都不受影响（合法副本被激活后随删除一起下线）。 */

/** 设计时校验（临时副本 Check）结果 */
export interface DesignCheckResult {
  packageId: string;
  objectName: string;
  /** true=激活检查通过；false=激活将失败 */
  consistent: boolean;
  /** 不一致时的编译/激活错误明细 */
  errors?: string;
  /** 服务端错误码（如 40117） */
  errorCode?: string;
  /** 临时校验对象名（正常路径校验后已删除；删除未完成时见 tempResidue） */
  tempObject: string;
  /**
   * 临时副本清理**未完成**（仅异常路径产生）：残留物仍在仓库里，且可能**已被激活为运行时对象**
   * （本 SPS 写入即激活），需人工或后续调用清理。reason 经脱敏（本字段会进**成功信封**的 data，
   * 脱敏口径必须与失败信封一致）；校验本身也抛错时，同一残留信息会挂到错误上（见 withTempResidueDetail）。
   */
  tempResidue?: { tempObject: string; reason: string };
}

/** 临时校验对象名总长上限：HANA 对象名上限 30 字符，留 1 字符安全余量 ⇒ 29 */
export const TEMP_CHECK_NAME_MAX = 29;

/** 临时副本固定后缀（7 字符，含前导下划线） */
const TEMP_CHECK_SUFFIX = '_CHKTMP';

/** 短哈希长度（sha256 十六进制前 6 位） */
const TEMP_CHECK_HASH_LEN = 6;

/** 基名预算（由总长上限反推）：29 − 7（后缀）− 6（哈希）− 1（分隔下划线）= 15 */
const TEMP_CHECK_BASE_BUDGET = TEMP_CHECK_NAME_MAX - TEMP_CHECK_SUFFIX.length - TEMP_CHECK_HASH_LEN - 1;

/**
 * 进程唯一随机段（nonce）：进程启动时生成一次（node:crypto 的 randomBytes，**不用 Math.random**——
 * 它不保证跨进程唯一性，且可被他进程猜出）。掺进短哈希的输入后：
 * - 同一进程内对同一对象名恒定同名 ⇒ 上次中断遗留的登记残片可被本进程后续调用认领清理；
 * - 跨进程永不撞名 ⇒ 甲进程的残留清理不可能删到乙进程正在用的副本（实测删除链：只按对象名推导
 *   临时名时，跨进程同名会让一方的清理删到另一方的副本）。
 * 已知边界：进程重启后 nonce 翻新，旧名残片不再被新进程推导命中（不会被误删，但只能人工清理）。
 */
const TEMP_CHECK_PROCESS_NONCE = randomBytes(6).toString('hex');

/**
 * 临时校验对象名（**内部用途**，导出仅供单测断言）：截断基名 + '_' + 短哈希 + '_CHKTMP'，总长 ≤ 29。
 * 哈希 = sha256(**完整**对象名 + '|' + 进程 nonce) 前 6 位十六进制（node:crypto）：进程内确定性可复现，
 * 跨进程必然不同名（nonce = 48 位随机）。哈希覆盖**完整**对象名的作用：两个前缀相同但长度不同的
 * 对象名截断后不再撞成同一个临时名（只按截断前缀派生时两者会撞，且截断长度也满足不了 29 字符预算）。
 */
export function tempCheckName(objectName: string): string {
  return tempCheckNameWithNonce(objectName, TEMP_CHECK_PROCESS_NONCE);
}

/**
 * 带显式 nonce 的名字推导（**仅单测断言跨进程隔离用**）：同一对象名 + 不同 nonce ⇒ 不同临时名。
 * 生产路径一律走 tempCheckName——进程 nonce 不暴露，调用方拼不出非本进程的名字。
 */
export function tempCheckNameWithNonce(objectName: string, nonce: string): string {
  const hash = createHash('sha256')
    .update(`${objectName}|${nonce}`, 'utf8')
    .digest('hex')
    .slice(0, TEMP_CHECK_HASH_LEN);
  return `${objectName.slice(0, TEMP_CHECK_BASE_BUDGET)}_${hash}${TEMP_CHECK_SUFFIX}`;
}

/**
 * 本进程「创建过的临时校验对象」登记集合（键 = 包名/临时文件名）。
 * 不变量（明确断言）：登记表只可能记录「本进程用**本进程 nonce** 推导出的名字」——
 * 唯一写入点紧跟 tempCheckName 之后，且删除只允许删登记过的名字。
 * 推论（fail-closed）：一个带本进程 nonce 的名字若已存在却不在登记表里，只可能是「他人猜到了本进程
 * 随机段」（nonce = 48 位随机，实际等价于该名字已被一份**真实对象**占用）⇒ 按撞真实对象处理：
 * 不写不删 + 抛 TEMP_NAME_CONFLICT。反之，登记在册的名字按构造就是我们的副本，删/覆盖都无越界风险
 * （上次中断的残留因此可被下一次同对象校验自愈）。
 * 进程重启：登记表清空且 nonce 翻新——旧名残片不会被新进程推导命中（不会被误删，但需人工清理）。
 */
const tempCheckRegistry = new Set<string>();

/** 清空临时校验登记（**仅测试用**：跨用例隔离，与 resetKeyedLocks 对称） */
export function resetTempCheckRegistry(): void {
  tempCheckRegistry.clear();
}

/**
 * 把「临时校验副本清理未完成」的残留信息附加到**校验自身抛出的错误**上：
 * checkFile 抛错与清理失败同时发生时，调用方不能只看到「校验失败」却看不到仓库里还留着一个
 * （可能已激活的）副本——消息里给残留对象名，rawDetail 给结构化残留载荷。
 * HanaBusinessError 的机读槽位（code/sqlState/messages/diagnosis）原样搬运，不因附加残留而丢失；
 * 非业务错误包成 withRawDetail 形状（rawDetail 经失败信封的 errorDetail 透传）。
 */
function withTempResidueDetail(
  err: unknown,
  packageId: string,
  tempFile: string,
  residue: NonNullable<DesignCheckResult['tempResidue']>,
): HanaBusinessError {
  const base = err instanceof Error ? redactSensitive(err.message) : redactSensitive(String(err));
  const message =
    `${base}。另外，临时校验副本清理未完成：残留对象 ${packageId}/${tempFile} 仍在仓库中` +
    `（本 SPS 写入即激活，可能已是运行时对象），需人工或后续校验流程清理`;
  if (err instanceof HanaBusinessError) {
    // 该路径的 checkFile 失败载荷只有 message（xs-rest 不加 rawDetail），故 rawDetail 槽可安全装残留载荷
    const rebuilt = new HanaBusinessError(message, err.code, err.sqlState, err.messages, err.diagnosis, residue);
    if (err.conflict) rebuilt.conflict = err.conflict;
    return rebuilt;
  }
  return HanaBusinessError.withRawDetail(message, undefined, residue);
}

/**
 * 对设计时对象做「激活前校验」（临时副本 + Check，原对象不受影响；可写包边界由 HANA_WRITE_PACKAGES 配置）。
 * 并发：
 * - 内容读取在锁内（锁外读时，窗口内的并发写入会让校验对象与当时的设计时内容名实不符）；
 * - 临时名由 tempCheckName 按「对象名 + 进程 nonce」推导（总长 ≤29、带短哈希）：进程内同名恒定、
 *   跨进程永不撞名。锁只需把「探测 → 预清理 → 写入校验 → 收尾清理」整段按对象串行化；
 * - 写入前探测推导名是否已是既有对象：**存在且不在登记表里** ⇒ 不写不删、抛 TEMP_NAME_CONFLICT。
 * 为什么**不**用 If-Match 按「对象实例」验身份（**勿再加回**）：
 *   ① 预清理的基线取自**本次探测读数**，恒等于当前占用者 ⇒ 只能证明「这个名字上有对象」，
 *      证明不了「它属于本进程」——自指，挡不住跨进程同名时的误删；
 *   ② 归属由「不可猜的 nonce 名 + 进程内登记表」证明（见 tempCheckRegistry 不变量）；
 *   ③ 同一进程内 checkFile 的写会推进 ETag，旧基线做 If-Match 必得伪 412，重试路径会把自己的副本误报成残片。
 * 失败语义：推导名撞无法归属的同名对象时**抛错**（而不是 skipped 回执）——校验未执行不是校验结果，
 * 失败信封可机读、也不会让调用方把「没执行」误当成「通过」。
 */
export async function checkCalculationViewDesignTime(
  config: HanaConfig,
  packageId: string,
  objectName: string,
  client?: XsRestClient,
): Promise<DesignCheckResult> {
  assertWritePackageAllowed(packageId, objectName);
  assertSafeObjectName(objectName, '视图');
  const { rest, file } = designTimeTarget(config, objectName, client);
  const tempObject = tempCheckName(objectName);
  const tempFile = designTimeFile(tempObject);
  // 登记键按**物理库**分域：两个环境标识指向同一租户时，临时副本必须共享归属与互斥
  // （锁键 writeLockKey 已按同一口径分域）。
  const registryKey = `${currentDatabaseScopeKey()}:${packageId}/${tempFile}`;
  // 临界区（keyed lock，key=包/归一后的对象名）：同一对象的并发校验会推导出同一个临时名，
  // 并行会让一方删到另一方正在用的副本——把「探测 → 预清理 → 写入校验 → 收尾清理」整段按对象串行化。
  // 锁不可重入：本临界区内不再取同一把锁（fileContent/fileMeta/checkFile/deleteFile 都不取锁）。
  return withKeyedLock(writeLockKey(packageId, normalizeObjectName(objectName)), async () => {
    // 内容快照与写入序列同源：设计时内容在锁内读，否则锁内写入的将是锁外读到的旧快照
    const content = await rest.fileContent(packageId, file);
    // 写入前探测：推导名是否**已是既有对象**——404（OBJECT_NOT_FOUND，xs-rest 契约）视为不存在；
    // 其它错误（403/网络等）必须 rethrow——吞掉会让故障中的调用方误删/误写真实对象。
    let tempExists = false;
    try {
      await rest.fileMeta(packageId, tempFile);
      tempExists = true;
    } catch (e) {
      if (!isObjectNotFoundError(e)) throw e;
    }
    if (tempExists && !tempCheckRegistry.has(registryKey)) {
      // 推导名已被占用且不在登记表里 ⇒ 按撞真实对象处理（登记表不变量见 tempCheckRegistry 注释）：
      // 临时名含本进程启动时生成的随机段，他人持有它等价于「猜到了本进程的随机段」。不写不删、明确失败。
      // 选择「明确失败」而非 skipped 回执：校验未执行不是校验结果，失败信封可机读、
      // 也不会让调用方把「没执行」误当成「通过」。
      throw new HanaBusinessError(
        `临时校验对象 ${packageId}/${tempFile} 已是既有对象且不属于本进程：本次校验未执行（不写不删）。` +
          `临时名含本进程启动时生成的随机段，按构造只有本进程能推导出它——出现同名占用等价于` +
          `「该名字已被一份真实对象占用」（或极小概率的截断哈希撞名）。` +
          `请人工确认该名字的占用者后处理（重命名或删除）再重试`,
        'TEMP_NAME_CONFLICT',
      );
    }
    // 预清理（登记表里有 = 本进程上次中断的残留；best-effort）：只删登记过的名字——那名字按构造
    // 就是我们的副本，覆盖自己的残片无风险，故**任何失败都不阻断写入**；失败只记账（logger.warn，不静默）。
    if (tempCheckRegistry.has(registryKey)) {
      try {
        await rest.deleteFile(packageId, tempFile);
      } catch (e) {
        // 404 = 残片已不存在（清理完成）；其它失败如实记账，随后照常重写这个名字
        if (!isObjectNotFoundError(e)) {
          logger.warn(
            { packageId, tempObject, err: e },
            '临时校验残片预清理失败：不阻断本次校验（名字按构造属于本进程，覆盖无风险），随后照常写入',
          );
        }
      }
    }
    // 写入前登记：只有登记过的名字才允许被清理（归属证明 = 进程内登记表 + 不可猜的 nonce 名）
    tempCheckRegistry.add(registryKey);
    let consistent = false;
    let errors: string | undefined;
    let errorCode: string | undefined;
    let tempResidue: DesignCheckResult['tempResidue'] = undefined;
    let checkFailed = false;
    let checkFailure: unknown;
    try {
      const r = await rest.checkFile(packageId, tempFile, content);
      consistent = r.consistent;
      errors = r.message;
      errorCode = r.errorCode;
    } catch (e) {
      // 校验自身的失败先留住，不在此抛出：收尾清理的残留信息要能附加到**同一个**错误上
      checkFailed = true;
      checkFailure = e;
    }
    // 收尾清理本次创建的副本。刻意不用 finally：finally 里无法把残留信息附加到同一刻抛出的异常上
    // （若在 finally 中抛出，调用方只会看到校验失败、看不到残留对象名）。
    // 只删登记过的名字（未登记的名字在探测处已叫停，绝不删）。404 = 已不存在（清理完成）；
    // 其它失败 ⇒ 保留登记（下一次同对象校验认领清理）+ 填 tempResidue + warn，不静默。
    if (tempCheckRegistry.has(registryKey)) {
      try {
        await rest.deleteFile(packageId, tempFile);
        tempCheckRegistry.delete(registryKey);
      } catch (e) {
        if (isObjectNotFoundError(e)) {
          tempCheckRegistry.delete(registryKey);
        } else {
          // reason 经 redactSensitive：tempResidue 会进**成功信封**的 data——脱敏口径与失败信封
          // 一致，防止内网地址/账号经这条路径带出去
          const reason = e instanceof Error ? redactSensitive(e.message) : redactSensitive(String(e));
          tempResidue = { tempObject, reason: `清理未完成：${reason}` };
          logger.warn(
            { packageId, tempObject, err: e },
            '临时校验副本清理未完成：残留可能已被激活为运行时对象，需人工或后续调用清理',
          );
        }
      }
    }
    // 校验失败时残留信息不随异常丢失：挂到抛出的错误上（消息含残留对象名 + rawDetail）
    if (checkFailed) {
      throw tempResidue ? withTempResidueDetail(checkFailure, packageId, tempFile, tempResidue) : checkFailure;
    }
    return {
      packageId,
      objectName,
      consistent,
      errors,
      errorCode,
      tempObject,
      ...(tempResidue ? { tempResidue } : {}),
    };
  });
}
