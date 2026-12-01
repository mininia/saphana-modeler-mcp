/**
 * 数据预览/导出的筛选条件形状与操作符合法值（**纯叶子常量**，无任何 import）。
 *
 * 为什么放在 core：同一组值同时被三处消费——工具入参 schema（`capabilities/schemas.ts` 的
 * zod enum）、服务侧 SQL 构造与校验（`services/preview.service.ts` 的 `buildWhere`）、
 * 数据导出的类型（`capabilities/data-export-target.ts`）。放在服务层会让 `capabilities/`
 * 反向 import `services/`（清单加载连带服务实现）；放在 core 后两边都只依赖叶子。
 *
 * 操作符直接拼进 SQL 文本（列名/值仍走校验与参数绑定）：新增操作符必须同时确认服务侧的
 * 白名单与 SQL 方言，不要只改这里。
 */

/** 支持的筛选操作符（AND 连接；值一律参数绑定） */
export const PREVIEW_FILTER_OPS = ['=', '!=', '<', '<=', '>', '>=', 'LIKE'] as const;

/** 操作符字面量联合（服务侧 `op` 类型与 schema 枚举共用） */
export type PreviewFilterOp = (typeof PREVIEW_FILTER_OPS)[number];

/** 单个筛选条件（列名大小写敏感；值由驱动参数绑定） */
export interface PreviewFilter {
  column: string;
  op: PreviewFilterOp;
  value: string | number;
}
