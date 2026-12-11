/**
 * 参考素材：https 地址原样透传；本地图片和 data: 图片先上传到 ToolHub 换成 https 地址；
 * 本地音频内联成 data URL（上限 2 MiB）。上传接口没有幂等键，暂时性故障只重试一次。
 */
import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { apiRequest } from "./api.mjs";
import { UPLOAD_PATH } from "./config.mjs";
import { ApiError, EXIT, ToolError } from "./errors.mjs";
import { httpsUrl, resolveInWorkspace } from "./files.mjs";

const IMAGE_MIME = Object.freeze({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" });
const AUDIO_MIME = Object.freeze({ ".mp3": "audio/mpeg", ".wav": "audio/wav" });
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_INLINE_AUDIO_BYTES = 2 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 60_000;
const RETRY_DELAY_MS = 5_000;

export function imageMime(path) {
  return IMAGE_MIME[extname(path).toLowerCase()];
}

function decodeDataUrl(value, label, { maxBytes, mimes }) {
  const comma = value.indexOf(",");
  if (comma < 0) throw new ToolError(`${label} 的 data: 格式不对：找不到逗号`);
  const header = value.slice(5, comma).trim().toLowerCase();
  if (!header.endsWith(";base64")) throw new ToolError(`${label} 的 data: 必须是 base64 编码`);
  const mime = header.slice(0, header.indexOf(";")).trim().replace(/^image\/jpg$/, "image/jpeg");
  const extension = Object.keys(mimes).find((candidate) => mimes[candidate] === mime);
  if (!extension) throw new ToolError(`${label} 的 data: 类型不支持`);
  const encoded = value.slice(comma + 1).replace(/[ \t\r\n\f]+/g, "");
  const data = encoded.replace(/=+$/, "");
  // Buffer.from 会静默丢掉非法字符，所以先按 base64 结构校验。
  if (!/^[A-Za-z0-9+/]*$/.test(data) || data.length % 4 === 1) throw new ToolError(`${label} 的 data: 不是有效的 base64`);
  if (Math.floor((data.length * 3) / 4) > maxBytes) throw new ToolError(`${label} 超过大小上限`);
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length) throw new ToolError(`${label} 的 data: 内容为空`);
  return { bytes, mime, name: `reference${extension}` };
}

/** 校验一张图片：https 地址原样返回，否则读好内容等待上传。这一步不产生网络调用。 */
export async function readImage(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new ToolError(`${label} 不能为空：需要 https 地址、工作区内的本地图片或 data:image/...;base64`);
  }
  const item = value.trim();
  if (/^https:\/\//i.test(item)) {
    const url = httpsUrl(item);
    if (!url) throw new ToolError(`${label} 不是有效的 https 地址`);
    return { href: url.href };
  }
  if (/^data:/i.test(item)) return decodeDataUrl(item, label, { maxBytes: MAX_IMAGE_BYTES, mimes: IMAGE_MIME });
  if (/^[a-z][a-z0-9+.-]+:/i.test(item)) {
    throw new ToolError(`${label} 只支持 https 地址、工作区内的本地图片或 data:image/...;base64`);
  }
  const absolute = await resolveInWorkspace(item, label);
  const mime = imageMime(absolute);
  if (!mime) throw new ToolError(`${label} 的本地图片只支持 png / jpg / jpeg / webp：${item}`);
  let info;
  let bytes;
  try {
    info = await stat(absolute);
    if (!info.isFile()) throw new ToolError(`${label} 不是普通文件：${item}`);
    if (info.size > MAX_IMAGE_BYTES) throw new ToolError(`${label} 超过 10 MiB：${item}`);
    bytes = await readFile(absolute);
  } catch (error) {
    throw error instanceof ToolError ? error : new ToolError(`读不到 ${label}：${item}`);
  }
  if (!bytes.length) throw new ToolError(`${label} 是空文件：${item}`);
  return { bytes, mime, name: basename(absolute) };
}

export async function uploadBytes(ctx, file, label) {
  for (let attempt = 1; ; attempt += 1) {
    const form = new FormData();
    form.append("file", new Blob([file.bytes], { type: file.mime }), file.name);
    let result;
    try {
      result = await apiRequest({ ...ctx, path: UPLOAD_PATH, body: form, timeoutMs: UPLOAD_TIMEOUT_MS });
    } catch (error) {
      const message = `${label} 上传失败，没有提交任务：${error.message}`;
      if (error instanceof ApiError) throw new ApiError(message, error.kind);
      throw new ToolError(message, error.exitCode ?? EXIT.failed);
    }
    if (result.data) {
      const url = httpsUrl(typeof result.data.url === "string" ? result.data.url : "");
      if (!url) throw new ToolError(`${label} 上传后没有返回有效的 https 地址，没有提交任务`);
      return url.href;
    }
    if (!result.transient || attempt >= 2) {
      throw new ToolError(`${label} 上传失败，没有提交任务：${result.message}`, EXIT.transient);
    }
    await delay(RETRY_DELAY_MS);
  }
}

export async function resolveImage(ctx, value, label) {
  const image = await readImage(value, label);
  return image.href ?? uploadBytes(ctx, image, label);
}

/**
 * 音频：https / asset 地址原样透传；本地 wav / mp3 内联成 data URL。
 */
export async function resolveAudio(ctx, value, label) {
  const item = typeof value === "string" ? value.trim() : "";
  if (!item) throw new ToolError(`${label} 不能为空`);
  if (/^(https|asset):\/\//i.test(item)) return item;
  if (/^data:/i.test(item)) {
    decodeDataUrl(item, label, { maxBytes: MAX_INLINE_AUDIO_BYTES, mimes: AUDIO_MIME });
    return item;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(item)) throw new ToolError(`${label} 只支持 https 或 asset:// 地址`);
  const absolute = await resolveInWorkspace(item, label);
  const mime = AUDIO_MIME[extname(absolute).toLowerCase()];
  if (!mime) throw new ToolError(`${label} 的本地音频只支持 wav / mp3：${item}`);
  const bytes = await readFile(absolute);
  if (bytes.length > MAX_INLINE_AUDIO_BYTES) throw new ToolError(`${label} 的本地音频超过 2 MiB，请改用 https 地址：${item}`);
  return `data:${mime};base64,${bytes.toString("base64")}`;
}
