/** 工作区内的路径、默认输出位置与产物下载。产物在第三方 CDN 上，下载绝不带身份头。 */
import { mkdir, open, realpath, rm } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ToolError } from "./errors.mjs";

export function workspaceRoot(env = process.env) {
  return env.SOMNIAGRAPH_ZCODE_WORKSPACE?.trim() || process.cwd();
}

function inside(root, target, allowRoot = false) {
  const rel = relative(root, target);
  if (allowRoot && rel === "") return true;
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** 按真实路径判断文件在工作区内（符号链接不能带出工作区）。 */
export async function resolveInWorkspace(value, label) {
  const absolute = isAbsolute(value) ? value : resolve(workspaceRoot(), value);
  let real;
  try {
    real = await realpath(absolute);
  } catch {
    throw new ToolError(`${label} 无法访问：${value}`);
  }
  if (!inside(await realpath(workspaceRoot()), real)) throw new ToolError(`${label} 必须在工作区内：${value}`);
  return real;
}

/** 目标还不存在时取最近的已存在祖先的真实路径。 */
async function realPathOfNearest(absolute) {
  let current = absolute;
  for (;;) {
    try {
      return await realpath(current);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}

/** 输出位置：相对路径按工作区解析，必须落在工作区内；目录不存在时由调用方创建。 */
export async function resolveOutputPath(value, label, { allowRoot = false } = {}) {
  const root = resolve(workspaceRoot());
  const absolute = isAbsolute(value) ? value : resolve(root, value);
  let nearest;
  try {
    nearest = await realPathOfNearest(absolute);
  } catch {
    throw new ToolError(`${label} 无法访问：${value}`);
  }
  if (!inside(root, absolute, allowRoot) || !inside(await realpath(root), nearest, allowRoot)) {
    throw new ToolError(`${label} 必须在工作区内：${value}`);
  }
  return absolute;
}

/** 时间戳：UTC，形如 20261207-032703。 */
export function stamp(now = new Date()) {
  return now.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
}

/** 取字母和数字做文件名片段，其他字符折叠成连字符；截断后不留首尾连字符。 */
export function slugify(text, fallback, max = 24) {
  return (
    Array.from(String(text ?? "").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, ""))
      .slice(0, max)
      .join("")
      .replace(/-+$/, "") || fallback
  );
}

const MAX_FILE_NAME_BYTES = 200;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\..*)?$/i;

/** 清洗成各平台都安全的文件名。 */
export function sanitizeFileName(raw, fallback) {
  let name = String(raw ?? "")
    .replace(/[/\\:*?"<>|\p{Cc}]/gu, "_")
    .replace(/^\.+|[. ]+$/g, "");
  if (Buffer.byteLength(name) > MAX_FILE_NAME_BYTES) {
    const extension = extname(name);
    const kept = Buffer.byteLength(extension) <= 16 ? extension : "";
    let stem = "";
    for (const char of name.slice(0, name.length - kept.length)) {
      if (Buffer.byteLength(`${stem}${char}${kept}`) > MAX_FILE_NAME_BYTES) break;
      stem += char;
    }
    name = `${stem.trim()}${kept}`;
  }
  if (WINDOWS_RESERVED_NAME.test(name)) name = `_${name}`;
  return name || fallback;
}

export function urlFileName(url) {
  try {
    const last = new URL(url).pathname.split("/").pop() ?? "";
    try {
      return decodeURIComponent(last);
    } catch {
      return last;
    }
  } catch {
    return "";
  }
}

/** 扩展名以实际媒体类型为准；类型不认识时看地址后缀，再不行用默认值。 */
export function pickExtension(contentType, url, table, fallback) {
  const type = Object.keys(table).find((candidate) => candidate === contentType);
  if (type) return table[type];
  try {
    const extension = extname(new URL(url).pathname).toLowerCase();
    if (Object.values(table).includes(extension)) return extension;
  } catch {
    // 地址解析不了就退回默认值。
  }
  return fallback;
}

export function httpsUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || /\s/.test(value)) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

const PRIVATE_IPV4 = [/^10\./, /^127\./, /^169\.254\./, /^192\.168\./, /^0\./, /^172\.(1[6-9]|2\d|3[01])\./];

/** 只按主机名本身判断（不解析 DNS）：回环、内网地址和云元数据地址一律不下载。 */
export function isPrivateHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) return true;
  if (host.includes(":")) {
    if (host === "::1" || host === "::") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
    if (mapped) return isPrivateHost(mapped[1]);
    return /^(f[cd]|fe[89ab])/i.test(host);
  }
  return PRIVATE_IPV4.some((pattern) => pattern.test(host));
}

/**
 * 下载到工作区；同名时加 -2、-3 … 后缀，绝不覆盖。手动跟随至多 5 跳重定向，每一跳都必须是可下载的 https 地址。
 * 给了 renameByType 时，扩展名以实际媒体类型为准（用户写错也不会存出一个打不开的文件）。
 */
export async function downloadToFile(
  url,
  target,
  { timeoutMs = 120_000, maxBytes = 300 * 1024 * 1024, maxRedirects = 5, renameByType } = {},
) {
  let current = url;
  let response;
  try {
    for (let hop = 0; ; hop += 1) {
      const parsed = httpsUrl(current);
      if (!parsed || isPrivateHost(parsed.hostname)) throw new ToolError("链接不是可下载的 https 地址");
      response = await fetch(parsed, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      if (response.status < 300 || response.status >= 400) break;
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (!location || hop >= maxRedirects) throw new ToolError(`下载失败（HTTP ${response.status}）`);
      current = new URL(location, current).href;
    }
  } catch (error) {
    throw error instanceof ToolError ? error : new ToolError(`下载失败：${error?.message ?? error}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ToolError(`下载失败（HTTP ${response.status}）`);
  }
  const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ToolError("文件超过大小上限，没有下载");
  }
  if (renameByType) {
    const extension = pickExtension(type, url, renameByType.table, renameByType.fallback);
    const current = extname(target);
    target = current ? `${target.slice(0, target.length - current.length)}${extension}` : `${target}${extension}`;
  }
  await mkdir(dirname(target), { recursive: true });
  const extension = extname(target);
  const stem = target.slice(0, target.length - extension.length);
  let file;
  let handle;
  for (let index = 0; index < 500; index += 1) {
    const candidate = index ? `${stem}-${index + 1}${extension}` : target;
    try {
      handle = await open(candidate, "wx");
      file = candidate;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  if (!handle) throw new ToolError("同名文件过多，没有保存");
  let total = 0;
  try {
    for await (const chunk of response.body ?? []) {
      total += chunk.length;
      if (total > maxBytes) throw new ToolError("文件超过大小上限，没有保存");
      await handle.write(chunk);
    }
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(file, { force: true });
    throw error;
  }
  return { path: file, bytes: total, type };
}

/** 默认保存目录：工作区下的 <目录名>/<时间戳>-<描述>。 */
export function defaultOutputPath({ directory, description, extension }) {
  return join(workspaceRoot(), directory, `${stamp()}-${slugify(description, "output")}${extension}`);
}
