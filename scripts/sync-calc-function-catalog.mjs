#!/usr/bin/env node
/**
 * sync-calc-function-catalog.mjs —— 从 HANA 仓库同步「HANA IDE 表达式编辑器前端函数模型」快照。
 *
 * 数据源（只读 SQL；XS Classic 仓库对象）：
 *   - COLUMN_ENGINE: sap.hana.ide.common.plugin.expressioneditor.calcengineexpressioneditor.models
 *                    / defaultFunctionModel.json
 *   - SQL:           sap.hana.ide.common.plugin.expressioneditor.calcengineexpressioneditor.models.sqlExpressions
 *                    / sqlFunctionModel.json
 *
 * 产物：src/model/calc-function-catalog.ts（生成物，勿手改；人工实测修正在 calc-function-overrides.ts）。
 * 生成是确定性的（元数据取 HANA 版本与对象 VERSION_ID / ACTIVATED_AT / 交付单元，不含当前时间），
 * 因此 `--check` 可直接比对文件内容判断是否漂移。
 *
 * 用法：
 *   node scripts/sync-calc-function-catalog.mjs            # 从当前 HANA 环境重新生成
 *   node scripts/sync-calc-function-catalog.mjs --check    # 只检查是否与线上一致（漂移退出码 1）
 *   node scripts/sync-calc-function-catalog.mjs --raw-dir <目录>  # 额外落原始 JSON 供审阅
 *
 * 只读：仅 SELECT _SYS_REPO.ACTIVE_OBJECT / SYS.M_DATABASE，不写 HANA；唯一写入是重新生成仓库内 TS 文件。
 * 连接凭据来自环境变量或仓库 .env（与其它脚本同源）；不打印凭据。
 */

import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = join(ROOT, 'src/model/calc-function-catalog.ts');

const SOURCES = [
  {
    engine: 'COLUMN_ENGINE',
    packageId: 'sap.hana.ide.common.plugin.expressioneditor.calcengineexpressioneditor.models',
    objectName: 'defaultFunctionModel',
  },
  {
    engine: 'SQL',
    packageId: 'sap.hana.ide.common.plugin.expressioneditor.calcengineexpressioneditor.models.sqlExpressions',
    objectName: 'sqlFunctionModel',
  },
];

function die(message, code = 1) {
  console.error(`[catalog:sync] ${message}`);
  process.exit(code);
}

function loadEnv() {
  if (typeof process.loadEnvFile === 'function') {
    try {
      process.loadEnvFile(join(ROOT, '.env'));
    } catch {
      /* 无 .env：用进程环境变量 */
    }
  }
  if (!process.env.HANA_HOST || !process.env.HANA_USER || !process.env.HANA_PASSWORD) {
    die('缺少连接配置（HANA_HOST / HANA_USER / HANA_PASSWORD，或仓库 .env）；--check/同步需要连 HANA', 2);
  }
}

function parseFunctionModel(text, label) {
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error(`${label} 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!json || !json.functions || !Array.isArray(json.functions.data)) {
    throw new Error(`${label} 结构变化：缺少 functions.data 数组`);
  }
  const entries = [];
  const walk = (node, group) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child, node.label || node.id || group);
      return;
    }
    if (!node.id || typeof node.id !== 'string') return;
    const syntax =
      typeof node.valuehelp === 'string' && node.valuehelp.trim() !== '' ? node.valuehelp.trim() : node.label;
    if (typeof syntax !== 'string' || syntax.trim() === '') {
      throw new Error(`${label} 函数 ${node.id} 缺 valuehelp/label 语法`);
    }
    entries.push({
      name: node.id.toUpperCase(),
      group: String(group || 'Unknown').replace(/\s+Functions$/i, ''),
      syntax: syntax.trim(),
    });
  };
  for (const node of json.functions.data) walk(node, '');
  if (entries.length === 0) throw new Error(`${label} 解析出 0 个函数（结构变化或内容为空）`);
  const seen = new Set();
  for (const e of entries) {
    if (seen.has(e.name)) throw new Error(`${label} 函数名重复（忽略大小写）：${e.name}`);
    seen.add(e.name);
  }
  entries.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
  return entries;
}

const tsString = (value) => `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

function renderEntries(entries) {
  return entries.map((r) => `  ${r.name}: { group: ${tsString(r.group)}, syntax: ${tsString(r.syntax)} },`).join('\n');
}

function renderCatalog({ hanaVersion, columnsEngineEntries, sqlEntries, objectMetas }) {
  const metaObjects = objectMetas
    .map(
      (m) =>
        `    {\n` +
        `      engine: ${tsString(m.engine)},\n` +
        `      packageId: ${tsString(m.packageId)},\n` +
        `      objectName: ${tsString(m.objectName)},\n` +
        `      suffix: ${tsString(m.suffix)},\n` +
        `      versionId: ${m.versionId},\n` +
        `      activatedAt: ${tsString(m.activatedAt)},\n` +
        `      deliveryUnit: ${tsString(m.deliveryUnit)},\n` +
        `      duVersion: ${tsString(m.duVersion)},\n` +
        `    },`,
    )
    .join('\n');
  return `/**
 * HANA IDE 表达式编辑器前端内置函数模型快照（**生成物，勿手改**）。
 *
 * 由 \`scripts/sync-calc-function-catalog.mjs\` 从 HANA 仓库 \`_SYS_REPO.ACTIVE_OBJECT\` 读取：
 * - COLUMN_ENGINE：\`sap.hana.ide.common.plugin.expressioneditor.calcengineexpressioneditor.models / defaultFunctionModel.json\`
 * - SQL：\`...calcengineexpressioneditor.models.sqlExpressions / sqlFunctionModel.json\`
 *
 * 更新方式：\`npm run catalog:sync -- --check\` 看漂移 → \`npm run catalog:sync\` 重新生成 →
 * 对新增/变更函数实测并视情况更新 \`calc-function-overrides.ts\` → \`npm run check\`。
 *
 * 重要口径：这是**前端函数树的清单**，不是引擎支持面的完整证明。实测偏差记录在
 * \`calc-function-overrides.ts\`；方言判定与函数查询工具把两者合并（见 \`calc-function-lookup.ts\`）。
 */

export interface FrontendFunctionEntry {
  /** 前端函数分组（Conversion / String / Mathematical / Date / Misc） */
  group: string;
  /** 前端 valuehelp 语法模板（如 TO_VARCHAR(value)、leftstr(string, int)） */
  syntax: string;
}

/** 快照来源元数据（确定性：取自 HANA 版本与对象版本字段，不含同步时间） */
export const CALC_FUNCTION_CATALOG_META = {
  source: 'HANA IDE expression editor frontend models (_SYS_REPO.ACTIVE_OBJECT)',
  hanaVersion: ${tsString(hanaVersion)},
  objects: [
${metaObjects}
  ],
  counts: { columnEngine: ${columnsEngineEntries.length}, sql: ${sqlEntries.length} },
} as const;

/** 前端 SQL 表达式函数模型（函数名大写 → 分组 + 语法） */
export const SQL_FRONTEND_FUNCTIONS: Readonly<Record<string, FrontendFunctionEntry>> = {
${renderEntries(sqlEntries)}
};

/** 前端 COLUMN_ENGINE 表达式函数模型（函数名大写 → 分组 + 语法） */
export const COLUMN_ENGINE_FRONTEND_FUNCTIONS: Readonly<Record<string, FrontendFunctionEntry>> = {
${renderEntries(columnsEngineEntries)}
};
`;
}

function extractExistingNames(text) {
  const section = (marker, nextMarker) => {
    const start = text.indexOf(marker);
    if (start < 0) return [];
    const end = nextMarker ? text.indexOf(nextMarker, start) : text.length;
    return [...text.slice(start, end).matchAll(/^\s{2}([A-Za-z_][A-Za-z0-9_]*): \{ group:/gm)].map((m) => m[1]);
  };
  return {
    columnEngine: section('export const COLUMN_ENGINE_FRONTEND_FUNCTIONS', undefined),
    sql: section('export const SQL_FRONTEND_FUNCTIONS', 'export const COLUMN_ENGINE_FRONTEND_FUNCTIONS'),
  };
}

function diffNames(before, after) {
  const b = new Set(before);
  const a = new Set(after);
  return {
    added: [...a].filter((n) => !b.has(n)).sort(),
    removed: [...b].filter((n) => !a.has(n)).sort(),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const rawDirIdx = args.indexOf('--raw-dir');
  const rawDir = rawDirIdx >= 0 ? args[rawDirIdx + 1] : undefined;
  if (rawDirIdx >= 0 && !rawDir) die('--raw-dir 需要目录参数', 2);
  loadEnv();

  const hana = require('@sap/hana-client');
  const conn = hana.createConnection();
  try {
    conn.connect({
      serverNode: `${process.env.HANA_HOST}:${process.env.HANA_PORT}`,
      uid: process.env.HANA_USER,
      pwd: process.env.HANA_PASSWORD,
      encrypt: process.env.HANA_TLS === 'true',
    });
    const versionRows = conn.prepare('SELECT VERSION FROM SYS.M_DATABASE').exec([]);
    const hanaVersion = String(versionRows?.[0]?.VERSION ?? 'unknown');

    const parsed = [];
    for (const src of SOURCES) {
      const rows = conn
        .prepare(
          `SELECT PACKAGE_ID, OBJECT_NAME, OBJECT_SUFFIX, VERSION_ID, ACTIVATED_AT, DELIVERY_UNIT, DU_VERSION, CDATA
           FROM _SYS_REPO.ACTIVE_OBJECT
           WHERE PACKAGE_ID = ? AND OBJECT_NAME = ? AND OBJECT_SUFFIX = 'json'`,
        )
        .exec([src.packageId, src.objectName]);
      if (rows.length === 0) {
        throw new Error(
          `未找到 ${src.engine} 前端函数模型对象：${src.packageId}/${src.objectName}.json。` +
            '该环境可能不是 XS Classic（HANA Cloud / XSA 无此仓库包）或版本结构不同；已有快照保持不变。',
        );
      }
      if (rows.length > 1) throw new Error(`${src.packageId}/${src.objectName} 命中 ${rows.length} 行，预期 1 行`);
      const row = rows[0];
      const entries = parseFunctionModel(String(row.CDATA ?? ''), `${src.engine}/${src.objectName}`);
      if (rawDir) {
        mkdirSync(rawDir, { recursive: true });
        writeFileSync(join(rawDir, `${row.OBJECT_NAME}.json`), String(row.CDATA ?? ''));
      }
      parsed.push({
        engine: src.engine,
        entries,
        meta: {
          engine: src.engine,
          packageId: String(row.PACKAGE_ID),
          objectName: String(row.OBJECT_NAME),
          suffix: String(row.OBJECT_SUFFIX),
          versionId: Number(row.VERSION_ID),
          activatedAt: String(row.ACTIVATED_AT),
          deliveryUnit: String(row.DELIVERY_UNIT),
          duVersion: String(row.DU_VERSION),
        },
      });
    }

    const ce = parsed.find((p) => p.engine === 'COLUMN_ENGINE');
    const sql = parsed.find((p) => p.engine === 'SQL');
    const generated = renderCatalog({
      hanaVersion,
      columnsEngineEntries: ce.entries,
      sqlEntries: sql.entries,
      objectMetas: parsed.map((p) => p.meta),
    });

    const existing = existsSync(TARGET) ? readFileSync(TARGET, 'utf8') : '';
    const same = existing === generated;
    const oldNames = extractExistingNames(existing);
    const newNames = { columnEngine: ce.entries.map((e) => e.name), sql: sql.entries.map((e) => e.name) };
    const dCe = diffNames(oldNames.columnEngine, newNames.columnEngine);
    const dSql = diffNames(oldNames.sql, newNames.sql);
    const summary = (label, d) =>
      `${label}：新增 ${d.added.length}${d.added.length ? `（${d.added.join(', ')}）` : ''}；` +
      `删除 ${d.removed.length}${d.removed.length ? `（${d.removed.join(', ')}）` : ''}`;

    console.log(`[catalog:sync] HANA 版本 ${hanaVersion}`);
    console.log(`[catalog:sync] COLUMN_ENGINE ${ce.entries.length} 个 / SQL ${sql.entries.length} 个`);
    if (check) {
      if (same) {
        console.log('[catalog:sync] ✓ 快照与 HANA 一致（无漂移）');
        process.exitCode = 0;
      } else {
        console.log('[catalog:sync] ✗ 快照与 HANA 不一致：');
        console.log(`  ${summary('COLUMN_ENGINE', dCe)}`);
        console.log(`  ${summary('SQL', dSql)}`);
        console.log('[catalog:sync] 运行 npm run catalog:sync 重新生成后复核差异');
        process.exitCode = 1;
      }
      return;
    }
    if (same) {
      console.log('[catalog:sync] 快照已是最新，无需改写');
      return;
    }
    writeFileSync(`${TARGET}.tmp`, generated);
    renameSync(`${TARGET}.tmp`, TARGET);
    console.log('[catalog:sync] 已更新 src/model/calc-function-catalog.ts');
    console.log(`  ${summary('COLUMN_ENGINE', dCe)}`);
    console.log(`  ${summary('SQL', dSql)}`);
    if (rawDir) console.log(`[catalog:sync] 原始 JSON 已写入 ${rawDir}`);
    console.log('[catalog:sync] 下一步：对新增/变更函数复核实测（calc-function-overrides.ts）并运行 npm run check');
  } finally {
    try {
      conn.disconnect();
    } catch {
      /* ignore */
    }
  }
}

main().catch((e) => {
  console.error(`[catalog:sync] 失败：${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
