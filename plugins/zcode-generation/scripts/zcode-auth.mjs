/**
 * ZCode 鉴权：检查、核实、登录、退出。不输出任何凭证。
 *
 * 登录优先级：本机 ZCode 已登录就直接用（只读它的共享凭据库，不要求本插件单独登录）；
 * 本机没有可用登录时，走 ZCode 开源的登录流程（init → 浏览器授权 → 轮询），全程不需要安装 ZCode，
 * 结果保存在本插件自己的凭据库。
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { findIdentity, reasonText, resolveIdentity, verifyIdentity } from "./lib/auth.mjs";
import { ensureNode, parseArgs, runCli, scriptPath } from "./lib/cli.mjs";
import { paths } from "./lib/config.mjs";
import { loadKeyring, setupDeps } from "./lib/deps.mjs";
import { AUTH_SKILL_HINT, EXIT, ToolError } from "./lib/errors.mjs";
import {
  LOGIN_PROVIDERS,
  LOGIN_PROVIDER_TEXT,
  LoginError,
  createPollToken,
  initLogin,
  openUrlInBrowser,
  waitForLogin,
} from "./lib/login.mjs";
import { clearOwnIdentity, saveOwnIdentity } from "./lib/own-store.mjs";

const self = scriptPath(import.meta.url);
/** 与 ZCode 国内客户端「浏览器授权」相同的入口。 */
const DEFAULT_PROVIDER = "zai_cn";
/** login wait 的默认等待上限：留在常见的 120 秒前台命令限时之内，到时间返回 pending，可以接着等。 */
const DEFAULT_WAIT_SEC = 90;
/** 一步到位的 login 面向人在终端里运行：等到链接过期为止。 */
const ONE_SHOT_WAIT_SEC = 300;

const HELP = `ZCode 鉴权（不输出任何凭证）
用法：
  node zcode-auth.mjs status [--json]        本地检查：依赖与凭证来源，不发请求
  node zcode-auth.mjs verify [--json]        再向服务端核实身份与额度（免费）
  node zcode-auth.mjs setup [--json]         按需安装运行依赖
  node zcode-auth.mjs login start [--provider zai_cn|zai|bigmodel] [--no-browser] [--json]
  node zcode-auth.mjs login wait [--timeout-sec 秒] [--json]
  node zcode-auth.mjs login [同 start 的参数] [--timeout-sec 秒] [--json]
  node zcode-auth.mjs logout [--json]        清除本插件保存的登录
退出码：0 成功；2 用法错误；3 依赖缺失（先 setup）；4 需要登录（先 login）；5 账号没有对应能力；6 暂时性故障。`;

const AUTHORIZE_GUIDE =
  "在浏览器里登录后会出现“ZCode would like to access your Z.ai account / ZCode 授权请求”，勾选协议并点“继续 / Continue / 同意”；页面跳到 zcode.z.ai 的结果页才算完成。";

const OPTIONS = {
  help: { type: "boolean" },
  provider: { type: "string" },
  "no-browser": { type: "boolean" },
  "timeout-sec": { type: "number" },
};

// ── 进行中的登录（只含短命的轮询令牌和 flow 标识，登录完成或过期后删除） ──

async function savePendingLogin(env, state) {
  const file = paths(env).pendingLogin;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${JSON.stringify(state)}\n`, { mode: 0o600 });
}

async function loadPendingLogin(env) {
  try {
    const state = JSON.parse(await readFile(paths(env).pendingLogin, "utf8"));
    const valid =
      typeof state?.pollToken === "string" &&
      typeof state?.flowId === "string" &&
      typeof state?.pollIntervalMs === "number" &&
      Number.isFinite(state.pollIntervalMs) &&
      typeof state?.deadlineMs === "number" &&
      Number.isFinite(state.deadlineMs) &&
      LOGIN_PROVIDERS.includes(state.provider);
    return valid ? state : undefined;
  } catch {
    return undefined;
  }
}

async function dropPendingLogin(env) {
  await rm(paths(env).pendingLogin, { force: true });
}

const loginNext = (subcommand) => `node "${self}" login ${subcommand}`;

// ── 命令 ──

/** 本地检查：依赖是否就绪、会使用哪一份登录。不发请求。判断规则与实际调用时相同。 */
async function localStatus(keyring, env) {
  const found = await findIdentity({ keyring, env });
  if (found.ok) {
    const { identity } = found;
    return {
      state: "ready",
      source: identity.source,
      provider: identity.provider,
      family: identity.family,
      plan: "PERSONAL",
      ...(identity.source === "plugin"
        ? {
            saved_at: identity.savedAt,
            message: `本机 ZCode 登录不可用（${reasonText(found.zcodeReason)}），将使用本插件保存的登录。`,
          }
        : { message: "将使用本机 ZCode 的登录。" }),
    };
  }
  return {
    state: "login_required",
    exitCode: EXIT.loginRequired,
    message: `没有可用的登录：${reasonText(found.zcodeReason)}；${reasonText(found.ownReason)}。需要先登录。`,
    next: loginNext("start"),
    detail: AUTH_SKILL_HINT,
  };
}

async function statusCommand(env) {
  ensureNode();
  const keyring = await loadKeyring(env, { selfPath: self });
  return localStatus(keyring, env);
}

/** 在本地检查之后，再用免费的额度接口向服务端核实一次。 */
async function verifyCommand(env) {
  ensureNode();
  const keyring = await loadKeyring(env, { selfPath: self });
  const found = await findIdentity({ keyring, env });
  if (!found.ok) return localStatus(keyring, env);
  const { identity } = found;
  const source = identity.source;
  const result = await verifyIdentity({ identity, env });
  const facts = {
    source,
    provider: identity.provider,
    family: identity.family,
    plan: "PERSONAL",
    ...(source === "plugin" ? { saved_at: identity.savedAt } : {}),
  };
  if (result.ok) {
    return {
      state: "ready",
      ...facts,
      verified: true,
      quota: result.quota,
      level: result.level,
      next_refresh_at: result.nextRefreshAt,
    };
  }
  const exitCode =
    result.kind === "login_required"
      ? EXIT.loginRequired
      : result.kind === "plan_required"
        ? EXIT.planRequired
        : EXIT.failed;
  const state = result.kind === "network" || result.kind === "failed" ? "verify_failed" : result.kind;
  return {
    ...facts,
    state,
    verified: false,
    message: result.message,
    exitCode,
    ...(result.kind === "login_required" ? { next: loginNext("start"), detail: AUTH_SKILL_HINT } : {}),
  };
}

async function setupCommand(env) {
  ensureNode();
  const info = await setupDeps({ env });
  return { state: "ready", ...info, message: "运行依赖已就绪。", next: `node "${self}" status` };
}

/** 发起登录：拿到授权链接并保存轮询状态。链接同时写到 stderr，终端里立刻能看到。 */
async function loginStart(values, env) {
  ensureNode();
  const keyring = await loadKeyring(env, { selfPath: self });
  const provider = values.provider ?? DEFAULT_PROVIDER;
  if (!LOGIN_PROVIDERS.includes(provider)) {
    throw new ToolError(`--provider 只能是 ${LOGIN_PROVIDERS.join(" / ")}。`, EXIT.usage, { state: "usage" });
  }
  const pollToken = createPollToken();
  const flow = await initLogin({ provider, pollToken, env });
  await savePendingLogin(env, {
    provider,
    pollToken,
    flowId: flow.flowId,
    pollIntervalMs: flow.pollIntervalMs,
    deadlineMs: flow.deadlineMs,
  });
  process.stderr.write(`请在浏览器里打开下面的链接完成登录与授权：\n${flow.authorizeUrl}\n`);
  const browser = values["no-browser"] ? undefined : await openUrlInBrowser(flow.authorizeUrl);
  return {
    state: "authorize",
    provider,
    account: LOGIN_PROVIDER_TEXT[provider],
    authorize_url: flow.authorizeUrl,
    expires_in_sec: Math.max(0, Math.round((flow.deadlineMs - Date.now()) / 1000)),
    browser_opened: browser ? browser.opened : false,
    ...(browser && !browser.opened ? { browser_reason: browser.reason } : {}),
    guide: AUTHORIZE_GUIDE,
    message: "已发起登录，等待用户在浏览器里授权。",
    next: "把 authorize_url 原样交给用户（不要改写）并转述 guide；用户确认完成后运行：",
    next_command: loginNext("wait"),
    switch_command: `用户说明账号类型不同时重新发起（上一个链接随之失效）：node "${self}" login start --provider <${LOGIN_PROVIDERS.filter(
      (item) => item !== provider,
    ).join("|")}>`,
  };
}

/** 等待用户完成授权；成功后保存登录并核实。到时间仍未完成时返回 pending，下次可以接着等。 */
async function loginWait(values, env, defaultWaitSec = DEFAULT_WAIT_SEC) {
  ensureNode();
  const pending = await loadPendingLogin(env);
  if (!pending) {
    throw new ToolError("没有进行中的登录：请先运行 login start。", EXIT.loginRequired, {
      state: "login_required",
      next: loginNext("start"),
    });
  }
  if (pending.deadlineMs <= Date.now()) {
    await dropPendingLogin(env);
    throw new ToolError("本次登录已超时，请重新运行 login start。", EXIT.loginRequired, {
      state: "login_required",
      next: loginNext("start"),
    });
  }
  const keyring = await loadKeyring(env, { selfPath: self });
  const timeoutSec = values["timeout-sec"] ?? defaultWaitSec;
  const timeoutMs = Math.min(timeoutSec * 1000, pending.deadlineMs - Date.now());
  const startedAt = Date.now();
  let ready;
  try {
    ready = await waitForLogin({
      provider: pending.provider,
      pollToken: pending.pollToken,
      flow: {
        flowId: pending.flowId,
        pollIntervalMs: pending.pollIntervalMs,
        deadlineMs: pending.deadlineMs,
      },
      timeoutMs,
      env,
      onProgress: ({ polls, remainingMs }) => {
        process.stderr.write(`仍在等待浏览器里的授权（已轮询 ${polls} 次，还可等 ${Math.round(remainingMs / 1000)} 秒）\n`);
      },
    });
  } catch (error) {
    await dropPendingLogin(env);
    // 服务端判定 flow 失效或授权失败：和本机到期走同一个出口（退出码 4，从 login start 重新开始）。
    if (error instanceof LoginError && (error.kind === "timeout" || error.kind === "failed")) {
      throw new ToolError(error.message, EXIT.loginRequired, {
        state: "login_required",
        kind: error.kind,
        next: loginNext("start"),
      });
    }
    throw error;
  }
  const waitedSec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  if (ready.status === "pending") {
    // 一直等到链接过期：再等也没有意义，和「过期后才来等」走同一个出口。
    if (pending.deadlineMs <= Date.now()) {
      await dropPendingLogin(env);
      throw new ToolError("本次登录已超时，请重新运行 login start。", EXIT.loginRequired, {
        state: "login_required",
        next: loginNext("start"),
      });
    }
    return {
      state: "pending",
      waited_sec: waitedSec,
      polls: ready.polls,
      remaining_sec: Math.max(0, Math.round((pending.deadlineMs - Date.now()) / 1000)),
      message: ready.polls ? "服务端还没有收到授权，用户还没有完成。" : "一直没有连上登录服务，请检查网络后再试。",
      next: "问清浏览器最后停在哪个页面；用户完成授权后再次运行（不需要重新发起）：",
      next_command: loginNext("wait"),
    };
  }
  await saveOwnIdentity(
    { keyring, env },
    {
      zcodeJwt: ready.token,
      planToken: ready.accessToken,
      ...(ready.refreshToken ? { refreshToken: ready.refreshToken } : {}),
      provider: pending.provider,
      family: ready.family,
      user: ready.user,
    },
  );
  await dropPendingLogin(env);
  const identity = await resolveIdentity({ keyring, env });
  const result = await verifyIdentity({ identity, env });
  const base = {
    source: identity.source,
    provider: identity.provider,
    family: identity.family,
    user: { ...(ready.user.name ? { name: ready.user.name } : {}), ...(ready.user.email ? { email: ready.user.email } : {}) },
    saved_to: paths(env).store,
  };
  if (result.ok) {
    return { ...base, state: "ready", verified: true, quota: result.quota, level: result.level, message: "登录成功。" };
  }
  const exitCode =
    result.kind === "login_required"
      ? EXIT.loginRequired
      : result.kind === "plan_required"
        ? EXIT.planRequired
        : EXIT.failed;
  return {
    ...base,
    state: result.kind === "network" || result.kind === "failed" ? "verify_failed" : result.kind,
    verified: false,
    message: `登录已完成，但核实未通过：${result.message}`,
    exitCode,
    ...(result.kind === "plan_required"
      ? { next: "登录的可能不是带 Coding Plan 的账号。用户要换账号时重新发起：", next_command: loginNext("start") }
      : result.kind === "login_required"
        ? { next: loginNext("start"), detail: AUTH_SKILL_HINT }
        : {}),
  };
}

async function loginCommand(values, env, subcommand) {
  if (subcommand === "start") return loginStart(values, env);
  if (subcommand === "wait") return loginWait(values, env);
  if (subcommand !== undefined) {
    throw new ToolError(`login 的子命令只能是 start 或 wait，收到：${subcommand}`, EXIT.usage, { state: "usage" });
  }
  // 一步到位：发起后原地等待，直到链接过期。适合人在终端里直接运行。
  const started = await loginStart(values, env);
  const done = await loginWait(values, env, ONE_SHOT_WAIT_SEC);
  return { authorize_url: started.authorize_url, browser_opened: started.browser_opened, ...done };
}

async function logoutCommand(env) {
  ensureNode();
  await dropPendingLogin(env);
  try {
    const keyring = await loadKeyring(env, { selfPath: self });
    await clearOwnIdentity({ keyring, env });
  } catch (error) {
    // 依赖缺失时至少把凭据文件删掉；系统凭据库里的密钥条目会留下来，它本身不是凭证。
    if (error.exitCode !== EXIT.depsMissing) throw error;
    await rm(paths(env).store, { force: true });
  }
  return {
    state: "logged_out",
    message: "已清除本插件保存的登录。本机 ZCode 自己的登录不受影响；如也不再使用，请在 ZCode 里退出。",
  };
}

const USAGE = (text) => new ToolError(text, EXIT.usage, { state: "usage", detail: HELP });

await runCli(async () => {
  const env = process.env;
  const { values, positionals } = parseArgs(process.argv.slice(2).filter((arg) => arg !== "--json"), { options: OPTIONS });
  const command = positionals[0] ?? "status";
  if (values.help || command === "help") return { state: "usage", message: HELP };
  switch (command) {
    case "status":
      return statusCommand(env);
    case "verify":
      return verifyCommand(env);
    case "setup":
      return setupCommand(env);
    case "logout":
      return logoutCommand(env);
    case "login":
      return loginCommand(values, env, positionals[1]);
    default:
      throw USAGE(`未知命令：${command}`);
  }
});
