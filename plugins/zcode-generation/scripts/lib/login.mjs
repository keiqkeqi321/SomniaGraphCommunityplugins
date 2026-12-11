/**
 * ZCode 登录流程，移植自 ZCode 开源 CLI（auth/cli-oauth.ts、auth-login.ts，Apache-2.0）：
 * 本地生成轮询令牌 → init 拿授权链接 → 用户在浏览器完成授权 → 用同一令牌轮询到 ready。
 * 全程不需要安装 ZCode。
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { apiOrigin, OAUTH_INIT_PATH, OAUTH_POLL_PATH } from "./config.mjs";
import { EXIT, ToolError } from "./errors.mjs";

/**
 * 登录入口。zai_cn：Z.ai 中国区账号，ZCode 国内客户端「浏览器授权」用的就是它（授权站 zchat.z.ai）；
 * zai：Z.ai 国际账号（授权站 chat.z.ai）；bigmodel：BigModel 开放平台账号（bigmodel.cn 的旧入口）。
 */
export const LOGIN_PROVIDERS = ["zai_cn", "zai", "bigmodel"];
export const LOGIN_PROVIDER_TEXT = Object.freeze({
  zai_cn: "Z.ai 中国区账号（ZCode 国内版登录所用的账号）",
  zai: "Z.ai 国际账号（Z.ai 国际版）",
  bigmodel: "BigModel 开放平台账号（bigmodel.cn）",
});
/** ready 响应里套餐凭据所在的字段：Z.ai 账号的套餐凭据在它关联的 BigModel 凭据里。 */
const PLAN_FIELD = { zai_cn: "bigmodel", zai: "zai", bigmodel: "bigmodel" };
const POLL_TOKEN_BYTES = 32;
/** 服务端以 3004 结束 flow（过期或无效）。 */
const INVALID_FLOW_CODE = 3004;
const MIN_POLL_INTERVAL_MS = 1_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_LOGIN_MS = 5 * 60_000;
const PROGRESS_INTERVAL_MS = 30_000;

/** kind：network（可重试的连接问题）/ http / business / protocol / failed / timeout。 */
export class LoginError extends ToolError {
  constructor(kind, message, extra = {}) {
    super(message, EXIT.failed, { state: "login_failed", kind, ...extra });
    this.name = "LoginError";
  }
}

export const createPollToken = () => randomBytes(POLL_TOKEN_BYTES).toString("hex");

const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

async function oauthEnvelope(url, init, env) {
  let response;
  try {
    response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    throw new LoginError("network", `连接 ZCode 登录服务失败：${error?.message ?? error}`);
  }
  if (response.status >= 300 && response.status < 400) {
    throw new LoginError("http", "登录服务返回了重定向，已拒绝", { httpStatus: response.status });
  }
  let body;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const extra = {
    businessCode: typeof body?.code === "number" ? body.code : undefined,
    httpStatus: response.status,
  };
  if (response.status < 200 || response.status >= 300) {
    throw new LoginError("http", `登录服务 HTTP ${response.status}`, extra);
  }
  if (!body || typeof body !== "object" || typeof body.code !== "number") {
    throw new LoginError("protocol", "登录服务返回了无法识别的响应", extra);
  }
  if (body.code !== 0) {
    throw new LoginError("business", text(body.msg) ?? `登录服务返回 code ${body.code}`, extra);
  }
  return body.data;
}

/** 发起登录：返回授权链接、flow 标识、轮询间隔和本机时钟上的截止时间。 */
export async function initLogin({ provider, pollToken, env = process.env, now = Date.now }) {
  const data = await oauthEnvelope(
    `${apiOrigin(env)}${OAUTH_INIT_PATH}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${pollToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ provider }),
    },
    env,
  );
  const valid =
    data &&
    typeof data === "object" &&
    text(data.flow_id) &&
    typeof data.authorize_url === "string" &&
    typeof data.expires_at === "number" &&
    Number.isFinite(data.expires_at) &&
    typeof data.poll_interval_sec === "number" &&
    Number.isFinite(data.poll_interval_sec) &&
    data.poll_interval_sec >= 1;
  if (!valid) throw new LoginError("protocol", "登录服务的 init 响应不完整");
  let authorize;
  try {
    authorize = new URL(data.authorize_url);
  } catch {
    authorize = undefined;
  }
  if (!authorize || authorize.protocol !== "https:" || authorize.username || authorize.password) {
    throw new LoginError("protocol", "登录服务返回的授权链接无效");
  }
  // expires_at 与 server_time 同属服务端时钟，相减得到与本机时钟无关的剩余寿命。
  const serverNowMs = typeof data.server_time === "number" && Number.isFinite(data.server_time) ? data.server_time * 1000 : now;
  const lifetimeMs = data.expires_at * 1000 - serverNowMs;
  if (!(lifetimeMs > 0)) throw new LoginError("timeout", "授权链接已经过期，请重新发起登录");
  return {
    provider,
    flowId: text(data.flow_id),
    authorizeUrl: data.authorize_url,
    pollIntervalMs: Math.max(MIN_POLL_INTERVAL_MS, Math.round(data.poll_interval_sec * 1000)),
    deadlineMs: now() + Math.min(lifetimeMs, MAX_LOGIN_MS),
  };
}

export async function pollLogin({ provider, pollToken, flowId, env = process.env }) {
  const data = await oauthEnvelope(
    `${apiOrigin(env)}${OAUTH_POLL_PATH(flowId)}`,
    { method: "GET", headers: { Authorization: `Bearer ${pollToken}` } },
    env,
  );
  if (data?.status === "pending" || data?.status === "failed") return { status: data.status };
  if (data?.status === "ready") {
    const zcodeJwt = text(data.token);
    const userId = text(data.user?.user_id);
    if (!zcodeJwt || !userId) throw new LoginError("protocol", "登录服务的 ready 响应不完整");
    const plan = data[PLAN_FIELD[provider]];
    const accessToken = text(plan?.access_token) ?? text(plan?.accessToken);
    if (!accessToken) {
      // 只报字段名，不报内容。
      throw new ToolError(
        "登录已完成，但结果里没有套餐凭据：这个账号没有关联 Coding Plan 所在的账号。",
        EXIT.planRequired,
        { state: "plan_required", kind: "plan_required", detail: `登录结果里的字段：${Object.keys(data).join(", ") || "（无）"}` },
      );
    }
    const refreshToken = text(plan?.refresh_token) ?? text(plan?.refreshToken);
    const user = { user_id: userId };
    for (const field of ["name", "email", "avatar"]) {
      if (text(data.user?.[field])) user[field] = text(data.user[field]);
    }
    return {
      status: "ready",
      token: zcodeJwt,
      accessToken,
      family: PLAN_FIELD[provider],
      ...(refreshToken ? { refreshToken } : {}),
      user,
    };
  }
  throw new LoginError("protocol", "登录服务的 poll 响应不完整");
}

/**
 * 轮询到 ready、失败或截止时间；到时间仍是 pending 时返回 pending（下次可以接着等）。
 * onProgress 每隔约 30 秒收到一次 { polls, remainingMs }，用于向等待的人报告还在等。
 */
export async function waitForLogin({
  provider,
  pollToken,
  flow,
  timeoutMs,
  env = process.env,
  signal,
  onProgress,
  now = Date.now,
  sleep = (ms) => delay(ms, undefined, { signal }),
}) {
  const deadlineMs = Math.min(now() + timeoutMs, flow.deadlineMs);
  // polls：拿到服务端明确应答的次数。等待结束仍是 pending 时一并返回，用来区分「服务端一直答 pending」和「一直连不上」。
  let polls = 0;
  let progressAt = now();
  while (now() < deadlineMs) {
    signal?.throwIfAborted();
    let data = { status: "pending" };
    try {
      data = await pollLogin({ provider, pollToken, flowId: flow.flowId, env });
      polls += 1;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof LoginError && error.businessCode === INVALID_FLOW_CODE) {
        throw new LoginError("timeout", "授权已超时或已失效，请重新发起登录");
      }
      // 只有连接问题、408 / 429 / 5xx 按服务端给的间隔重试；协议错误、业务错误和本地判定都直接失败。
      const transient =
        error instanceof LoginError &&
        (error.kind === "network" ||
          error.httpStatus === 408 ||
          error.httpStatus === 429 ||
          (error.httpStatus ?? 0) >= 500);
      if (!transient) throw error;
    }
    if (data.status === "ready") return data;
    if (data.status === "failed") throw new LoginError("failed", "授权失败或被取消，请重新发起登录");
    const waitMs = Math.min(flow.pollIntervalMs, deadlineMs - now());
    if (waitMs > 0) await sleep(waitMs);
    if (onProgress && now() - progressAt >= PROGRESS_INTERVAL_MS) {
      progressAt = now();
      onProgress({ polls, remainingMs: Math.max(0, deadlineMs - now()) });
    }
  }
  return { status: "pending", polls };
}

/**
 * 各平台打开默认浏览器的命令。地址必须作为一个完整参数直接交给系统，不能经过 shell：
 * Windows 上若用 cmd.exe 的 start，cmd 会把地址里的 & 当成命令分隔符，地址在第一个 & 处被截断。
 * 可执行文件和 url.dll 都用系统目录里的完整路径，不从当前目录解析。
 */
export function browserOpenCommand(platform, url, env = process.env) {
  if (platform === "darwin") return { executable: "open", args: [url] };
  if (platform === "win32") {
    const system = join(env.SystemRoot?.trim() || "C:/Windows", "System32");
    return {
      executable: join(system, "rundll32.exe"),
      args: [join(system, "url.dll,FileProtocolHandler"), url],
    };
  }
  return { executable: "xdg-open", args: [url] };
}

/** 在默认浏览器打开授权链接；打不开时返回原因，由 Agent 把链接原样交给用户。 */
export function openUrlInBrowser(url) {
  const { executable, args } = browserOpenCommand(process.platform, url);
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeAllListeners("error");
      child.removeAllListeners("spawn");
      if (result.opened) child.unref();
      resolve(result);
    };
    const child = spawn(executable, args, { detached: true, stdio: "ignore", windowsHide: true });
    timer = setTimeout(() => settle({ opened: true }), 1_000);
    child.once("spawn", () => settle({ opened: true }));
    child.once("error", (error) => settle({ opened: false, reason: error.message }));
  });
}
