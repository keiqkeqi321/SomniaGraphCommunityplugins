/**
 * 本插件自己的凭据库：只在用户经本插件完成登录（本机没有可用 ZCode 登录时的回退路径）后才有内容。
 * 文件放在 ~/.somnia/zcode-auth，加密方式与 ZCode 共享凭据库相同，但使用独立的密钥条目，
 * 因此不会与 ZCode 的凭据库互相影响。
 */
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { paths } from "./config.mjs";
import { ToolError } from "./errors.mjs";
import { deleteSystemKey, keyFingerprint, openSeal, seal, systemKey } from "./keyring.mjs";

const SERVICE = "Somniagraph zcode-generation";
const PREFIX = "v1:";
const VERSION = 1;

function openValue(value, key) {
  if (typeof value !== "string" || !value.startsWith(PREFIX)) throw new ToolError("凭据格式不对");
  const [fingerprint, sealed] = value.slice(PREFIX.length).split(":");
  if (fingerprint !== keyFingerprint(key)) throw new ToolError("凭据的密钥指纹不匹配");
  return openSeal(sealed, key);
}

export async function loadOwnIdentity({ keyring, env = process.env }) {
  const file = paths(env).store;
  let record;
  try {
    record = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: false, reason: "plugin_store_missing" };
    return { ok: false, reason: "plugin_store_unreadable" };
  }
  if (record?.version !== VERSION || !record.entries || typeof record.entries !== "object") {
    return { ok: false, reason: "plugin_store_unreadable" };
  }
  let key;
  try {
    key = await systemKey(keyring, SERVICE, file, { create: false });
  } catch {
    return { ok: false, reason: "plugin_store_unreadable" };
  }
  const read = (name) => {
    try {
      return openValue(record.entries[name], key);
    } catch {
      return undefined;
    }
  };
  const zcodeJwt = read("zcodeJwt");
  const planToken = read("planToken");
  const meta = read("meta");
  if (!zcodeJwt || !planToken || !meta) return { ok: false, reason: "plugin_store_unreadable" };
  let info;
  try {
    info = JSON.parse(meta);
  } catch {
    return { ok: false, reason: "plugin_store_unreadable" };
  }
  return {
    ok: true,
    source: "plugin",
    zcodeJwt,
    planToken,
    provider: info.provider ?? null,
    family: info.family ?? info.provider ?? null,
    user: info.user ?? null,
    savedAt: info.savedAt ?? null,
  };
}

export async function saveOwnIdentity({ keyring, env = process.env }, identity) {
  const file = paths(env).store;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const key = await systemKey(keyring, SERVICE, file, { create: true });
  const entries = {
    zcodeJwt: seal(identity.zcodeJwt, key),
    planToken: seal(identity.planToken, key),
    ...(identity.refreshToken ? { refreshToken: seal(identity.refreshToken, key) } : {}),
    meta: seal(
      JSON.stringify({
        provider: identity.provider,
        family: identity.family,
        user: identity.user ?? null,
        savedAt: new Date().toISOString(),
      }),
      key,
    ),
  };
  for (const [name, value] of Object.entries(entries)) {
    entries[name] = `${PREFIX}${keyFingerprint(key)}:${value}`;
  }
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify({ version: VERSION, entries }, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") await chmod(temp, 0o600);
  await rename(temp, file);
  return file;
}

/** 清除本插件保存的登录；不动 ZCode 自己的凭据库。 */
export async function clearOwnIdentity({ keyring, env = process.env }) {
  const file = paths(env).store;
  await rm(file, { force: true });
  await rm(`${file}.${process.pid}.tmp`, { force: true });
  await deleteSystemKey(keyring, SERVICE, file);
}
