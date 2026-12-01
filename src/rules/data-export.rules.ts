import type { RuleObject } from './index.js';
import {
  EXPORT_CSV_MAX_ROWS,
  EXPORT_SHEET_TIMEOUT_MS,
  EXPORT_XLSX_MAX_CELL_CHARS,
  EXPORT_XLSX_MAX_DATA_ROWS,
} from '../core/limits.js';

/**
 * 数据导出规则（多 sheet Excel / CSV / 上限与落盘口径）。
 *
 * 正文覆盖：调用时机（只在明确要求导出时）、两种格式的文件形态、行数与单元格上限、
 * 截断语义、filePath/overwrite/临时文件落盘、长导出的池占用、CSV 公式注入提醒。
 */

export const dataExportRules: readonly RuleObject[] = [
  {
    id: 'data_export',
    title: '数据导出：多 sheet Excel / 大文件 CSV',
    detail: [
      '数据导出（hana_data_export）只服务于「用户**明确要求**把数据导出到文件」；普通查看/抽样用 hana_data_preview。',
      '',
      '格式：format=xlsx（默认）把多个 sheets 写进一个工作簿（sheet 名默认按目标派生；显式 name 严格校验，重复/非法直接报错、不静默改名）；',
      'format=csv 每个数据集一个文件（单 sheet 即 filePath；多 sheet 为 <filePath去.csv>.<sheet名>.csv），UTF-8 带 BOM、CRLF。',
      '',
      '上限：xlsx 单 sheet ≤ ' +
        EXPORT_XLSX_MAX_DATA_ROWS +
        ' 数据行（Excel 上限减表头）；CSV 单 sheet 硬上限 ' +
        EXPORT_CSV_MAX_ROWS +
        ' 行。',
      '未显式 limit 且超限 ⇒ 整次失败、零输出（不静默截断）；显式 limit 截断 ⇒ sheets[].truncated=true，notes 说明还有更多行。',
      'xlsx 单格文本上限 ' +
        EXPORT_XLSX_MAX_CELL_CHARS +
        ' 字符，超过报 export_cell_too_long——该列是长文本时改用 CSV。',
      '',
      '落盘：filePath 只接受服务器工作目录内的相对路径（绝对路径与 .. 拒绝）；默认拒绝覆盖已有文件（overwrite=true 才覆盖）；',
      '先写同目录临时文件、全部成功后 rename，失败不留半成品。',
      '导出是长语句：单 sheet 语句超时 ' +
        EXPORT_SHEET_TIMEOUT_MS / 60_000 +
        ' 分钟，期间占用一个池连接；先用 filter/limit 收敛。不支持 node 节点预览导出，也不支持 async 后台任务。',
      '',
      'CSV 文本按原值写出（不做 Excel 公式防注入）：对不可信来源的数据，用文本编辑器/导入向导打开，不要让 Excel 直接双击执行公式。',
    ].join('\n'),
    tools: ['hana_data_export'],
  },
];
