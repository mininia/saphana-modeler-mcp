/**
 * SDA / 虚拟表规则层（纯函数、零 I/O）：入参校验、默认命名、CREATE VIRTUAL TABLE 语句拼装。
 *
 * 与 `services/sda.service.ts` 的分工：
 * - 工具层先调用本模块把可恢复的参数问题变成中文硬错误（不碰数据库）；
 * - 服务层再调用同一份校验作为防御纵深（绕过工具层直调服务也不会漏判）。
 *
 * 标识符一律经 `quoteIdentifier` 双引号包裹后再拼进 DDL（值本身不可参数化）；
 * 校验只做字符集/长度/形状约束，真正的访问边界由 HANA 账号权限决定
 * （admin 组能力，不经过仓库写包边界与 HANA_READ_SCHEMA 读取白名单）。
 */

import { HanaBusinessError } from '../core/errors.js';
import { isSafeRuntimeName, isSafeToolSchemaId, isSafeToolTableName, quoteIdentifier } from '../core/sql.js';

/** 本地 schema / 虚拟表名的 HANA 标识符长度上限 */
export const SDA_MAX_LOCAL_IDENTIFIER_LEN = 127;
/** 远端源/远端库/远端 owner/远端表名（remote_location_clause 内的远端标识符）长度上限 */
export const SDA_MAX_REMOTE_IDENTIFIER_LEN = 256;

/** 无 database 的远端源在 HANA 语法里使用带引号的字面占位 `"NULL"`（Oracle 等） */
export const SDA_NULL_DATABASE = 'NULL';

/** 远端对象坐标（均已校验，SQL 拼装直接使用） */
export interface VirtualTableLocation {
  schema: string;
  virtualTableName: string;
  remoteSource: string;
  /** 已完成归一化：无 database 时为 {@link SDA_NULL_DATABASE}（拼进 SQL 会带引号） */
  remoteDatabase: string;
  remoteSchema: string;
  remoteTable: string;
}

/** 工具入参（`hana_virtual_table_create`） */
export interface CreateVirtualTableInput {
  schema: string;
  virtualTableName?: string;
  remoteSource: string;
  remoteSchema?: string;
  remoteDatabase?: string;
  remoteTable: string;
}

/** 校验/归一化后的入参（remoteSchema 可缺省：由服务层决定是否自动解析） */
export interface NormalizedCreateVirtualTableInput {
  schema: string;
  virtualTableName: string;
  /** true = virtualTableName 是派生出来的（入参未提供），回执用于如实标注 */
  virtualTableNameDerived: boolean;
  remoteSource: string;
  remoteSchema?: string;
  /** 原始归一化后的 database 值；undefined = 入参未提供（服务层可按解析结果/默认值补全） */
  remoteDatabase?: string;
  remoteTable: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; message: string; hint?: string };

const trimmed = (v: string | undefined): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
};

/**
 * remoteDatabase 归一化：空/NULL/<NULL>（大小写不敏感）→ `"NULL"`（无 database 的远端源占位）。
 * 其余值原样（去首尾空白）。
 */
export function normalizeRemoteDatabaseName(raw: string | undefined): string {
  const t = trimmed(raw);
  if (t === undefined) return SDA_NULL_DATABASE;
  const upper = t.toUpperCase();
  if (upper === 'NULL' || upper === '<NULL>') return SDA_NULL_DATABASE;
  return t;
}

/**
 * 默认虚拟表名：沿用该库既有命名约定 `<remoteSource>_<remoteTable>`
 * （如 remote source SDA_X + 远端表 T → SDA_X_T）。超长时由校验给出可恢复错误，不静默截断。
 */
export function deriveVirtualTableName(remoteSource: string, remoteTable: string): string {
  return `${remoteSource}_${remoteTable}`;
}

function validateLocalSchema(raw: string): ValidationResult<string> {
  const schema = raw.trim();
  if (!isSafeToolSchemaId(schema)) {
    return {
      ok: false,
      message: `非法的 schema 名：${raw}。只允许字母/数字/下划线/美元符/井号，且不以数字开头（无需加引号）`,
    };
  }
  return { ok: true, value: schema };
}

function validateLocalVirtualTableName(raw: string): ValidationResult<string> {
  const name = raw.trim();
  if (!isSafeToolTableName(name)) {
    return {
      ok: false,
      message: `非法的虚拟表名：${raw}。只允许字母/数字/下划线/美元符/井号/斜杠，且不以数字开头（无需加引号）`,
    };
  }
  if (name.length > SDA_MAX_LOCAL_IDENTIFIER_LEN) {
    return {
      ok: false,
      message: `虚拟表名过长：${name.length} > ${SDA_MAX_LOCAL_IDENTIFIER_LEN} 字符（${name}）`,
      hint: '请改用更短的 virtualTableName，或通过显式表名控制长度',
    };
  }
  return { ok: true, value: name };
}

function validateRemoteIdentifier(raw: string, label: string): ValidationResult<string> {
  const v = raw.trim();
  if (v.length === 0) {
    return { ok: false, message: `${label}不能为空` };
  }
  if (v.length > SDA_MAX_REMOTE_IDENTIFIER_LEN) {
    return {
      ok: false,
      message: `${label}过长：${v.length} > ${SDA_MAX_REMOTE_IDENTIFIER_LEN} 字符`,
    };
  }
  // 远端标识符与运行时对象名同一套字符集（会再经双引号包裹；这里是防呆/防注入的纵深防御）
  if (!isSafeRuntimeName(v)) {
    return {
      ok: false,
      message: `${label} "${raw}" 含非法字符（仅允许字母/数字/下划线/美元符/井号/点/斜杠/连字符），已拒绝`,
    };
  }
  return { ok: true, value: v };
}

/**
 * 校验并归一化 `hana_virtual_table_create` 入参。
 *
 * 不校验远端对象是否存在（那需要 I/O），也不决定 remoteSchema/remoteDatabase 的最终值
 * （省略 remoteSchema 时由服务层浏览 remote source 对象清单解析）。
 */
export function validateCreateVirtualTableInput(
  input: CreateVirtualTableInput,
): ValidationResult<NormalizedCreateVirtualTableInput> {
  const schemaRes = validateLocalSchema(input.schema ?? '');
  if (!schemaRes.ok) return schemaRes;

  const remoteSourceRes = validateRemoteIdentifier(input.remoteSource ?? '', 'remote source 名');
  if (!remoteSourceRes.ok) return remoteSourceRes;

  const remoteTableRes = validateRemoteIdentifier(input.remoteTable ?? '', '远端表名');
  if (!remoteTableRes.ok) return remoteTableRes;

  const remoteSchemaRaw = trimmed(input.remoteSchema);
  let remoteSchema: string | undefined;
  if (remoteSchemaRaw !== undefined) {
    const res = validateRemoteIdentifier(remoteSchemaRaw, '远端 schema/owner 名');
    if (!res.ok) return res;
    remoteSchema = res.value;
  }

  const remoteDatabaseRaw = trimmed(input.remoteDatabase);
  let remoteDatabase: string | undefined;
  if (remoteDatabaseRaw !== undefined) {
    const normalized = normalizeRemoteDatabaseName(remoteDatabaseRaw);
    // 占位值 NULL 无需做远端标识符字符集校验（它由归一化产生）；其余按远端标识符校验
    if (normalized !== SDA_NULL_DATABASE) {
      const res = validateRemoteIdentifier(normalized, '远端 database 名');
      if (!res.ok) return res;
      remoteDatabase = res.value;
    } else {
      remoteDatabase = SDA_NULL_DATABASE;
    }
  }

  const explicitName = trimmed(input.virtualTableName);
  let virtualTableName: string;
  let derived = false;
  if (explicitName !== undefined) {
    const res = validateLocalVirtualTableName(explicitName);
    if (!res.ok) return res;
    virtualTableName = res.value;
  } else {
    derived = true;
    const candidate = deriveVirtualTableName(remoteSourceRes.value, remoteTableRes.value);
    if (candidate.length > SDA_MAX_LOCAL_IDENTIFIER_LEN) {
      return {
        ok: false,
        message: `按 <remoteSource>_<remoteTable> 派生的虚拟表名过长（${candidate.length} > ${SDA_MAX_LOCAL_IDENTIFIER_LEN} 字符）：${candidate}`,
        hint: '请显式提供较短的 virtualTableName（≤127 字符）',
      };
    }
    const res = validateLocalVirtualTableName(candidate);
    if (!res.ok) return res;
    virtualTableName = res.value;
  }

  return {
    ok: true,
    value: {
      schema: schemaRes.value,
      virtualTableName,
      virtualTableNameDerived: derived,
      remoteSource: remoteSourceRes.value,
      ...(remoteSchema !== undefined ? { remoteSchema } : {}),
      ...(remoteDatabase !== undefined ? { remoteDatabase } : {}),
      remoteTable: remoteTableRes.value,
    },
  };
}

/**
 * 拼装 CREATE VIRTUAL TABLE 语句（语法 1：指向已存在的远端对象，不带 WITH REMOTE）。
 *
 * 所有标识符均经 `quoteIdentifier` 包裹（含 `"NULL"` 占位——HANA 语法里它也是带引号的段）。
 * 调用前应先经 {@link validateCreateVirtualTableInput}；本函数只负责拼装并做空值防御。
 */
export function buildCreateVirtualTableSql(loc: VirtualTableLocation): string {
  const parts: Array<[string, string]> = [
    ['schema', loc.schema],
    ['virtualTableName', loc.virtualTableName],
    ['remoteSource', loc.remoteSource],
    ['remoteDatabase', loc.remoteDatabase],
    ['remoteSchema', loc.remoteSchema],
    ['remoteTable', loc.remoteTable],
  ];
  for (const [label, value] of parts) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new HanaBusinessError(`生成 CREATE VIRTUAL TABLE 失败：${label} 为空`, 'INVALID_OBJECT_NAME');
    }
  }
  return (
    `CREATE VIRTUAL TABLE ${quoteIdentifier(loc.schema)}.${quoteIdentifier(loc.virtualTableName)} ` +
    `AT ${quoteIdentifier(loc.remoteSource)}.${quoteIdentifier(loc.remoteDatabase)}` +
    `.${quoteIdentifier(loc.remoteSchema)}.${quoteIdentifier(loc.remoteTable)}`
  );
}
