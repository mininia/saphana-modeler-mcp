/**
 * 能力参数面（Discover 的紧凑参数卡）。
 *
 * 只回答「这个能力有哪些参数、哪些必填、大致什么类型、参数说明是什么」——
 * 不返回完整 JSON Schema（那是 `hana_tool_search(mode=contract)` 的收益）。
 * 放在 capabilities/ 而不是 tools/：发现层属于能力清单，不依赖工具注册。
 */

/** 索引里的单个参数信息（够模型决定怎么填，但不是完整 schema） */
export interface ParamDetail {
  name: string;
  required: boolean;
  type: string;
  description?: string;
}

function unwrapZodField(field: unknown): any {
  let f: any = field;
  for (let i = 0; i < 8 && f && typeof f === 'object' && f._def; i += 1) {
    const t = f._def.type;
    if (t === 'optional' || t === 'default' || t === 'nullable' || t === 'readonly' || t === 'catch') {
      f = f._def.innerType;
      continue;
    }
    break;
  }
  return f;
}

function zodTypeLabel(field: unknown): string {
  const f = unwrapZodField(field);
  const t = f?._def?.type as string | undefined;
  switch (t) {
    case 'array':
      return `${zodTypeLabel(f?._def?.element)}[]`;
    case 'string':
    case 'number':
    case 'boolean':
    case 'enum':
    case 'literal':
    case 'union':
    case 'record':
    case 'object':
      return t;
    default:
      return t ?? 'unknown';
  }
}

function zodDescription(field: unknown): string | undefined {
  let f: any = field;
  for (let i = 0; i < 8 && f && typeof f === 'object'; i += 1) {
    if (typeof f.description === 'string' && f.description.length > 0) return f.description;
    f = f._def?.innerType;
  }
  return undefined;
}

/**
 * 能力的参数面（发现/契约辅助）：名字 + 必填 + 粗类型 + 参数说明。
 * 不返回完整 schema（那是 `hana_tool_search(mode=contract)` 的收益）。
 */
export function paramDetailsOf(cap: { inputSchema: unknown }): ParamDetail[] {
  const shape = (cap.inputSchema as unknown as { shape?: Record<string, unknown> }).shape;
  if (!shape) return [];
  return Object.entries(shape).map(([name, field]) => {
    let required = false;
    try {
      const parsed = (field as { safeParse?: (value: unknown) => { success: boolean } }).safeParse?.(undefined);
      required = parsed ? !parsed.success : false;
    } catch {
      required = false;
    }
    const description = zodDescription(field);
    return { name, required, type: zodTypeLabel(field), ...(description ? { description } : {}) };
  });
}

/** 必填参数名（契约的 required 快捷字段；与 paramDetailsOf 同源） */
export function requiredParamsOf(cap: { inputSchema: unknown }): string[] {
  return paramDetailsOf(cap)
    .filter((p) => p.required)
    .map((p) => p.name);
}
