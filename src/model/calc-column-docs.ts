/**
 * 计算列表达式/函数的官方文档知识入口（SAP Help Portal）。
 *
 * 为什么外置成链接而不是把函数表全塞进代码/提示：HANA 的 SQL 与 Column Engine 函数集随版本变化，
 * 内置方言判定只能覆盖常见写法。当激活报错不属于可自动纠正的方言错配、或自动切换表达式语言重写
 * 一次后仍未激活（多次尝试无果）时，回执带出这些官方链接，调用方可按官方口径核对语法与函数支持，
 * 而不是在有限的内置判定里反复试错、也不在服务端硬编码一整套会过时的函数文档。
 */

/** 外置知识链接（标题 + 官方文档 URL） */
export interface KnowledgeLink {
  title: string;
  url: string;
}

/** 计算列表达式/函数的官方文档链接（回执 knowledgeLinks 与规则 view_ops 同源） */
export const CALC_COLUMN_DOC_LINKS: readonly KnowledgeLink[] = [
  {
    title: 'SAP HANA Modeling Guide — Create Calculated Columns（SQL / Column Engine 表达式语言）',
    url: 'https://help.sap.com/docs/SAP_HANA_PLATFORM/e8e6c8142e60469bb401de5fdb6f7c00/5b9254316f854d0fbc3c326c88e8d2e8.html',
  },
  {
    title: 'SAP HANA Modeling Guide — Using Functions in Expressions',
    url: 'https://help.sap.com/docs/SAP_HANA_PLATFORM/52715f71adba4aaeb480d946c742d1f6/d770825bbb5710148ca7cd47cb086923.html',
  },
  {
    title: 'SAP HANA Modeling Guide — Using Column Engine Functions',
    url: 'https://help.sap.com/docs/SAP_HANA_PLATFORM/e8e6c8142e60469bb401de5fdb6f7c00/016dbd29f9244292b34ed9c9092127f8.html',
  },
  {
    title: 'SAP HANA Modeling Guide — Using SQL Functions',
    url: 'https://help.sap.com/docs/SAP_HANA_PLATFORM/e8e6c8142e60469bb401de5fdb6f7c00/f6b400c0e1ef449281815d1fb21aa502.html',
  },
];
