/** 端点、路径与固定版本。这里不存放任何凭证。 */
import { homedir } from "node:os";
import { join } from "node:path";
import { ToolError } from "./errors.mjs";

export const DEFAULT_ORIGIN = "https://zcode.z.ai";
export const KEYRING_PACKAGE = "@napi-rs/keyring";
/** 与 ZCode 开源实现使用同一版本，保证系统凭据库条目的命名和编码一致。 */
export const KEYRING_VERSION = "2.1.2";
/** 全局 fetch、AbortSignal.timeout 与 base64url 解码需要 Node 18。 */
export const MIN_NODE_MAJOR = 18;

export const USAGE_SCENARIO_HEADER = "X-Usage-Scenario";
export const UPLOAD_PATH = "/api/v1/toolhub/files";
/** 官方 MCP 的额度读取：免费，只校验身份和套餐，适合用来核实登录是否还有效。 */
export const USAGE_PATH = "/api/v1/mcp/usage";
export const OAUTH_INIT_PATH = "/api/v1/oauth/cli/init";
export const OAUTH_POLL_PATH = (flowId) => `/api/v1/oauth/cli/poll/${encodeURIComponent(flowId)}`;

export const SCENARIOS = Object.freeze({
  seedream: "seedream-image",
  seedance: "seedance-video",
  hyper3d: "hyper3d_model3d",
});

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** ZCode API 站点地址。只允许 https；本机回环放开 http 仅供本地自测。 */
export function apiOrigin(env = process.env) {
  const raw = (env.SOMNIAGRAPH_ZCODE_ORIGIN ?? DEFAULT_ORIGIN).trim().replace(/\/+$/, "");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError(`SOMNIAGRAPH_ZCODE_ORIGIN 无法解析：${raw}`);
  }
  if (url.origin !== raw || url.username || url.password) {
    throw new ToolError(`SOMNIAGRAPH_ZCODE_ORIGIN 只能是不带路径的站点地址：${raw}`);
  }
  const loopbackHttp = url.protocol === "http:" && LOOPBACK.has(url.hostname);
  if (url.protocol !== "https:" && !loopbackHttp) {
    throw new ToolError(`SOMNIAGRAPH_ZCODE_ORIGIN 必须是 https：${raw}`);
  }
  return raw;
}

/**
 * 所有落盘位置。依赖放在受管数据目录的 tools/ 下（未注入时用 ~/.somnia/tools），
 * 都在插件内容目录和 Skill 投影目录之外；插件升级或卸载不会动它们。
 */
export function paths(env = process.env) {
  const home = env.SOMNIAGRAPH_ZCODE_AUTH_HOME?.trim() || join(homedir(), ".somnia", "zcode-auth");
  const managed = env.SOMNIAGRAPH_MANAGED_DATA_DIR?.trim();
  const toolsRoot = managed ? join(managed, "tools") : join(homedir(), ".somnia", "tools");
  const depsRoot = env.SOMNIAGRAPH_ZCODE_DEPS_DIR?.trim() || join(toolsRoot, "zcode-generation");
  // ZCode 自己的共享凭据库：桌面端与 CLI 共用同一文件。
  const zcodeBase = env.ZCODE_DATA_BASE_DIR?.trim() || homedir();
  return {
    home,
    /** 本插件自己保存的登录（仅在本插件发起登录后才有）。 */
    store: join(home, "credentials.json"),
    pendingLogin: join(home, "login-pending.json"),
    /** 结果不明时的原始请求体，用于带 request_id 重放。 */
    pendingTasks: join(home, "pending"),
    keyringDir: join(depsRoot, `keyring-${KEYRING_VERSION}`),
    zcodeCredentials:
      env.SOMNIAGRAPH_ZCODE_CREDENTIALS_FILE?.trim() ||
      join(zcodeBase, ".zcode", "v2", "credentials.json"),
  };
}
