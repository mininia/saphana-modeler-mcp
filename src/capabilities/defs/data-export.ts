/**
 * 数据（取数导出）清单条目：hana_data_export。
 *
 * 与 hana_data_preview 同属 `data` 分类 / read 分组（默认查询仍是 preview；本能力只在
 * **用户明确要求导出数据到文件**时调用）。HANA 侧只读（mutates=none）；本地文件写入不在
 * HANA 边界内，由服务层的「工作目录内相对路径 + 默认不覆盖 + 临时文件后 rename」约束。
 * readOnlyHint=false 仅因写本地文件；destructive=false。
 */

import { z } from 'zod';
import { cap, type Capability } from '../types.js';
import { planDataExport } from '../planners.js';
import { tagResource } from '../resources.js';
import { PREVIEW_FILTER_ITEM, zObjectName, zReadPackageId } from '../schemas.js';
import {
  EXPORT_CSV_MAX_ROWS,
  EXPORT_MAX_SHEETS,
  EXPORT_SHEET_TIMEOUT_MS,
  EXPORT_XLSX_MAX_DATA_ROWS,
} from '../../core/limits.js';
import { validateExportRequest, type ExportRequestInput } from '../data-export-target.js';

/** 单个数据集（sheet）的入参面；目标二选一由 preflight 判定 */
const SHEET = z.object({
  name: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'sheet 名（xlsx 工作表名 / CSV 文件名片段）；省略时按目标名派生。xlsx 最多 31 字符且不能含 : \\ / ? * [ ]；' +
        'CSV 按 Windows 文件名规则校验。显式名非法或重复会直接报错（不静默改写）',
    ),
  packageId: zReadPackageId('视图目标：包名，层级用 . 分隔，如 ZDEMO.ZDEMO01').optional(),
  objectName: zObjectName('视图目标：已激活视图对象名，如 ZDEMO11（不含包名）').optional(),
  schema: tagResource(
    z
      .string()
      .trim()
      .max(127)
      .optional()
      .describe('表目标：表/视图所在 schema（须在读范围内，如 SAPABAP1；与 table 成对提供）'),
    'readSchema',
  ),
  table: z.string().min(1).max(256).optional().describe('表目标：表或视图名，如 /BIC/AZDEMO001'),
  columns: z
    .array(z.string().min(1).max(128))
    .max(200)
    .optional()
    .describe('投影列（缺省 = 全部列）；列名大小写敏感，逐列加双引号'),
  filter: z.array(PREVIEW_FILTER_ITEM).optional().describe('筛选条件（AND 连接、值参数绑定）'),
  parameters: z
    .record(z.string(), z.string())
    .optional()
    .describe('VIRTUAL 视图输入参数（WITH PARAMETERS PLACEHOLDER）；表目标不接受'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(EXPORT_CSV_MAX_ROWS)
    .optional()
    .describe(
      '该 sheet 的显式行数上限；省略=导出全部（xlsx 上限 ' +
        EXPORT_XLSX_MAX_DATA_ROWS +
        ' 行、CSV 上限 ' +
        EXPORT_CSV_MAX_ROWS +
        ' 行，超出即整体失败）。显式 limit 截断会在结果里标 truncated=true',
    ),
});

export const dataExportCapabilities = {
  hana_data_export: cap({
    id: 'hana_data_export',
    category: 'data',
    kind: 'read',
    effects: { plan: planDataExport, destructive: false, idempotent: true, mutates: 'none' },
    routing: {
      intent: '把视图/表数据导出为本地文件（多 sheet Excel / CSV）',
      whenToUse: [
        '用户**明确要求导出数据**到文件（说“导出/保存为 Excel/CSV/文件”）',
        '需要把多个查询结果放进一个 Excel 工作簿的不同 sheet',
        '数据量较大，需要 CSV 而不是有限的预览行',
      ],
      notFor: [
        '只是查看/抽样数据：用 hana_data_preview（默认查询通道，只把少量行读进上下文）',
        '用户没有明确要求导出时不要主动调用本能力',
        '权限/可达性验证：用 hana_data_preview_diagnose',
      ],
      priority: 'fallback',
      requires: '本地文件系统可写（服务器工作目录内）；目标文件默认不可覆盖',
      exampleArgs: {
        format: 'xlsx',
        filePath: 'export/ZDEMO.xlsx',
        sheets: [{ name: 'ZDEMO11', packageId: 'ZDEMO.ZDEMO01', objectName: 'ZDEMO11' }],
      },
      returns: [
        'data.files：实际写出的本地文件（绝对路径；xlsx 1 个，CSV 每个 sheet 1 个）',
        'data.sheets[]：每个 sheet 的 name/target/列数/行数/truncated/耗时（CSV 另含该文件 bytes）',
        'data.totalRows / data.totalBytes / data.elapsedMs / data.truncated；显式 limit 截断时 notes[] 有说明',
      ],
      constraints: [
        '视图目标直查 _SYS_BIC（需已激活）；表目标的 schema 进读范围判定',
        'xlsx 单 sheet ≤ ' + EXPORT_XLSX_MAX_DATA_ROWS + ' 数据行；CSV ≤ ' + EXPORT_CSV_MAX_ROWS + ' 行',
        'filePath 仅服务器工作目录内的相对路径；默认拒绝覆盖已有文件（overwrite=true 才覆盖）',
      ],
    },
    preflight: (args) => validateExportRequest(args as ExportRequestInput),
    title: '数据导出（多 sheet Excel / CSV）',
    description:
      '数据导出：把视图/表数据写成**本地文件**。format=xlsx（缺省）时多个 sheets 进同一个工作簿；format=csv 时每个数据集一个文件（UTF-8 带 BOM，Excel 可直接打开）。\n' +
      '**仅在用户明确要求导出数据时调用**；普通查看/抽样数据一律用 hana_data_preview（默认查询通道）。\n' +
      '每个 sheet 目标二选一：已激活视图 packageId+objectName（直查 _SYS_BIC），或表 schema+table；支持 columns 投影、filter（AND 连接、值参数绑定）、parameters（仅 VIRTUAL 视图）、limit（显式行数上限）。不支持 node 节点预览导出。\n' +
      'filePath 只接受服务器工作目录内的相对路径（绝对路径与 .. 拒绝）；默认拒绝覆盖已有文件（overwrite=true 才覆盖）。\n' +
      'xlsx 单 sheet 上限 ' +
      EXPORT_XLSX_MAX_DATA_ROWS +
      ' 数据行；CSV 单 sheet 硬上限 ' +
      EXPORT_CSV_MAX_ROWS +
      ' 行（未给 limit 且超限 ⇒ 整体失败、零输出；显式 limit 截断在 sheets[].truncated 如实标注）。CSV 多 sheet 生成 <filePath去.csv>.<sheet名>.csv。\n' +
      '长导出会占住一个池连接（单 sheet 语句超时 ' +
      EXPORT_SHEET_TIMEOUT_MS / 60_000 +
      ' 分钟）；调用方应先用 filter/limit 收敛范围。细则见 rules=data_export。',
    inputSchema: z.object({
      format: z
        .enum(['xlsx', 'csv'])
        .default('xlsx')
        .describe('xlsx=多 sheet 工作簿（默认）；csv=每个数据集一个 CSV 文件（大文件用）'),
      filePath: z
        .string()
        .min(1)
        .max(1000)
        .describe(
          '本地落盘路径：只接受服务器工作目录内的相对路径（绝对路径与 .. 一律拒绝）；' +
            'xlsx 须以 .xlsx 结尾；csv 单 sheet 即该文件、多 sheet 用其去 .csv 后缀作前缀',
        ),
      overwrite: z.boolean().default(false).describe('false（默认）=目标文件已存在即拒绝；true=覆盖'),
      sheets: z
        .array(SHEET)
        .min(1)
        .max(EXPORT_MAX_SHEETS)
        .describe(`数据集列表（最多 ${EXPORT_MAX_SHEETS} 个）；每个 sheet 独立指定目标与可选筛选/limit`),
    }),
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false, destructiveHint: false },
  }),
} satisfies Record<string, Capability<z.ZodType>>;
