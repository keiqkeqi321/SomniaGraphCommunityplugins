/** 生成类命令的共同前置：检查 Node 版本 → 加载运行依赖 → 解析身份。任何一步失败都带着下一步指引退出。 */
import { dirname, join } from "node:path";
import { resolveIdentity } from "./auth.mjs";
import { ensureNode } from "./cli.mjs";
import { loadKeyring } from "./deps.mjs";

export async function openSession({ env = process.env, selfPath } = {}) {
  ensureNode();
  const keyring = await loadKeyring(env, { selfPath });
  // 生成类脚本自己只有 setup；登录命令在旁边的 zcode-auth.mjs 里。
  const authPath = selfPath ? join(dirname(selfPath), "zcode-auth.mjs") : undefined;
  const identity = await resolveIdentity({ keyring, env, selfPath: authPath });
  return identity;
}
