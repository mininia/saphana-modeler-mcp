import type { RuleObject } from './index.js';

/**
 * 建模基础规则（仓库/运行时布局与对象类型补充）。
 *
 * 服务定位、对象类型清单、命名与引用约定、写操作顺序、工具面入口已常驻 SERVER_INSTRUCTIONS
 * （src/server.ts）——这里只保留**不在常驻文本里**的背景事实（XML 存储、BIMC 元数据、
 * 废弃类型说明、能力命名），避免与 instructions 重复建设。
 */

export const modelBasicsRules: readonly RuleObject[] = [
  {
    id: 'model_basics',
    title: '建模基础：仓库/运行时布局与对象类型补充',
    detail: [
      '仓库/运行时布局：设计时对象以 **XML** 存储于 _SYS_REPO 仓库（Package 组织）；激活后生成运行时列视图到',
      '_SYS_BIC schema；建模元数据可查 _SYS_BI.BIMC_*；对象血缘走 _SYS_REPO.ACTIVE_OBJECTCROSSREF（已激活）与',
      'INACTIVE_OBJECTCROSSREF（未激活/挂起）——血缘口径见规则 metadata_graph。',
      '',
      '对象类型补充：virtualtable（虚拟表）、decisiontable（决策表）；calculationview 是图形化节点模型',
      '（HANA 2.0 推荐）；attributeview / analyticview 分别是主数据维度/星型模型，HANA 2.0 已标记废弃、',
      '仅存量支持；analyticprivilege 是数据访问权限；procedure 是 SQLScript 过程。',
      '',
      '能力命名：hana_system_*（系统信息）、hana_metadata_*（只读元数据）、hana_package_*（包）、',
      'hana_data_preview（数据预览）、hana_view_*（建模写操作）——名称是能力 id，一律经 hana_invoke 调用。',
    ].join('\n'),
    tools: [
      'hana_system_get_info',
      'hana_metadata_get_view',
      'hana_metadata_list_fields',
      'hana_metadata_get_field_logic',
      'hana_metadata_where_used',
      'hana_package_list',
      'hana_data_preview',
      'hana_view_create',
    ],
  },
];
