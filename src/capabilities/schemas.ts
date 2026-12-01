/**
 * 入参 schema 的共享片段（能力清单专用）。
 *
 * 与 `tools/common.ts` 的分工：**入参长什么样**归这里（清单声明用），
 * **返回长什么样**归 `tools/common.ts` 的 `toToolResult`（handler 用）。
 * 这样 `capabilities/` 不需要 import `tools/`（依赖方向硬约束，见 types.ts 头注）。
 *
 * 包名/对象名正则与 VIEW_KIND 等共享片段集中在这里：入参口径只有一种答案。
 */

import { z } from 'zod';
import { PACKAGE_ID_RE } from '../core/sql.js';
import { PREVIEW_FILTER_OPS } from '../core/preview-filter.js';
import { tagResource } from './resources.js';

/** 包名/对象名入参的统一描述前缀（字符集即 PACKAGE_ID_RE；写明约束，避免模型靠猜） */
const ID_CHARSET_PREFIX = '仅允许字母/数字/下划线/点/连字符';

/** 包名入参（工具入参的严格口径）：usage 写该处参数的语义（如「目标包名；须在可写范围内」） */
export function zPackageId(usage: string) {
  return z.string().regex(PACKAGE_ID_RE).describe(`${ID_CHARSET_PREFIX}；${usage}`);
}

/** 对象名入参（与包名同一白名单）：usage 写该处参数的语义（如「视图对象名（不含包名）」） */
export function zObjectName(usage: string) {
  return z.string().regex(PACKAGE_ID_RE).describe(`${ID_CHARSET_PREFIX}；${usage}`);
}

/** 视图类型（calculationview / attributeview / analyticview）：三个模块共用一份，避免枚举漂移 */
export const VIEW_KIND = z.enum(['calculationview', 'attributeview', 'analyticview']);

/** 筛选操作符合法值（单源在 core/preview-filter；数据预览与数据导出共用） */
export const PREVIEW_FILTER_OP = z.enum(PREVIEW_FILTER_OPS);

/**
 * 筛选条件项：zod 直接产出 PreviewFilter 形状（不写 as 断言，避免与服务层类型漂移）。
 * 值一律参数绑定，无需转义。
 */
export const PREVIEW_FILTER_ITEM = z.object({
  column: z.string().min(1).max(128).describe('筛选列名（大小写敏感，如 CUST_ID）'),
  op: PREVIEW_FILTER_OP.describe('操作符（= != < <= > >= LIKE）'),
  value: z.union([z.string(), z.number()]).describe('筛选值（参数绑定，无需转义）'),
});

/**
 * 仓库对象版本视角（读类工具共用）：
 * - active（默认）：已激活版本（_SYS_REPO.ACTIVE_OBJECT / ACTIVE_OBJECTCROSSREF）；
 * - inactive：未激活/有挂起改动的版本（_SYS_REPO.INACTIVE_OBJECT / INACTIVE_OBJECTCROSSREF）。
 * 默认值写在这里而不是各 handler：入参口径只有一种答案。
 */
export const VERSION_SCOPE = z.enum(['active', 'inactive']);

// ── 资源形参 ─────────────────────────────────────────────
//
// 下面三个构造器与普通入参的唯一区别是**带资源角色**（见 capabilities/resources.ts 的说明）：
// 规划器据此派生读/写范围，新增能力只要用对构造器，资源维度就自动成立，不靠人记得写 planner。
// 对外**零痕迹**（角色记在模块内 WeakMap，不进 JSON Schema）。

/**
 * 写入目标包（会写这个仓库包）。用它的参数进 `WritePlan.writePackages`，
 * 受 `HANA_WRITE_PACKAGES` 与调用方档案的双重约束。
 */
export function zWritePackageId(usage: string) {
  return tagResource(zPackageId(usage), 'writePackage');
}

/**
 * 只读引用的仓库包（读它里面的对象，不写）。进 `WritePlan.readPackages`——
 * 目前**只报告不拦截**（权限配置里没有"可读包"这一项，加白名单会破坏既有的跨包用法）。
 */
export function zReadPackageId(usage: string) {
  return tagResource(zPackageId(usage), 'readPackage');
}

/**
 * 只读的 schema（读该 schema 下的表/视图/元数据）。进 `WritePlan.readSchemas`，
 * 受 `HANA_READ_SCHEMA` 与调用方档案的约束（系统 schema 恒可读，无需配置）。
 *
 * 各处 schema 参数的**约束并不相同**（有的带 min/max、有的纯 string），故这里不提供构造器，
 * 由声明处用 `tagResource(z.string()…, 'readSchema')` 就地打标——**各处约束与描述保持不变**。
 * 声明处直接 `import { tagResource } from './resources.js'` 即可，不在此二次导出。
 */
