/**
 * 读取 ZCode 的共享凭据库（桌面端与 CLI 共用同一文件）。只读，从不写入：
 * 本插件不改动 ZCode 的任何文件；用户在 ZCode 里退出登录后，这里的凭证随之消失。
 *
 * 取值对应 ZCode 开源实现 officialMcpCredentials.ts：
 *   ZCode JWT 在 zcodejwttoken；
 *   套餐凭证在登录渠道所属家族的 access_token，登录渠道不是该家族时取 oauth:linked_bigmodel 里的 accessToken。
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { paths } from "./config.mjs";
import { ToolError } from "./errors.mjs";
import { keyFingerprint, openSeal, systemKey } from "./keyring.mjs";

const ZCODE_KEY_SERVICE = "ZCode Credential Encryption";
const ZCODE_SYSTEM_PREFIX = "enc:v2:";
const FAMILIES = ["bigmodel", "zai"];

function decryptZcode(value, key) {
  if (typeof value !== "string" || !value.startsWith(ZCODE_SYSTEM_PREFIX)) {
    throw new ToolError("凭据不是 enc:v2 格式");
  }
  const [source, fingerprint, sealed] = value.slice(ZCODE_SYSTEM_PREFIX.length).split(":");
  if (source !== "os") throw new ToolError(`凭据的密钥来源是 ${source}，这里只支持系统凭据库（os）`);
  if (fingerprint !== keyFingerprint(key)) throw new ToolError("凭据的密钥指纹和系统凭据库里的密钥不匹配");
  return openSeal(sealed, key).trim();
}

/** ZCode 把可用套餐记在凭据库旁的缓存里。只用来给候选项排序，读不到就按默认顺序。 */
async function planFamilyHint(credentialsPath) {
  try {
    const cache = JSON.parse(await readFile(join(dirname(credentialsPath), "coding-plan-cache.json"), "utf8"));
    const items = cache?.entryStatus?.items;
    if (!items || typeof items !== "object") return undefined;
    return FAMILIES.find((family) => items[`builtin:${family}-coding-plan`]?.status === "available");
  } catch {
    return undefined;
  }
}

function planCandidates(record, provider) {
  const out = [];
  for (const family of FAMILIES) {
    const direct = `oauth:${family}:access_token`;
    if (provider === family && typeof record[direct] === "string") out.push({ family, key: direct, linked: false });
    // 登录渠道不是 BigModel 时，套餐凭证来自「关联的 BigModel 账号」。
    if (family === "bigmodel" && provider !== "bigmodel" && typeof record["oauth:linked_bigmodel"] === "string") {
      out.push({ family: "bigmodel", key: "oauth:linked_bigmodel", linked: true });
    }
  }
  return out;
}

/** 读取本机 ZCode 登录；拿不到时返回 ok:false 和原因，不抛错。 */
export async function readZcodeIdentity({ keyring, env = process.env }) {
  const file = paths(env).zcodeCredentials;
  let record;
  try {
    record = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    return { ok: false, reason: error?.code === "ENOENT" ? "zcode_store_missing" : "zcode_store_unreadable" };
  }
  if (!record || typeof record !== "object" || typeof record.zcodejwttoken !== "string" || !record.zcodejwttoken) {
    return { ok: false, reason: "zcode_not_logged_in" };
  }

  let key;
  try {
    key = await systemKey(keyring, ZCODE_KEY_SERVICE, file, { create: false });
  } catch (error) {
    return { ok: false, reason: "zcode_key_unavailable", detail: error.message };
  }
  const decrypt = (name) => {
    try {
      return typeof record[name] === "string" ? decryptZcode(record[name], key) : undefined;
    } catch {
      return undefined;
    }
  };
  const zcodeJwt = decrypt("zcodejwttoken");
  if (!zcodeJwt) return { ok: false, reason: "zcode_not_logged_in" };

  const provider = decrypt("oauth:active_provider") || null;
  const hint = await planFamilyHint(file);
  const candidates = planCandidates(record, provider).sort((a, b) => Number(b.family === hint) - Number(a.family === hint));
  for (const candidate of candidates) {
    const decrypted = decrypt(candidate.key);
    if (!decrypted) continue;
    let planToken = decrypted;
    if (candidate.linked) {
      let linked;
      let profileId;
      try {
        linked = JSON.parse(decrypted);
        profileId = JSON.parse(decrypt(`oauth:${provider}:user_info`) ?? "null")?.id;
      } catch {
        continue;
      }
      if (typeof linked?.accessToken !== "string" || !linked.accessToken.trim()) continue;
      if (typeof linked?.customerId !== "string" || !linked.customerId.trim()) continue;
      // 关联材料必须属于当前登录的用户。
      if (typeof profileId === "string" && typeof linked.userId === "string" && profileId !== linked.userId) continue;
      planToken = linked.accessToken;
    }
    if (!planToken.trim()) continue;
    return { ok: true, source: "zcode", zcodeJwt, planToken: planToken.trim(), provider, family: candidate.family };
  }
  return { ok: false, reason: "zcode_plan_credential_missing" };
}
