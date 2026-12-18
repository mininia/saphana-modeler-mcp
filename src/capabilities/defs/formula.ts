/**
 * 公式函数查询补充能力（归入 modeling 分类，作为 CV 写公式的辅助；不混入 hana_system_get_info）。
 *
 * 归入 modeling 分类承载公式函数查询，不混入 hana_system_get_info；kind='write' 与创建/修改 CV 的写工具共享
 * HANA_TOOL_GROUPS=write 权限组（只读部署 / 仅 read 组下不可见）。纯静态快照查询，不访问 HANA，
 * effects.mutates='none' + 空资源计划（planReadless，不声明写包，不会被写边界 boundary_off 误拦）。
 */

import { z } from 'zod';
import { planReadless } from '../planners.js';
import { cap, type Capability } from '../types.js';

/** 跨字段校验：formula 模式与查询过滤互斥；搜索模式至少给一个过滤条件（纯函数，preflight 用） */
export function validateCalcFunctionQueryArgs(args: {
  name?: string;
  pattern?: string;
  engine?: 'SQL' | 'COLUMN_ENGINE';
  group?: string;
  formula?: string;
}): { message: string; hint: string } | undefined {
  const hasFormula = typeof args.formula === 'string' && args.formula.trim() !== '';
  const hasFilter =
    (args.name !== undefined && args.name.trim() !== '') ||
    (args.pattern !== undefined && args.pattern.trim() !== '') ||
    args.engine !== undefined ||
    (args.group !== undefined && args.group.trim() !== '');
  if (hasFormula && hasFilter) {
    return {
      message: 'formula 检查模式与 name/pattern/engine/group 过滤互斥：二选一。',
      hint: '检查公式只传 formula；查函数清单传 name/pattern/engine/group（列全部用 pattern="*"）',
    };
  }
  if (!hasFormula && !hasFilter) {
    return {
      message: '需要至少提供 name / pattern / engine / group / formula 之一。',
      hint: '查支持与语法用 name 或 pattern（如 pattern="LEFT"、pattern="TO_*"、pattern="*"）；写公式前自查用 formula',
    };
  }
  return undefined;
}

export const formulaCapabilities = {
  hana_calc_function_lookup: cap({
    id: 'hana_calc_function_lookup',
    category: 'modeling',
    // 与创建/修改 CV 的写工具共享 HANA_TOOL_GROUPS=write 权限组；实际只读静态快照（不访问 HANA）
    kind: 'write',
    effects: {
      plan: () => planReadless('hana_calc_function_lookup'),
      destructive: false,
      idempotent: true,
      mutates: 'none',
    },
    routing: {
      intent: '查询计算列表达式语言（SQL / COLUMN_ENGINE）支持的函数、语法模板，或静态检查公式里的函数调用',
      whenToUse: [
        '写 add_calculated_column 公式前确认函数属于哪种表达式语言、语法怎么写',
        '拿到公式直接检查：已知/未知/实测不支持函数 + 建议的 expressionLanguage',
        '激活报错提到某函数时核对前端模型归属与实测支持',
      ],
      notFor: [
        '不是数据库用户自定义函数目录（SYS.FUNCTIONS 走元数据工具）',
        '不访问 HANA、不验证列引用与最终激活结果（激活失败看 activationDiagnosis）',
      ],
      priority: 'primary',
      exampleArgs: { pattern: 'LEFT', engine: 'SQL' },
      returns: [
        'items[]：name / group / frontendEngines / engines / syntax{SQL,COLUMN_ENGINE} / verified(support,note) / source',
        'formula 模式另给 formulaCheck：calledFunctions / unknownFunctions / unsupportedFunctions / mixedLanguage / suggestedLanguage / note',
        'limit 默认 20 最大 100；total 为命中总数，truncated 表示被截断',
      ],
    },
    preflight: (args) => {
      const rule = validateCalcFunctionQueryArgs(args as Parameters<typeof validateCalcFunctionQueryArgs>[0]);
      return rule ? { issues: [rule.message], hint: rule.hint } : undefined;
    },
    title: '查公式函数支持与语法（SQL / COLUMN_ENGINE）',
    description:
      '查询计算列/SQL 表达式函数的支持情况与语法模板，或静态检查一段公式里的函数调用。\n' +
      '内置 HANA IDE 表达式编辑器前端函数模型快照（SQL 103 / COLUMN_ENGINE 57，含 valuehelp 语法）与 实测修正：\n' +
      '支持按 name（精确）/pattern（子串或 * ? 通配）/engine/group（Conversion/String/Mathematical/Date/Misc/Extended）查询；\n' +
      '传 formula 时提取函数调用并回报已知/未知/实测两引擎不支持函数、是否混用方言与建议 expressionLanguage（不访问 HANA）。\n' +
      '结果静态、有界（limit 默认 20 最大 100，truncated 标注）；未知函数不等于一定不可用（可能是自定义函数），最终以激活为准。',
    inputSchema: z.object({
      name: z.string().min(1).max(128).optional().describe('精确函数名（大小写不敏感），如 TO_VARCHAR / leftstr'),
      pattern: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe('函数名子串或通配（* / ?，大小写不敏感），如 LEFT / TO_*；pattern="*" 列出全部（受 limit 限制）'),
      engine: z.enum(['SQL', 'COLUMN_ENGINE']).optional().describe('按支持引擎过滤（实测修正优先）'),
      group: z
        .string()
        .min(1)
        .max(32)
        .optional()
        .describe('按前端分组过滤：Conversion / String / Mathematical / Date / Misc / Extended'),
      formula: z
        .string()
        .min(1)
        .max(4000)
        .optional()
        .describe('要检查的表达式：提取函数调用并回报支持/语法/未知函数/建议方言（静态分析，不访问 HANA）'),
      limit: z.number().int().min(1).max(100).default(20).describe('返回条数上限（默认 20，最大 100）'),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }),
} satisfies Record<string, Capability<z.ZodType>>;
