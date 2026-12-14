/**
 * 分片暂存载荷（`hana_view_update` 的 stage 协议）——给「压缩后仍超过客户端工具参数上限」的
 * 超大 XML 用：客户端分多次小调用把 base64 分片传上来，服务端在进程内拼装，最后一次
 * `hana_view_update({ xmlStage })` 按与内联 xml 完全相同的守卫/diff/PUT 路径执行。
 *
 * 为什么需要它：HTTP/远程 MCP 下服务端读不到客户端本地文件（xmlFile 不可用），而部分客户端
 * 对单次工具参数有体积上限（实测 DSH 在 ~22KB 处截断整段 XML）。压缩内联（xmlGzipBase64）
 * 把常见 CV 压到 ~1/5–1/4，但对 469KB 级 CV（→ 29.6KB base64）仍可能超限；分片是唯一不依赖
 * 客户端上限的通道。
 *
 * 状态语义（HTTP 多客户端）：
 * - **按客户端隔离**：stage 绑定 `currentClientId()`（stdio 为进程级 `stdio`）；别的客户端
 *   既不能 append 也不能 commit。错误不区分「不存在」与「不属于你」，避免成为存在性探针。
 * - **进程内**：不落盘、不跨进程/重启；进程退出即丢失（客户端需重新分片）。
 * - **15 分钟滑动 TTL**：每次 append 续期；懒清理（每次调用先清过期项）。begin 时按客户端
 *   限制并发 stage 数（4）与累计字节（32 MiB），防内存被单个调用方耗尽。
 * - **commit 语义**：`assemble` 只读不删（dryRun 可预演后继续用同一 stage 正式写）；
 *   正式写成功后调用 `discard` 消费；失败/放弃则等 TTL 清理。stage 一次性，不设计跨请求重放。
 *
 * 分片协议（客户端侧）：
 * 1. `stage.action=begin`（带 packageId/objectName/encoding/totalChunks）→ stageId；
 * 2. 反复 `stage.action=append`（stageId/seq/data）——seq 从 0 连续递增；每一片是**独立合法**的
 *    标准 base64（长度 4 的倍数；除最后一片外不要带 `=`），按 4 的倍数切分整串即可；
 * 3. 最后一次 `hana_view_update({ packageId, objectName, xmlStage: stageId, ... })`；
 * 4. 放弃时 `stage.action=abort`。
 */

import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { HanaBusinessError } from '../core/errors.js';
import { currentClientId } from '../core/request-context.js';
import { MAX_XML_PAYLOAD_BYTES, decodeStandardBase64, decodeXmlBytes } from '../core/xml-payload.js';

/** stage 空闲 TTL（每次 append 续期） */
export const PAYLOAD_STAGE_TTL_MS = 15 * 60_000;

/** 单个分片的 base64 字符上限（≈12KB 解码后；远低于客户端 ~22KB 截断线，留足 JSON 包装余量） */
export const MAX_STAGE_CHUNK_CHARS = 16_000;

/** 单个 stage 的分片数上限（10MiB / 12KB ≈ 854；留余量取 1024） */
export const MAX_STAGE_CHUNKS = 1024;

/** 每个客户端的并发 stage 上限与累计字节上限（进程内内存边界） */
export const MAX_STAGES_PER_CLIENT = 4;
export const MAX_STAGED_BYTES_PER_CLIENT = 32 * 1024 * 1024;

export type PayloadStageEncoding = 'gzip' | 'none';

export interface PayloadStageBinding {
  packageId: string;
  objectName: string;
}

interface StagedPayload extends PayloadStageBinding {
  id: string;
  clientId: string;
  encoding: PayloadStageEncoding;
  totalChunks?: number;
  chunks: Buffer[];
  received: number;
  /** 已接收分片解码后的字节数（gzip 载荷为压缩后大小；解压上限在 assemble 时另判） */
  bytes: number;
  createdAt: number;
  expiresAt: number;
}

/** 进程内暂存表（按 stageId 索引；客户端归属另由 clientId 字段校验） */
const stages = new Map<string, StagedPayload>();

/** 当前调用方归属键（stdio 无身份上下文，落进程级 `stdio`） */
function ownerKey(): string {
  return currentClientId() ?? 'stdio';
}

/** 懒清理：每次入口先删过期项（表很小，O(n) 可接受；不额外起定时器） */
function sweepExpired(now = Date.now()): void {
  for (const [id, stage] of stages) {
    if (stage.expiresAt <= now) stages.delete(id);
  }
}

function ownedStage(stageId: string): StagedPayload {
  const stage = stages.get(stageId);
  // 不区分「不存在」与「不属于当前客户端」：避免把 stageId 变成存在性探针
  if (stage === undefined || stage.clientId !== ownerKey()) {
    throw new HanaBusinessError(
      `payload stage "${stageId}" 不存在、已过期或不属于当前客户端（请求未执行）。` +
        '分片暂存绑定发起 begin 的客户端身份，且 15 分钟空闲过期；请重新 begin',
    );
  }
  return stage;
}

function clientUsage(clientId: string): { stages: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  for (const stage of stages.values()) {
    if (stage.clientId !== clientId) continue;
    count += 1;
    bytes += stage.bytes;
  }
  return { stages: count, bytes };
}

export interface BeginPayloadStageInput extends PayloadStageBinding {
  encoding: PayloadStageEncoding;
  totalChunks?: number;
}

export interface BeginPayloadStageResult {
  stageId: string;
  encoding: PayloadStageEncoding;
  /** 客户端声明的总片数（未声明则 commit 只要求至少一片） */
  totalChunks?: number;
  expiresAt: string;
  limits: { chunkChars: number; maxBytes: number; maxChunks: number; ttlSeconds: number };
}

/** 开始一个分片暂存（绑定目标对象与当前客户端；不访问 HANA） */
export function beginPayloadStage(input: BeginPayloadStageInput): BeginPayloadStageResult {
  const now = Date.now();
  sweepExpired(now);
  const clientId = ownerKey();
  const usage = clientUsage(clientId);
  if (usage.stages >= MAX_STAGES_PER_CLIENT) {
    throw new HanaBusinessError(
      `当前客户端的暂存 stage 已达上限（${MAX_STAGES_PER_CLIENT}）：先 abort 未使用的 stage 或等待过期（15 分钟）`,
    );
  }
  if (input.totalChunks !== undefined && (input.totalChunks < 1 || input.totalChunks > MAX_STAGE_CHUNKS)) {
    throw new HanaBusinessError(`totalChunks 必须在 1~${MAX_STAGE_CHUNKS} 之间（当前：${input.totalChunks}）`);
  }
  const id = `stage_${randomBytes(12).toString('hex')}`;
  stages.set(id, {
    id,
    clientId,
    packageId: input.packageId,
    objectName: input.objectName,
    encoding: input.encoding,
    ...(input.totalChunks === undefined ? {} : { totalChunks: input.totalChunks }),
    chunks: [],
    received: 0,
    bytes: 0,
    createdAt: now,
    expiresAt: now + PAYLOAD_STAGE_TTL_MS,
  });
  return {
    stageId: id,
    encoding: input.encoding,
    ...(input.totalChunks === undefined ? {} : { totalChunks: input.totalChunks }),
    expiresAt: new Date(now + PAYLOAD_STAGE_TTL_MS).toISOString(),
    limits: {
      chunkChars: MAX_STAGE_CHUNK_CHARS,
      maxBytes: MAX_XML_PAYLOAD_BYTES,
      maxChunks: MAX_STAGE_CHUNKS,
      ttlSeconds: Math.round(PAYLOAD_STAGE_TTL_MS / 1000),
    },
  };
}

export interface AppendPayloadStageInput {
  stageId: string;
  seq: number;
  /** 本片 base64（独立合法；长度 4 的倍数） */
  data: string;
}

export interface AppendPayloadStageResult {
  stageId: string;
  received: number;
  totalChunks?: number;
  bytes: number;
  expiresAt: string;
}

/** 追加一片（seq 必须等于已收到的片数；重复/乱序拒绝并回报期望 seq） */
export function appendPayloadStage(input: AppendPayloadStageInput): AppendPayloadStageResult {
  const now = Date.now();
  sweepExpired(now);
  const stage = ownedStage(input.stageId);
  if (input.seq !== stage.received) {
    throw new HanaBusinessError(
      `分片序号不连续：期望 seq=${stage.received}，收到 seq=${input.seq}（已收到 ${stage.received} 片）。` +
        '请按 0,1,2… 顺序追加；重发的分片不会被静默忽略',
    );
  }
  if (stage.totalChunks !== undefined && stage.received >= stage.totalChunks) {
    throw new HanaBusinessError(`stage 已收满 ${stage.totalChunks} 片，不能再追加`);
  }
  if (input.data.length > MAX_STAGE_CHUNK_CHARS) {
    throw new HanaBusinessError(
      `分片过大：${input.data.length} 字符 > ${MAX_STAGE_CHUNK_CHARS}（建议按 4 的倍数切成更小的片）`,
    );
  }
  const chunk = decodeStandardBase64(input.data, 'payload-stage 分片');
  if (chunk.length === 0) throw new HanaBusinessError('分片解码后为空（请求未执行）');
  if (stage.bytes + chunk.length > MAX_XML_PAYLOAD_BYTES) {
    throw new HanaBusinessError(
      `stage 累计字节超过上限（${stage.bytes + chunk.length} > ${MAX_XML_PAYLOAD_BYTES}）；已接收 ${stage.received} 片（请求未执行）`,
    );
  }
  const usage = clientUsage(stage.clientId);
  if (usage.bytes + chunk.length > MAX_STAGED_BYTES_PER_CLIENT) {
    throw new HanaBusinessError(
      `当前客户端累计暂存字节超过上限（${usage.bytes + chunk.length} > ${MAX_STAGED_BYTES_PER_CLIENT}）：先 abort 未使用的 stage 或等待过期`,
    );
  }
  stage.chunks.push(chunk);
  stage.received += 1;
  stage.bytes += chunk.length;
  stage.expiresAt = now + PAYLOAD_STAGE_TTL_MS;
  return {
    stageId: stage.id,
    received: stage.received,
    ...(stage.totalChunks === undefined ? {} : { totalChunks: stage.totalChunks }),
    bytes: stage.bytes,
    expiresAt: new Date(stage.expiresAt).toISOString(),
  };
}

export interface AbortPayloadStageResult {
  stageId: string;
  aborted: true;
}

/** 放弃一个 stage（释放内存） */
export function abortPayloadStage(stageId: string): AbortPayloadStageResult {
  sweepExpired();
  const stage = ownedStage(stageId);
  stages.delete(stage.id);
  return { stageId: stage.id, aborted: true };
}

export interface StagedXml {
  text: string;
  chunks: number;
  encoding: PayloadStageEncoding;
  /** 组装后（解压前）的字节数 */
  bytes: number;
  /** 解压后的 XML 字节数 */
  xmlBytes: number;
}

/**
 * 组装 stage 的全部已收分片并解码为 XML 文本。
 *
 * **只读不删**：dryRun 可以预演后继续用同一 stage 正式写；正式写成功后由调用方
 * `discardPayloadStage` 消费。绑定校验（客户端 + 目标对象）与完整性校验都在这里做。
 */
export function assembleStagedXml(stageId: string, binding: PayloadStageBinding): StagedXml {
  sweepExpired();
  const stage = ownedStage(stageId);
  if (stage.packageId !== binding.packageId || stage.objectName !== binding.objectName) {
    throw new HanaBusinessError(
      `stage "${stageId}" 绑定的目标与本次调用不一致（stage: ${stage.packageId}/${stage.objectName}，` +
        `本次: ${binding.packageId}/${binding.objectName}）——分片载荷不能挪用到别的对象`,
    );
  }
  if (stage.received === 0) {
    throw new HanaBusinessError(`stage "${stageId}" 还没有任何分片（先 append，再 commit）`);
  }
  if (stage.totalChunks !== undefined && stage.received !== stage.totalChunks) {
    throw new HanaBusinessError(
      `stage "${stageId}" 分片不完整：已收 ${stage.received} / 声明 ${stage.totalChunks}。` +
        '请补齐后再 commit，或 abort 重新开始',
    );
  }
  const payload = Buffer.concat(stage.chunks);
  let buf: Buffer;
  if (stage.encoding === 'gzip') {
    try {
      buf = gunzipSync(payload, { maxOutputLength: MAX_XML_PAYLOAD_BYTES });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      throw new HanaBusinessError(
        `stage "${stageId}" 的 gzip 载荷解压失败：不是有效的 gzip 数据，或解压后超过 ${MAX_XML_PAYLOAD_BYTES} 字节` +
          `（${code ?? (e instanceof Error ? e.message : String(e))}）`,
      );
    }
  } else {
    buf = payload;
  }
  const text = decodeXmlBytes(buf, `stage "${stageId}" 载荷`);
  return { text, chunks: stage.received, encoding: stage.encoding, bytes: payload.length, xmlBytes: buf.length };
}

/** 正式写入成功后消费 stage（不存在/已过期时静默返回 false——不应把清理失败升级成写失败） */
export function discardPayloadStage(stageId: string): boolean {
  sweepExpired();
  const stage = stages.get(stageId);
  if (stage === undefined || stage.clientId !== ownerKey()) return false;
  stages.delete(stageId);
  return true;
}

/** 测试隔离：清空进程内暂存表（生产代码不要调用） */
export function __resetPayloadStagesForTests(): void {
  stages.clear();
}

/** stage 动作的原始入参形状（工具层 schema 的宽松镜像；逐动作必填/互斥由 dispatch 校验） */
export interface StageActionInput {
  action: 'begin' | 'append' | 'abort';
  stageId?: string;
  seq?: number;
  data?: string;
  encoding?: PayloadStageEncoding;
  totalChunks?: number;
}

/**
 * 按 action 校验并分派 stage 动作（工具层入口调用）。
 * 逐动作「必填字段 + 无关字段一律拒绝」——静默忽略无关字段会让调用方误以为参数生效。
 */
export function dispatchPayloadStageAction(
  input: StageActionInput,
  binding: PayloadStageBinding,
): BeginPayloadStageResult | AppendPayloadStageResult | AbortPayloadStageResult {
  const requireAbsent = (fields: Array<[string, unknown]>): void => {
    const present = fields.filter(([, value]) => value !== undefined).map(([name]) => name);
    if (present.length > 0) {
      throw new HanaBusinessError(`stage.action=${input.action} 不接受字段 ${present.join(', ')}（请移除后再试）`);
    }
  };
  if (input.action === 'begin') {
    if (input.encoding === undefined) {
      throw new HanaBusinessError("stage.action=begin 需要 encoding（'gzip' 或 'none'）");
    }
    requireAbsent([
      ['stageId', input.stageId],
      ['seq', input.seq],
      ['data', input.data],
    ]);
    return beginPayloadStage({
      ...binding,
      encoding: input.encoding,
      ...(input.totalChunks === undefined ? {} : { totalChunks: input.totalChunks }),
    });
  }
  if (input.action === 'append') {
    if (input.stageId === undefined) throw new HanaBusinessError('stage.action=append 需要 stageId');
    if (input.seq === undefined) throw new HanaBusinessError('stage.action=append 需要 seq（从 0 连续递增）');
    if (input.data === undefined) throw new HanaBusinessError('stage.action=append 需要 data（本片 base64）');
    requireAbsent([
      ['encoding', input.encoding],
      ['totalChunks', input.totalChunks],
    ]);
    return appendPayloadStage({ stageId: input.stageId, seq: input.seq, data: input.data });
  }
  if (input.stageId === undefined) throw new HanaBusinessError('stage.action=abort 需要 stageId');
  requireAbsent([
    ['seq', input.seq],
    ['data', input.data],
    ['encoding', input.encoding],
    ['totalChunks', input.totalChunks],
  ]);
  return abortPayloadStage(input.stageId);
}
