/**
 * 失效标记：服务端判定本机 ZCode 的登录已失效时，记下该 JWT 的指纹，之后跳过它，改用本插件保存的登录。
 * ZCode 重新登录后 JWT 会变，指纹对不上，就自动恢复「优先使用本机 ZCode 的登录」。
 * 标记里只有指纹（哈希），不是凭证。
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { paths } from "./config.mjs";
import { sha256 } from "./keyring.mjs";

function markerPath(env) {
  return join(paths(env).home, "zcode-rejected.json");
}

export function jwtFingerprint(token) {
  return sha256(token).toString("hex").slice(0, 32);
}

/** 标记的有效期：万一被误标（例如服务端短暂故障），到期后会重新尝试本机 ZCode 的登录。 */
const MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function isZcodeRejected(token, env = process.env) {
  try {
    const marker = JSON.parse(await readFile(markerPath(env), "utf8"));
    const fresh = typeof marker?.at === "string" && Date.now() - Date.parse(marker.at) <= MARKER_TTL_MS;
    return fresh && marker.fingerprint === jwtFingerprint(token);
  } catch {
    return false;
  }
}

export async function markZcodeRejected(token, env = process.env) {
  try {
    const file = markerPath(env);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(
      file,
      `${JSON.stringify({ fingerprint: jwtFingerprint(token), at: new Date().toISOString() })}\n`,
      { mode: 0o600 },
    );
  } catch {
    // 写不下标记只影响回退的及时性：下一次请求仍会被服务端拒绝并再次尝试记录。
  }
}

export async function clearZcodeRejected(env = process.env) {
  await rm(markerPath(env), { force: true }).catch(() => {});
}
