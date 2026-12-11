/**
 * 结果不明时的原始请求体。带 request_id 重放必须逐字节复用：重传素材会换地址，
 * 请求体一变，同一个 Idempotency-Key 就会被服务端判成 3702。
 * 记录里只有提示词和素材地址，不含身份；确认成功、被明确拒绝或 24 小时后删除。
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { paths } from "./config.mjs";

const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

/** key 就是 Idempotency-Key，只接受安全字符，避免路径拼接。 */
function pendingFile(kind, key, env) {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(key)) return undefined;
  return join(paths(env).pendingTasks, kind, `${key}.json`);
}

/** 删除超过有效期的记录；读不出来的记录也一并清掉。 */
async function prune(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!/^[A-Za-z0-9-]{1,64}\.json$/.test(name)) continue;
    const file = join(dir, name);
    try {
      const record = JSON.parse(await readFile(file, "utf8"));
      if (typeof record?.createdAt === "number" && Date.now() - record.createdAt <= PENDING_TTL_MS) continue;
    } catch {
      // 读不出来的记录没有重放价值，下面直接删除。
    }
    await rm(file, { force: true }).catch(() => {});
  }
}

/** 保存首次提交的请求体，返回 saved / failed。 */
export async function savePending(kind, key, body, env = process.env) {
  const file = pendingFile(kind, key, env);
  if (!file) return "failed";
  try {
    const dir = join(paths(env).pendingTasks, kind);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await prune(dir);
    await writeFile(file, `${JSON.stringify({ createdAt: Date.now(), body })}\n`, { mode: 0o600 });
    return "saved";
  } catch {
    return "failed";
  }
}

/** 取出首次提交的请求体；不存在、过期或读不出来时返回 undefined。 */
export async function loadPending(kind, key, env = process.env) {
  const file = pendingFile(kind, key, env);
  if (!file) return undefined;
  try {
    const record = JSON.parse(await readFile(file, "utf8"));
    if (typeof record?.createdAt !== "number" || Date.now() - record.createdAt > PENDING_TTL_MS) {
      await rm(file, { force: true });
      return undefined;
    }
    return record.body && typeof record.body === "object" ? record.body : undefined;
  } catch {
    return undefined;
  }
}

export async function dropPending(kind, key, env = process.env) {
  const file = pendingFile(kind, key, env);
  if (file) await rm(file, { force: true });
}
