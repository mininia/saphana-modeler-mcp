/**
 * 操作级 effect 声明（hana_view_update 的 operations 通道各 op 的效应面与参数面清单的单一事实源）。
 *
 * effect 声明与操作定义**同处**（按操作类型声明）：否则「这个 op 碰什么」没有单一落点，新增 op
 * 只能靠读变换实现反推。工具面 schema（判别式与字段）在 `capabilities/defs/modeling.ts`；
 * 两侧对齐由单测逐字段交叉断言（一条规则一份实现，任一侧漂移即红）。
 *
 * 语义（改声明前先读这五条）：
 *
 * 1. `destructive` = **可能触碰结构面/口径面**（可能破坏既有对象/数据/下游语义），不是「经判定会破坏下游」。
 *    判据：true ⇔ 变换会改动 输出字段 / 节点接线映射 / 数据源引用 / **取数口径（过滤器、变量默认值）**
 *    四者之一（= 下游赖以消费的面）；false ⇔ 变换只落在展示属性（描述/显示名——破坏性判定表明确
 *    「描述/显示名变更永不破坏」）。
 *    ⚠ **它不是闸门**：真正的放行判定是 assessBreaking（结构 diff × 下游引用，见 services/migrate.rules.ts），
 *    「可能触碰结构」与「真的破坏下游」之间隔着下游引用门槛，别把本字段当第二道闸用：
 *      · add_join 的 diff 形态（数据源仅新增 + 既有输出字段仅 sourceObject 机械重挂且 passThrough
 *        证据成立 + 只新增输出字段）判**非破坏**（否则闸门会拦下良性的加 join），但它照样声明
 *        destructive=true：口径是「可能触碰」，与「变换结果当前恰好判非破坏」不矛盾；拿本字段去要求
 *        「必须给 migration 声明」，会把这条良性路径重新拦死。
 *      · set_script 恒为 true：脚本一变，判定表按 script_changed 要求显式声明（保守口径），且输出列集合常变。
 *
 * 2. `touchesOutputFields` = 输出字段面被触碰：logicalModel 的输出属性/度量增删改名、SQL 模式节点
 *    viewAttributes 的列与 datatype 重写（后者归 output_field_type_changed 信号，故算输出字段面，
 *    不算接线面）。
 *
 * 3. `touchesMapping` = **节点接线/映射**面被触碰（output_node_rewired / node_input_changed 信号面）：
 *    节点增删、输入换人/增减、mapping 的 target/source 重指向、logicalModel 的 columnObjectName 重挂
 *    （diff 里表现为既有输出字段的 sourceObject 等**解析类字段位**变化）。与第 2 条正交：
 *    set_script 重建输出段（2=true）但不动任何节点接线（3=false）。
 *
 * 4. `dataSourceRefs` = 对**跨对象数据源引用**的访问方向（与 planViewUpdate 的实读声明同口径）：
 *      · 'read'  = 变换要读外部对象/范围——add_join 读 join 源视图（跨包只读引用，planViewUpdate 并进
 *                  readPackages）；create/update 不执行取数，set_script 的脚本 schema 不并入 readSchemas。
 *      · 'write' = 会写外部数据源——当前**无 op 如此**（所有 op 只写目标对象自身的 XML；该值留给将来的 op）。
 *      · 'none'  = 不涉及任何跨对象引用（其余 op 都只改目标对象自身的 XML）。
 *
 * 5. **口径面**（第 1 条判据的第四个面）：`set_attribute_filter`（属性级单值过滤器，BW 常见的排除
 *    删除标记）与 `set_variable`（改输入参数默认值/必填）都不动输出字段与接线，但会改变**取数结果**——
 *    下游按原字段名取到的行集合/参数语义变了。它们照样声明 destructive=true（口径面被触碰），
 *    且判定表以 attribute_filter_changed / variable_changed 判「有下游 ⇒ 破坏」，不让这两类编辑
 *    从闸门旁边走过去。
 *
 * 依赖方向：声明层叶子——只 import core/errors（未知 id 以中文硬错误暴露，与工具层错误口径一致），
 * 不做 I/O、不 import services/tools（同 src/rules/index.ts 的约定）。
 *
 * 覆盖范围：11 个 op 全量声明（清单见 `ViewOpId`）。
 */

import { HanaBusinessError } from '../core/errors.js';

/** 操作 id（冻结）：`hana_view_update.operations` 可用的 op 判别式。与工具面 schema 的 discriminatedUnion 一一对应 */
export type ViewOpId =
  | 'auto_layout'
  | 'set_script'
  | 'set_description'
  | 'set_field_description'
  | 'set_output_order'
  | 'rename_field'
  | 'drop_field'
  | 'add_calculated_column'
  | 'set_calculated_column'
  | 'set_attribute_filter'
  | 'set_variable';

/** 操作对**目标视图**的副作用画像（三条结构位 + 数据源位互相独立；判据见文件头注） */
export interface OpEffects {
  /** 是否可能触碰结构面（输出字段 / 节点接线映射 / 数据源引用）——**不是**「经判定会破坏下游」，也不是闸门；判据见头注 1 */
  destructive: boolean;
  /** 输出字段面：增删输出属性/度量、重写列集合与 datatype（output_field_* 信号面） */
  touchesOutputFields: boolean;
  /** 节点接线/映射面：节点增删、输入换人、mapping 重指向、logicalModel columnObjectName 重挂（*_rewired / input_changed 信号面） */
  touchesMapping: boolean;
  /** 跨对象数据源引用：'read' 要读外部对象/范围；'write' 会写外部数据源（当前无此 op）；'none' 无跨对象引用 */
  dataSourceRefs: 'read' | 'write' | 'none';
}

/**
 * 一条 op 声明。
 * `params` = 该 op 在工具 schema 里的**参数面**（全部字段名，含可选；**不含判别式 `op`**——`op` 是
 * 操作身份不是参数，交叉断言里另行钉住「`op` 字面量 = id」）。顺序对齐 schema 的字段声明顺序，
 * 便于两处对照阅读。
 */
export interface ViewOpDeclaration {
  id: ViewOpId;
  /** 短标题（如「加 join」；操作级能力条目 `<工具>#<op>` 的 title 用它） */
  title: string;
  summary: string;
  effects: OpEffects;
  params: string[];
  /** 可选：方言/坑/注意（一句话级别；细则在 rules=bw_dialect / sql_mode / write_receipt） */
  detail?: string;
}

/** 全量 op 声明（只读；顺序 = 列示顺序，不构成契约）。每条的依据是变换实现（model/view-edit.ts）与实测结论（view-diff / migrate.rules） */
export const VIEW_OPS: readonly ViewOpDeclaration[] = [
  {
    // 依据（autoLayoutViewXml）：只重写顶层 <layout><shapes>，不碰 dataSources/calculationViews/
    // logicalModel；纯展示 ⇒ destructive=false、三个结构位全 false、无跨对象引用。
    id: 'auto_layout',
    title: '自动布局',
    summary: '按节点 DAG 自动分层重写 <layout><shapes>（Auto Layout / auto-layer；纯展示，不影响激活）',
    effects: { destructive: false, touchesOutputFields: false, touchesMapping: false, dataSourceRefs: 'none' },
    params: ['columnGap', 'rowGap'],
    detail:
      '仅图形化视图；按最长路径分层（无节点输入=第 0 层），层从左到右、同层按输入节点平均位置自上而下排列，' +
      '父节点对齐到输入之间、重叠时按 rowGap 顺延；Output 形状放在最终节点右侧一列（不与节点重叠）；' +
      '不碰节点/字段/接线，激活无关；可重复执行（幂等）。默认 columnGap=200 / rowGap=120。',
  },
  {
    // 依据（setScriptInViewXml）：替换 <definition> 与节点 viewAttributes，并整体重建 logicalModel 输出段——
    // 输出列集合/类型可能变（删列/改类型），判定表按 script_changed + output_field_type_changed 判，对下游可能破坏。
    // 节点接线不动（SqlScriptView 单节点、无输入）⇒ touchesMapping=false；脚本 schema 限定名进读范围。
    id: 'set_script',
    title: '替换 SQL 脚本',
    summary: '替换 SQL 模式视图的脚本与输出列（重建 definition / viewAttributes / logicalModel 输出）',
    effects: { destructive: true, touchesOutputFields: true, touchesMapping: false, dataSourceRefs: 'read' },
    params: ['script', 'scriptColumns'],
    detail:
      '仅限单 SqlScriptView 节点的 SQL 模式视图；输出列清单**整体替换**（旧列不保留；理由见规则 sql_mode），' +
      '列 datatype 必填，含度量时服务端自动把根 dataCategory 重写为 CUBE（否则激活被 40117 拒）；' +
      '脚本文本一变即按 script_changed 的保守口径要求显式声明（不解析 SQL）；脚本内 schema 引用不触发 HANA_READ_SCHEMA（创建/更新不执行取数）。',
  },
  {
    // 依据（破坏性判定表，services/migrate.rules.ts）：描述/显示名（展示类属性）变更**永不破坏**（即便有下游）——下游消费的是字段与
    // 取数口径，不依赖 description/显示名。变换只做展示属性的最小替换，三个结构位全 false、无跨对象引用。
    id: 'set_description',
    title: '改描述/显示名',
    summary: '修改视图描述与/或显示名（只动展示属性，不碰结构）',
    effects: { destructive: false, touchesOutputFields: false, touchesMapping: false, dataSourceRefs: 'none' },
    params: ['description', 'displayName'],
    detail:
      '两个字段至少给一个（都不给 = 无操作，调用时以中文业务错误拒绝）。本仓方言里「描述」与「显示名」指向**同一处** ' +
      'XML 锚点（根 <descriptions defaultDescription>）：两个都给时要求两者一致，不一致以中文业务错误拒绝。' +
      '判定表明列：描述/显示名变更永不破坏——有下游引用时也无需 migration 声明。',
  },
  {
    // 依据（setFieldDescriptionsInViewXml）：批量写 logicalModel 输出字段的 <descriptions defaultDescription>
    // ——与 Studio 导出的字段 Label 同锚点（节点 viewAttribute 不承载描述）。纯展示属性，三个结构位全 false。
    id: 'set_field_description',
    title: '批量设字段 Label',
    summary: '批量设置输出字段的描述/Label（只动展示属性，不碰结构）',
    effects: { destructive: false, touchesOutputFields: false, touchesMapping: false, dataSourceRefs: 'none' },
    params: ['fields'],
    detail:
      'fields 是 { field, description } 清单（单次最多 600 条，一条调用即可给整张视图补 Label；语言不限，通常取自源对象描述或外部字段对照表）：' +
      'field 必须是 logicalModel 已有输出字段（属性/度量/计算字段均可）；description 1~200 字符；' +
      '已有描述 = 替换，缺省 = 在字段元素内补 <descriptions defaultDescription="…"/>；' +
      '同一字段重复出现即整批拒绝；值本就相同的字段不写入（回执 unchanged）。',
  },
  {
    // 依据（setOutputOrderInViewXml）：只重写 logicalModel 各输出字段开标签上的 order 属性（1..N）——
    // 不增删/改名输出字段，不碰 keyMapping/measureMapping、节点列与接线。migrate.rules 把 order 归入
    // 展示属性（永不破坏）⇒ 三个结构位全 false、无跨对象引用。
    id: 'set_output_order',
    title: '重排输出字段',
    summary: '按给定顺序重排输出字段（只改 order 属性，不增删/不改名）',
    effects: { destructive: false, touchesOutputFields: false, touchesMapping: false, dataSourceRefs: 'none' },
    params: ['fields'],
    detail:
      'fields 必须是现有输出字段的**完整全排列**（不能漏、不能重、不能有未知字段；缺项时整批拒绝并列出缺哪些）：' +
      '重排的语义是「给出确切顺序」而不是「移动某几个字段」。只重写 logicalModel 里各字段开标签的 order 属性（1..N）；' +
      'XML 元素顺序、keyMapping/measureMapping、节点列与接线一律不动。order 是判定表里的展示属性（不判破坏），' +
      'Studio/BI 客户端按它显示列顺序；重复调用幂等（同一顺序 ⇒ 输出逐字节不变）。',
  },
  {
    // 依据（renameFieldInViewXml）：只改 logicalModel 输出字段的 id（输出**别名**）——keyMapping 的
    // columnName（节点列）不动，这是 HANA 里"改输出名"的语义。对下游而言旧名消失 ⇒
    // output_field_removed（改名 = 删旧 + 增新）在有下游时判破坏，策略 move（随改名迁移）。
    id: 'rename_field',
    title: '改输出字段名',
    summary: '改输出字段名（只动输出别名，节点列与接线不动）',
    effects: { destructive: true, touchesOutputFields: true, touchesMapping: false, dataSourceRefs: 'none' },
    params: ['field', 'newName'],
    detail:
      '只改 logicalModel 里的输出字段（属性/度量/计算字段；节点列叫什么不受影响）。被 logicalModel 的 ' +
      'calculatedAttributes/calculatedMeasures/restrictedMeasures 按名引用的字段**拒绝改名**（服务端不代改公式）。' +
      '有下游引用时属破坏性变更（删旧名 + 增新名），需 migration 声明（move = 随改名迁移）。',
  },
  {
    // 依据（dropFieldFromViewXml）：删 logicalModel 输出字段声明（keyMapping/measureMapping 随块删除；
    // 节点列不动）。output_field_removed 在有下游时判破坏（cast/preserve_column/move）。
    // 附带硬约束：删到 0 个度量时拒绝——本 SPS 激活要求 ≥1 度量（40117）。
    id: 'drop_field',
    title: '删输出字段',
    summary: '删输出字段（连它的 keyMapping/measureMapping 声明一起删；仅被它引用的节点计算列随同清理）',
    effects: { destructive: true, touchesOutputFields: true, touchesMapping: false, dataSourceRefs: 'none' },
    params: ['field'],
    detail:
      '被 logicalModel 的 calculatedAttributes/calculatedMeasures/restrictedMeasures 按名引用的字段**拒绝删除**。' +
      '删除后视图必须仍有 ≥1 个度量（否则激活被 40117 拒，服务端在写入前即拒绝、零写入）。' +
      '若输出字段映射到节点计算列（<calculatedViewAttribute>）且删后不再被任何输出映射/其他计算列公式/下游输入引用，' +
      '该节点计算列随同删除（回执 removedCalculatedColumn）；仍被引用或未被输出映射的计算列保持不动。',
  },
  {
    // 依据（addCalculatedColumnToViewXml）：在节点上新增 <calculatedViewAttribute>（公式）+ 在 logicalModel
    // 追加输出属性/度量（或把既有基输出字段套一层重绑到计算列）。实测口径：**仅新增**输出字段不构成破坏（与
    // add_join 的良性形态同类）；但结构面被触碰 ⇒ destructive=true（口径见头注 1）。套一层重绑既有字段会改变
    // 取数解析（sourceColumn）⇒ 判定表按 output_node_rewired 在有下游时判破坏，故 touchesMapping=true。
    id: 'add_calculated_column',
    title: '加计算列',
    summary: '新增计算列（节点上写公式的 calculatedViewAttribute，映射为输出属性或度量；可套一层重绑既有基输出字段）',
    effects: { destructive: true, touchesOutputFields: true, touchesMapping: true, dataSourceRefs: 'none' },
    params: [
      'name',
      'formula',
      'datatype',
      'length',
      'scale',
      'description',
      'node',
      'kind',
      'aggregationType',
      'field',
    ],
    detail:
      '列名不得与节点列或既有输出字段重名（套一层时 field 指向既有基输出字段、name 可另取节点列名）；' +
      '公式表达由服务端按公式内部判定表达式语言并写入 expressionLanguage（每个计算字段独立）：' +
      'SQL 写法（IS NULL / CASE WHEN / IFNULL / NULLIF / COALESCE）→ SQL；列引擎写法（IF(...) / case(...)，空值用 isNull("列名")）' +
      '→ COLUMN_ENGINE；两者混用拒绝，无特征默认 COLUMN_ENGINE；公式引用的列须在挂载节点上（写入前校验）。' +
      'datatype 必填，支持 DECIMAL(17,3) 写法并拆成 datatype/length/scale（calculatedViewAttribute 的 datatype 不接受带括号写法；' +
      '小数不写 scale 默认 0）；kind=measure 映射为输出度量（缺省 aggregationType=sum）；给 field 时把该既有基字段的来源重绑到新计算列' +
      '（套一层，输出 id/顺序/聚合不变，口径变更在有下游时按 output_node_rewired 判破坏）；' +
      '挂载节点缺省 = 输出节点且须有 <calculatedViewAttributes> 段。',
  },
  {
    // 依据（setCalculatedColumnInViewXml）：只改既有节点计算列（<calculatedViewAttribute>）的公式/类型——
    // 输出字段指向的节点列 id 与映射不动（touchesMapping=false），但公式/类型变化改变取数口径（output 值变）
    // ⇒ destructive=true、touchesOutputFields=true（节点计算列承载输出字段的类型与公式）。
    id: 'set_calculated_column',
    title: '改计算列（计算字段）',
    summary: '修改计算字段、修改计算列（已有节点计算列的公式与/或类型；自动判定表达式语言并校验列引用）',
    effects: { destructive: true, touchesOutputFields: true, touchesMapping: false, dataSourceRefs: 'none' },
    params: ['name', 'formula', 'datatype', 'length', 'scale', 'node'],
    detail:
      'name = 节点计算列 id（add_calculated_column 写入的 <calculatedViewAttribute>），node 缺省 = 输出节点；' +
      'formula / datatype / length / scale 至少给一个（都没给 = 无操作，拒绝）。' +
      '只改 formula 时类型保持不变；给 datatype 时 length/scale 按新声明整体重设（未给即移除旧值，支持 DECIMAL(17,3) 写法）；' +
      '只给 length/scale 时保留既有 datatype。公式判定与校验同 add_calculated_column（SQL/列引擎自动判定、混用拒绝、' +
      '引用列必须在节点上且不能引用自身）；激活因方言错配失败时同样自动切换重试一次并回报 autoCorrected。' +
      '仅改节点计算列本体：输出字段别名/描述用 rename_field / set_field_description；逻辑层 calculated* 仍走 xml 全量通道。',
  },
  {
    // 依据（setAttributeFilterInViewXml）：给节点已有 viewAttribute 写属性级单值过滤器（BW 方言常见的
    // <filter xsi:type="AccessControl:SingleValueFilter" including="…" value="…"/>）。它不动输出字段与接线，
    // 但**改变行集合**（下游取到的数据变了）⇒ 口径面（本文件头注第 5 条），判定表以
    // attribute_filter_changed 在有下游时判破坏（与"改输入数据源/基表"同类：语义漂移）。
    id: 'set_attribute_filter',
    title: '设属性过滤器',
    summary: '给节点属性设置单值过滤器（including=true 只保留该值；false 排除该值）',
    effects: { destructive: true, touchesOutputFields: false, touchesMapping: false, dataSourceRefs: 'none' },
    params: ['attribute', 'value', 'including', 'node'],
    detail:
      '只支持**已有 viewAttribute** 上的单值过滤器；该属性已有嵌套/多值过滤器（MultiValueFilter）时拒绝替换' +
      '（请走 xml 全量通道）。修改已有过滤器 = 替换。节点缺省 = 输出节点。',
  },
  {
    // 依据（setVariableInViewXml）：改已有输入参数的描述/默认值/必填。不动输出字段与接线，但改了
    // **参数默认语义**（未传参的下游取到的值变了）⇒ 口径面（头注第 5 条），判定表以 variable_changed
    // 在有下游时判破坏。只改已有变量：新建变量涉及默认值/类型/参数映射的完整语义，留给 xml 通道。
    id: 'set_variable',
    title: '改输入参数',
    summary: '修改已有输入参数（描述 / 默认值 / 是否必填）',
    effects: { destructive: true, touchesOutputFields: false, touchesMapping: false, dataSourceRefs: 'none' },
    params: ['variableId', 'defaultValue', 'description', 'mandatory'],
    detail:
      '三个字段至少给一个（都没给 = 无操作，拒绝）。只改已有变量（不存在即拒绝并列出现有 id）；' +
      '变量结构须为 <variable><variableProperties …/></variable>（本仓方言），否则拒绝。' +
      '有下游引用时属破坏性变更（参数默认语义变化），需 migration 声明。',
  },
];

/** id → 声明的模块内索引（仅供 getViewOp；不改变 VIEW_OPS 的对外顺序） */
const VIEW_OP_BY_ID: ReadonlyMap<string, ViewOpDeclaration> = new Map(VIEW_OPS.map((op) => [op.id, op]));

/**
 * 按 id 取声明。未知 id **抛中文硬错误并列出合法值**（静默给空会被读成「这条 op 没有声明」；
 * 调用方拿到的 id 可能是模型拼出来的，必须当场看到合法清单）。
 * 参数类型写 ViewOpId（编译期收口）；运行期仍兜底未知值——供 JS 调用方与反序列化数据。
 */
export function getViewOp(id: ViewOpId): ViewOpDeclaration {
  const decl = VIEW_OP_BY_ID.get(id);
  if (decl === undefined) {
    throw new HanaBusinessError(`未知操作 id："${String(id)}"。合法 id：${VIEW_OPS.map((op) => op.id).join(', ')}`);
  }
  return decl;
}
