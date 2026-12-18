import { HanaBusinessError } from '../core/errors.js';
import { escapeXmlAttr } from '../core/xml.js';
import {
  MIXED_FORMULA_LANGUAGE_MESSAGE,
  analyzeFormula,
  type CalculatedExpressionLanguage,
} from './calc-function-lookup.js';
import {
  logicalModelAttributeXml,
  logicalModelMeasureXml,
  normalizeScriptedColumns,
  scenarioDataCategory,
  scriptedOutputSectionsXml,
  scriptedViewAttributesXml,
  wrapScriptedBody,
  type ScriptedColumnSpec,
} from './view-builder.js';
import { sinkNodes, type ViewNode } from './view-types.js';
import { parseViewDefinition } from './view-xml.js';

/**
 * 计算视图「声明式加 join」的确定性 XML 变换（修改 CV 无需模型手写 XML）。
 *
 * 目标形态（BW query 视图生成器同款）、joinAttribute/重命名契约与范本、方言实测注记
 * 见 rules=bw_dialect（src/rules/bw-dialect.rules.ts），这里不复制正文。
 *
 * 实现策略：对原始 XML 做「锚点字符串手术」而不是 parse→rebuild——
 * 除插入/替换片段外其余内容逐字节保留（informationModelLayout、layout shapes、hidden 属性等零损耗）。
 * 锚点唯一性（实测 BW 方言）：</dataSources>、</calculationViews>、</logicalModel>、</attributes> 各恰好 1 个。
 */

/** join 条件：leftField=当前视图输出节点上的字段；rightField=源视图上的字段（可不同名） */
export interface JoinConditionSpec {
  leftField: string;
  rightField: string;
}

/** 要透出到视图输出的源字段（不含 join 条件字段） */
export interface JoinFieldSpec {
  id: string;
  /**
   * 输出分类：attribute（默认）或 measure。
   * 属性/度量是 logicalModel 的输出分类，不是节点类型的属性——Join/Union 节点都只是列，
   * 由 logicalModel 决定它对外是维度还是度量。
   */
  kind?: 'attribute' | 'measure';
  /** kind=measure 时的聚合方式（缺省 sum） */
  aggregationType?: string;
  description?: string;
}

/** 节点追加时新增输出字段的统一声明（logicalModel 视角） */
export interface OutputFieldSpec {
  id: string;
  kind: 'attribute' | 'measure';
  aggregationType?: string;
  description?: string;
}

export interface AddJoinSpec {
  /** DataSource id（一般= 源视图对象名，如 ZDEMO18） */
  sourceId: string;
  /** 源视图仓库 URI（如 /system-local.bw.bw2hana.query.zdemo18/calculationviews/ZDEMO18） */
  sourceResourceUri: string;
  joinType: 'inner' | 'leftOuter' | 'rightOuter' | 'fullOuter';
  /** join 条件（≥1；多个条件 = 复合 join） */
  conditions: JoinConditionSpec[];
  /** 带出到输出的源字段 */
  fields: JoinFieldSpec[];
}

export interface AddJoinEditResult {
  xml: string;
  /** 原输出节点（join 的左侧输入，如 Join_16） */
  previousFinalNodeId: string;
  /** 新 join 节点（如 Join_17，成为新输出节点） */
  newJoinNodeId: string;
  /** 新 projection 节点（如 Projection_20） */
  newProjectionNodeId: string;
  /** 新数据源 id */
  newDataSourceId: string;
  /** joinAttribute 名单（= 各条件的 leftField） */
  joinAttributeNames: string[];
  /** 新增的输出字段（id + logicalModel order） */
  addedOutputFields: Array<{ id: string; order: number }>;
}

/** 从节点 id 集合推下一个序号：Projection_19 存在 → 下一个 Projection_20（BW 链里编号可乱序，取 max+1） */
function nextNodeNumber(ids: string[], prefix: string): number {
  let max = 0;
  for (const id of ids) {
    const m = id.match(new RegExp(`^${prefix}_(\\d+)$`));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

/**
 * 输出节点 = 没有任何节点引用的汇点；必须恰好 1 个（BW 链状结构保证）。
 * 汇点枚举共用 view-types.sinkNodes（引用语法的唯一实现）；本处保留严格策略——多汇点（孤儿节点）
 * /零汇点（环）一律拒绝，不像 diff 那样退化为 logicalModel 声明（后者要的只是可判与可比）。
 */
function findFinalNode(nodes: ViewNode[]): ViewNode {
  const sinks = sinkNodes(nodes);
  if (sinks.length === 0) throw new HanaBusinessError('视图中找不到输出节点（所有节点都被下游引用，疑似环）');
  if (sinks.length > 1) {
    throw new HanaBusinessError(
      `视图存在 ${sinks.length} 个输出节点（${sinks.map((s) => s.id).join(', ')}），无法确定 join 挂载点；` +
        `当前仅支持单输出链状视图的自动加 join`,
    );
  }
  return sinks[0];
}

/**
 * 读取当前输出节点（join 将挂载的左侧输入）及其字段清单。
 * 供服务层在生成默认带出字段清单时使用（与 addJoinToViewXml 内部同一套判定）。
 * 图论汇点与 logicalModel 声明必须一致：不一致 = 半重挂/脏视图，无法确定挂载点，拒绝变换。
 */
export function getJoinTargetAttrs(xml: string): { nodeId: string; attributes: string[] } {
  const finalNode = findFinalNode(parseViewDefinition(xml, 'calculationview').nodes);
  const lmId = logicalModelDeclaredId(xml);
  if (!lmId) {
    throw new HanaBusinessError('XML 中缺少 <logicalModel id="…"> 声明，无法确定输出节点，拒绝变换');
  }
  if (lmId !== finalNode.id) {
    throw new HanaBusinessError(`输出节点不一致：节点树汇点 ${finalNode.id} ≠ logicalModel 声明 ${lmId}，拒绝变换`);
  }
  return { nodeId: finalNode.id, attributes: finalNode.attributes };
}

/** 默认带出字段：源视图可见（非 hidden）输出属性 − join 条件右字段 − 已存在于左侧链的字段。
 * 例：Q017 可见属性 {4ZDEMO18_FLAG, ZDEMO_FLD01}、条件右字段 ZDEMO_FLD01、左侧已有 0MATERIAL
 * → 默认带出 [4ZDEMO18_FLAG]。
 */
export function chooseDefaultJoinFields(
  sourceFields: Array<{ id: string; hidden?: boolean }>,
  conditionRightFields: string[],
  leftAttrs: string[],
): string[] {
  const condSet = new Set(conditionRightFields);
  const leftSet = new Set(leftAttrs);
  return sourceFields.filter((f) => !f.hidden && !condSet.has(f.id) && !leftSet.has(f.id)).map((f) => f.id);
}

/** 全量 XML 更新的护栏校验结果（随 hana_view_update 返回，供模型免回读自检） */
export interface FullXmlGuardResult {
  scenarioId: string;
  /** logicalModel 指向的输出节点 */
  logicalModelNode: string;
  /** 输出字段总数（属性 + 各类度量） */
  outputFieldCount: number;
  dataCategory?: string;
}

/**
 * 写入前的 XML 声明校验（xml 全量通道与 operations 各 op 的逐条变换共用）：两条通道都把整篇文档
 * 写回仓库，而落库字节恒为 UTF-8——声明与实际字节不符的制品对「按声明解析字节的消费者」不可用。
 * 声明可缺省（XML 默认 UTF-8）；encoding 非 UTF-8/us-ascii 即抛中文业务错误，不改写声明（归一等于
 * 替调用方修改文档）。只认文档开头的声明（XML 规范规定的唯一位置）。
 */
function assertWritableXmlDeclaration(xml: string): void {
  const decl = /^\s*<\?xml[^>]*\?>/.exec(xml);
  const encoding = decl?.[0].match(/\bencoding\s*=\s*["']([^"']*)["']/i)?.[1];
  if (encoding && !/^(?:utf-?8|us-ascii|ascii)$/i.test(encoding.trim())) {
    throw new HanaBusinessError(
      `XML 声明 encoding="${encoding}" 与本服务的写入编码不符（本服务恒以 UTF-8 写入仓库）：` +
        `声明与实际字节不一致的制品对"按声明解析字节的消费者"不可用。` +
        `请把声明改为 encoding="UTF-8"（或删除声明）后重试`,
    );
  }
}

/**
 * 全量 XML 更新（hana_view_update xml 方式）的服务端护栏——手工改 XML 三类高频事故在写入前拦下：
 * 1. 场景 id 与目标对象不一致（粘贴了其他对象的定义 / 误改根 id）；
 * 2. logicalModel 指向的输出节点不存在（重构节点后忘记把 id 与 keyMapping/measureMapping 重接线）；
 * 3. XML 声明的编码与本服务的写入编码不符（assertWritableXmlDeclaration；operations 通道的逐条
 *    变换共用该校验）。
 * 校验失败即抛错（不发起 PUT），通过则返回摘要供模型确认。
 */
export function guardFullXmlUpdate(xml: string, objectName: string): FullXmlGuardResult {
  assertWritableXmlDeclaration(xml);
  const def = parseViewDefinition(xml, 'calculationview');
  if (!def.id) throw new HanaBusinessError('XML 缺少根节点 id（Calculation:scenario @id），拒绝全量更新');
  if (def.id.toUpperCase() !== objectName.toUpperCase()) {
    throw new HanaBusinessError(
      `XML 根 id "${def.id}" 与目标对象 "${objectName}" 不一致——疑似粘贴了其他对象的定义或误改了场景 id。` +
        `全量更新要求 scenario id 与对象名一致；如需复制成新对象请改走 hana_repo_import`,
    );
  }
  const lmId = logicalModelDeclaredId(xml);
  if (!lmId) throw new HanaBusinessError('XML 缺少 <logicalModel id="..."> 声明，无法确定输出节点，拒绝全量更新');
  if (!def.nodes.some((n) => n.id === lmId)) {
    throw new HanaBusinessError(
      `logicalModel 指向的输出节点 "${lmId}" 不存在于节点树（现有节点：${def.nodes.map((n) => n.id).join(', ')}）。` +
        `这是手工改 XML 最常见的遗漏：重构节点后忘记把 logicalModel 的 id 与全部 keyMapping/measureMapping 的 columnObjectName 重接线到新节点`,
    );
  }
  const o = def.outputs;
  return {
    scenarioId: def.id,
    logicalModelNode: lmId,
    outputFieldCount:
      o.attributes.length +
      o.measures.length +
      o.calculatedAttributes.length +
      o.calculatedMeasures.length +
      o.restrictedMeasures.length,
    dataCategory: def.dataCategory,
  };
}

/** logicalModel 追加字段的返回明细（order 为 logicalModel 全局顺序号） */
interface AddedOutputField {
  id: string;
  order: number;
  kind: 'attribute' | 'measure';
}

/**
 * 给 logicalModel 追加输出字段（单点实现：add_join / add_union 的新增字段都走这里）。
 * 属性进 <attributes>、度量进 <baseMeasures>；order 从现有最大值续号。
 * 三形态兼容（Studio 逐行排版 / 自闭合空段 / 单行紧凑 XML）交给 replaceSection——
 * 「找段 + 锚点唯一 + 自闭合 + 缩进」只有那一份实现。
 */
function appendOutputFieldsToLm(
  lmContent: string,
  fields: readonly OutputFieldSpec[],
  nodeId: string,
): { content: string; added: AddedOutputField[] } {
  if (fields.length === 0) return { content: lmContent, added: [] };
  const maxOrder = [...lmContent.matchAll(/order="(\d+)"/g)].reduce((m, x) => Math.max(m, Number(x[1])), 0);
  const added: AddedOutputField[] = [];
  const attrBlocks: string[] = [];
  const measureBlocks: string[] = [];
  fields.forEach((f, i) => {
    const order = maxOrder + i + 1;
    added.push({ id: f.id, order, kind: f.kind });
    if (f.kind === 'measure') {
      measureBlocks.push(logicalModelMeasureXml(f.id, order, nodeId, f.aggregationType ?? 'sum', f.description));
    } else {
      attrBlocks.push(logicalModelAttributeXml(f.id, order, nodeId, f.description));
    }
  });
  let content = lmContent;
  if (attrBlocks.length > 0) {
    content = replaceSection(content, 'attributes', { kind: 'append', block: attrBlocks.join('\n') });
  }
  if (measureBlocks.length > 0) {
    content = replaceSection(content, 'baseMeasures', { kind: 'append', block: measureBlocks.join('\n') });
  }
  return { content, added };
}

/** 视图是否含度量（logicalModel 的 <measure>；<measureMapping> 不是度量声明） */
function logicalModelHasMeasures(lmContent: string): boolean {
  return /<measure\b/.test(lmContent);
}

/** 含度量的 CV 根 dataCategory 必须是 CUBE（本环境 SPS08 实测；否则激活 40117 "No measures defined"） */
export function ensureCubeDataCategory(xml: string): string {
  const open = /<Calculation:scenario\b[^>]*>/.exec(xml);
  if (!open) return xml;
  const tag = open[0];
  const next = /\bdataCategory="/.test(tag)
    ? tag.replace(/\bdataCategory="[^"]*"/, 'dataCategory="CUBE"')
    : tag.replace(/^<Calculation:scenario\b/, '<Calculation:scenario dataCategory="CUBE"');
  return xml.slice(0, open.index) + next + xml.slice(open.index + tag.length);
}

/** 图形化节点变换的共同前置：非 SQL 模式（SQL 模式输出由脚本决定，加节点编译不过） */
function assertGraphicalForOp(xml: string, op: string): void {
  assertWritableXmlDeclaration(xml);
  if (/calculationScenarioType="SCRIPT_BASED"/.test(xml)) {
    throw new HanaBusinessError(
      `该视图为 SQL 模式（SCRIPT_BASED）：其输出由脚本决定，不支持 op=${op}。` +
        `请把逻辑写进脚本并用 op=set_script 替换，或走 xml 全量通道改造`,
    );
  }
}

interface AppendNodeSpec {
  /** 变换前 logicalModel 指向的输出节点（新节点的左输入） */
  previousFinalNodeId: string;
  /** 新节点 id（成为新的输出节点） */
  newNodeId: string;
  /** 新节点 XML 块（可含多个节点，按插入顺序追加到 <calculationViews>） */
  nodeBlock: string;
  /** 需要追加到 <dataSources> 的新数据源块 */
  dataSourceBlock?: string;
  /** 新增的输出字段（join/union）；其余节点类型只重接线、不新增字段 */
  addedFields?: readonly OutputFieldSpec[];
  /** 新增字段含度量时把根 dataCategory 归一到 CUBE */
  cubeIfMeasure?: boolean;
}

/**
 * 节点追加 + logicalModel 重接线的共同实现（add_join / add_union / add_projection /
 * add_aggregation / add_rank 共用）：
 * - 节点块追加到 <calculationViews>（可带一个数据源块）；
 * - logicalModel 的 id 与全部 columnObjectName="旧节点" 重挂到新节点；
 * - 新增输出字段按 kind 进 <attributes>/<baseMeasures>。
 * 锚点手术在**插入后的最新文本**上重新定位 logicalModel（位置已偏移），与各 op 的既有约定一致。
 */
function appendNodeAndRewire(
  xml: string,
  spec: AppendNodeSpec,
): { xml: string; addedOutputFields: AddedOutputField[] } {
  let out = xml;
  if (spec.dataSourceBlock) {
    out = replaceSection(out, 'dataSources', { kind: 'append', block: spec.dataSourceBlock });
  }
  out = replaceSection(out, 'calculationViews', { kind: 'append', block: spec.nodeBlock });

  const span = logicalModelSpan(out);
  const rewired = span.content
    .split(`columnObjectName="${spec.previousFinalNodeId}"`)
    .join(`columnObjectName="${spec.newNodeId}"`);
  const { content, added } = appendOutputFieldsToLm(rewired, spec.addedFields ?? [], spec.newNodeId);
  out = out.slice(0, span.contentStart) + content + out.slice(span.contentEnd);
  // id 在开标签上（span 内容之外）：内容重排后单独替换。宽容匹配开标签 id 前的其他属性，
  // 口径与 guardFullXmlUpdate 一致——严格形态漏配时 id 不重接线，而 columnObjectName 却已全改，
  // 会静默产出「声明 id 与映射目标不一致」的 XML
  out = out.replace(/<logicalModel[^>]*\bid="[^"]+"/, `<logicalModel id="${spec.newNodeId}"`);
  if (spec.cubeIfMeasure && (added.some((f) => f.kind === 'measure') || logicalModelHasMeasures(content))) {
    out = ensureCubeDataCategory(out);
  }
  return { xml: out, addedOutputFields: added };
}

/**
 * 对原始设计时 XML 执行「追加一个 join」变换（纯函数；失败即抛错，不产出半成品）。
 */
export function addJoinToViewXml(xml: string, spec: AddJoinSpec): AddJoinEditResult {
  assertWritableXmlDeclaration(xml);
  if (spec.conditions.length === 0) throw new HanaBusinessError('join 条件不能为空（至少 1 组 leftField/rightField）');
  // SQL 模式视图的输出就是脚本本身，图形化加 join 无意义（改了也编译不过）——直接指路而不是报"找不到锚点"
  if (/calculationScenarioType="SCRIPT_BASED"/.test(xml)) {
    throw new HanaBusinessError(
      '该视图为 SQL 模式（SCRIPT_BASED）：其输出由脚本决定，不支持 op=add_join。' +
        '请把 join 写进脚本并用 op=set_script 替换，或走 xml 全量通道改造',
    );
  }
  const { nodeId: finalNodeId, attributes: leftAttrs } = getJoinTargetAttrs(xml);
  const def = parseViewDefinition(xml, 'calculationview');
  const nodeIds = def.nodes.map((n) => n.id);

  // 条件校验：左字段必须在输出节点上；左字段不得重复（同目标多次映射冲突）
  const seenLeft = new Set<string>();
  for (const c of spec.conditions) {
    if (!leftAttrs.includes(c.leftField)) {
      throw new HanaBusinessError(
        `leftField "${c.leftField}" 不存在于当前输出节点 ${finalNodeId}（现有字段：${leftAttrs.join(', ')}）。` +
          `join 条件的左字段必须是视图已有字段`,
      );
    }
    if (seenLeft.has(c.leftField))
      throw new HanaBusinessError(`join 条件左字段 "${c.leftField}" 重复（同目标字段不允许两组条件）`);
    seenLeft.add(c.leftField);
  }

  // 带出字段校验：不得与左侧已有字段同名（会冲突）；不得重复
  const seenBring = new Set<string>();
  for (const f of spec.fields) {
    if (leftAttrs.includes(f.id))
      throw new HanaBusinessError(`带出字段 "${f.id}" 与视图已有字段同名，将产生冲突；请勿带出或先处理重名`);
    if (seenBring.has(f.id)) throw new HanaBusinessError(`带出字段 "${f.id}" 重复`);
    seenBring.add(f.id);
  }

  // 悬空映射守卫：重接线把 logicalModel 全部映射机械改指新 Join，而新 Join 只声明原节点的
  // viewAttributes（+带出字段）。原节点上若有被映射引用的计算列（<calculatedViewAttribute>，
  // 如 add_calculated_column 的产物），重接线后映射指向新 Join 上不存在的列——写出悬空映射的
  // 坏定义（激活必失败）却回执成功。本变换不代迁计算列（需连 formula/datatype 搬运、列间引用
  // 还要传递闭包），故当场拒绝。
  const joinColumns = new Set([...leftAttrs, ...spec.fields.map((f) => f.id)]);
  const o = def.outputs;
  const dangling = [
    ...new Set(
      [...o.attributes, ...o.calculatedAttributes, ...o.measures, ...o.calculatedMeasures, ...o.restrictedMeasures]
        .filter(
          (f) => f.sourceObject === finalNodeId && f.sourceColumn !== undefined && !joinColumns.has(f.sourceColumn),
        )
        .map((f) => f.sourceColumn!),
    ),
  ].sort();
  if (dangling.length > 0) {
    throw new HanaBusinessError(
      `输出节点 ${finalNodeId} 上有被 logicalModel 映射引用的列不在节点 viewAttributes 中：${dangling.join(', ')}` +
        `（如节点计算列 <calculatedViewAttribute>）。add_join 会把 logicalModel 的全部映射机械重挂到新 Join 节点，` +
        `而新 Join 只声明原节点 viewAttributes 的列 → 这些映射会指向新 Join 上不存在的列（悬空映射，激活必失败）。` +
        `本 op 不代迁计算列：请改走 xml 全量通道（把计算列整段复制进新 Join 的 <calculatedViewAttributes>），` +
        `或先删掉这些输出字段再加 join`,
    );
  }

  const projectionId = `Projection_${nextNodeNumber(nodeIds, 'Projection')}`;
  const joinId = `Join_${nextNodeNumber(nodeIds, 'Join')}`;

  // ── 生成 XML 片段（缩进对齐 BW 方言：节/段 2 空格起，逐层 +2）──────────────
  const mapping = (target: string, source: string): string =>
    `        <mapping xsi:type="Calculation:AttributeMapping"` +
    ` target="${escapeXmlAttr(target)}" source="${escapeXmlAttr(source)}"/>`;

  const dataSourceBlock = [
    `    <DataSource id="${escapeXmlAttr(spec.sourceId)}" type="CALCULATION_VIEW">`,
    `      <viewAttributes allViewAttributes="true"/>`,
    `      <resourceUri>${escapeXmlAttr(spec.sourceResourceUri)}</resourceUri>`,
    `    </DataSource>`,
  ].join('\n');

  // DataSource id 冲突守卫：id 取源对象名——同一源视图二次 add_join 或跨包同名源视图会让文档里
  // 出现两个同 id 的 <DataSource>，`#id` 引用不再唯一。同 id 同 resourceUri ⇒ 复用现有声明；
  // 同 id 不同 resourceUri ⇒ 拒绝（fail-closed）。
  const existingSource = def.dataSources.find((d) => d.id === spec.sourceId);
  if (existingSource && (existingSource.resourceUri ?? '') !== spec.sourceResourceUri) {
    throw new HanaBusinessError(
      `数据源 id "${spec.sourceId}" 已存在于文档中且指向不同对象（现有 resourceUri：` +
        `${existingSource.resourceUri ?? '（未声明）'}；本次：${spec.sourceResourceUri}）——` +
        `同一文档内数据源 id 必须唯一，拒绝变换。请改用其他源视图，或走 xml 全量通道自行处理 id 冲突`,
    );
  }

  // Projection 输出源侧原始列名（join 条件右字段 + 带出字段，去重保序）
  const projFields = [...spec.conditions.map((c) => c.rightField), ...spec.fields.map((f) => f.id)].filter(
    (f, i, a) => a.indexOf(f) === i,
  );
  const projectionBlock = [
    `    <calculationView xsi:type="Calculation:ProjectionView" id="${projectionId}">`,
    `      <descriptions/>`,
    `      <viewAttributes>`,
    ...projFields.map((f) => `        <viewAttribute id="${escapeXmlAttr(f)}"/>`),
    `      </viewAttributes>`,
    `      <calculatedViewAttributes/>`,
    `      <input node="#${escapeXmlAttr(spec.sourceId)}">`,
    ...projFields.map((f) => mapping(f, f)),
    `      </input>`,
    `    </calculationView>`,
  ].join('\n');

  // Join 节点：viewAttributes = 左侧全字段 + 带出字段；左输入 = 左侧字段透传；
  // 右输入 = 条件重命名（target=左字段 source=右字段，与 BW 范本同款）+ 带出字段透传
  const joinAttrs = [...leftAttrs, ...spec.fields.map((f) => f.id)];
  const joinBlock = [
    `    <calculationView xsi:type="Calculation:JoinView" id="${joinId}"` +
      ` joinOrder="OUTSIDE_IN" joinType="${escapeXmlAttr(spec.joinType)}">`,
    `      <descriptions/>`,
    `      <viewAttributes>`,
    ...joinAttrs.map((f) => `        <viewAttribute id="${escapeXmlAttr(f)}"/>`),
    `      </viewAttributes>`,
    `      <calculatedViewAttributes/>`,
    `      <input node="#${escapeXmlAttr(finalNodeId)}">`,
    ...leftAttrs.map((f) => mapping(f, f)),
    `      </input>`,
    `      <input node="#${projectionId}">`,
    ...spec.conditions.map((c) => mapping(c.leftField, c.rightField)),
    ...spec.fields.map((f) => mapping(f.id, f.id)),
    `      </input>`,
    ...spec.conditions.map((c) => `      <joinAttribute name="${escapeXmlAttr(c.leftField)}"/>`),
    `    </calculationView>`,
  ].join('\n');

  // ── 锚点手术（每步断言锚点唯一，打不准就整体失败）────────────────────────
  // 同 id 同 resourceUri 的源已存在 ⇒ 复用（见上面的 DataSource id 冲突守卫），不重复新增
  const { xml: out, addedOutputFields } = appendNodeAndRewire(xml, {
    previousFinalNodeId: finalNodeId,
    newNodeId: joinId,
    nodeBlock: `${projectionBlock}\n${joinBlock}`,
    dataSourceBlock: existingSource ? undefined : dataSourceBlock,
    addedFields: spec.fields.map((f) => ({
      id: f.id,
      kind: f.kind ?? 'attribute',
      aggregationType: f.aggregationType,
      description: f.description,
    })),
    cubeIfMeasure: true,
  });

  return {
    xml: out,
    previousFinalNodeId: finalNodeId,
    newJoinNodeId: joinId,
    newProjectionNodeId: projectionId,
    newDataSourceId: spec.sourceId,
    joinAttributeNames: spec.conditions.map((c) => c.leftField),
    addedOutputFields: addedOutputFields.map(({ id, order }) => ({ id, order })),
  };
}

/* ── 图形化节点组合：Union / Projection / Aggregation / Rank ────────────────
 * 图形化 Calculation View 的数据流由 Join / Union / Projection / Aggregation / Rank 等节点组合而成。
 * 属性与度量不是节点类型的属性——Join/Union 节点只承载列，logicalModel 决定哪一列对外是维度或度量；
 * Aggregation 决定聚合方式，Rank 决定取行。以下变换都复用 appendNodeAndRewire 的「节点追加 +
 * logicalModel 重接线」单点实现，与 add_join 同一套锚点手术口径。
 */

/** logicalModel 中映射到当前输出节点的基础字段（属性/度量分开；计算/限制度量无法机械迁移） */
interface MappedOutputFields {
  attributes: Array<{ id: string; description?: string; sourceColumn?: string }>;
  measures: Array<{ id: string; description?: string; sourceColumn?: string; aggregationType?: string }>;
  unsupported: string[];
}

function mappedOutputFields(xml: string, finalNodeId: string): MappedOutputFields {
  const def = parseViewDefinition(xml, 'calculationview');
  const mapped = (f: { sourceObject?: string }): boolean => f.sourceObject === finalNodeId;
  return {
    attributes: def.outputs.attributes.filter(mapped).map((f) => ({
      id: f.id,
      description: f.description,
      sourceColumn: f.sourceColumn,
    })),
    measures: def.outputs.measures.filter(mapped).map((f) => ({
      id: f.id,
      description: f.description,
      sourceColumn: f.sourceColumn,
      aggregationType: f.aggregationType,
    })),
    unsupported: [
      ...def.outputs.calculatedAttributes,
      ...def.outputs.calculatedMeasures,
      ...def.outputs.restrictedMeasures,
    ]
      .filter(mapped)
      .map((f) => f.id),
  };
}

/** 节点追加类 op 的共同前置校验：单输出链状图形化视图，且不把计算字段留成悬空映射 */
function nodeAppendTarget(xml: string, op: string): { finalNodeId: string; nodeFields: string[] } {
  assertGraphicalForOp(xml, op);
  const target = getJoinTargetAttrs(xml);
  const mapped = mappedOutputFields(xml, target.nodeId);
  if (mapped.unsupported.length > 0) {
    throw new HanaBusinessError(
      `输出节点 ${target.nodeId} 上有计算/限制度量映射：${mapped.unsupported.join(', ')}；` +
        `op=${op} 只重接基础属性/度量，无法机械迁移计算字段。请改用 xml 全量通道`,
    );
  }
  return { finalNodeId: target.nodeId, nodeFields: target.attributes };
}

function outputMappingBlock(target: string, source: string): string {
  return (
    `        <mapping xsi:type="Calculation:AttributeMapping"` +
    ` target="${escapeXmlAttr(target)}" source="${escapeXmlAttr(source)}"/>`
  );
}

/** DataSource id 冲突守卫（add_join / add_union 共用）：同 id 同 URI 复用，同 id 不同 URI 拒绝 */
function assertDataSourceIdAvailable(xml: string, sourceId: string, resourceUri: string): boolean {
  const def = parseViewDefinition(xml, 'calculationview');
  const existing = def.dataSources.find((d) => d.id === sourceId);
  if (existing && (existing.resourceUri ?? '') !== resourceUri) {
    throw new HanaBusinessError(
      `数据源 id "${sourceId}" 已存在于文档中且指向不同对象（现有 resourceUri：` +
        `${existing.resourceUri ?? '（未声明）'}；本次：${resourceUri}）——` +
        `同一文档内数据源 id 必须唯一，拒绝变换。请改用其他源视图，或走 xml 全量通道自行处理 id 冲突`,
    );
  }
  return existing !== undefined;
}

export interface AggregationMeasureSpec {
  /** 输出度量字段 id（必须已映射到当前输出节点） */
  field: string;
  /** 聚合方式：sum/count/min/max/avg 等 */
  aggregationType: string;
}

export interface AddAggregationSpec {
  /** 分组维度（当前输出节点上的属性；可以为空 = 全局聚合） */
  groupBy: string[];
  /** 度量及聚合方式（必须覆盖当前全部输出度量） */
  measures: AggregationMeasureSpec[];
}

export interface AddAggregationEditResult {
  xml: string;
  previousFinalNodeId: string;
  newAggregationNodeId: string;
}

/**
 * 追加 Aggregation 节点：重建节点列集合为「groupBy + measures」，并重接 logicalModel。
 * 与 add_join 的「只增不改」不同，Aggregation 会改变输出节点的列集合——因此要求逻辑输出的
 * **全部**基础属性/度量都被显式覆盖，否则重接后会留下悬空映射（激活必失败）。
 */
export function addAggregationToViewXml(xml: string, spec: AddAggregationSpec): AddAggregationEditResult {
  const { finalNodeId, nodeFields } = nodeAppendTarget(xml, 'add_aggregation');
  const mapped = mappedOutputFields(xml, finalNodeId);
  if (spec.groupBy.length === 0 && spec.measures.length === 0) {
    throw new HanaBusinessError('add_aggregation 至少需要 groupBy 或 measures 之一（两者都空 = 无操作）');
  }
  const attrIds = new Set(mapped.attributes.map((a) => a.id));
  const measureIds = new Set(mapped.measures.map((m) => m.id));
  const seenGroup = new Set<string>();
  for (const g of spec.groupBy) {
    if (!attrIds.has(g)) {
      throw new HanaBusinessError(
        `groupBy 字段 "${g}" 不是输出节点 ${finalNodeId} 上的输出属性。可用属性：${[...attrIds].join(', ')}`,
      );
    }
    if (seenGroup.has(g)) throw new HanaBusinessError(`groupBy 字段 "${g}" 重复`);
    seenGroup.add(g);
  }
  const seenMeasure = new Set<string>();
  for (const m of spec.measures) {
    if (!measureIds.has(m.field)) {
      throw new HanaBusinessError(
        `measures 字段 "${m.field}" 不是输出节点 ${finalNodeId} 上的输出度量。可用度量：${[...measureIds].join(', ')}`,
      );
    }
    if (seenMeasure.has(m.field)) throw new HanaBusinessError(`measures 字段 "${m.field}" 重复`);
    seenMeasure.add(m.field);
  }
  const missing = [
    ...mapped.attributes.filter((a) => !seenGroup.has(a.id)).map((a) => a.id),
    ...mapped.measures.filter((m) => !seenMeasure.has(m.id)).map((m) => m.id),
  ];
  if (missing.length > 0) {
    throw new HanaBusinessError(
      `add_aggregation 会重建输出节点的列集合：全部输出字段都必须显式声明分组/聚合方式，` +
        `否则 logicalModel 会留下悬空映射。未覆盖：${missing.join(', ')}`,
    );
  }
  // 输出列 = groupBy + measures；同一列不能既是维度又是度量
  const outFields = [...spec.groupBy, ...spec.measures.map((m) => m.field)];
  if (new Set(outFields).size !== outFields.length) {
    throw new HanaBusinessError('add_aggregation 的输出列重复（同一字段不能既是分组维度又是度量）');
  }
  for (const f of outFields) {
    if (!nodeFields.includes(f)) {
      throw new HanaBusinessError(`输出列 "${f}" 不在输出节点 ${finalNodeId} 的 viewAttributes 中，拒绝变换`);
    }
  }
  const nodeIds = parseViewDefinition(xml, 'calculationview').nodes.map((n) => n.id);
  const aggregationId = `Aggregation_${nextNodeNumber(nodeIds, 'Aggregation')}`;
  const block = [
    `    <calculationView xsi:type="Calculation:AggregationView" id="${aggregationId}">`,
    `      <descriptions/>`,
    `      <viewAttributes>`,
    // 本环境激活方言（对齐 ZDEMO_FLD01 的真实 XML）：度量在 viewAttribute 上带 aggregationType，
    // 不再输出 aggregateBy/measureMapping（后者是读侧兼容方言，激活器会报 unknown tag）。
    ...spec.groupBy.map((f) => `        <viewAttribute id="${escapeXmlAttr(f)}"/>`),
    ...spec.measures.map(
      (m) =>
        `        <viewAttribute id="${escapeXmlAttr(m.field)}" aggregationType="${escapeXmlAttr(m.aggregationType)}"/>`,
    ),
    `      </viewAttributes>`,
    `      <calculatedViewAttributes/>`,
    `      <input node="#${escapeXmlAttr(finalNodeId)}">`,
    ...outFields.map((f) => outputMappingBlock(f, f)),
    `      </input>`,
    `    </calculationView>`,
  ].join('\n');

  const { xml: out0 } = appendNodeAndRewire(xml, {
    previousFinalNodeId: finalNodeId,
    newNodeId: aggregationId,
    nodeBlock: block,
  });
  // logicalModel 的 measure aggregationType 必须与聚合节点一致，否则语义层与数据流各说一套
  const span = logicalModelSpan(out0);
  let content = span.content;
  for (const m of spec.measures) {
    const tagRe = new RegExp(`<measure\\b[^>]*\\bid="${escapeRegExp(m.field)}"[^>]*>`);
    content = content.replace(tagRe, (tag) =>
      /\baggregationType="[^"]*"/.test(tag)
        ? tag.replace(/\baggregationType="[^"]*"/, `aggregationType="${escapeXmlAttr(m.aggregationType)}"`)
        : tag.replace(/^<measure\b/, `<measure aggregationType="${escapeXmlAttr(m.aggregationType)}"`),
    );
  }
  const out = out0.slice(0, span.contentStart) + content + out0.slice(span.contentEnd);
  return { xml: out, previousFinalNodeId: finalNodeId, newAggregationNodeId: aggregationId };
}

export interface RankOrderSpec {
  field: string;
  direction?: 'ASC' | 'DESC';
}

export interface AddRankSpec {
  /** 分组字段（ROW_NUMBER 的 PARTITION BY） */
  partitionBy: string[];
  /** 排序字段（每组取前 threshold 条） */
  orderBy: RankOrderSpec[];
  threshold: number;
}

export interface AddRankEditResult {
  xml: string;
  previousFinalNodeId: string;
  newRankNodeId: string;
}

/** 追加 Rank 节点（每组取前 N 条）：节点列集合与输出字段不变，只重接 logicalModel。 */
export function addRankToViewXml(xml: string, spec: AddRankSpec): AddRankEditResult {
  const { finalNodeId, nodeFields } = nodeAppendTarget(xml, 'add_rank');
  if (spec.partitionBy.length === 0) throw new HanaBusinessError('add_rank 需要至少 1 个 partitionBy 字段');
  if (spec.orderBy.length === 0) throw new HanaBusinessError('add_rank 需要至少 1 个 orderBy 字段');
  if (!Number.isInteger(spec.threshold) || spec.threshold < 1) {
    throw new HanaBusinessError(`add_rank 的 threshold 必须是 ≥1 的整数（收到 ${String(spec.threshold)}）`);
  }
  const fieldSet = new Set(nodeFields);
  for (const [key, vals] of [
    ['partitionBy', spec.partitionBy],
    ['orderBy', spec.orderBy.map((o) => o.field)],
  ] as const) {
    const seen = new Set<string>();
    for (const v of vals) {
      if (!fieldSet.has(v)) {
        throw new HanaBusinessError(
          `${key} 字段 "${v}" 不存在于输出节点 ${finalNodeId}（现有列：${nodeFields.join(', ')}）`,
        );
      }
      if (seen.has(v)) throw new HanaBusinessError(`${key} 字段 "${v}" 重复`);
      seen.add(v);
    }
  }
  const nodeIds = parseViewDefinition(xml, 'calculationview').nodes.map((n) => n.id);
  const rankId = `Rank_${nextNodeNumber(nodeIds, 'Rank')}`;
  const block = [
    `    <calculationView xsi:type="Calculation:RankView" id="${rankId}">`,
    `      <descriptions/>`,
    `      <viewAttributes>`,
    ...nodeFields.map((f) => `        <viewAttribute id="${escapeXmlAttr(f)}"/>`),
    `      </viewAttributes>`,
    `      <calculatedViewAttributes/>`,
    `      <input node="#${escapeXmlAttr(finalNodeId)}">`,
    ...nodeFields.map((f) => outputMappingBlock(f, f)),
    `      </input>`,
    `      <windowFunction>`,
    ...spec.partitionBy.map(
      (p) => `        <partitionViewAttributeName>${escapeXmlAttr(p)}</partitionViewAttributeName>`,
    ),
    ...spec.orderBy.map(
      (o) => `        <order byViewAttributeName="${escapeXmlAttr(o.field)}" direction="${o.direction ?? 'ASC'}"/>`,
    ),
    `        <rankThreshold><value>${String(spec.threshold)}</value></rankThreshold>`,
    `      </windowFunction>`,
    `    </calculationView>`,
  ].join('\n');
  const { xml: out } = appendNodeAndRewire(xml, {
    previousFinalNodeId: finalNodeId,
    newNodeId: rankId,
    nodeBlock: block,
  });
  return { xml: out, previousFinalNodeId: finalNodeId, newRankNodeId: rankId };
}

export interface ProjectionFieldSpec {
  /** 输出字段 id（logicalModel 名；必须已映射到当前输出节点） */
  id: string;
  /** 上游列名（缺省 = id；给出且不同 = 在投影节点里重命名该列） */
  source?: string;
}

export interface AddProjectionSpec {
  fields: ProjectionFieldSpec[];
}

export interface AddProjectionEditResult {
  xml: string;
  previousFinalNodeId: string;
  newProjectionNodeId: string;
}

/**
 * 追加 Projection 节点：把当前输出节点的列按 fields 重新投影（可重命名节点列，输出字段 id 不变）。
 * 与 add_aggregation 相同，投影会重建节点列集合，因此要求覆盖当前全部基础输出字段。
 */
export function addProjectionToViewXml(xml: string, spec: AddProjectionSpec): AddProjectionEditResult {
  const { finalNodeId, nodeFields } = nodeAppendTarget(xml, 'add_projection');
  const mapped = mappedOutputFields(xml, finalNodeId);
  if (spec.fields.length === 0) throw new HanaBusinessError('add_projection 需要至少 1 个字段');
  const baseIds = new Set([...mapped.attributes.map((a) => a.id), ...mapped.measures.map((m) => m.id)]);
  const seen = new Set<string>();
  for (const f of spec.fields) {
    if (!baseIds.has(f.id)) {
      throw new HanaBusinessError(`字段 "${f.id}" 不是输出节点 ${finalNodeId} 上的输出属性/度量`);
    }
    if (seen.has(f.id)) throw new HanaBusinessError(`字段 "${f.id}" 重复`);
    seen.add(f.id);
    const source = f.source ?? f.id;
    if (!nodeFields.includes(source)) {
      throw new HanaBusinessError(`字段 "${f.id}" 的来源列 "${source}" 不存在于输出节点 ${finalNodeId}`);
    }
  }
  const missing = [...baseIds].filter((id) => !seen.has(id));
  if (missing.length > 0) {
    throw new HanaBusinessError(`add_projection 会重建输出节点的列集合，全部输出字段都必须保留：${missing.join(', ')}`);
  }
  const nodeIds = parseViewDefinition(xml, 'calculationview').nodes.map((n) => n.id);
  const projectionId = `Projection_${nextNodeNumber(nodeIds, 'Projection')}`;
  const block = [
    `    <calculationView xsi:type="Calculation:ProjectionView" id="${projectionId}">`,
    `      <descriptions/>`,
    `      <viewAttributes>`,
    ...spec.fields.map((f) => `        <viewAttribute id="${escapeXmlAttr(f.id)}"/>`),
    `      </viewAttributes>`,
    `      <calculatedViewAttributes/>`,
    `      <input node="#${escapeXmlAttr(finalNodeId)}">`,
    ...spec.fields.map((f) => outputMappingBlock(f.id, f.source ?? f.id)),
    `      </input>`,
    `    </calculationView>`,
  ].join('\n');
  const { xml: out0 } = appendNodeAndRewire(xml, {
    previousFinalNodeId: finalNodeId,
    newNodeId: projectionId,
    nodeBlock: block,
  });
  const renames = spec.fields.filter((f) => (f.source ?? f.id) !== f.id);
  if (renames.length === 0) {
    return { xml: out0, previousFinalNodeId: finalNodeId, newProjectionNodeId: projectionId };
  }
  const span = logicalModelSpan(out0);
  let content = span.content;
  for (const f of renames) {
    const oldColumn = f.source!;
    const openRe = new RegExp(`<(attribute|measure)\\b[^>]*\\bid="${escapeRegExp(f.id)}"`);
    const m = openRe.exec(content);
    if (!m) throw new HanaBusinessError(`logicalModel 中找不到输出字段 "${f.id}" 的声明，无法重接来源列`);
    const tagName = m[1];
    const blockEnd = content.indexOf(`</${tagName}>`, m.index);
    if (blockEnd < 0) throw new HanaBusinessError(`logicalModel 输出字段 "${f.id}" 未闭合，拒绝变换`);
    const block = content.slice(m.index, blockEnd);
    const needle = `columnName="${oldColumn}"`;
    if (!block.includes(needle)) {
      throw new HanaBusinessError(
        `输出字段 "${f.id}" 的来源列不是 "${oldColumn}"，无法按 add_projection 的映射重接（拒绝猜测）`,
      );
    }
    content =
      content.slice(0, m.index) +
      block.split(needle).join(`columnName="${escapeXmlAttr(f.id)}"`) +
      content.slice(blockEnd);
  }
  const out = out0.slice(0, span.contentStart) + content + out0.slice(span.contentEnd);
  return { xml: out, previousFinalNodeId: finalNodeId, newProjectionNodeId: projectionId };
}

export interface UnionFieldMapping {
  /** 输出字段 id（当前输出节点上的属性/度量） */
  id: string;
  /** 右侧源视图上的字段名（可与左侧不同名，在 union 输入映射里对齐） */
  rightField: string;
}

export interface AddUnionSpec {
  /** 右侧源视图的 DataSource id（一般 = 源对象名） */
  sourceId: string;
  sourceResourceUri: string;
  /** 右侧投影节点要携带的源视图列（原始列名） */
  sourceFields: string[];
  /** 输出字段 ← 右字段（左侧同名字段） */
  mappings: UnionFieldMapping[];
}

export interface AddUnionEditResult {
  xml: string;
  previousFinalNodeId: string;
  newUnionNodeId: string;
  newProjectionNodeId: string;
  newDataSourceId: string;
}

/**
 * 追加 Union 节点：左输入 = 当前输出节点，右输入 = 右侧源视图的 Projection。
 * Union 的输出列集合沿用左侧全部基础输出字段（按 id 对齐右侧字段），因此不新增 logicalModel 字段。
 */
export function addUnionToViewXml(xml: string, spec: AddUnionSpec): AddUnionEditResult {
  const { finalNodeId, nodeFields } = nodeAppendTarget(xml, 'add_union');
  const mapped = mappedOutputFields(xml, finalNodeId);
  if (spec.mappings.length === 0) throw new HanaBusinessError('add_union 至少需要 1 个字段映射');
  const baseIds = new Set([...mapped.attributes.map((a) => a.id), ...mapped.measures.map((m) => m.id)]);
  const sourceFieldSet = new Set(spec.sourceFields);
  if (sourceFieldSet.size !== spec.sourceFields.length) {
    throw new HanaBusinessError('add_union 的 sourceFields 含重复列名');
  }
  const seenOut = new Set<string>();
  const seenRight = new Set<string>();
  for (const m of spec.mappings) {
    if (!baseIds.has(m.id)) {
      throw new HanaBusinessError(`union 输出字段 "${m.id}" 不是输出节点 ${finalNodeId} 上的输出属性/度量`);
    }
    if (seenOut.has(m.id)) throw new HanaBusinessError(`union 输出字段 "${m.id}" 重复`);
    seenOut.add(m.id);
    if (seenRight.has(m.rightField)) throw new HanaBusinessError(`union 右字段 "${m.rightField}" 重复`);
    seenRight.add(m.rightField);
    if (!sourceFieldSet.has(m.rightField)) {
      throw new HanaBusinessError(`union 右字段 "${m.rightField}" 不在 sourceFields 中，拒绝生成悬空映射`);
    }
    if (!nodeFields.includes(m.id)) {
      throw new HanaBusinessError(`union 左字段 "${m.id}" 不在输出节点 ${finalNodeId} 的 viewAttributes 中`);
    }
  }
  const missing = [...baseIds].filter((id) => !seenOut.has(id));
  if (missing.length > 0) {
    throw new HanaBusinessError(`add_union 会重建输出节点的列集合，全部输出字段都必须保留：${missing.join(', ')}`);
  }
  const existingSource = assertDataSourceIdAvailable(xml, spec.sourceId, spec.sourceResourceUri);
  const nodeIds = parseViewDefinition(xml, 'calculationview').nodes.map((n) => n.id);
  const projectionId = `Projection_${nextNodeNumber(nodeIds, 'Projection')}`;
  const unionId = `Union_${nextNodeNumber(nodeIds, 'Union')}`;
  const dataSourceBlock = [
    `    <DataSource id="${escapeXmlAttr(spec.sourceId)}" type="CALCULATION_VIEW">`,
    `      <viewAttributes allViewAttributes="true"/>`,
    `      <resourceUri>${escapeXmlAttr(spec.sourceResourceUri)}</resourceUri>`,
    `    </DataSource>`,
  ].join('\n');
  const rightProjectionBlock = [
    `    <calculationView xsi:type="Calculation:ProjectionView" id="${projectionId}">`,
    `      <descriptions/>`,
    `      <viewAttributes>`,
    ...spec.sourceFields.map((f) => `        <viewAttribute id="${escapeXmlAttr(f)}"/>`),
    `      </viewAttributes>`,
    `      <calculatedViewAttributes/>`,
    `      <input node="#${escapeXmlAttr(spec.sourceId)}">`,
    ...spec.sourceFields.map((f) => outputMappingBlock(f, f)),
    `      </input>`,
    `    </calculationView>`,
  ].join('\n');
  const unionBlock = [
    `    <calculationView xsi:type="Calculation:UnionView" id="${unionId}">`,
    `      <descriptions/>`,
    `      <viewAttributes>`,
    ...spec.mappings.map((m) => `        <viewAttribute id="${escapeXmlAttr(m.id)}"/>`),
    `      </viewAttributes>`,
    `      <calculatedViewAttributes/>`,
    `      <input node="#${escapeXmlAttr(finalNodeId)}">`,
    ...spec.mappings.map((m) => outputMappingBlock(m.id, m.id)),
    `      </input>`,
    `      <input node="#${escapeXmlAttr(projectionId)}">`,
    ...spec.mappings.map((m) => outputMappingBlock(m.id, m.rightField)),
    `      </input>`,
    `    </calculationView>`,
  ].join('\n');
  const { xml: out } = appendNodeAndRewire(xml, {
    previousFinalNodeId: finalNodeId,
    newNodeId: unionId,
    nodeBlock: `${rightProjectionBlock}\n${unionBlock}`,
    dataSourceBlock: existingSource ? undefined : dataSourceBlock,
  });
  return {
    xml: out,
    previousFinalNodeId: finalNodeId,
    newUnionNodeId: unionId,
    newProjectionNodeId: projectionId,
    newDataSourceId: spec.sourceId,
  };
}

/* ── 自动布局（Auto Layout / auto-layer）──────────────────────────────
 * HANA Studio 的 Auto Layout 是编辑器端动作，仓库侧没有可调的 API；落库结果就是设计时 XML
 * 的顶层 <layout><shapes>。本变换按节点 DAG 的最长路径分层生成形状坐标：纯展示，不碰
 * dataSources / calculationViews / logicalModel，激活不受影响。
 */

export interface AutoLayoutSpec {
  /** 同层横向间距（默认 120） */
  columnGap?: number;
  /** 同层节点纵向间距（默认 90） */
  rowGap?: number;
}

export interface AutoLayoutEditResult {
  xml: string;
  /** 参与布局的 calculationView 节点数 */
  nodeCount: number;
  /** 分层数 */
  layerCount: number;
}

/**
 * 按节点 DAG 自动分层重写顶层 `<layout><shapes>`。
 * 分层规则：无节点输入的节点为第 0 层；其余节点 = max(上游节点层) + 1。
 * 布局方向：从左到右（层 = x 列，列内 = y）；同层节点按「输入节点的平均 y」排序，
 * 父节点尽量对齐到子节点中间，重叠时按 rowGap 向下顺延（不交叉、不重叠）。
 * 输出节点放在最后一个节点右侧一列（不与节点形状重叠）；其正上方不再生成 Output 形状。
 */
export function autoLayoutViewXml(xml: string, spec: AutoLayoutSpec = {}): AutoLayoutEditResult {
  assertGraphicalForOp(xml, 'auto_layout');
  const def = parseViewDefinition(xml, 'calculationview');
  if (def.nodes.length === 0) throw new HanaBusinessError('视图没有图形化节点，无法自动布局');
  const lmId = logicalModelDeclaredId(xml);
  if (!lmId) throw new HanaBusinessError('XML 中缺少 <logicalModel id="…"> 声明，无法确定输出节点，拒绝自动布局');
  if (!def.nodes.some((n) => n.id === lmId)) {
    throw new HanaBusinessError(`logicalModel 指向的输出节点 "${lmId}" 不存在于节点树，拒绝自动布局`);
  }
  const columnGap = spec.columnGap ?? 200;
  const rowGap = spec.rowGap ?? 120;
  if (!Number.isInteger(columnGap) || columnGap < 40) {
    throw new HanaBusinessError(`columnGap 必须是 ≥40 的整数（收到 ${String(spec.columnGap)}）`);
  }
  if (!Number.isInteger(rowGap) || rowGap < 30) {
    throw new HanaBusinessError(`rowGap 必须是 ≥30 的整数（收到 ${String(spec.rowGap)}）`);
  }

  const nodeById = new Map(def.nodes.map((n) => [n.id, n]));
  const layerOf = new Map<string, number>();
  const visiting = new Set<string>();
  const layerFor = (id: string): number => {
    const node = nodeById.get(id);
    if (!node) return -1; // 数据源 / 外部引用：在节点层之前
    const cached = layerOf.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) throw new HanaBusinessError(`节点图存在环（经过 ${id}），无法自动布局`);
    visiting.add(id);
    let layer = 0;
    for (const input of node.inputs) {
      layer = Math.max(layer, layerFor(input.node.replace(/^#/, '')) + 1);
    }
    visiting.delete(id);
    layerOf.set(id, layer);
    return layer;
  };
  for (const n of def.nodes) layerFor(n.id);

  const docIndex = new Map(def.nodes.map((n, i) => [n.id, i]));
  const byLayer = new Map<number, string[]>();
  for (const n of def.nodes) {
    const layer = layerOf.get(n.id) ?? 0;
    const list = byLayer.get(layer) ?? [];
    list.push(n.id);
    byLayer.set(layer, list);
  }
  const pos = new Map<string, { x: number; y: number }>();
  const layerNumbers = [...byLayer.keys()].sort((a, b) => a - b);
  for (const layer of layerNumbers) {
    const ids = byLayer.get(layer)!;
    // 期望 y = 输入节点 y 的均值（第 0 层沿用文档序）；按期望 y 排序后自上而下顺延，
    // 保证同层不重叠（max(desired, prev + rowGap)），同时让父节点落在其输入之间。
    const placed = ids
      .map((id) => {
        const inputs = nodeById.get(id)!.inputs;
        const ys = inputs
          .map((inp) => pos.get(inp.node.replace(/^#/, ''))?.y)
          .filter((y): y is number => y !== undefined);
        const desired =
          ys.length > 0 ? ys.reduce((a, b) => a + b, 0) / ys.length : 40 + (docIndex.get(id) ?? 0) * rowGap;
        return { id, desired };
      })
      .sort((a, b) => a.desired - b.desired || (docIndex.get(a.id) ?? 0) - (docIndex.get(b.id) ?? 0));
    let nextY = 40;
    for (const { id, desired } of placed) {
      const y = Math.max(desired, nextY);
      pos.set(id, { x: 40 + layer * columnGap, y });
      nextY = y + rowGap;
    }
  }
  const output = pos.get(lmId)!;
  // Output 放在所有节点右侧一列：与任何节点形状都不重叠（此前放同一 x、y-60，单节点视图会直接叠在一起）。
  const rightmostX = Math.max(...def.nodes.map((n) => pos.get(n.id)!.x));
  const shapeBlocks: string[] = [
    '      <shape expanded="true" modelObjectName="Output" modelObjectNameSpace="MeasureGroup">',
    `        <upperLeftCorner x="${rightmostX + columnGap}" y="${output.y}"/>`,
    '        <rectangleSize height="0" width="0"/>',
    '      </shape>',
  ];
  for (const n of def.nodes) {
    const p = pos.get(n.id)!;
    shapeBlocks.push(
      `      <shape expanded="true" modelObjectName="${escapeXmlAttr(n.id)}" modelObjectNameSpace="CalculationView">`,
      `        <upperLeftCorner x="${p.x}" y="${p.y}"/>`,
      '        <rectangleSize height="-1" width="-1"/>',
      '      </shape>',
    );
  }
  const block = ['  <layout>', '    <shapes>', ...shapeBlocks, '    </shapes>', '  </layout>'].join('\n');
  const out = replaceTopLevelLayout(xml, block);
  return { xml: out, nodeCount: def.nodes.length, layerCount: byLayer.size };
}

/**
 * 替换顶层 <layout>（logicalModel 之后的那一个；privateDataFoundation 里还有一个同名段）。
 * 没有顶层 layout 时插在根闭标签之前——生成器产出的最小视图就没有 layout。
 */
function replaceTopLevelLayout(xml: string, block: string): string {
  const lmEnd = xml.indexOf('</logicalModel>');
  if (lmEnd < 0) throw new HanaBusinessError('XML 中找不到 </logicalModel>，无法定位顶层 layout');
  const start = xml.indexOf('<layout', lmEnd);
  if (start >= 0) {
    const lineStart = xml.lastIndexOf('\n', start) + 1;
    const prefix = xml.slice(lineStart, start);
    // 从行首连同缩进一起替换：否则每跑一次就多叠一层缩进（幂等性靠这里）
    const from = prefix.trim() === '' ? lineStart : start;
    const openEnd = xml.indexOf('>', start);
    if (openEnd < 0) throw new HanaBusinessError('XML 中 <layout> 未闭合，拒绝自动布局');
    if (xml.slice(start, openEnd + 1).endsWith('/>')) {
      return xml.slice(0, from) + block + xml.slice(openEnd + 1);
    }
    const close = xml.indexOf('</layout>', openEnd + 1);
    if (close < 0) throw new HanaBusinessError('XML 中 <layout> 未闭合，拒绝自动布局');
    return xml.slice(0, from) + block + xml.slice(close + '</layout>'.length);
  }
  const rootClose = xml.lastIndexOf('</Calculation:scenario>');
  if (rootClose < 0) throw new HanaBusinessError('XML 中找不到 </Calculation:scenario>，无法插入 layout');
  return xml.slice(0, rootClose) + `${block}\n` + xml.slice(rootClose);
}

/** 标签段的定位结果（定位逻辑全仓一份，见 replaceSection） */
interface Section {
  /** 段首：开标签的 `<` 下标 */
  start: number;
  /** 段尾：闭标签之后（自闭合段为标签自身之后） */
  end: number;
  selfClosed: boolean;
  /** 标签独占一行时该行的行首缩进；行内标签前还有其他内容（紧凑 XML）时为 '' */
  indent: string;
  /** append 模式的插入点：闭标签独占一行时取行首（块与子元素对齐），否则取闭标签处 */
  appendAt: number;
}

/** 供图编辑（view-graph）整段替换三个结构段：dataSources / calculationViews / logicalModel。 */
export function replaceGraphSections(
  xml: string,
  sections: { dataSources: string; calculationViews: string; logicalModel: string },
): string {
  let out = replaceSection(xml, 'dataSources', { kind: 'replace', text: sections.dataSources });
  out = replaceSection(out, 'calculationViews', { kind: 'replace', text: sections.calculationViews });
  out = replaceSection(out, 'logicalModel', { kind: 'replace', text: sections.logicalModel });
  return out;
}

/**
 * 定位标签段：`<tag …>…</tag>` 或自闭合 `<tag/>`。
 * 锚点必须唯一（开/闭标签各只允许一处）：重复说明文档结构不是我们理解的样子，
 * 改错段比报错更糟。
 */
function locateSection(xml: string, tag: string): Section {
  const opens = [...xml.matchAll(new RegExp(`<${tag}(\\s[^>]*)?/?>`, 'g'))];
  if (opens.length === 0) {
    throw new HanaBusinessError(`XML 中找不到 <${tag}> 段，拒绝变换（该视图形态可能不受支持）`);
  }
  if (opens.length > 1) throw new HanaBusinessError(`XML 中 <${tag}> 段不唯一（${opens.length} 处），拒绝变换`);
  const open = opens[0];
  const start = open.index;
  const end = start + open[0].length;
  const lineStart = xml.lastIndexOf('\n', start) + 1;
  const prefix = xml.slice(lineStart, start);
  const indent = prefix.trim() === '' ? prefix : '';
  if (open[0].endsWith('/>')) return { start, end, selfClosed: true, indent, appendAt: start };
  const close = `</${tag}>`;
  const closeAt = xml.indexOf(close, end);
  if (closeAt < 0) throw new HanaBusinessError(`XML 中 <${tag}> 未闭合，拒绝变换`);
  if (xml.indexOf(close, closeAt + close.length) >= 0) {
    throw new HanaBusinessError(`XML 中 </${tag}> 锚点不唯一，拒绝变换`);
  }
  const closeLineStart = xml.lastIndexOf('\n', closeAt) + 1;
  const closePrefix = xml.slice(closeLineStart, closeAt);
  return {
    start,
    end: closeAt + close.length,
    selfClosed: false,
    indent,
    appendAt: closePrefix.trim() === '' ? closeLineStart : closeAt,
  };
}

/**
 * 标签段的唯一手术入口：找段 / 锚点唯一 / 自闭合 / 缩进只有这一份实现，避免规则散落漂移。
 * - replace：整段（含标签）换掉；
 * - inner：  只换段内容，开/闭标签与缩进沿用原文（内容为空 → 收敛为自闭合段）；
 * - append： 在闭标签前插入块。三种形态都要能落：逐行排版（块与锚点行缩进对齐）、
 *   单行紧凑 XML（无缩进可依，直接插在闭标签前；漏了这一类，「刚 create 出来的视图」就加不了
 *   join）、自闭合空段（如 SQL 模式视图的 `<dataSources/>`：展开成对标签后插入）。
 */
function replaceSection(
  xml: string,
  tag: string,
  rewrite: { kind: 'replace'; text: string } | { kind: 'inner'; content: string } | { kind: 'append'; block: string },
): string {
  const sec = locateSection(xml, tag);
  let text: string;
  if (rewrite.kind === 'replace') {
    text = rewrite.text;
  } else if (rewrite.kind === 'inner') {
    // 保持既有产出形态：开标签重建为裸 <tag>（不带属性），闭标签前补一个换行 + 行首缩进
    text = rewrite.content === '' ? `<${tag}/>` : `<${tag}>${rewrite.content}\n${sec.indent}</${tag}>`;
  } else if (sec.selfClosed) {
    text = `<${tag}>\n${rewrite.block}\n  </${tag}>`;
  } else {
    const whole = xml.slice(sec.start, sec.end);
    const at = sec.appendAt - sec.start;
    text = `${whole.slice(0, at)}${rewrite.block}\n${whole.slice(at)}`;
  }
  return `${xml.slice(0, sec.start)}${text}${xml.slice(sec.end)}`;
}

/** 取段原文的内部内容（生成器产出的 `<tag>…</tag>` → 内容；自闭合段 → ''） */
function sectionContent(section: string, tag: string): string {
  const m = new RegExp(`^\\s*<${tag}>([\\s\\S]*?)</${tag}>\\s*$`).exec(section);
  return m ? m[1] : '';
}

/* ── op=set_script：替换 SQL 模式视图的脚本与输出列（零 XML）────────────────
 * 与 addJoinToViewXml 同一策略：对原始 XML 做锚点字符串手术，除被替换的片段外逐字节保留。
 * 三处被替换：SqlScriptView 的 <definition>（SQL 正文）、该节点的 <viewAttributes>（列 + datatype）、
 * logicalModel 的 <attributes>/<baseMeasures>（输出字段与类型）。
 * 输出列清单是**整体替换**语义（理由与后果见规则 sql_mode）：输出段整体重建，不增量追加。 */

/** set_script 的输入（列清单类型直接复用 view-builder，避免同一形状两处声明） */
export interface SetScriptSpec {
  /** 新 SQL 查询（服务端自动包成 BEGIN…VAR_OUT…END 过程体；也可直接给完整过程体） */
  script: string;
  /** 输出列清单（datatype 必填——本环境实测 viewAttribute 缺 datatype 激活失败） */
  columns: ScriptedColumnSpec[];
}

export interface SetScriptEditResult {
  xml: string;
  /** SqlScriptView 节点 id */
  scriptNodeId: string;
  attributeCount: number;
  measureCount: number;
  /** 随度量集合重写的根节点 dataCategory（含度量必须 CUBE，否则激活 40117） */
  dataCategory: 'CUBE' | 'DEFAULT';
  /** 正文（含 BEGIN…VAR_OUT…END 过程体包装）字符数：替换前 → 后，便于确认确实换了内容 */
  scriptBytes: { before: number; after: number };
}

/**
 * 替换 SQL 模式视图的脚本与输出列。
 * @throws 非 SQL 模式（无 SqlScriptView 节点）或锚点缺失时抛错，不产出半成品
 */
export function setScriptInViewXml(xml: string, spec: SetScriptSpec): SetScriptEditResult {
  assertWritableXmlDeclaration(xml);
  // 与 create 同一包装规则：正文必须是 BEGIN…VAR_OUT = <查询>;…END 的过程体（见 wrapScriptedBody）
  const script = wrapScriptedBody(spec.script);

  const def = parseViewDefinition(xml, 'calculationview');
  const scriptNodes = def.nodes.filter((n) => n.type === 'SqlScriptView');
  if (scriptNodes.length === 0) {
    throw new HanaBusinessError(
      'set_script 仅适用于 SQL 模式视图（单 SqlScriptView 节点）。当前视图为图形化模型' +
        `（节点：${def.nodes.map((n) => `${n.id}(${n.type})`).join(', ') || '无'}）。` +
        '图形化视图改用 op=add_join，或走 xml 全量方式改造',
    );
  }
  if (scriptNodes.length > 1) {
    throw new HanaBusinessError(
      `视图含 ${scriptNodes.length} 个 SqlScriptView 节点（${scriptNodes.map((n) => n.id).join(', ')}）：` +
        'set_script 只支持单脚本节点的 SQL 模式视图（否则无法确定要替换哪一个），请走 xml 全量方式改造',
    );
  }
  const scriptNode = scriptNodes[0];

  // 列清单：与 create(mode=sql) 共用同一份校验/归一化（各写一份会让规则与转义各自漂移）
  const columns = normalizeScriptedColumns(spec.columns);
  const attributes = columns.filter((c) => !c.isMeasure);
  const measures = columns.filter((c) => c.isMeasure);

  // 1) SqlScriptView 节点块：<definition> 与 <viewAttributes> 都在**节点内**替换——
  // 全文档第一个 <definition> 可能属于别的节点，照它替换会写错元素且静默"成功"。
  const nodeOpen = /<calculationView[^>]*xsi:type="Calculation:SqlScriptView"[^>]*>/.exec(xml);
  if (!nodeOpen) throw new HanaBusinessError('XML 中找不到 SqlScriptView 节点开标签，拒绝变换');
  const nodeClose = xml.indexOf('</calculationView>', nodeOpen.index + nodeOpen[0].length);
  if (nodeClose < 0) throw new HanaBusinessError('SqlScriptView 节点未闭合，拒绝变换');
  let nodeBlock = xml.slice(nodeOpen.index, nodeClose);

  // 1a) <definition>：整段替换为新脚本（XML 实体转义，与仓库既有形态一致）
  nodeBlock = replaceSection(nodeBlock, 'definition', {
    kind: 'replace',
    text: `<definition>${escapeXmlAttr(script)}</definition>`,
  });

  // 1b) <viewAttributes>：列 + 显式 datatype/length（与 create 同一生成器）
  nodeBlock = replaceSection(nodeBlock, 'viewAttributes', {
    kind: 'replace',
    text: scriptedViewAttributesXml(columns),
  });

  let out = `${xml.slice(0, nodeOpen.index)}${nodeBlock}${xml.slice(nodeClose)}`;

  // 2) logicalModel：按新列清单整体重建 attributes / baseMeasures（同一生成器）
  const sections = scriptedOutputSectionsXml(columns, scriptNode.id);
  const lmSpan = logicalModelSpan(out);
  let lm = lmSpan.content;
  lm = replaceSection(lm, 'attributes', {
    kind: 'inner',
    content: sectionContent(sections.attributes, 'attributes'),
  });
  lm = replaceSection(lm, 'baseMeasures', {
    kind: 'inner',
    content: sectionContent(sections.measures, 'baseMeasures'),
  });
  // 三个计算小节一并清空（输出列清单为整体替换，理由与后果见规则 sql_mode）；
  // 段不存在时跳过（不因方言缺段而拒绝）。
  for (const tag of ['calculatedAttributes', 'calculatedMeasures', 'restrictedMeasures']) {
    if (containerRange(lm, tag)) lm = replaceSection(lm, tag, { kind: 'inner', content: '' });
  }
  out = out.slice(0, lmSpan.contentStart) + lm + out.slice(lmSpan.contentEnd);

  // 3) 根节点 dataCategory 随度量集合重写：本环境实测「含度量必须 CUBE」，
  //    否则 set_script 会产出 create 路径刻意规避的「DEFAULT + 有度量」→ 激活被 40117 拒绝
  const dataCategory = scenarioDataCategory(measures.length);
  out = out.replace(
    /(<Calculation:scenario[^>]*\sdataCategory=")[^"]*(")/,
    (_m, a: string, b: string) => `${a}${dataCategory}${b}`,
  );

  return {
    xml: out,
    scriptNodeId: scriptNode.id,
    attributeCount: attributes.length,
    measureCount: measures.length,
    dataCategory,
    scriptBytes: { before: scriptNode.script?.length ?? 0, after: script.length },
  };
}

/* ── op=set_description：改视图描述/显示名（零 XML）────────────────────────────
 * 真实语料（实机导出）里「视图描述 / 显示名」只有**一个** XML 锚点：根元素下的
 * `<descriptions defaultDescription="…"/>`——Studio 语义的 Label 与目录描述是同一处
 * （语言相关文本走仓库 .properties，不写在 XML 内）。故两个入参名指向同一锚点：
 * 只给一个 → 改它；两个都给 → 必须一致（一个锚点写不进两个值）；都不给 → 显式拒绝
 * （静默返回原文会被读成"改成功了"）。策略同其它 op：锚点字符串手术，其余逐字节保留。 */

export interface SetDescriptionSpec {
  /** 视图描述（与 displayName 同锚点，见本节头注） */
  description?: string;
  /** 显示名 / Studio 语义的 Label（与 description 同锚点，见本节头注） */
  displayName?: string;
}

export interface SetDescriptionEditResult {
  xml: string;
  /** 实际写入的字段名（['description','displayName'] 的子集，固定序；目标值本就相同 ⇒ []，一个字节未动） */
  changed: string[];
}

/** 根级 descriptions 段的定位结果（局部助手，只服务 setDescriptionInViewXml） */
interface RootDescriptionsAnchor {
  /** 开标签在文档中的下标 */
  start: number;
  /** 开标签原文 */
  open: string;
  /** 现有 defaultDescription 的**原文**（转义形态未解码；元素未带该属性时 undefined） */
  value?: string;
}

/**
 * 定位根元素的 `<descriptions …>` 段——**刻意不用 locateSection**：`<descriptions>` 在节点/输出字段/
 * 变量里大量重复，这里要的是**根元素的第一处**（真实语料中恒在 `<origin/>` 之后）。第一处之前出现
 * 别的子段（或找不到该段）⇒ 结构与已知方言不符：拒绝，而不是拿节点级描述当视图描述改。
 */
function locateRootDescriptions(xml: string): RootDescriptionsAnchor {
  // 跳过 <?xml …?> 声明；根元素开标签之后才是候选区
  const decl = /^\s*<\?xml[^>]*\?>/.exec(xml);
  const afterDecl = decl ? decl[0].length : 0;
  const rootOpen = /<[^>]+>/.exec(xml.slice(afterDecl));
  if (!rootOpen) throw new HanaBusinessError('XML 无根元素开标签，拒绝变换');
  const rootEnd = afterDecl + rootOpen.index + rootOpen[0].length;
  const m = /<descriptions(\s[^>]*?)?\/?>/.exec(xml.slice(rootEnd));
  if (!m) throw new HanaBusinessError('XML 中找不到根级 <descriptions> 段（视图描述锚点），拒绝变换');
  const between = xml.slice(rootEnd, rootEnd + m.index);
  if (!/^\s*(?:<origin\s*\/>|<origin\s*>\s*<\/origin\s*>)?\s*$/.test(between)) {
    throw new HanaBusinessError(
      '根元素下 <descriptions> 之前出现了 <origin/> 之外的子段：文档结构与已知方言不符，拒绝变换' +
        '（无法确认该处就是视图描述——改错锚点比报错更糟）',
    );
  }
  const attr = /\sdefaultDescription="([^"]*)"/.exec(m[0]);
  return { start: rootEnd + m.index, open: m[0], value: attr ? attr[1] : undefined };
}

/**
 * 改视图描述与/或显示名（纯函数；只动根级 descriptions 的一个属性，其余逐字节保留）。
 * @throws 两字段都没给 / 两个给的值不一致 / 找不到根级锚点时抛中文业务错误，不产出半成品
 */
export function setDescriptionInViewXml(xml: string, spec: SetDescriptionSpec): SetDescriptionEditResult {
  assertWritableXmlDeclaration(xml);
  const given: string[] = [];
  if (spec.description !== undefined) given.push('description');
  if (spec.displayName !== undefined) given.push('displayName');
  if (given.length === 0) {
    throw new HanaBusinessError(
      'set_description 需要至少给出 description 或 displayName 之一（两者都没给 = 无操作，已拒绝）',
    );
  }
  if (spec.description !== undefined && spec.displayName !== undefined && spec.description !== spec.displayName) {
    throw new HanaBusinessError(
      `description 与 displayName 在本环境指向同一个 XML 锚点（根 <descriptions defaultDescription>）：` +
        `两个值不一致（"${spec.description}" vs "${spec.displayName}"）无法同时写入，请只给一个或让两者一致`,
    );
  }
  // 目标值先转义再与锚点现有值比：两边同为**原文**（转义形态）口径一致——含实体的旧值不会因转义差异被误判成"变了"
  const target = escapeXmlAttr(spec.description ?? spec.displayName!);
  const anchor = locateRootDescriptions(xml);
  // 值本就相同 ⇒ 不改一个字节（幂等，也不给调用方制造"改过了"的假象）
  if (anchor.value === target) return { xml, changed: [] };
  // 替换串用**函数形式**：target 是用户文本，`$&`/`$'`/`` $` `` 会被 String.replace 展开成匹配文本
  // （写出嵌套引号的非法 XML 而回执照报成功）
  const open =
    anchor.value !== undefined
      ? anchor.open.replace(/\sdefaultDescription="[^"]*"/, () => ` defaultDescription="${target}"`)
      : // 元素存在但没带 defaultDescription（如 <descriptions/>）：最小插入 = 只补这一个属性
        anchor.open.replace(/^<descriptions/, () => `<descriptions defaultDescription="${target}"`);
  return { xml: xml.slice(0, anchor.start) + open + xml.slice(anchor.start + anchor.open.length), changed: given };
}

/* ── op=rename_field / drop_field / add_calculated_column / set_attribute_filter / set_variable ──
 * 与 add_join / set_script / set_description 同一策略：锚点字符串手术（除被改动的片段外逐字节保留）、
 * 锚点缺失或结构与已知方言不符即拒绝，失败不产出半成品。
 * 结构面判据与参数面在 services/view-ops.rules.ts（声明↔schema↔实现三方由单测钉住）。
 * 方言依据：真实导出形态 + model/view-xml.ts 的解析契约（两侧同源，不各写一份）。 */

/** 输出字段的种类（= logicalModel 里五个小节；与 view-xml.parseOutputList 的 section/kind 对应） */
export type OutputFieldKind =
  'attribute' | 'calculatedAttribute' | 'measure' | 'calculatedMeasure' | 'restrictedMeasure';

/**
 * logicalModel 的五个输出小节。`tags` = 该小节可能出现的条目元素名，与 view-xml.parseOutputList 同口径：
 * section 单数 + kind 名两种都收（如 baseMeasures 既可能是 `<baseMeasure>` 也可能是 `<measure>`）。
 * 少收一种名字 = 该方言下条目对编辑定位不可见：字段明明在，rename_field/drop_field 却报「不存在」。
 */
const OUTPUT_SECTIONS: ReadonlyArray<{ section: string; kind: OutputFieldKind; tags: readonly string[] }> = [
  { section: 'attributes', kind: 'attribute', tags: ['attribute'] },
  { section: 'calculatedAttributes', kind: 'calculatedAttribute', tags: ['calculatedAttribute', 'attribute'] },
  { section: 'baseMeasures', kind: 'measure', tags: ['baseMeasure', 'measure'] },
  { section: 'calculatedMeasures', kind: 'calculatedMeasure', tags: ['calculatedMeasure', 'measure'] },
  { section: 'restrictedMeasures', kind: 'restrictedMeasure', tags: ['restrictedMeasure', 'measure'] },
];

/**
 * 公式/过滤器可能**按名引用输出字段**的小节——改名/删除前的引用守卫只扫这三处。
 * 为什么不扫全文档：节点列与输出名是**两层名字**（keyMapping 的 columnName 是节点列，attribute 的 id 是输出名），
 * BW 语料里两层常常同名（passThrough）——全文档扫会把"改输出别名"这一正常操作全部误拒。
 */
const REFERENCE_SECTIONS = ['calculatedAttributes', 'calculatedMeasures', 'restrictedMeasures'] as const;

/** 正则元字符转义（id 来自调用方，不能直接拼进 RegExp） */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * XML 里 logicalModel 的声明 id（找不到——缺声明或缺 id——返回 undefined，由调用方按各自口径拒绝）。
 * 宽容匹配开标签上的其他属性（`<logicalModel xsi:type="…" id="X">` 同样识别）：id 提取全仓只此一处，
 * 严格形态一旦漏配，就会「id 不重接线而 columnObjectName 已全部重挂」地半生效，静默产出坏定义。
 */
function logicalModelDeclaredId(xml: string): string | undefined {
  return /<logicalModel[^>]*\bid="([^"]+)"/.exec(xml)?.[1];
}

/** logicalModel 段的内容边界（多个助手共用；找不到/未闭合即抛错） */
function logicalModelSpan(xml: string): { contentStart: number; contentEnd: number; content: string } {
  const open = /<logicalModel[^>]*>/.exec(xml);
  if (!open) throw new HanaBusinessError('XML 中找不到 <logicalModel> 段，拒绝变换');
  const closeAt = xml.indexOf('</logicalModel>', open.index + open[0].length);
  if (closeAt < 0) throw new HanaBusinessError('XML 中 <logicalModel> 未闭合，拒绝变换');
  const contentStart = open.index + open[0].length;
  return { contentStart, contentEnd: closeAt, content: xml.slice(contentStart, closeAt) };
}

/** 容器段的**内容**边界；自闭合（`<tag/>`）返回空内容。找不到返回 undefined */
function containerRange(text: string, tag: string): { contentStart: number; contentEnd: number } | undefined {
  // `/?` 与 locateSection 同款：漏了它 `<calculatedViewAttributes/>` 这类自闭合段会整个匹配不到
  const m = new RegExp(`<${tag}(\\s[^>]*)?/?>`).exec(text);
  if (!m) return undefined;
  if (m[0].endsWith('/>')) return { contentStart: m.index + m[0].length, contentEnd: m.index + m[0].length };
  const close = text.indexOf(`</${tag}>`, m.index + m[0].length);
  if (close < 0) throw new HanaBusinessError(`XML 中 <${tag}> 未闭合，拒绝变换`);
  return { contentStart: m.index + m[0].length, contentEnd: close };
}

/**
 * 在文本里定位「开标签上带 id="X"」的元素块（含边界）。
 * 找不到返回 undefined；命中多处即抛错（锚点不唯一 = 结构不是我们理解的样子，改错比报错更糟）。
 */
function findElementBlock(
  text: string,
  tags: readonly string[],
  id: string,
  what: string,
): { start: number; end: number; tag: string } | undefined {
  const idRe = new RegExp(`\\bid="${escapeRegExp(id)}"`);
  const hits: Array<{ start: number; end: number; tag: string }> = [];
  for (const tag of tags) {
    for (const m of text.matchAll(new RegExp(`<${tag}\\b[^>]*>`, 'g'))) {
      if (!idRe.test(m[0])) continue;
      const start = m.index!;
      if (m[0].endsWith('/>')) {
        hits.push({ start, end: start + m[0].length, tag });
        continue;
      }
      const close = text.indexOf(`</${tag}>`, start + m[0].length);
      if (close < 0) throw new HanaBusinessError(`元素 <${tag} id="${id}"> 未闭合，拒绝变换`);
      hits.push({ start, end: close + tag.length + 3, tag }); // +3 = "</>"
    }
  }
  if (hits.length === 0) return undefined;
  if (hits.length > 1) throw new HanaBusinessError(`${what} "${id}" 锚点不唯一（命中 ${hits.length} 处），拒绝变换`);
  return hits[0];
}

/** logicalModel 里的输出字段 id 清单（解析口径与 diff/判定同源：parseViewDefinition） */
function outputFieldIds(xml: string): string[] {
  const o = parseViewDefinition(xml, 'calculationview').outputs;
  return [...o.attributes, ...o.calculatedAttributes, ...o.measures, ...o.calculatedMeasures, ...o.restrictedMeasures]
    .map((f) => f.id)
    .filter(Boolean);
}

/** 在 logicalModel 里按 id 找输出字段（顺带给出它在文档中的绝对边界、所在小节与元素名） */
function locateOutputField(
  xml: string,
  id: string,
): { kind: OutputFieldKind; start: number; end: number; tag: string } | undefined {
  const lm = logicalModelSpan(xml);
  for (const sec of OUTPUT_SECTIONS) {
    const r = containerRange(lm.content, sec.section);
    if (!r) continue;
    const inner = lm.content.slice(r.contentStart, r.contentEnd);
    const blk = findElementBlock(inner, sec.tags, id, '输出字段');
    if (blk) {
      return {
        kind: sec.kind,
        tag: blk.tag,
        start: lm.contentStart + r.contentStart + blk.start,
        end: lm.contentStart + r.contentStart + blk.end,
      };
    }
  }
  return undefined;
}

/** 指向某输出字段但字段不存在的**统一错误**（列出全部现有字段，便于模型当场纠正） */
function outputFieldMissing(xml: string, id: string, verb: string): HanaBusinessError {
  const ids = outputFieldIds(xml);
  return new HanaBusinessError(
    `输出字段 "${id}" 不存在于 logicalModel，无法${verb}。现有输出字段：${ids.join(', ') || '（无）'}`,
  );
}

/**
 * 引用守卫的扫描文本：从 masked 小节内容里剥掉**不构成按名引用**的两个元素——
 * `<descriptions …>`（描述文案，中文建模常写字段名，如 "AMOUNT 的合计"，会被误判成公式引用）
 * 与 `<keyMapping|measureMapping …>`（columnName 是**节点列**名，输出别名改名不影响它，
 * 见 REFERENCE_SECTIONS 头注的"两层名字"）。剩下的 formula/filter 等才是真正的按名引用。
 */
function referenceScanText(sectionContent: string): string {
  return sectionContent
    .replace(/<descriptions\b[^>]*\/>/g, '')
    .replace(/<descriptions\b[^>]*>[\s\S]*?<\/descriptions>/g, '')
    .replace(/<(?:key|measure)Mapping\b[^>]*\/>/g, '')
    .replace(/<(?:key|measure)Mapping\b[^>]*>[\s\S]*?<\/(?:key|measure)Mapping>/g, '');
}

/**
 * 引用守卫：被改动的字段不得被 logicalModel 的计算小节**按名引用**（公式/过滤器/限制度量）——
 * 直接改名/删除会让引用静默失效（激活才发现，或更糟：激活成功但口径变了）。服务端不代改公式（fail-closed）。
 */
function assertNotReferencedByCalculated(xml: string, id: string, own: { start: number; end: number }): void {
  const lm = logicalModelSpan(xml);
  const localStart = own.start - lm.contentStart;
  const localEnd = own.end - lm.contentStart;
  // 屏蔽被改字段自身的块（它自己当然含 id）；等长空格替换，保持下标
  const masked = lm.content.slice(0, localStart) + ' '.repeat(localEnd - localStart) + lm.content.slice(localEnd);
  const token = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(id)}(?![A-Za-z0-9_])`);
  for (const section of REFERENCE_SECTIONS) {
    const r = containerRange(masked, section);
    if (!r) continue;
    if (token.test(referenceScanText(masked.slice(r.contentStart, r.contentEnd)))) {
      throw new HanaBusinessError(
        `输出字段 "${id}" 被 logicalModel 的 <${section}> 按名引用（公式/过滤器）：直接改它会让引用失效。` +
          `请先处理引用（或走 xml 全量通道），服务端不代改公式`,
      );
    }
  }
}

/** set_tag_attr：给自闭合标签补/换一个属性（在 `/>` 前插入；已有则替换）。值一律转义；
 *  替换串用**函数形式**（value 是用户文本，`$&` 等会被 String.replace 当替换模式展开） */
function setTagAttribute(tagText: string, name: string, value: string): string {
  const re = new RegExp(`\\s${name}="[^"]*"`);
  const escaped = escapeXmlAttr(value);
  if (re.test(tagText)) return tagText.replace(re, () => ` ${name}="${escaped}"`);
  return tagText.replace(/\/>$/, () => ` ${name}="${escaped}"/>`);
}

/** op=rename_field：改输出字段名（输出**别名**——keyMapping 的节点列不动，这是 HANA 里"改输出名"的语义） */
export interface RenameFieldSpec {
  /** 当前输出字段 id */
  field: string;
  /** 新输出名（字母/数字/下划线，1~127 字符；不得与既有输出字段重名） */
  newName: string;
}

export interface RenameFieldResult {
  xml: string;
  field: string;
  newName: string;
  kind: OutputFieldKind;
}

export function renameFieldInViewXml(xml: string, spec: RenameFieldSpec): RenameFieldResult {
  assertWritableXmlDeclaration(xml);
  const target = locateOutputField(xml, spec.field);
  if (!target) throw outputFieldMissing(xml, spec.field, '改名');
  if (!/^[A-Za-z0-9_]{1,127}$/.test(spec.newName)) {
    throw new HanaBusinessError(`newName "${spec.newName}" 不合法：只允许字母/数字/下划线，1~127 字符`);
  }
  const ids = outputFieldIds(xml);
  if (ids.includes(spec.newName)) {
    throw new HanaBusinessError(`newName "${spec.newName}" 与既有输出字段重名（现有：${ids.join(', ')}），拒绝变换`);
  }
  assertNotReferencedByCalculated(xml, spec.field, target);
  const block = xml.slice(target.start, target.end);
  // 只改开标签上的 id（值已过白名单，替换串不含 $ 特殊符）
  const replaced = block.replace(new RegExp(`\\bid="${escapeRegExp(spec.field)}"`), `id="${spec.newName}"`);
  return {
    xml: xml.slice(0, target.start) + replaced + xml.slice(target.end),
    field: spec.field,
    newName: spec.newName,
    kind: target.kind,
  };
}

/** op=drop_field：删一个输出字段（连同它的 keyMapping/measureMapping 声明；节点列不动） */
export interface DropFieldResult {
  xml: string;
  field: string;
  kind: OutputFieldKind;
  remaining: { attributes: number; measures: number };
  /** 删除输出字段时随同清理的节点计算列（仅当它不再被任何输出映射/其他计算列/下游输入引用） */
  removedCalculatedColumn?: { node: string; column: string };
}

/** 计算文本是否按标识符引用了某个列名（含引号包裹与带节点前缀的写法都命中；宁可保守多保留） */
function referencesColumn(text: string, column: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(column)}(?![A-Za-z0-9_])`).test(text);
}

/**
 * 删掉「仅被刚删输出字段引用」的节点计算列（<calculatedViewAttribute>）。
 * 返回清理后的 XML；找不到/仍被引用/不是节点计算列时返回 undefined（保持原样）。
 *
 * 引用面（任一命中即保留，fail-closed——多留一个无引用计算列无害，删掉被引用的计算列会破坏定义）：
 *   - 其余输出字段的 keyMapping/measureMapping（同一 node+column）；
 *   - 其他节点指向该节点的输入映射（mapping source）；
 *   - 同节点其他计算列的公式、节点过滤器（按标识符 token 匹配）。
 */
function removeUnreferencedNodeCalculatedColumn(xml: string, nodeId: string, columnId: string): string | undefined {
  const def = parseViewDefinition(xml, 'calculationview');
  const node = def.nodes.find((n) => n.id === nodeId);
  if (!node || !node.calculatedAttributes.some((c) => c.id === columnId)) return undefined;
  const allOutputs = [
    ...def.outputs.attributes,
    ...def.outputs.calculatedAttributes,
    ...def.outputs.measures,
    ...def.outputs.calculatedMeasures,
    ...def.outputs.restrictedMeasures,
  ];
  if (allOutputs.some((f) => f.sourceObject === nodeId && f.sourceColumn === columnId)) return undefined;
  for (const n of def.nodes) {
    for (const inp of n.inputs) {
      if (inp.node.replace(/^#/, '') !== nodeId) continue;
      if (inp.mappings.some((m) => m.source === columnId)) return undefined;
    }
  }
  if (
    node.calculatedAttributes.some(
      (c) => c.id !== columnId && c.formula !== undefined && referencesColumn(c.formula, columnId),
    )
  ) {
    return undefined;
  }
  if (node.filter !== undefined && referencesColumn(node.filter, columnId)) return undefined;

  const nodeBlk = findElementBlock(xml, ['calculationView'], nodeId, '节点');
  if (!nodeBlk) return undefined;
  const nodeText = xml.slice(nodeBlk.start, nodeBlk.end);
  const calcBlk = findElementBlock(nodeText, ['calculatedViewAttribute'], columnId, '节点计算列');
  if (!calcBlk) return undefined;
  // 连同所在行删（行首缩进 + 行尾换行），与删输出字段同款
  const lineStart = nodeText.lastIndexOf('\n', calcBlk.start) + 1;
  const before = nodeText.slice(lineStart, calcBlk.start);
  const lineEnd = nodeText.indexOf('\n', calcBlk.end);
  const after = lineEnd >= 0 ? nodeText.slice(calcBlk.end, lineEnd) : '';
  const start = before.trim() === '' ? lineStart : calcBlk.start;
  const end = lineEnd >= 0 && after.trim() === '' ? lineEnd + 1 : calcBlk.end;
  let nextNodeText = nodeText.slice(0, start) + nodeText.slice(end);
  // 容器已空 ⇒ 收敛回自闭合段（与 add_calculated_column 展开前的形态一致）
  const cva = containerRange(nextNodeText, 'calculatedViewAttributes');
  if (cva && nextNodeText.slice(cva.contentStart, cva.contentEnd).trim() === '') {
    const open = /<calculatedViewAttributes(\s[^>]*)?\/?>/.exec(nextNodeText);
    if (open && !open[0].endsWith('/>')) {
      nextNodeText = replaceSection(nextNodeText, 'calculatedViewAttributes', { kind: 'inner', content: '' });
    }
  }
  return xml.slice(0, nodeBlk.start) + nextNodeText + xml.slice(nodeBlk.end);
}

export function dropFieldFromViewXml(xml: string, field: string): DropFieldResult {
  assertWritableXmlDeclaration(xml);
  const target = locateOutputField(xml, field);
  if (!target) throw outputFieldMissing(xml, field, '删除');
  assertNotReferencedByCalculated(xml, field, target);
  // 先记下该输出字段映射到的节点列（删后用于清理仅被它引用的节点计算列）
  const beforeDef = parseViewDefinition(xml, 'calculationview');
  const beforeOutputs = beforeDef.outputs;
  const allBefore = [
    ...beforeOutputs.attributes,
    ...beforeOutputs.calculatedAttributes,
    ...beforeOutputs.measures,
    ...beforeOutputs.calculatedMeasures,
    ...beforeOutputs.restrictedMeasures,
  ];
  const mapped = allBefore.find((f) => f.id === field);
  // 连同所在行删（行首缩进 + 行尾换行），避免留下空行噪音
  const lineStart = xml.lastIndexOf('\n', target.start) + 1;
  const before = xml.slice(lineStart, target.start);
  const lineEnd = xml.indexOf('\n', target.end);
  const after = lineEnd >= 0 ? xml.slice(target.end, lineEnd) : '';
  const start = before.trim() === '' ? lineStart : target.start;
  const end = lineEnd >= 0 && after.trim() === '' ? lineEnd + 1 : target.end;
  let out = xml.slice(0, start) + xml.slice(end);
  const o = parseViewDefinition(out, 'calculationview').outputs;
  const remaining = {
    attributes: o.attributes.length + o.calculatedAttributes.length,
    measures: o.measures.length + o.calculatedMeasures.length + o.restrictedMeasures.length,
  };
  const beforeMeasures =
    beforeOutputs.measures.length + beforeOutputs.calculatedMeasures.length + beforeOutputs.restrictedMeasures.length;
  // 只拦「本次删除**造成**零度量」：视图原本就 0 度量（本来只能存 inactive）时删除不产生新问题，
  // 硬拦反而把「清理一个坏视图」的正常操作挡在门外——那种视图的写入会在激活时以 40117 如实回执。
  if (beforeMeasures > 0 && remaining.measures === 0) {
    throw new HanaBusinessError(
      `删除 "${field}" 后视图将没有任何度量：本 SPS 激活要求 ≥1 度量（否则 40117 No measures defined），已拒绝。` +
        `请先加新度量，或改用 xml 全量通道（激活失败会明确回执）`,
    );
  }
  let removedCalculatedColumn: { node: string; column: string } | undefined;
  if (mapped?.sourceObject && mapped.sourceColumn) {
    const cleaned = removeUnreferencedNodeCalculatedColumn(out, mapped.sourceObject, mapped.sourceColumn);
    if (cleaned !== undefined) {
      out = cleaned;
      removedCalculatedColumn = { node: mapped.sourceObject, column: mapped.sourceColumn };
    }
  }
  return {
    xml: out,
    field,
    kind: target.kind,
    remaining,
    ...(removedCalculatedColumn ? { removedCalculatedColumn } : {}),
  };
}

export type { CalculatedExpressionLanguage } from './calc-function-lookup.js';

/** op=add_calculated_column：在节点上新增计算列（calculatedViewAttribute + 公式），映射为输出属性或度量 */
export interface AddCalculatedColumnSpec {
  /** 新列名（字母/数字/下划线，1~127 字符；不得与节点列重名；作为输出字段 id 时也不得与既有输出字段重名） */
  name: string;
  /** 计算表达式（引用同节点列写 "列名"；服务端按公式自动判定表达式语言并写入 expressionLanguage：COLUMN_ENGINE 写 isNull/IF，SQL 写 CASE WHEN/IFNULL） */
  formula: string;
  /** 结果类型（HANA 类型名，如 VARCHAR / NVARCHAR / INTEGER / DECIMAL；也支持 DECIMAL(17,3) 写法并拆成 datatype/length/scale） */
  datatype: string;
  /** 类型长度（如 VARCHAR 的 10；datatype 已带 (n) 时省略） */
  length?: string;
  /** 小数标度（如 DECIMAL 的 3；datatype 已带 (p,s) 时省略） */
  scale?: string;
  /** 输出字段的描述/Label（选填；套用既有输出字段时给出则更新其描述） */
  description?: string;
  /** 挂载节点（缺省 = logicalModel 指向的输出节点） */
  node?: string;
  /** 输出分类：attribute（缺省）=映射为输出属性；measure=映射为输出度量（baseMeasure 映射） */
  kind?: 'attribute' | 'measure';
  /** 度量聚合方式（kind=measure 时生效；缺省 sum；套用既有度量时须与其现有一致或省略） */
  aggregationType?: string;
  /** 已有输出字段 id：给出时表示「套一层」——不改输出字段 id/顺序，把它的来源重绑到新计算列（节点列名用 name 另取）；缺省 = 新增输出字段 */
  field?: string;
}

export interface AddCalculatedColumnResult {
  xml: string;
  node: string;
  name: string;
  order: number;
  kind: 'attribute' | 'measure';
  /** 输出字段 id（新增时 = name；套用既有输出字段时 = field） */
  field: string;
  /** 写入的表达式语言 */
  expressionLanguage: CalculatedExpressionLanguage;
  /** true=重绑了既有输出字段（套一层）；false=新增输出字段 */
  rewired: boolean;
}

/**
 * 内部判定并校验公式的表达式语言（调用方不需要传；每个计算字段独立写入 expressionLanguage）：
 * - 判定逻辑与函数目录查询工具共用 analyzeFormula（src/model/calc-function-lookup.ts）：
 *   SQL 特征（IS NULL / CASE WHEN / || / CURRENT_DATE 等 + SQL 专有函数）→ SQL；
 *   COLUMN_ENGINE 专有函数（IF(...) / case(...) / LEFTSTR / ADDDAYS 等）→ COLUMN_ENGINE；
 *   两种特征混用 → 拒绝（每个计算字段只能是一种表达式语言）；
 *   无专有特征时：出现未收录函数调用（非 ST_*）倾向 SQL，否则默认 COLUMN_ENGINE；
 * - 同时核对双引号列引用必须存在于挂载节点的列中（HANA 激活时才发现，且错误长）。
 */
function validateCalculatedFormula(
  formula: string,
  nodeId: string,
  node: ViewNode,
  opts: {
    /** 内部纠错重试用：强制指定表达式语言并跳过方言判定（仅由写路径在激活报错后传入，不是工具入参） */
    forced?: CalculatedExpressionLanguage;
    /** 修改既有计算列时排除自身 id（公式不能引用自己） */
    excludeColumn?: string;
  } = {},
): CalculatedExpressionLanguage {
  const analysis = analyzeFormula(formula);
  if (opts.forced === undefined && analysis.mixed) {
    throw new HanaBusinessError(MIXED_FORMULA_LANGUAGE_MESSAGE);
  }
  const expressionLanguage = opts.forced ?? analysis.language;
  const available = new Set(
    [...node.attributes, ...node.calculatedAttributes.map((c) => c.id)].filter((c) => c !== opts.excludeColumn),
  );
  const missing = [...new Set(analysis.refs)].filter((r) => !available.has(r));
  if (missing.length > 0) {
    const selfRef = opts.excludeColumn !== undefined && missing.includes(opts.excludeColumn);
    throw new HanaBusinessError(
      `formula 引用的列不存在于节点 "${nodeId}"：${missing.map((m) => `"${m}"`).join(', ')}` +
        (selfRef ? `（计算列不能引用自身 "${opts.excludeColumn}"）` : '') +
        `。该节点可用列：${[...available].join(', ') || '（无）'}（计算列只能引用同一节点的列，用双引号包裹列名）`,
    );
  }
  return expressionLanguage;
}

/** 把 datatype（支持 DECIMAL(17,3) 写法）归一成 HANA 方言三件套 datatype/length/scale */
function normalizeCalculatedDatatype(spec: Pick<AddCalculatedColumnSpec, 'datatype' | 'length' | 'scale'>): {
  datatype: string;
  length?: string;
  scale?: string;
} {
  const raw = spec.datatype.trim().toUpperCase();
  const m = /^([A-Z][A-Z0-9]*)(?:\((\d+)(?:,(\d+))?\))?$/.exec(raw);
  if (!m) {
    throw new HanaBusinessError(
      `datatype "${spec.datatype}" 不合法：应为 HANA 类型名（如 VARCHAR、NVARCHAR、INTEGER、DECIMAL 或 DECIMAL(17,3)）`,
    );
  }
  const pLen = m[2];
  const pScale = m[3];
  const len = (spec.length ?? '').trim();
  const scale = (spec.scale ?? '').trim();
  if (pLen !== undefined && len !== '' && len !== pLen) {
    throw new HanaBusinessError(`datatype 已带长度 (${pLen})，与 length="${len}" 冲突：只给一种`);
  }
  if (pScale !== undefined && scale !== '' && scale !== pScale) {
    throw new HanaBusinessError(`datatype 已带标度 (${pScale})，与 scale="${scale}" 冲突：只给一种`);
  }
  const finalLength = pLen ?? (len !== '' ? len : undefined);
  const finalScale = pScale ?? (scale !== '' ? scale : undefined);
  for (const [label, v] of [
    ['length', finalLength],
    ['scale', finalScale],
  ] as const) {
    if (v !== undefined && !/^\d{1,5}$/.test(v)) {
      throw new HanaBusinessError(`${label} "${v}" 不合法：应为 1~5 位数字`);
    }
  }
  return { datatype: m[1], length: finalLength, scale: finalScale };
}

/** 给输出字段块写描述：有 <descriptions> 就改 defaultDescription，没有就在首行后补一段 */
function setBlockDefaultDescription(block: string, description: string): string {
  const escaped = escapeXmlAttr(description);
  const existing = /<descriptions\b([^>]*?)(\/?)>/.exec(block);
  if (existing) {
    let attrs = existing[1].replace(/\s+$/, '');
    attrs = /\bdefaultDescription="[^"]*"/.test(attrs)
      ? attrs.replace(/\sdefaultDescription="[^"]*"/, () => ` defaultDescription="${escaped}"`)
      : `${attrs} defaultDescription="${escaped}"`;
    return (
      block.slice(0, existing.index) +
      `<descriptions${attrs}${existing[2]}>` +
      block.slice(existing.index + existing[0].length)
    );
  }
  const nl = block.indexOf('\n');
  if (nl < 0) return block;
  const mapLine = /\n([ \t]*)<(?:key|measure)Mapping\b/.exec(block);
  const indent = mapLine ? mapLine[1] : '        ';
  return block.slice(0, nl + 1) + `${indent}<descriptions defaultDescription="${escaped}"/>\n` + block.slice(nl + 1);
}

/** 把既有基字段的 keyMapping/measureMapping 重绑到新节点列（套一层）；缺映射声明即拒绝 */
function rewireOutputFieldMapping(
  block: string,
  kind: 'attribute' | 'measure',
  nodeId: string,
  columnName: string,
): string {
  const tag = kind === 'measure' ? 'measureMapping' : 'keyMapping';
  const re = new RegExp(`<${tag}\\b[^>]*/>`, 'g');
  const hits = block.match(re) ?? [];
  if (hits.length !== 1) {
    throw new HanaBusinessError(
      `既有输出字段缺少唯一的 <${tag}/> 映射声明（命中 ${hits.length} 处），无法重绑到计算列`,
    );
  }
  const fresh = `<${tag} columnObjectName="${escapeXmlAttr(nodeId)}" columnName="${escapeXmlAttr(columnName)}"/>`;
  return block.replace(re, () => fresh);
}

export function addCalculatedColumnToViewXml(
  xml: string,
  spec: AddCalculatedColumnSpec,
  opts: { expressionLanguage?: CalculatedExpressionLanguage } = {},
): AddCalculatedColumnResult {
  assertWritableXmlDeclaration(xml);
  if (/calculationScenarioType="SCRIPT_BASED"/.test(xml)) {
    throw new HanaBusinessError(
      '该视图为 SQL 模式（SCRIPT_BASED）：输出列由脚本决定，不支持 add_calculated_column。' +
        '请把计算写进脚本并用 op=set_script 替换，或走 xml 全量通道',
    );
  }
  if (!/^[A-Za-z0-9_]{1,127}$/.test(spec.name)) {
    throw new HanaBusinessError(`name "${spec.name}" 不合法：只允许字母/数字/下划线，1~127 字符`);
  }
  const kind = spec.kind ?? 'attribute';
  if (kind !== 'attribute' && kind !== 'measure') {
    throw new HanaBusinessError(`kind "${String(spec.kind)}" 不合法：只能是 attribute 或 measure`);
  }
  const nt = normalizeCalculatedDatatype(spec);
  const formula = spec.formula.trim();
  if (formula === '') throw new HanaBusinessError('formula 不能为空');
  if (formula.length > 4000) throw new HanaBusinessError(`formula 过长（${formula.length} > 4000 字符）`);
  if (kind === 'attribute' && spec.aggregationType !== undefined) {
    throw new HanaBusinessError('aggregationType 仅用于 kind=measure（属性列没有聚合方式）');
  }
  if (spec.aggregationType !== undefined && spec.aggregationType.trim() === '') {
    throw new HanaBusinessError('aggregationType 不能为空');
  }

  const def = parseViewDefinition(xml, 'calculationview');
  const lmNode = logicalModelDeclaredId(xml);
  const nodeId = spec.node ?? lmNode;
  if (!nodeId) throw new HanaBusinessError('XML 中找不到 <logicalModel id="…">，无法确定默认挂载节点');
  const node = def.nodes.find((n) => n.id === nodeId);
  if (!node) {
    throw new HanaBusinessError(`节点 "${nodeId}" 不存在。现有节点：${def.nodes.map((n) => n.id).join(', ')}`);
  }
  const expressionLanguage = validateCalculatedFormula(formula, nodeId, node, { forced: opts.expressionLanguage });
  if (node.attributes.includes(spec.name) || node.calculatedAttributes.some((c) => c.id === spec.name)) {
    throw new HanaBusinessError(
      `名称 "${spec.name}" 已存在于节点 ${nodeId} 的列中，拒绝变换（套一层重绑既有输出字段时：请另取节点列名，并用 field 指定输出字段 id）`,
    );
  }

  const ids = outputFieldIds(xml);
  const field = spec.field ?? spec.name;
  const targetKind: OutputFieldKind = kind === 'measure' ? 'measure' : 'attribute';
  const allOutputFields = [
    ...def.outputs.attributes,
    ...def.outputs.calculatedAttributes,
    ...def.outputs.measures,
    ...def.outputs.calculatedMeasures,
    ...def.outputs.restrictedMeasures,
  ];
  const existingOutput = allOutputFields.find((f) => f.id === field);
  let rewired = false;
  if (spec.field !== undefined) {
    if (!existingOutput) throw outputFieldMissing(xml, field, '重绑');
    const located = locateOutputField(xml, field);
    if (!located) throw outputFieldMissing(xml, field, '重绑');
    if (located.kind !== targetKind) {
      throw new HanaBusinessError(
        `输出字段 "${field}" 的种类是 ${located.kind}，不是可重绑的基${kind === 'measure' ? '度量（baseMeasures）' : '属性（attributes）'}：` +
          '套一层只能重绑基字段；calculated/restricted 字段请走 xml 全量通道',
      );
    }
    if (field !== spec.name && ids.includes(spec.name)) {
      throw new HanaBusinessError(
        `name "${spec.name}" 与既有输出字段重名（现有：${ids.join(', ')}），拒绝变换：请换一个节点列名（field 仍填 "${field}"）`,
      );
    }
  } else if (ids.includes(spec.name)) {
    throw new HanaBusinessError(
      `名称 "${spec.name}" 与既有输出字段重名（现有：${ids.join(', ')}），拒绝变换；` +
        `若要把该已有字段套一层重绑到计算列，请传 field="${spec.name}" 并另取节点列名`,
    );
  }

  const nodeBlk = findElementBlock(xml, ['calculationView'], nodeId, '节点');
  if (!nodeBlk) throw new HanaBusinessError(`XML 中找不到节点 <calculationView id="${nodeId}">，拒绝变换`);
  const block = xml.slice(nodeBlk.start, nodeBlk.end);
  const cva = containerRange(block, 'calculatedViewAttributes');
  if (!cva) {
    throw new HanaBusinessError(
      `节点 "${nodeId}" 没有 <calculatedViewAttributes> 段（结构与该节点类型不符），无法挂计算列，拒绝变换`,
    );
  }
  const attrOpen = [
    `datatype="${escapeXmlAttr(nt.datatype)}"`,
    `id="${escapeXmlAttr(spec.name)}"`,
    ...(nt.length ? [`length="${escapeXmlAttr(nt.length)}"`] : []),
    ...(nt.scale ? [`scale="${escapeXmlAttr(nt.scale)}"`] : []),
    `expressionLanguage="${expressionLanguage}">`,
  ].join(' ');
  const attrXml = [
    `        <calculatedViewAttribute ${attrOpen}`,
    `          <formula>${escapeXmlAttr(formula)}</formula>`,
    `        </calculatedViewAttribute>`,
  ].join('\n');
  const newBlock = replaceSection(block, 'calculatedViewAttributes', { kind: 'append', block: attrXml });

  const lm = logicalModelSpan(xml);
  const maxOrder = [...lm.content.matchAll(/order="(\d+)"/g)].reduce((m, x) => Math.max(m, Number(x[1])), 0);
  let order: number;
  let edits: Array<{ start: number; end: number; text: string }>;
  if (spec.field !== undefined) {
    // 套一层：重绑既有基字段的来源；输出字段 id / order / 聚合方式 / 描述保持不变（description 显式给出才更新）
    const located = locateOutputField(xml, field)!;
    rewired = true;
    if (kind === 'measure' && spec.aggregationType !== undefined) {
      const existingAgg = (existingOutput?.aggregationType ?? 'sum').toLowerCase();
      if (spec.aggregationType.trim().toLowerCase() !== existingAgg) {
        throw new HanaBusinessError(
          `既有输出字段 "${field}" 的 aggregationType 是 "${existingOutput?.aggregationType ?? 'sum'}"，与传入 ` +
            `"${spec.aggregationType}" 不同：套一层只重绑来源、不改聚合方式（需要改请走 xml 全量通道）`,
        );
      }
    }
    let newFieldBlock = rewireOutputFieldMapping(xml.slice(located.start, located.end), kind, nodeId, spec.name);
    if (spec.description !== undefined) newFieldBlock = setBlockDefaultDescription(newFieldBlock, spec.description);
    order = existingOutput?.order ?? 0;
    edits = [
      { start: nodeBlk.start, end: nodeBlk.end, text: newBlock },
      { start: located.start, end: located.end, text: newFieldBlock },
    ];
  } else {
    order = maxOrder + 1;
    const aggregationType = (spec.aggregationType ?? 'sum').trim();
    const newLm =
      kind === 'measure'
        ? replaceSection(lm.content, 'baseMeasures', {
            kind: 'append',
            block: logicalModelMeasureXml(field, order, nodeId, aggregationType, spec.description, '    ', spec.name),
          })
        : replaceSection(lm.content, 'attributes', {
            kind: 'append',
            block: logicalModelAttributeXml(field, order, nodeId, spec.description, '    ', spec.name),
          });
    edits = [
      { start: nodeBlk.start, end: nodeBlk.end, text: newBlock },
      { start: lm.contentStart, end: lm.contentEnd, text: newLm },
    ];
  }

  // 两处替换都在原文档上算好（节点块在前、logicalModel 在后），**从后往前**落，避免下标漂移
  edits.sort((a, b) => b.start - a.start);
  let out = xml;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);

  return { xml: out, node: nodeId, name: spec.name, order, kind, field, expressionLanguage, rewired };
}

/** op=set_calculated_column：修改已有节点计算列（<calculatedViewAttribute>）的公式与/或类型 */
export interface SetCalculatedColumnSpec {
  /** 节点计算列 id（必须是节点已有 <calculatedViewAttribute> 的 id；不改 id/输出字段别名） */
  name: string;
  /** 新公式（可选；给则重新判定 expressionLanguage 并校验列引用，不能引用自身） */
  formula?: string;
  /** 新结果类型（可选；支持 DECIMAL(17,3) 写法；给出时 length/scale 按新声明整体重设，未给即移除旧值） */
  datatype?: string;
  /** 新类型长度（可选；未给 datatype 时保留既有 datatype 只改长度） */
  length?: string;
  /** 新小数标度（可选；未给 datatype 时保留既有 datatype 只改标度） */
  scale?: string;
  /** 所在节点（缺省 = logicalModel 指向的输出节点） */
  node?: string;
}

export interface SetCalculatedColumnResult {
  xml: string;
  node: string;
  name: string;
  /** 实际改动的字段（formula / datatype / length / scale / expressionLanguage 的子集；空数组 = 值本就相同、零字节变化） */
  changed: string[];
  /** 当前/新写入的表达式语言（公式未给且原 XML 未声明/无法判定时缺省） */
  expressionLanguage?: CalculatedExpressionLanguage;
}

/** 改写 <calculatedViewAttribute …> 开标签上的属性：string=设置或替换，null=删除；其余属性逐字节保留 */
function rewriteCalcAttrOpenTag(openTag: string, updates: ReadonlyMap<string, string | null>): string {
  let tag = openTag;
  for (const [name, value] of updates) {
    const re = new RegExp(`\\s${name}="[^"]*"`);
    if (value === null) {
      tag = tag.replace(re, '');
      continue;
    }
    const escaped = escapeXmlAttr(value);
    if (re.test(tag)) {
      tag = tag.replace(re, () => ` ${name}="${escaped}"`);
    } else if (/\/>$/.test(tag)) {
      tag = tag.replace(/\s*\/>$/, () => ` ${name}="${escaped}"/>`);
    } else {
      tag = tag.replace(/>$/, () => ` ${name}="${escaped}">`);
    }
  }
  return tag;
}

/** 重建一个 <calculatedViewAttribute> 块（开标签属性更新 + 可选公式替换；其余内容逐字节保留） */
function rewriteCalcAttrBlock(
  block: string,
  updates: ReadonlyMap<string, string | null>,
  newFormula: string | undefined,
  /** 元素所在行的缩进（自闭合块展开为完整元素时沿用） */
  indent: string,
): string {
  const openMatch = /^<calculatedViewAttribute\b[^>]*>/.exec(block);
  if (!openMatch) throw new HanaBusinessError('节点计算列元素结构异常（缺开标签），拒绝变换');
  const oldOpen = openMatch[0];
  const selfClosing = /\/>$/.test(oldOpen);
  let newOpen = rewriteCalcAttrOpenTag(oldOpen, updates);
  if (newFormula === undefined) {
    if (!selfClosing || !/\/>$/.test(newOpen)) return newOpen + block.slice(oldOpen.length);
    return newOpen;
  }
  const escapedFormula = escapeXmlAttr(newFormula);
  if (selfClosing) {
    newOpen = newOpen.replace(/\s*\/>$/, '>');
    return `${newOpen}\n${indent}  <formula>${escapedFormula}</formula>\n${indent}</calculatedViewAttribute>`;
  }
  let rest = block.slice(oldOpen.length);
  const formulaRe = /<formula>[\s\S]*?<\/formula>/;
  if (formulaRe.test(rest)) {
    rest = rest.replace(formulaRe, () => `<formula>${escapedFormula}</formula>`);
  } else if (/([ \t]*)<\/calculatedViewAttribute>$/.test(rest)) {
    rest = rest.replace(
      /([ \t]*)<\/calculatedViewAttribute>$/,
      (_m, ws: string) => `${ws}  <formula>${escapedFormula}</formula>\n${ws}</calculatedViewAttribute>`,
    );
  } else {
    rest += `<formula>${escapedFormula}</formula></calculatedViewAttribute>`;
  }
  return newOpen + rest;
}

export function setCalculatedColumnInViewXml(
  xml: string,
  spec: SetCalculatedColumnSpec,
  opts: { expressionLanguage?: CalculatedExpressionLanguage } = {},
): SetCalculatedColumnResult {
  assertWritableXmlDeclaration(xml);
  if (/calculationScenarioType="SCRIPT_BASED"/.test(xml)) {
    throw new HanaBusinessError(
      '该视图为 SQL 模式（SCRIPT_BASED）：输出列由脚本决定，不支持 set_calculated_column。' +
        '请把计算写进脚本并用 op=set_script 替换，或走 xml 全量通道',
    );
  }
  if (!/^[A-Za-z0-9_]{1,127}$/.test(spec.name)) {
    throw new HanaBusinessError(`name "${spec.name}" 不合法：只允许字母/数字/下划线，1~127 字符`);
  }
  const hasFormula = spec.formula !== undefined;
  const hasDatatype = spec.datatype !== undefined;
  const hasLength = spec.length !== undefined;
  const hasScale = spec.scale !== undefined;
  if (!hasFormula && !hasDatatype && !hasLength && !hasScale) {
    throw new HanaBusinessError(
      'set_calculated_column 至少给出 formula / datatype / length / scale 之一（都没给 = 无操作，已拒绝）',
    );
  }
  const formula = spec.formula?.trim();
  if (hasFormula) {
    if (formula === '') throw new HanaBusinessError('formula 不能为空');
    if (formula!.length > 4000) throw new HanaBusinessError(`formula 过长（${formula!.length} > 4000 字符）`);
  }
  for (const [label, raw] of [
    ['length', spec.length],
    ['scale', spec.scale],
  ] as const) {
    if (raw === undefined) continue;
    const v = raw.trim();
    if (v === '') throw new HanaBusinessError(`${label} 不能为空串`);
    if (!/^\d{1,5}$/.test(v)) throw new HanaBusinessError(`${label} "${v}" 不合法：应为 1~5 位数字`);
  }
  const def = parseViewDefinition(xml, 'calculationview');
  const lmNode = logicalModelDeclaredId(xml);
  const nodeId = spec.node ?? lmNode;
  if (!nodeId) throw new HanaBusinessError('XML 中找不到 <logicalModel id="…">，无法确定默认节点');
  const node = def.nodes.find((n) => n.id === nodeId);
  if (!node) {
    throw new HanaBusinessError(`节点 "${nodeId}" 不存在。现有节点：${def.nodes.map((n) => n.id).join(', ')}`);
  }
  const existing = node.calculatedAttributes.find((c) => c.id === spec.name);
  if (!existing) {
    const names = node.calculatedAttributes.map((c) => c.id);
    throw new HanaBusinessError(
      `节点 "${nodeId}" 上不存在计算列 "${spec.name}"。现有节点计算列：${names.join(', ') || '（无）'}` +
        '（新建请用 add_calculated_column）',
    );
  }
  const nodeBlk = findElementBlock(xml, ['calculationView'], nodeId, '节点');
  if (!nodeBlk) throw new HanaBusinessError(`XML 中找不到节点 <calculationView id="${nodeId}">，拒绝变换`);
  const nodeText = xml.slice(nodeBlk.start, nodeBlk.end);
  const calcBlk = findElementBlock(nodeText, ['calculatedViewAttribute'], spec.name, '节点计算列');
  if (!calcBlk) {
    throw new HanaBusinessError(`节点 "${nodeId}" 的计算列 "${spec.name}" 在 XML 中无法定位（结构不一致），拒绝变换`);
  }
  const block = nodeText.slice(calcBlk.start, calcBlk.end);
  const lineStart = nodeText.lastIndexOf('\n', calcBlk.start) + 1;
  const prefix = nodeText.slice(lineStart, calcBlk.start);
  const indent = prefix.trim() === '' ? prefix : '';

  const updates = new Map<string, string | null>();
  const changed: string[] = [];
  if (hasDatatype) {
    const nt = normalizeCalculatedDatatype({ datatype: spec.datatype!, length: spec.length, scale: spec.scale });
    if ((existing.datatype ?? '').toUpperCase() !== nt.datatype) {
      updates.set('datatype', nt.datatype);
      changed.push('datatype');
    }
    if ((existing.length ?? '') !== (nt.length ?? '')) {
      updates.set('length', nt.length ?? null);
      changed.push('length');
    }
    if ((existing.scale ?? '') !== (nt.scale ?? '')) {
      updates.set('scale', nt.scale ?? null);
      changed.push('scale');
    }
  } else {
    if (hasLength) {
      const len = spec.length!.trim();
      if ((existing.length ?? '') !== len) {
        updates.set('length', len);
        changed.push('length');
      }
    }
    if (hasScale) {
      const sc = spec.scale!.trim();
      if ((existing.scale ?? '') !== sc) {
        updates.set('scale', sc);
        changed.push('scale');
      }
    }
  }
  let formulaChanged = false;
  let newFormula: string | undefined;
  let resolvedLanguage: CalculatedExpressionLanguage | undefined;
  if (hasFormula) {
    resolvedLanguage = validateCalculatedFormula(formula!, nodeId, node, {
      forced: opts.expressionLanguage,
      excludeColumn: spec.name,
    });
    if ((existing.formula ?? '').trim() !== formula) {
      formulaChanged = true;
      newFormula = formula;
      changed.push('formula');
    }
    if (existing.expressionLanguage !== resolvedLanguage) {
      updates.set('expressionLanguage', resolvedLanguage);
      changed.push('expressionLanguage');
    }
  } else if (existing.expressionLanguage === 'SQL' || existing.expressionLanguage === 'COLUMN_ENGINE') {
    resolvedLanguage = existing.expressionLanguage;
  } else if (existing.formula !== undefined) {
    const analysis = analyzeFormula(existing.formula);
    if (!analysis.mixed) resolvedLanguage = analysis.language;
  }
  if (changed.length === 0) {
    return {
      xml,
      node: nodeId,
      name: spec.name,
      changed: [],
      ...(resolvedLanguage ? { expressionLanguage: resolvedLanguage } : {}),
    };
  }
  const newBlock = rewriteCalcAttrBlock(block, updates, formulaChanged ? newFormula : undefined, indent);
  const newXml =
    xml.slice(0, nodeBlk.start) +
    nodeText.slice(0, calcBlk.start) +
    newBlock +
    nodeText.slice(calcBlk.end) +
    xml.slice(nodeBlk.end);
  return {
    xml: newXml,
    node: nodeId,
    name: spec.name,
    changed,
    ...(resolvedLanguage ? { expressionLanguage: resolvedLanguage } : {}),
  };
}

/** op=set_attribute_filter：给节点已有属性设置**单值过滤器**（属性级 `<filter>`，BW 常见：排除删除标记） */
export interface SetAttributeFilterSpec {
  /** 要过滤的属性（必须是该节点已有的 viewAttribute） */
  attribute: string;
  /** 过滤值（如 'DELETED' 或 X） */
  value: string;
  /** true=只保留该值；false（默认）=排除该值 */
  including?: boolean;
  /** 所在节点（缺省 = logicalModel 指向的输出节点） */
  node?: string;
}

export interface SetAttributeFilterResult {
  xml: string;
  node: string;
  attribute: string;
  including: boolean;
  /** true=替换了该属性上原有的过滤器；false=新增 */
  replaced: boolean;
}

export function setAttributeFilterInViewXml(xml: string, spec: SetAttributeFilterSpec): SetAttributeFilterResult {
  assertWritableXmlDeclaration(xml);
  if (spec.value.length === 0 || spec.value.length > 200) {
    throw new HanaBusinessError(`value 长度须在 1~200 之间（当前 ${spec.value.length}）`);
  }
  const def = parseViewDefinition(xml, 'calculationview');
  const lmNode = logicalModelDeclaredId(xml);
  const nodeId = spec.node ?? lmNode;
  if (!nodeId) throw new HanaBusinessError('XML 中找不到 <logicalModel id="…">，无法确定默认节点');
  const node = def.nodes.find((n) => n.id === nodeId);
  if (!node) {
    throw new HanaBusinessError(`节点 "${nodeId}" 不存在。现有节点：${def.nodes.map((n) => n.id).join(', ')}`);
  }
  if (!node.attributes.includes(spec.attribute)) {
    throw new HanaBusinessError(
      `节点 "${nodeId}" 上没有属性 "${spec.attribute}"（该节点属性：${node.attributes.join(', ') || '（无）'}）。` +
        `属性过滤器只能加在节点已有的 viewAttribute 上`,
    );
  }
  const including = spec.including ?? false;
  const nodeBlk = findElementBlock(xml, ['calculationView'], nodeId, '节点');
  if (!nodeBlk) throw new HanaBusinessError(`XML 中找不到节点 <calculationView id="${nodeId}">，拒绝变换`);
  const block = xml.slice(nodeBlk.start, nodeBlk.end);
  const attrBlk = findElementBlock(block, ['viewAttribute'], spec.attribute, '节点属性');
  if (!attrBlk) {
    throw new HanaBusinessError(`节点 "${nodeId}" 中找不到 <viewAttribute id="${spec.attribute}">，拒绝变换`);
  }
  const filterXml = `<filter xsi:type="AccessControl:SingleValueFilter" including="${including}" value="${escapeXmlAttr(spec.value)}"/>`;
  const attrText = block.slice(attrBlk.start, attrBlk.end);
  let newAttrText: string;
  let replaced = false;
  if (attrText.endsWith('/>')) {
    // 自闭合 → 展开并插入（缩进从 8 空格起，与既有生成器形态不冲突：XML 空白无语义）
    // 替换串用函数形式：filterXml 含用户给的过滤值（`$&` 等会被 String.replace 展开成匹配文本）
    newAttrText = attrText.replace(/\/>$/, () => `>\n        ${filterXml}\n      </viewAttribute>`);
  } else {
    const openLen = attrText.indexOf('>') + 1;
    const inner = attrText.slice(openLen, attrText.lastIndexOf('</viewAttribute>'));
    const single = /^\s*<filter\b[^>]*\/>\s*$/.exec(inner);
    if (single) {
      newAttrText =
        attrText.slice(0, openLen) +
        `\n        ${filterXml}\n      ` +
        attrText.slice(attrText.lastIndexOf('</viewAttribute>'));
      replaced = true;
    } else if (inner.includes('<filter')) {
      throw new HanaBusinessError(
        `属性 "${spec.attribute}" 已有嵌套/多值过滤器（MultiValueFilter）：本 op 只支持单值过滤器的替换，` +
          `请先清空或走 xml 全量通道`,
      );
    } else if (inner.trim() === '') {
      newAttrText =
        attrText.slice(0, openLen) +
        `\n        ${filterXml}\n      ` +
        attrText.slice(attrText.lastIndexOf('</viewAttribute>'));
    } else {
      // 有其他子元素（如 descriptions）：追加在闭合标签前
      const closeAt = attrText.lastIndexOf('</viewAttribute>');
      newAttrText = attrText.slice(0, closeAt) + `  ${filterXml}\n      ` + attrText.slice(closeAt);
    }
  }
  const newBlock = block.slice(0, attrBlk.start) + newAttrText + block.slice(attrBlk.end);
  const out = xml.slice(0, nodeBlk.start) + newBlock + xml.slice(nodeBlk.end);
  return {
    xml: ensureAccessControlNamespace(out),
    node: nodeId,
    attribute: spec.attribute,
    including,
    replaced,
  };
}

/**
 * HANA 的属性过滤器类型在 SQLCoreModelAccessControl 命名空间下（`AccessControl:SingleValueFilter`），
 * 不是 Calculation 命名空间。前缀加在 `xsi:type` 上时根元素必须同时声明该命名空间，否则 XML 非法。
 * 该声明在真实 Studio/BW 导出的视图里是根属性，这里按需补一次（已有即不动，幂等）。
 */
function ensureAccessControlNamespace(xml: string): string {
  const open = /<(?:Calculation:)?scenario\b[^>]*>/.exec(xml);
  if (!open) throw new HanaBusinessError('XML 中找不到 <Calculation:scenario> 根元素，无法写入属性过滤器命名空间');
  if (/\bxmlns:AccessControl\s*=/.test(open[0])) return xml;
  const tag = open[0];
  const at = tag.endsWith('/>') ? tag.length - 2 : tag.length - 1;
  const injected =
    tag.slice(0, at) + ` xmlns:AccessControl="http://www.sap.com/ndb/SQLCoreModelAccessControl.ecore"` + tag.slice(at);
  return xml.slice(0, open.index) + injected + xml.slice(open.index + tag.length);
}

/**
 * op=set_field_description：批量设置 logicalModel 输出字段的描述（Label）。
 * 描述落在 `<attribute|measure|…><descriptions defaultDescription="…"/></…>`——与 Studio 导出的
 * 真实方言一致（字段名本身不是描述；创建时缺省写字段名，故「没填 label」= 描述仍是技术列名）。
 * 只动展示属性：不碰 keyMapping/measureMapping/公式/节点列；已有描述 = 替换，缺省 = 在元素首个位置补一段。
 */
export interface SetFieldDescriptionEntry {
  /** 输出字段 id（logicalModel 名称） */
  field: string;
  /** 描述/Label（语言不限） */
  description: string;
}

export interface SetFieldDescriptionsSpec {
  fields: SetFieldDescriptionEntry[];
}

export interface SetFieldDescriptionsResult {
  xml: string;
  /** 实际写入的字段（值本就相同的不列） */
  changed: string[];
  /** 值本就相同、一个字节未动的字段 */
  unchanged: string[];
}

export function setFieldDescriptionsInViewXml(xml: string, spec: SetFieldDescriptionsSpec): SetFieldDescriptionsResult {
  assertWritableXmlDeclaration(xml);
  if (spec.fields.length === 0) {
    throw new HanaBusinessError('set_field_description 至少需要一条 { field, description }（空清单 = 无操作，已拒绝）');
  }
  const seen = new Set<string>();
  for (const e of spec.fields) {
    if (e.field.length === 0) throw new HanaBusinessError('set_field_description 的 field 不能为空');
    if (e.description.length === 0) {
      throw new HanaBusinessError(`字段 "${e.field}" 的 description 不能为空（要清空请直接写明字段名）`);
    }
    if (e.description.length > 200) {
      throw new HanaBusinessError(`字段 "${e.field}" 的 description 超长（${e.description.length} > 200）`);
    }
    if (seen.has(e.field))
      throw new HanaBusinessError(`字段 "${e.field}" 在 fields 里重复出现，拒绝按不确定的次序应用`);
    seen.add(e.field);
  }
  // 先全部定位再动刀：任何一条不存在都整批拒绝，不产生「改了一半」的中间 XML。
  const located = spec.fields.map((e) => {
    const loc = locateOutputField(xml, e.field);
    if (!loc) throw outputFieldMissing(xml, e.field, '设置描述');
    return { ...e, ...loc };
  });
  const changed: string[] = [];
  const unchanged: string[] = [];
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const e of located) {
    const target = escapeXmlAttr(e.description);
    const block = xml.slice(e.start, e.end);
    const descRe = /<descriptions\b[^>]*?(?:\/>|>[\s\S]*?<\/descriptions>)/;
    const existing = descRe.exec(block);
    if (existing) {
      const openTag = /^<descriptions\b[^>]*?\/?>/.exec(existing[0])![0];
      const selfClosed = openTag.endsWith('/>');
      const current = /defaultDescription="([^"]*)"/.exec(openTag)?.[1];
      if (current === target) {
        unchanged.push(e.field);
        continue;
      }
      // 只替换 defaultDescription 属性（保留 <text language="…"> 等翻译子元素）；没有该属性时补一个。
      const newOpen =
        current !== undefined
          ? openTag.replace(/defaultDescription="[^"]*"/, () => `defaultDescription="${target}"`)
          : openTag.replace(selfClosed ? /\/>$/ : />$/, (m) => ` defaultDescription="${target}"${m}`);
      const text = block.replace(descRe, () =>
        selfClosed ? newOpen : `${newOpen}${existing[0].slice(openTag.length)}`,
      );
      edits.push({ start: e.start, end: e.end, text });
      changed.push(e.field);
      continue;
    }
    const openEnd = block.indexOf('>') + 1;
    if (openEnd <= 0) throw new HanaBusinessError(`输出字段 "${e.field}" 的开标签不完整，拒绝变换`);
    const openTag = block.slice(0, openEnd);
    const text = openTag.endsWith('/>')
      ? `${openTag.slice(0, -2)}><descriptions defaultDescription="${target}"/></${e.tag}>`
      : `${openTag}<descriptions defaultDescription="${target}"/>${block.slice(openEnd)}`;
    edits.push({ start: e.start, end: e.end, text });
    changed.push(e.field);
  }
  // 从后往前落，避免下标漂移
  let out = xml;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return { xml: out, changed, unchanged };
}

/** op=set_output_order：按给定顺序重排 logicalModel 的输出字段（只改 order 属性） */
export interface SetOutputOrderSpec {
  /** 输出字段 id 的完整顺序（必须是现有输出字段的全排列） */
  fields: string[];
}

export interface SetOutputOrderResult {
  xml: string;
  /** 实际改写了 order 的字段（按新顺序；值本就一致的不列） */
  changed: string[];
  /** order 值本就一致、一个字节未动的字段 */
  unchanged: string[];
}

/**
 * 重排逻辑：输出顺序由 logicalModel 里每个输出字段开标签的 `order` 属性决定（Studio/BI 客户端同口径；
 * view-diff 把 order 当**值**比较且归入展示属性，故重排不产生破坏性判定）。本变换只重写 order 值，
 * XML 元素顺序、keyMapping/measureMapping、节点列与接线一律不动——这是「重排」而非「搬家」。
 *
 * fields 必须是现有输出字段的**全排列**：漏项/重复/未知字段都整批拒绝（不猜「没列出的字段放哪」）。
 * 每个字段的新 order = 它在 fields 里的下标 + 1；已是该值的字段跳过（幂等）。
 */
export function setOutputOrderInViewXml(xml: string, spec: SetOutputOrderSpec): SetOutputOrderResult {
  assertWritableXmlDeclaration(xml);
  if (spec.fields.length === 0) {
    throw new HanaBusinessError('set_output_order 至少需要一个输出字段（空清单 = 无操作，已拒绝）');
  }
  const existing = outputFieldIds(xml);
  if (existing.length === 0) {
    throw new HanaBusinessError('logicalModel 没有任何输出字段，无法执行 set_output_order');
  }
  const known = new Set(existing);
  const seen = new Set<string>();
  const duplicates: string[] = [];
  const unknown: string[] = [];
  for (const field of spec.fields) {
    if (seen.has(field)) duplicates.push(field);
    else if (!known.has(field)) unknown.push(field);
    seen.add(field);
  }
  if (duplicates.length > 0) {
    throw new HanaBusinessError(
      `set_output_order 的 fields 有重复字段：${[...new Set(duplicates)].join(', ')}（每个字段只能出现一次）`,
    );
  }
  if (unknown.length > 0) {
    throw new HanaBusinessError(
      `set_output_order 含不存在的输出字段：${unknown.join(', ')}。现有输出字段：${existing.join(', ')}`,
    );
  }
  const missing = existing.filter((id) => !seen.has(id));
  if (missing.length > 0) {
    throw new HanaBusinessError(
      `set_output_order 的 fields 必须是现有输出字段的完整顺序（全排列）：缺少 ${missing.join(', ')}。` +
        `现有输出字段：${existing.join(', ')}（共 ${existing.length} 个）`,
    );
  }
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const changed: string[] = [];
  const unchanged: string[] = [];
  spec.fields.forEach((id, index) => {
    const order = index + 1;
    // 先定位再动刀：任何一条不存在/锚点不唯一都在产出半成品前抛错（与其它 op 同口径）
    const loc = locateOutputField(xml, id);
    if (!loc) throw outputFieldMissing(xml, id, '重排');
    const block = xml.slice(loc.start, loc.end);
    const openEnd = block.indexOf('>') + 1;
    if (openEnd <= 0) throw new HanaBusinessError(`输出字段 "${id}" 的开标签不完整，拒绝变换`);
    const openTag = block.slice(0, openEnd);
    const current = /\border="(-?\d+)"/.exec(openTag);
    if (current && Number(current[1]) === order) {
      unchanged.push(id);
      return;
    }
    const newOpen = current
      ? openTag.replace(/\border="(-?\d+)"/, () => `order="${order}"`)
      : (() => {
          // 没有 order 属性：补一个（自闭合 `/>` 与普通 `>` 两种开标签都覆盖）
          const at = openTag.endsWith('/>') ? openTag.length - 2 : openTag.length - 1;
          return openTag.slice(0, at) + ` order="${order}"` + openTag.slice(at);
        })();
    edits.push({ start: loc.start, end: loc.start + openTag.length, text: newOpen });
    changed.push(id);
  });
  // 从后往前落，避免下标漂移
  let out = xml;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return { xml: out, changed, unchanged };
}

/** op=set_variable：修改已有输入参数（变量）的描述 / 默认值 / 是否必填 */
export interface SetVariableSpec {
  /** 变量 id（必须已存在；新建变量不在本 op 范围） */
  variableId: string;
  /** 默认值（variableProperties/@defaultValue） */
  defaultValue?: string;
  /** 参数描述（variable/<descriptions>/@defaultDescription） */
  description?: string;
  /** 是否必填（variableProperties/@mandatory） */
  mandatory?: boolean;
}

export interface SetVariableResult {
  xml: string;
  variableId: string;
  changed: string[];
}

export function setVariableInViewXml(xml: string, spec: SetVariableSpec): SetVariableResult {
  assertWritableXmlDeclaration(xml);
  const changed: string[] = [];
  if (spec.defaultValue !== undefined) changed.push('defaultValue');
  if (spec.description !== undefined) changed.push('description');
  if (spec.mandatory !== undefined) changed.push('mandatory');
  if (changed.length === 0) {
    throw new HanaBusinessError(
      'set_variable 需要至少给出 defaultValue / description / mandatory 之一（都没给 = 无操作，已拒绝）',
    );
  }
  const locals = containerRange(xml, 'localVariables');
  if (!locals) {
    throw new HanaBusinessError('XML 中没有 <localVariables> 段（该视图没有输入参数），无法执行 set_variable');
  }
  const inner = xml.slice(locals.contentStart, locals.contentEnd);
  const blk = findElementBlock(inner, ['variable'], spec.variableId, '变量');
  if (!blk) {
    const varIds = [...inner.matchAll(/<variable\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
    throw new HanaBusinessError(
      `变量 "${spec.variableId}" 不存在（现有：${varIds.join(', ') || '（无）'}）。本 op 只改已有变量，新建走 xml 全量通道`,
    );
  }
  let block = inner.slice(blk.start, blk.end);

  // 变量结构守卫**无条件执行**：三个字段（含只给 description）都要求本仓方言的变量形态，
  // 即 <variable …><variableProperties …/></variable>。description 分支要往 <variable> 内部插
  // <descriptions>——目标是自闭合 <variable …/> 时插入点会落到元素之外（<descriptions> 成为
  // localVariables 的子元素、变量实际没改，回执却报成功）。故所有分支之前统一 fail-closed。
  const vp = /<variableProperties\b[^>]*\/>/.exec(block);
  if (!vp) {
    throw new HanaBusinessError(
      `变量 "${spec.variableId}" 的结构与已知方言不符（本仓方言须为 <variable><variableProperties …/></variable>；` +
        `自闭合 <variable …/> 或缺 variableProperties 一律拒绝），拒绝变换——请先修正变量结构或走 xml 全量通道`,
    );
  }

  if (spec.defaultValue !== undefined || spec.mandatory !== undefined) {
    let vpText = vp[0];
    if (spec.defaultValue !== undefined) vpText = setTagAttribute(vpText, 'defaultValue', spec.defaultValue);
    if (spec.mandatory !== undefined) vpText = setTagAttribute(vpText, 'mandatory', String(spec.mandatory));
    block = block.slice(0, vp.index) + vpText + block.slice(vp.index + vp[0].length);
  }

  if (spec.description !== undefined) {
    const desc = /<descriptions\b[^>]*\/>/.exec(block);
    if (desc) {
      block =
        block.slice(0, desc.index) +
        setTagAttribute(desc[0], 'defaultDescription', spec.description) +
        block.slice(desc.index + desc[0].length);
    } else {
      // 变量块内没有 <descriptions>：插到 <variableProperties> 之前（变量元素内；结构守卫保证它存在）。
      // 不用 indexOf('>') 定位开标签——属性值里合法出现 `>` 时插入点会落到元素外
      const vpAt = block.indexOf('<variableProperties');
      block = `${block.slice(0, vpAt)}<descriptions defaultDescription="${escapeXmlAttr(spec.description)}"/>\n      ${block.slice(vpAt)}`;
    }
  }

  return {
    xml: xml.slice(0, locals.contentStart + blk.start) + block + xml.slice(locals.contentStart + blk.end),
    variableId: spec.variableId,
    changed,
  };
}
