/**
 * 凭据文件的加密与系统密钥。与 ZCode 开源实现（packages/shared/src/credential-security，
 * Apache-2.0）同一套算法，因此能直接读它的共享凭据库：
 *   密文 = base64url(iv) . base64url(tag) . base64url(密文)，AES-256-GCM；
 *   32 字节密钥存放在系统凭据库，条目 = (service, sha256(凭据文件路径) 的 hex)，值为 base64url 的密钥。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { ToolError } from "./errors.mjs";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function sha256(value) {
  return createHash("sha256").update(value).digest();
}

export function seal(value, key) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), bytes].map((part) => part.toString("base64url")).join(".");
}

export function openSeal(payload, key) {
  const parts = payload.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]*$/.test(part))) {
    throw new ToolError("凭据密文格式不对");
  }
  const [iv, tag, bytes] = parts.map((part) => Buffer.from(part, "base64url"));
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new ToolError("凭据密文格式不对");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(bytes), decipher.final()]).toString("utf8");
  } catch {
    throw new ToolError("凭据解密失败：密钥与密文不匹配");
  }
}

/** 密钥指纹：sha256 的前 24 位 hex，写在密文里用来核对密钥是否对得上。 */
export function keyFingerprint(key) {
  return sha256(key).toString("hex").slice(0, 24);
}

function entryFor(keyring, service, filePath) {
  const account = sha256(resolve(filePath)).toString("hex");
  return new keyring.AsyncEntry(service, account, { linux: { store: "secret-service" } });
}

/** 读取某个凭据文件对应的密钥；`create` 为真且条目不存在时新建。 */
export async function systemKey(keyring, service, filePath, { create = false } = {}) {
  let encoded;
  try {
    encoded = await entryFor(keyring, service, filePath).getPassword();
  } catch (error) {
    throw new ToolError(`系统凭据库不可用：${error?.message ?? error}`, undefined, { cause: error });
  }
  if (encoded === null || encoded === "") {
    if (!create) throw new ToolError("系统凭据库里没有对应的密钥");
    const created = randomBytes(KEY_BYTES).toString("base64url");
    await entryFor(keyring, service, filePath).setPassword(created);
    return Buffer.from(created, "base64url");
  }
  const key = Buffer.from(encoded, "base64url");
  if (key.length !== KEY_BYTES) throw new ToolError("系统凭据库里的密钥格式不对");
  return key;
}

export async function deleteSystemKey(keyring, service, filePath) {
  try {
    await entryFor(keyring, service, filePath).deletePassword();
  } catch {
    // 条目本来就不存在时视为已清除。
  }
}
