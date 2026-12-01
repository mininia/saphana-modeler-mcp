/**
 * 上下文句柄（`contextHandle`）——MCP 2026-07-28 的显式状态句柄模式（SEP-2567）。
 *
 * 背景：MCP 已删除协议级会话；跨请求状态必须由客户端在每次请求里回传一个显式标识。
 * 之前的 `contextToken` 把环境/代际/披露集合塞进 200–310 字符的自包含签名串，模型在长上下文
 * 里会重建/改写它（日志中 22/28 次失败是 invalid，其中一个会话连续 19 次把 `mr` 抄错一个字符）。
 *
 * 现在的形态：
 * - `hana_tool_search`（contract/goal）铸造一个短、不透明、无结构的句柄：`ctx_` + 22 字符
 *   base64url（16 字节 CSPRNG，128-bit）；服务端保存完整记录。
 * - `hana_invoke` 原样回传句柄；服务端按 `(principal, handle)` 查表并校验环境/代际/策略/清单，
 *   披露集合与过期都从记录读取。
 * - 持有句柄**不是授权**：每次 invoke 仍走 `authorizeCall`。HTTP 下按 clientId 隔离；stdio
 *   一个进程一个客户端，principal 为 `local`。
 *
 * 生命周期：空闲 30 分钟滑动续期，绝对上限 8 小时；服务重启即失效（与旧 token 的进程随机
 * 密钥一致），客户端重新 contract 即可。多副本 HTTP 需要共享 store 或 sticky routing；
 * 本模块默认内存实现，与当前 per-process 语义一致。
 */

import { randomBytes } from 'node:crypto';
import { currentClientId } from './request-context.js';

/** 句柄前缀：与旧签名 token 区分，也便于日志/排障 */
export const CONTEXT_HANDLE_PREFIX = 'ctx_';

/** 空闲过期（滑动）：每次成功解析都会续期 */
export const CONTEXT_HANDLE_IDLE_TTL_MS = 30 * 60_000;

/** 绝对上限：无论是否活跃，创建后 8 小时必须重新 contract */
export const CONTEXT_HANDLE_ABSOLUTE_TTL_MS = 8 * 60 * 60_000;

/** 句柄格式：`ctx_` + 22 字符 URL-safe base64（16 字节 = 128-bit 随机，无填充） */
const HANDLE_PATTERN = /^ctx_[A-Za-z0-9_-]{22}$/;

/** 每个 principal 的活跃句柄上限；超出时淘汰最久未用的 */
export const CONTEXT_HANDLE_MAX_PER_PRINCIPAL = 64;

/** 全进程活跃句柄上限；超出时淘汰最久未用的 */
export const CONTEXT_HANDLE_MAX_TOTAL = 4096;

/** stdio / 无身份上下文时的 principal 名 */
export const CONTEXT_HANDLE_LOCAL_PRINCIPAL = 'local';

export interface ContextHandleRecord {
  principal: string;
  /** 本次披露的能力集合（排序去重） */
  toolIds: string[];
  profileId: string;
  envKey: string;
  epoch: number;
  policyRev: string;
  manifestRev: string;
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
}

export interface IssueContextHandleInput {
  profileId: string;
  envKey: string;
  epoch: number;
  policyRev: string;
  manifestRev: string;
  /** 本次披露的能力集合；discover 不签发句柄 */
  toolIds: readonly string[];
  /** 测试注入；默认 Date.now() */
  now?: number;
  /** 测试/特殊部署注入；默认当前请求 clientId，stdio 为 local */
  principal?: string;
}

export interface IssuedContextHandle {
  handle: string;
  expiresAt: number;
}

export interface ContextHandleCheckInput {
  profileId: string;
  envKey: string;
  epoch: number;
  policyRev: string;
  manifestRev: string;
  /** 测试注入；默认 Date.now() */
  now?: number;
  /** 测试/特殊部署注入；默认当前请求 clientId，stdio 为 local */
  principal?: string;
}

export type ContextHandleReason =
  'malformed' | 'unknown' | 'expired' | 'profile' | 'environment' | 'epoch' | 'policy' | 'manifest';

export type ContextHandleVerdict =
  { ok: true; payload: ContextHandleRecord; expiresAt: number } | { ok: false; reason: ContextHandleReason };

/** 进程内句柄表：key = principal + NUL + handle（principal 不含 NUL） */
const store = new Map<string, ContextHandleRecord>();

function principalOf(explicit?: string): string {
  return explicit ?? currentClientId() ?? CONTEXT_HANDLE_LOCAL_PRINCIPAL;
}

function keyOf(principal: string, handle: string): string {
  return `${principal}\u0000${handle}`;
}

function newHandle(): string {
  return CONTEXT_HANDLE_PREFIX + randomBytes(16).toString('base64url');
}

/** 惰性清扫：mint 时顺带删除已过期记录；resolve 命中过期会单独删。 */
function sweep(now: number): void {
  for (const [key, record] of store) {
    if (record.expiresAt <= now) store.delete(key);
  }
}

function oldestKey(predicate: (record: ContextHandleRecord) => boolean): string | undefined {
  let key: string | undefined;
  let lastUsedAt = Infinity;
  for (const [candidateKey, record] of store) {
    if (!predicate(record)) continue;
    if (record.lastUsedAt < lastUsedAt) {
      lastUsedAt = record.lastUsedAt;
      key = candidateKey;
    }
  }
  return key;
}

/** 容量护栏：先按 principal，再按全局；都淘汰最久未用的有效记录。 */
function enforceCapacity(principal: string): void {
  let principalCount = 0;
  for (const record of store.values()) {
    if (record.principal === principal) principalCount++;
  }
  while (principalCount >= CONTEXT_HANDLE_MAX_PER_PRINCIPAL) {
    const key = oldestKey((record) => record.principal === principal);
    if (key === undefined) break;
    store.delete(key);
    principalCount--;
  }
  while (store.size >= CONTEXT_HANDLE_MAX_TOTAL) {
    const key = oldestKey(() => true);
    if (key === undefined) break;
    store.delete(key);
  }
}

/** 铸造句柄并写入记录。无需 I/O。 */
export function mintContextHandle(input: IssueContextHandleInput): IssuedContextHandle {
  const now = input.now ?? Date.now();
  const principal = principalOf(input.principal);
  sweep(now);
  enforceCapacity(principal);
  const handle = newHandle();
  const expiresAt = now + CONTEXT_HANDLE_IDLE_TTL_MS;
  store.set(keyOf(principal, handle), {
    principal,
    toolIds: [...new Set(input.toolIds)].sort(),
    profileId: input.profileId,
    envKey: input.envKey,
    epoch: input.epoch,
    policyRev: input.policyRev,
    manifestRev: input.manifestRev,
    createdAt: now,
    lastUsedAt: now,
    expiresAt,
  });
  return { handle, expiresAt };
}

/**
 * 解析并校验句柄。顺序固定：格式 → 存在 → 过期 → 档案 → 环境 → 代际 → 策略 → 清单。
 * 成功时滑动续期（不超过绝对上限），返回的记录供调用方做披露集合校验。
 */
export function resolveContextHandle(handle: string, current: ContextHandleCheckInput): ContextHandleVerdict {
  if (!HANDLE_PATTERN.test(handle)) return { ok: false, reason: 'malformed' };
  const now = current.now ?? Date.now();
  const principal = principalOf(current.principal);
  const key = keyOf(principal, handle);
  const record = store.get(key);
  // 不存在与「存在但换了 principal」同形：不向调用方泄漏句柄是否存在。
  if (!record) return { ok: false, reason: 'unknown' };
  if (record.expiresAt <= now) {
    store.delete(key);
    return { ok: false, reason: 'expired' };
  }
  if (record.profileId !== current.profileId) return { ok: false, reason: 'profile' };
  if (record.envKey !== current.envKey) return { ok: false, reason: 'environment' };
  if (record.epoch !== current.epoch) return { ok: false, reason: 'epoch' };
  if (record.policyRev !== current.policyRev) return { ok: false, reason: 'policy' };
  if (record.manifestRev !== current.manifestRev) return { ok: false, reason: 'manifest' };
  record.lastUsedAt = now;
  record.expiresAt = Math.min(now + CONTEXT_HANDLE_IDLE_TTL_MS, record.createdAt + CONTEXT_HANDLE_ABSOLUTE_TTL_MS);
  if (record.expiresAt <= now) {
    store.delete(key);
    return { ok: false, reason: 'expired' };
  }
  return { ok: true, payload: record, expiresAt: record.expiresAt };
}

/** 句柄是否包含该能力（披露集合校验）。 */
export function handleDiscloses(record: ContextHandleRecord, capabilityId: string): boolean {
  return record.toolIds.includes(capabilityId);
}

/**
 * 清空句柄表。仅供测试与进程内重置；生产重启进程即自然清空。
 */
export function resetContextHandles(): void {
  store.clear();
}

/** 当前活跃句柄数（测试/诊断用）。 */
export function contextHandleCount(): number {
  return store.size;
}
