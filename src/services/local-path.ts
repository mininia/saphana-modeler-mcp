import { isAbsolute, relative, resolve, sep } from 'node:path';
import { HanaBusinessError } from '../core/errors.js';

/**
 * 本地文件路径边界——本地文件读写（hana_repo_export 的 saveTo、hana_repo_import 的 filePath、
 * hana_view_update 的 xmlFile、hana_data_export 的 filePath）的允许范围。这些参数直通**服务器本地文件系统**，不在任何 HANA 边界内
 * （HANA_WRITE_PACKAGES、读 schema 白名单都管不到）：无约束时，任何能调到该工具的一方
 * （HTTP 多客户端下持 Token 即可）都能覆盖写服务器上任意可写文件（如 ../../.env）或读取任意文件字节。
 *
 * 单一口径：根 = **服务器工作目录**（MCP 客户端拉起时即客户端默认工作区），只接受落在其内的
 * **相对路径**——绝对路径与 '..' 逃逸一律拒绝，解析后用 path.relative 复核。不设可配置的本地根：
 * 多一档可配范围就多一处「以为隔离了、其实没配」的空间。本档**不覆盖**「工作目录内的同名文件」
 * （如 cwd 下的 .env/mcp.json），那由调用方自行避免。纯点段在 core 侧 encodePath 也有同口径拦截。
 * 错误信息只陈述拦截事实与可用替代，**不写**开启方式（配置标识符）——本消息会随 envelope 返回给调用方，
 * 写明"改哪项配置可放行"等于教它绕过。
 *
 * @param inputPath 调用方给出的本地路径（只接受服务器工作目录内的相对路径）
 * @param param 入参名（进错误文案，如 saveTo / filePath）
 * @param alternative 拒绝绝对路径时的替代做法（进错误文案；只陈述可用做法，不给配置开关）
 */
export function resolveLocalPath(inputPath: string, param: string, alternative: string): string {
  if (inputPath.includes('\0')) {
    throw new HanaBusinessError(`${param} 含非法字符（NUL），请求未执行`);
  }
  const root = process.cwd();
  if (isAbsolute(inputPath)) {
    throw new HanaBusinessError(
      `${param} 不接受绝对路径：请改传服务器工作目录内的相对路径（请求未执行）；${alternative}`,
    );
  }
  const abs = resolve(root, inputPath);
  const rel = relative(root, abs);
  // 逃逸判定按**路径段**：'..' 或 '..<分隔符>…' 才算逃逸（'..foo/x' 是合法目录名，不误拒）
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new HanaBusinessError(
      `${param} 超出允许的本地范围：解析后的路径不在服务器工作目录之内（请求未执行）；请使用范围内的相对路径`,
    );
  }
  return abs;
}
