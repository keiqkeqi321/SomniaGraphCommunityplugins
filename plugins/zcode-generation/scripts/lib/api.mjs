/**
 * ZCode ToolHub 请求核心。一次请求 = 身份头 + 场景头 + 调用方给的普通头；
 * 身份头只发往 ZCode 站点本身，禁止跟随重定向。状态码与业务码的处理口径移植自 ZCode 官方插件（Apache-2.0）。
 */
import { apiOrigin, USAGE_SCENARIO_HEADER } from "./config.mjs";
import { identityHeaders } from "./auth.mjs";
import { ApiError, ToolError } from "./errors.mjs";
import { markZcodeRejected } from "./rejected.mjs";

const MAX_API_RESPONSE_BYTES = 1024 * 1024;
/** 上传失败、上游暂时故障、限流、同一请求还在处理：都按暂时性故障处理。 */
export const TRANSIENT_CODES = new Set([2005, 2007, 3002, 3702]);

/** 服务端 code 只认安全整数和规范的十进制整数字符串，其余一律当作没有 code（NaN）。 */
export function parseCode(value) {
  if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) ? value : NaN;
}

/** 服务端原文是不可信内容：去掉控制字符并截断，只作为诊断信息展示。 */
export function cleanText(value, max) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "";
}

function parseEnvelope(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** 只读前 max 字节，超限时置 tooLarge，调用方不再解析。 */
async function readTextLimited(response, max) {
  if (Number(response.headers.get("content-length")) > max) {
    await response.body?.cancel().catch(() => {});
    return { text: "", tooLarge: true };
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.length;
    if (total > max) return { text: "", tooLarge: true };
    chunks.push(chunk);
  }
  return { text: Buffer.concat(chunks).toString("utf8"), tooLarge: false };
}

/** 给 Agent 看的错误说明：固定文案 + 带引号的服务端原文 + code / logid。 */
export function envelopeMessage(envelope, codeText = {}) {
  const code = parseCode(envelope?.code);
  const known = Number.isFinite(code) ? codeText[code] : undefined;
  const serverMessage = cleanText(envelope?.msg ?? envelope?.message, 300);
  const quoted = serverMessage ? `服务端消息：“${serverMessage}”` : "";
  const detail = known ? (quoted ? `${known}；${quoted}` : known) : quoted || "未知错误";
  const logid =
    typeof envelope?.logid === "string" && /^[\w.:-]{1,128}$/.test(envelope.logid) ? envelope.logid : "";
  const parts = [Number.isFinite(code) ? `code ${code}` : "", logid ? `logid ${logid}` : ""].filter(Boolean);
  return parts.length ? `${detail}（${parts.join("，")}）` : detail;
}

/**
 * 返回 `{ data }`；暂时性故障（网络、超时、429、TRANSIENT_CODES、无法解析的 5xx、读响应体时断线）
 * 返回 `{ transient: true, message, unconfirmed?, answered2xx? }`，unconfirmed 表示服务端可能已经受理；
 * 其余业务码返回 `{ code, message }`。401、403、重定向和无法识别的响应直接抛错。
 */
export async function apiRequest({
  identity,
  scenario,
  path,
  headers = {},
  body,
  timeoutMs = 60_000,
  method = "POST",
  codeText = {},
  forbiddenText = "当前账号没有使用该能力的权限",
  env = process.env,
}) {
  let response;
  try {
    response = await fetch(`${apiOrigin(env)}${path}`, {
      method,
      headers: { ...identityHeaders(identity), [USAGE_SCENARIO_HEADER]: scenario, ...headers },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { transient: true, unconfirmed: true, message: error?.name === "TimeoutError" ? "请求超时" : "网络错误" };
  }
  if (response.status === 401) {
    await response.body?.cancel().catch(() => {});
    // 本机 ZCode 的登录被判定失效：记下指纹，之后改用本插件保存的登录。
    if (identity.source === "zcode") await markZcodeRejected(identity.zcodeJwt, env);
    throw new ApiError("ZCode 登录身份已失效：请重新登录后再试。", "login_required", { status: 401 });
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new ToolError("服务端返回了重定向，已拒绝。");
  }
  let read;
  try {
    read = await readTextLimited(response, MAX_API_RESPONSE_BYTES);
  } catch (error) {
    if (response.status === 403) {
      await response.body?.cancel().catch(() => {});
      throw new ApiError(`${forbiddenText}（HTTP 403）`, "plan_required", { status: 403 });
    }
    return {
      transient: true,
      unconfirmed: true,
      answered2xx: response.ok,
      message: error?.name === "TimeoutError" ? "读取响应超时" : "读取响应时连接中断",
    };
  }
  if (read.tooLarge) {
    if (response.status === 403) throw new ApiError(`${forbiddenText}（HTTP 403）`, "plan_required", { status: 403 });
    return {
      transient: true,
      tooLarge: true,
      unconfirmed: true,
      answered2xx: response.ok,
      message: `服务端响应过大（超过 1 MiB），没有读取（HTTP ${response.status}）`,
    };
  }
  const envelope = parseEnvelope(read.text);
  const code = envelope ? parseCode(envelope.code) : NaN;
  // 403 先看响应体：3101 表示当前范围没有 Coding Plan 订阅，3706 表示账号未绑定，照实报错误码。
  if (response.status === 403) {
    const message =
      Number.isFinite(code) && code !== 0 ? envelopeMessage(envelope, codeText) : `${forbiddenText}（HTTP 403）`;
    throw new ApiError(message, "plan_required", {
      status: 403,
      code: Number.isFinite(code) ? code : undefined,
    });
  }
  if (response.status === 429) {
    return {
      transient: true,
      code: 3002,
      message:
        Number.isFinite(code) && code !== 0
          ? envelopeMessage(envelope, codeText)
          : (codeText[3002] ?? "请求过于频繁，请稍后再试"),
    };
  }
  if (!Number.isFinite(code) || (code === 0 && !response.ok)) {
    if (response.status >= 500) return { transient: true, unconfirmed: true, message: `服务端错误 HTTP ${response.status}` };
    const problem = `服务端返回了无法识别的响应（HTTP ${response.status}）`;
    // 2xx 但读不懂：服务端可能已经受理，按结果不明交给调用方同键重放。
    if (response.ok) return { transient: true, unconfirmed: true, answered2xx: true, message: problem };
    throw new ToolError(`${problem}。`);
  }
  if (code === 0) {
    const data = envelope.data;
    return { data: data && typeof data === "object" && !Array.isArray(data) ? data : {} };
  }
  const message = envelopeMessage(envelope, codeText);
  if (code === 3101 || code === 3706) throw new ApiError(message, "plan_required", { code });
  if (TRANSIENT_CODES.has(code)) return { transient: true, code, message };
  return { code, message };
}
