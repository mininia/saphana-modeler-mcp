/**
 * 环境维度判定。
 *
 * 判据唯一：清单的 `effects.mutates`，不按 kind/组名推断。
 * - 只读闸门：ACCESS=readonly 只拦 persistent；transient/none 放行。
 *   hana_sql_execute 在 select-only 下交给 SQL 规则层，deny 下整体拒绝；
 *   SDA 数据联邦（admin 组）是独立于写包边界的额外权限组，由 HANA 账号权限约束（见 READONLY_ENV_EXEMPT）。
 * - 环境断言（envKey/epoch）由 contract 回执的 manifestRev + 当前 runtime 在 `hana_invoke` 入口统一校验并拒绝
 *   （`context_stale`）；本模块只保留副作用闸门，不再读取任何 args 级旧字段。
 *
 * 本模块只产出 Grant（与 profile/资源维度同一条判定链），不改写任何配置。
 */

import type { Capability, MutationScope } from '../capabilities/types.js';
import { BLOCKED_PREFIX } from '../core/errors.js';
import type { Grant } from './preflight.js';
import type { EnvironmentRuntime } from './environment-runtime.js';

/** 环境副作用口径：平台入口/control 不碰 HANA 记 none，其余取 effects.mutates */
export function environmentMutationScope(capability: Capability): MutationScope {
  if (capability.platform === true || capability.control === true) return 'none';
  return capability.effects.mutates;
}

/**
 * 不受只读环境闸门拦截的 persistent 能力：
 * - `hana_sql_execute`：有独立 `HANA_SQL_ACCESS`（select-only / readwrite），语句类别由 SQL 规则层判定；
 * - SDA 数据联邦（admin 组）：按约定是独立于写包边界的额外权限组（不写仓库包、不经过
 *   `HANA_WRITE_PACKAGES` / `HANA_READ_SCHEMA` 预检），能做什么由 HANA 账号权限约束。
 * 其余 persistent 能力（仓库建模 / 导入）仍由写包边界推导的只读态拦截。
 */
const READONLY_ENV_EXEMPT: ReadonlySet<string> = new Set([
  'hana_sql_execute',
  'hana_remote_source_create',
  'hana_virtual_table_create',
]);

function block(subject: string, code: string, message: string): Grant {
  return { dimension: 'environment', subject, code, severity: 'block', message: `${BLOCKED_PREFIX}：${message}` };
}

/**
 * 环境维度结论（并入 authorizeCall 的 extraGrants）。
 * runtime 未绑定（测试/脚本直调）时返回空数组；**单环境也执行只读闸门**（空写包推导的 readonly
 * 必须真正生效）。环境/代际的匹配已由 hana_invoke 入口的 manifestRev/当前 runtime 校验，不在这里重复判。
 */
export function environmentGrants(capability: Capability, runtime: EnvironmentRuntime | undefined): Grant[] {
  if (!runtime) return [];
  // 平台入口是外层网关：它自己的 args 是 {capability,args}，环境结论由目标能力单独判定。
  if (capability.platform === true) return [];
  const scope = environmentMutationScope(capability);

  const grants: Grant[] = [];
  if (runtime.access === 'readonly' && scope === 'persistent' && !READONLY_ENV_EXEMPT.has(capability.id)) {
    grants.push(
      block(
        capability.id,
        'env_readonly',
        `当前环境 ${runtime.envKey} 为只读（写包为空），持久写入能力不可用；` + '临时对象与纯读不受影响，本次未执行',
      ),
    );
  }
  return grants;
}
