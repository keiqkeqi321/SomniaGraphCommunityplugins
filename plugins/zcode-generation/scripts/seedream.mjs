/**
 * Seedream 生图：按文字生成一张图片；给参考图时按参考图改图。
 *
 * 用法：
 *   node seedream.mjs "<提示词>" [--reference <路径|https|data:>] [--out <文件>] [--json] [--dry-run]
 *
 * 每次调用都会提交一次新的生成并消耗额度。成功后图片保存到工作区
 * （默认 generated-images/<时间戳>-<描述>.<ext>），同名不覆盖。不输出任何凭证。
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { apiRequest } from "./lib/api.mjs";
import { parseArgs, runCli, scriptPath } from "./lib/cli.mjs";
import { SCENARIOS } from "./lib/config.mjs";
import { EXIT, ToolError } from "./lib/errors.mjs";
import { defaultOutputPath, downloadToFile, resolveOutputPath } from "./lib/files.mjs";
import { readImage, resolveImage } from "./lib/materials.mjs";
import { openSession } from "./lib/session.mjs";

const self = scriptPath(import.meta.url);
const INVOKE_PATH = "/api/v1/toolhub/tool/image_generate/invoke";
const INVOKE_TIMEOUT_MS = 185_000;
const RETRY_DELAY_MS = 5_000;
const CALLING_POLL_MS = 5_000;
const CALLING_MAX_ATTEMPTS = 36;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const OUTPUT_TYPES = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };

const CODE_TEXT = {
  3001: "请求参数不合法（提示词为空、参考图格式或大小不对等）",
  3002: "请求过于频繁，请稍后再试",
  3701: "生图服务暂不可用，请稍后再试",
  3702: "同一请求正在处理中，请稍后再试",
  3703: "生成失败（可能是内容未通过审核或上游繁忙），可调整提示词后重试",
  3705: "生图接口不存在，当前 ZCode 服务端可能还未开放该能力",
  3706: "当前账号无法使用生图：需要关联 Z.ai 账号并绑定手机号（海外账号需绑定邮箱）",
  3707: "参考图为空、过大或类型不支持（仅 png / jpeg / webp，最大 10 MiB）",
  2005: "参考图上传失败，请稍后重试",
  2007: "服务端或上游暂时故障，请稍后重试",
};

const HELP = `Seedream 生图
用法：node seedream.mjs "<提示词>" [--reference <路径|https|data:>] [--out <文件>] [--json] [--dry-run]
  --reference  参考图：工作区内的本地路径、https 地址或 data:image/...;base64（png / jpeg / webp，最大 10 MiB）
  --out        保存位置（工作区内，不能已存在）；默认 generated-images/<时间戳>-<描述>.<ext>
  --dry-run    只校验参数、显示将要发送的内容，不上传、不提交、不消耗额度
退出码：0 成功；1 失败；2 用法错误；3 依赖缺失；4 需要登录；5 账号没有对应能力；6 暂时性故障。`;

async function invokeGenerate(ctx, body) {
  // 同一个 Idempotency-Key 只用于「同一次生成」的重试，不会多扣一次。
  const headers = { "Content-Type": "application/json", "Idempotency-Key": randomUUID() };
  let transientRetried = false;
  for (let attempt = 1; ; attempt += 1) {
    const result = await apiRequest({
      ...ctx,
      path: INVOKE_PATH,
      headers,
      body: JSON.stringify(body),
      timeoutMs: INVOKE_TIMEOUT_MS,
      codeText: CODE_TEXT,
    });
    if (result.transient) {
      // 瞬时失败（超时、断线、5xx、429、3702）只同键重试一次：服务端可能已经在生成。
      if (!transientRetried) {
        transientRetried = true;
        await delay(RETRY_DELAY_MS);
        continue;
      }
      const maybeCharged = result.unconfirmed || result.code === 3702;
      throw new ToolError(
        `生图失败：${result.message}。${maybeCharged ? "这次请求可能已被服务端受理，请稍等片刻再试，立刻重新生成可能重复扣费。" : "可以稍后重试。"}`,
        EXIT.transient,
        { state: "transient", unconfirmed: Boolean(maybeCharged) },
      );
    }
    if (result.code !== undefined) {
      throw new ToolError(`生图失败：${result.message}`, EXIT.failed, { state: "failed", code: result.code });
    }
    const { state, output, replayed, invocation_id: invocationId } = result.data;
    if (state === "SUCCEEDED" && typeof output?.image_url === "string" && output.image_url.trim()) {
      return { imageUrl: output.image_url.trim(), invocationId: invocationId ?? null };
    }
    // 服务端还在处理：沿用同一个键继续问，不会多扣一次。
    if (state === "CALLING" && attempt < CALLING_MAX_ATTEMPTS) {
      await delay(CALLING_POLL_MS);
      continue;
    }
    if (state === "SUCCEEDED" && replayed) {
      throw new ToolError("这次生成的结果已经返回过、无法再取回图片地址，请重新生成。", EXIT.failed, { state: "failed" });
    }
    if (state === "UNKNOWN") {
      throw new ToolError("生成结果未确认（上游超时），可以稍后重新生成。", EXIT.transient, { state: "transient" });
    }
    if (state === "CALLING") {
      throw new ToolError("上一次生成请求还在处理，结果未确认。请稍等片刻再试，立刻重新生成可能重复扣费。", EXIT.transient, {
        state: "transient",
        unconfirmed: true,
      });
    }
    throw new ToolError(`生图没有返回图片（state=${typeof state === "string" ? state.slice(0, 40) : "未知"}）。`, EXIT.failed, {
      state: "failed",
    });
  }
}

await runCli(async () => {
  const { values, positionals } = parseArgs(process.argv.slice(2).filter((arg) => arg !== "--json"), {
    options: {
      help: { type: "boolean" },
      reference: { type: "string" },
      out: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  const usage = (message) => new ToolError(message, EXIT.usage, { state: "usage", detail: HELP });
  if (values.help) return { state: "usage", message: HELP };
  const prompt = positionals.join(" ").trim();
  if (!prompt) throw usage("缺少提示词。");
  const out = values.out ? await resolveOutputPath(values.out, "--out") : undefined;
  const output = out ?? defaultOutputPath({ directory: "generated-images", description: prompt, extension: ".jpg" });

  if (values["dry-run"]) {
    // 只校验参数，不上传、不提交。
    const image = values.reference ? await readImage(values.reference, "参考图") : undefined;
    return {
      state: "dry_run",
      scenario: SCENARIOS.seedream,
      path: INVOKE_PATH,
      body: { query: prompt, ...(image ? { image: image.href ?? "(本地图片，提交时先上传)" } : {}) },
      output,
    };
  }

  const identity = await openSession({ selfPath: self });
  const ctx = { identity, scenario: SCENARIOS.seedream };
  const image = values.reference ? await resolveImage(ctx, values.reference, "参考图") : undefined;
  const { imageUrl, invocationId } = await invokeGenerate(ctx, image ? { query: prompt, image } : { query: prompt });

  const result = { state: "succeeded", image_url: imageUrl, invocation_id: invocationId, note: "image_url 是临时链接，会过期，请以保存的文件为准。" };
  try {
    const saved = await downloadToFile(imageUrl, output, {
      timeoutMs: 60_000,
      maxBytes: MAX_IMAGE_BYTES,
      renameByType: { table: OUTPUT_TYPES, fallback: ".jpg" },
    });
    return { ...result, path: saved.path, bytes: saved.bytes, type: saved.type };
  } catch (error) {
    // 图已经生成并计费：下载失败也要把临时链接交回去。
    return { ...result, path: null, warning: `图片已生成，但保存失败，可直接使用临时链接。${error.message}` };
  }
});
