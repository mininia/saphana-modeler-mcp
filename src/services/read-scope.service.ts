/**
 * SQL 读取范围的最后一道校验（服务层；工具层预检负责**限定名**的扫描与判定，见
 * capabilities/planners.ts + config/preflight.ts，扫描盲区写进计划）。
 *
 * 本模块负责**未限定表名**（`FROM MARA`）：它由 HANA 按当前用户的默认 schema 解析，
 * 扫描器无从得知，只能查 CURRENT_SCHEMA 再判。没有这一步时 `SELECT * FROM MARA`
 * 会完全绕过 HANA_READ_SCHEMA。
 *
 * 为什么由调用方注入"怎么读当前 schema"：SQL 分析工具必须把这条查询放在**已持有的连接**上
 * （执行计划缓冲按连接隔离），不能走 pool.query 另取一条；存储过程路径没这约束。
 * 判定规则只有这一份，读法由调用方给。
 */

import { HanaBusinessError } from '../core/errors.js';
import { hanaErrorMessage } from '../core/hana-errors.js';
import { assertSchemaAllowedForCall } from '../core/sql.js';
import { hasUnqualifiedTableRef, scanSqlSchemaRefs, scanXmlBaseTableSchemas } from '../write-plan.js';

/**
 * 读取当前用户默认 schema 的取数函数（注入：pool.query 或已持有连接上的 execOn）。
 * 返回空串表示取不到——此时不误拦（限定名扫描与写包边界仍在）。
 */
export type CurrentSchemaReader = () => Promise<string>;

/**
 * 语句含未限定表名且默认 schema 不在允许范围时抛错。
 *
 * @param sql 待校验语句（原样文本即可：判据是剥离字面量/注释后的表位置）
 * @param readCurrentSchema 取当前用户默认 schema
 * @param noun 报错里的主语（"脚本" / "语句"），影响可读性不影响判定
 * @param schemaLabel 该 schema 的**来源说明**——SQL 分析工具是在判"别人缓存条目编译时的 schema"，
 *                    沿用"当前用户默认 schema"会给出错误的事实描述
 */
export async function assertSqlReadScopes(
  sql: string,
  readCurrentSchema: CurrentSchemaReader,
  noun = '脚本',
  schemaLabel = '当前用户默认 schema',
): Promise<void> {
  if (!hasUnqualifiedTableRef(sql)) return;
  const schema = (await readCurrentSchema()) || '';
  if (schema === '') return;
  try {
    assertSchemaAllowedForCall(schema);
  } catch (e) {
    // 改写文案：该 schema 来自会话默认值、调用方从未写过它，直接上抛 core 的
    // 「schema "X" 不在允许列表」会让调用方无从对应；嵌入 hanaErrorMessage 使白名单
    // 枚举/配置指引始终与 core 同源（不在这里手抄一份）。
    throw new HanaBusinessError(
      `${noun}含未限定 schema 的表名，按${schemaLabel} "${schema}" 解析，而它不在服务端允许读取的范围内 —— ${hanaErrorMessage(e)}。` +
        '请把表名写成全限定名（SCHEMA."表"），或由部署方调整可读 schema 配置',
    );
  }
}

/** `scanXmlBaseTableSchemas` 的产物形状（`ReturnType` 取法避免在两层各写一份结构） */
export type XmlPayloadScan = ReturnType<typeof scanXmlBaseTableSchemas>;

/**
 * 一份**全量 XML 载荷**的读取范围兜底（基表 schema + SQL 脚本的限定名/未限定名），
 * 供所有「执行期才能看到内容」的入口共用：
 * - `hana_view_update` 的 xml / xmlFile / xmlGzipBase64 / xmlStage（统一在服务层执行前校验）；
 * - `hana_repo_import` 的 content / filePath（解析出的 XML；zip 仍按既有口径标注未扫描）。
 *
 * 为什么必须在执行期再扫一遍（与工具层规划重复）：规划期只对**参数里可见**的载荷做扫描；
 * filePath/xmlFile/xmlStage 这类内容到服务端才可见的载荷，规划期只能落 uncertain。不在执行期
 * 兜底，`<definition>` 里的限定 schema 引用就能绕过 HANA_READ_SCHEMA（与未限定表名绕过同一类）。
 *
 * `parsed=false` 时不做任何断言（畸形/非 XML 的拒绝由各入口自己的守卫负责：update 走
 * guardFullXmlUpdate，import 走 contentScanNote/fail-closed 判定）。
 */
export async function assertXmlReadScopesFromScan(
  scan: XmlPayloadScan,
  readCurrentSchema: CurrentSchemaReader,
  source: string,
): Promise<void> {
  if (!scan.parsed) return;
  // 基表/基视图数据源的 schemaName（静态可解析的读取面）
  for (const schema of scan.schemas) assertSchemaAllowedForCall(schema);
  for (const script of scan.scripts) {
    // 限定名：与工具层规划器同一判定（HANA_READ_SCHEMA）
    for (const schema of scanSqlSchemaRefs(script)) assertSchemaAllowedForCall(schema);
    // 未限定表名：按当前用户默认 schema 解析后再判（扫描器无从得知）
    await assertSqlReadScopes(script, readCurrentSchema, `${source} 的脚本`);
  }
}

/** 全量 XML 文本的读取范围兜底（解析 + 上述断言；解析不出时不猜、不拦） */
export async function assertXmlPayloadReadScopes(
  xml: string,
  readCurrentSchema: CurrentSchemaReader,
  source: string,
): Promise<void> {
  await assertXmlReadScopesFromScan(scanXmlBaseTableSchemas(xml), readCurrentSchema, source);
}
