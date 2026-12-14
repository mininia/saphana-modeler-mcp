/**
 * 执行上下文：一次工具调用在**入口**创建一份不可变上下文，贯穿校验/授权/预检/
 * Provider 路由/连接/Task/审计。
 *
 * 与 `EnvironmentRuntime` 的分工：runtime 持有连接池与配置（可变状态），ExecutionContext
 * 只持有本次调用**钉住**的标识（requestId / principal / envKey / epoch / policyRev /
 * manifestRev / task）。异步续体自动继承；禁止中途重新读全局 active。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { EnvironmentRuntime } from '../config/environment-runtime.js';
import type { RequestIdentity } from './request-context.js';

export interface ExecutionContext {
  requestId: string;
  principal: { clientId?: string; profileId: string };
  envKey: string;
  epoch: number;
  policyRev: string;
  manifestRev: string;
  /**
   * 本次调用**授权时钉住**的有效可读 schema 追加项（全局 HANA_READ_SCHEMA ∩ 调用方档案；
   * 系统 schema 不在此列）。执行期对「规划期不可见的载荷」（xmlFile/xmlStage/导入 filePath）
   * 做读取范围兜底时按它判定，而不是重新读全局配置——否则档案的按调用方收窄会在执行期被绕过。
   * undefined = 未绑定（脚本/直调服务层），回退全局白名单。
   */
  readSchemas?: readonly string[];
  task?: { taskId: string; environment: string; epoch: number };
}

const storage = new AsyncLocalStorage<ExecutionContext>();

export interface CreateExecutionContextInput {
  identity?: Pick<RequestIdentity, 'clientId' | 'profileId'>;
  runtime?: EnvironmentRuntime;
  policyRev: string;
  manifestRev: string;
}

/** 入口创建上下文（纯函数；不读全局 active 之外的状态）。 */
export function createExecutionContext(input: CreateExecutionContextInput): ExecutionContext {
  return {
    requestId: randomUUID(),
    principal: {
      ...(input.identity?.clientId ? { clientId: input.identity.clientId } : {}),
      profileId: input.identity?.profileId ?? 'default',
    },
    envKey: input.runtime?.envKey ?? 'DEFAULT',
    epoch: input.runtime?.epoch ?? 1,
    policyRev: input.policyRev,
    manifestRev: input.manifestRev,
  };
}

/** 在本次调用的不可变上下文下运行 fn；async handler 的续体自动继承。 */
export function runWithExecutionContext<T>(context: ExecutionContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** 当前调用上下文；未进入上下文（启动期/测试直调）时 undefined。 */
export function currentExecutionContext(): ExecutionContext | undefined {
  return storage.getStore();
}

/** 绑定异步任务（Task 创建时写一次；同一调用上下文内之后只读）。 */
export function bindExecutionContextTask(task: NonNullable<ExecutionContext['task']>): boolean {
  const ctx = storage.getStore();
  if (!ctx) return false;
  storage.enterWith({ ...ctx, task });
  return true;
}

/**
 * 钉住本次调用的有效可读 schema（授权判定后写一次；同一调用上下文内之后只读）。
 *
 * 值 = 全局可读 schema 追加项与调用方档案 resourceScopes.readSchemas 的交集（系统 schema 恒可读，
 * 不在列表里）。执行期读取范围兜底用它判定；没有上下文（独立脚本/直调服务层）返回 false，
 * 调用方回退全局白名单。
 */
export function bindExecutionContextReadSchemas(schemas: readonly string[]): boolean {
  const ctx = storage.getStore();
  if (!ctx) return false;
  storage.enterWith({ ...ctx, readSchemas: [...schemas] });
  return true;
}

/** 本次调用钉住的可读 schema 追加项（未绑定/无上下文时 undefined） */
export function currentPinnedReadSchemas(): readonly string[] | undefined {
  return storage.getStore()?.readSchemas;
}

/** 测试隔离用 */
export function resetExecutionContext(): void {
  storage.disable();
}
