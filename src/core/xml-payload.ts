/**
 * 全量 XML 载荷的通用解码（内联压缩 / 本地文件共用）。
 *
 * 为什么单独一个叶子模块：`hana_view_update` 的三条全量载荷入口（xml 内联 / xmlFile 文件 /
 * xmlGzipBase64 压缩内联）必须使用同一套「UTF-8 + BOM + 上限」口径；扫描件（write-plan）也要
 * 在**规划期**解码压缩载荷才能把其中的基表 schema 纳入读取范围核对。放 core/ 是纯解码，
 * 不做 I/O、不依赖 services/capabilities。
 *
 * 压缩载荷的动机：HTTP/远程 MCP 下服务端读不到客户端本地文件；而部分客户端对单次工具调用的
 * 参数体积有上限（实测 DSH 在 ~22KB 字符处截断 21KB 的 CV XML，调用根本到不了服务端）。
 * gzip 后 base64 把 22KB XML 压到约 4KB，参数体积回到安全区，且不引入服务端暂存状态。
 */

import { gunzipSync } from 'node:zlib';
import { HanaBusinessError } from './errors.js';

/** 全量 XML 载荷上限（解压后/文件字节数）：10 MiB。设计时 CV XML 通常几百 KB */
export const MAX_XML_PAYLOAD_BYTES = 10 * 1024 * 1024;

/**
 * 解压/读取后的字节 → XML 文本（单一口径）：
 * - UTF-8（可带 BOM；BOM 剥掉，解析器不认）；
 * - UTF-16 明确拒绝（按 UTF-8 解出的是乱码，比报错更难查）；
 * - 只有空白字符的载荷拒绝。
 */
export function decodeXmlBytes(buf: Buffer, source: string): string {
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    throw new HanaBusinessError(`${source} 是 UTF-16 编码。本服务只接受 UTF-8，请转换后重试`);
  }
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.trim() === '') throw new HanaBusinessError(`${source} 只有空白字符`);
  return text;
}

/**
 * 解码 `xmlGzipBase64`：完整 XML 的 gzip 压缩结果再做标准 base64。
 *
 * - base64 里的空白/换行会被忽略（MIME base64 常见换行；模型从 shell 复制时更不容易出错），
 *   但字符集仍按标准 base64 严格校验（拒绝 URL-safe 变体/其它编码）；
 * - 解压用 `maxOutputLength` 设上限（防压缩炸弹：小载荷解压成 GB 级）；超限与坏 gzip 都归一为
 *   可修正的中文业务错误，而不是「内部错误」。
 */
export function decodeXmlGzipBase64(payload: string): string {
  let buf: Buffer;
  try {
    buf = gunzipSync(decodeStandardBase64(payload, 'xmlGzipBase64'), { maxOutputLength: MAX_XML_PAYLOAD_BYTES });
  } catch (e) {
    if (e instanceof HanaBusinessError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    throw new HanaBusinessError(
      `xmlGzipBase64 解压失败：不是有效的 gzip 数据，或解压后超过 ${MAX_XML_PAYLOAD_BYTES} 字节` +
        `（${code ?? (e instanceof Error ? e.message : String(e))}）`,
    );
  }
  return decodeXmlBytes(buf, 'xmlGzipBase64 解压结果');
}

/**
 * 标准 base64 → 字节（空白/换行忽略；严格字符集与填充校验）。
 *
 * 单点实现：压缩内联载荷与分片暂存（payload-stage）共用同一口径——分片的每一片必须是
 * **独立合法**的 base64（长度 4 的倍数，除最后一片外不带 `=`），这样逐片解码再拼接与整串解码等价。
 *
 * @param source 错误文案里的载荷名（xmlGzipBase64 / payload-stage 分片）
 */
export function decodeStandardBase64(payload: string, source: string): Buffer {
  const compact = payload.replace(/\s+/g, '');
  if (compact === '') {
    throw new HanaBusinessError(`${source} 为空：应为标准 base64`);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw new HanaBusinessError(
      `${source} 不是合法的标准 base64（只接受 A-Za-z0-9+/ 与结尾的 =；空白会被忽略）——` +
        '请用标准 base64（如 python: base64.b64encode(...).decode()）重新生成',
    );
  }
  return Buffer.from(compact, 'base64');
}
