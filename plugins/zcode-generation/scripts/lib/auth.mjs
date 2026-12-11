/**
 * 身份解析：优先用本机 ZCode 的登录，没有时退回本插件自己保存的登录。
 * 身份头与 ZCode 开源实现 buildOfficialMcpAuthHeaders 一致；目前只支持个人版套餐。
 */
import { apiOrigin, USAGE_PATH } from "./config.mjs";
import { AUTH_SKILL_HINT, EXIT, ToolError } from "./errors.mjs";
import { loadOwnIdentity } from "./own-store.mjs";
import { isZcodeRejected, markZcodeRejected } from "./rejected.mjs";
import { readZcodeIdentity } from "./zcode-store.mjs";

const REASON_TEXT = {
  zcode_store_missing: "本机没有 ZCode 登录（没有安装 ZCode，或已退出登录）",
  zcode_store_unreadable: "ZCode 凭据库读不出来（可能是不支持的旧格式）",
  zcode_not_logged_in: "本机 ZCode 未登录",
  zcode_key_unavailable: "系统凭据库里没有 ZCode 凭据库对应的密钥（换了系统用户或凭据被清除）",
  zcode_plan_credential_missing: "本机 ZCode 已登录，但没有可用的 Coding Plan 凭证",
  zcode_login_rejected: "本机 ZCode 的登录已被服务端判定失效",
  plugin_store_missing: "本插件没有保存过登录",
  plugin_store_unreadable: "本插件保存的登录读不出来",
};

export function reasonText(reason) {
  return REASON_TEXT[reason] ?? reason;
}

/**
 * 查找可用身份：优先用本机 ZCode 的登录；它不存在、不完整或已被服务端判定失效时，
 * 退回本插件自己保存的登录。返回找到的身份，或两份都不可用时的原因。
 */
export async function findIdentity({ keyring, env = process.env }) {
  const zcode = await readZcodeIdentity({ keyring, env });
  const zcodeUsable = zcode.ok && !(await isZcodeRejected(zcode.zcodeJwt, env));
  const zcodeReason = zcode.ok ? (zcodeUsable ? null : "zcode_login_rejected") : zcode.reason;
  if (zcodeUsable) return { ok: true, identity: zcode, zcodeReason, ownReason: null };
  const own = await loadOwnIdentity({ keyring, env });
  if (own.ok) return { ok: true, identity: own, zcodeReason, ownReason: null };
  return { ok: false, identity: null, zcodeReason, ownReason: own.reason };
}

/** 同 findIdentity，但两份登录都不可用时抛出「需要登录」。 */
export async function resolveIdentity({ keyring, env = process.env, selfPath }) {
  const found = await findIdentity({ keyring, env });
  if (found.ok) return found.identity;
  throw new ToolError(
    `没有可用的 ZCode 登录：${reasonText(found.zcodeReason)}；${reasonText(found.ownReason)}。需要先登录。`,
    EXIT.loginRequired,
    {
      state: "login_required",
      kind: "login_required",
      reasons: { zcode: found.zcodeReason, plugin: found.ownReason },
      next: selfPath ? `node "${selfPath}" login start` : undefined,
      detail: AUTH_SKILL_HINT,
    },
  );
}

/** 发往 ZCode API 的身份头。个人版只带 Target-Type，不带 Organization / Project。 */
export function identityHeaders(identity) {
  return {
    Authorization: `Bearer ${identity.zcodeJwt}`,
    "X-Bigmodel-Authorization": `Bearer ${identity.planToken}`,
    "Bigmodel-Target-Type": "PERSONAL",
  };
}

/**
 * 用免费的额度接口核实身份：返回是否可用、剩余额度，以及不可用时重新登录是否有用。
 * 响应里只有计数，不含凭证。
 */
export async function verifyIdentity({ identity, env = process.env }) {
  let response;
  try {
    response = await fetch(`${apiOrigin(env)}${USAGE_PATH}`, {
      method: "GET",
      headers: identityHeaders(identity),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    return { ok: false, kind: "network", message: `无法连接 ZCode 服务：${error?.message ?? error}` };
  }
  if (response.status === 401) {
    // 本机 ZCode 的登录被判定失效：记下指纹，之后改用本插件保存的登录。
    if (identity.source === "zcode") await markZcodeRejected(identity.zcodeJwt, env);
    return { ok: false, kind: "login_required", message: "ZCode 登录身份已失效，需要重新登录" };
  }
  let envelope;
  try {
    envelope = await response.json();
  } catch {
    envelope = undefined;
  }
  const serverMessage = typeof envelope?.msg === "string" && envelope.msg.trim() ? envelope.msg.trim() : "";
  if (response.status === 403) {
    return {
      ok: false,
      kind: "plan_required",
      message: `当前账号没有 Coding Plan 权限${serverMessage ? `：${serverMessage}` : ""}`,
    };
  }
  if (!response.ok) return { ok: false, kind: "network", message: `额度查询失败：HTTP ${response.status}` };
  if (envelope?.code === 3101) return { ok: false, kind: "plan_required", message: "当前账号没有有效的 Coding Plan 订阅" };
  if (envelope?.code === 1006) {
    if (identity.source === "zcode") await markZcodeRejected(identity.zcodeJwt, env);
    return { ok: false, kind: "login_required", message: "ZCode 登录身份已失效，需要重新登录" };
  }
  if (envelope?.code !== 0) {
    return { ok: false, kind: "failed", message: `额度查询失败：code ${envelope?.code ?? "-"}${serverMessage ? `，${serverMessage}` : ""}` };
  }
  const data = envelope.data && typeof envelope.data === "object" ? envelope.data : {};
  const total = data.total_usage;
  return {
    ok: true,
    quota:
      total && typeof total === "object"
        ? { used: total.used ?? null, limit: total.limit ?? null, remaining: total.remaining ?? null }
        : null,
    level: typeof data.level === "string" ? data.level : null,
    nextRefreshAt: typeof data.next_refresh_at === "number" ? new Date(data.next_refresh_at * 1000).toISOString() : null,
  };
}
