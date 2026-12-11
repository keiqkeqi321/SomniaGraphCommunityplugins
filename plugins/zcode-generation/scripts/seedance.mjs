/**
 * Seedance 生视频：按文字生成一段短视频，可带参考图 / 参考视频 / 参考音频，或指定首尾帧。
 *
 * 用法：
 *   node seedance.mjs "<视频描述>" [选项]
 *   node seedance.mjs result <task_id> [--out <文件>] [--wait-sec 秒] [--json]
 *
 * 选项：
 *   --duration <4-30|-1>     时长（秒）；-1 由模型决定。不传默认 4 秒，时长越长耗时和消耗越多
 *   --ratio <比例>           16:9 / 4:3 / 1:1 / 3:4 / 9:16 / 21:9 / adaptive；不传默认 16:9
 *   --audio <true|false>     输出是否带声音；不传由服务端决定
 *   --image <路径|https>     参考图，最多 9 个（可重复）
 *   --video <https|asset:>   参考视频，最多 3 个（可重复），不支持本地文件
 *   --audio-file <路径|https> 参考音频 wav / mp3，最多 3 段（可重复），本地文件最大 2 MiB
 *   --first-frame <路径|https>  首帧图（与参考素材互斥）
 *   --last-frame <路径|https>   尾帧图，必须同时给 --first-frame
 *   --out <文件>             保存位置（工作区内，不能已存在）；默认 generated-videos/<时间戳>-<描述>.<ext>
 *   --wait-sec <秒>          本次最多等待多久，默认 220；没等到会返回 task_id，用 result 继续等
 *   --request-id <id>        仅在上一次返回「提交未确认」并给出 request_id 时原样传回
 *   --dry-run                只校验参数，不上传、不提交、不消耗额度
 *
 * 每次提交都是一个新任务并消耗额度；result 只查询，不重复提交。不输出任何凭证。
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { apiRequest } from "./lib/api.mjs";
import { parseArgs, runCli, scriptPath } from "./lib/cli.mjs";
import { SCENARIOS } from "./lib/config.mjs";
import { ApiError, EXIT, ToolError } from "./lib/errors.mjs";
import { defaultOutputPath, downloadToFile, resolveOutputPath } from "./lib/files.mjs";
import { readImage, resolveAudio, resolveImage, uploadBytes } from "./lib/materials.mjs";
import { openSession } from "./lib/session.mjs";
import { dropPending, loadPending, savePending } from "./lib/tasks.mjs";

const self = scriptPath(import.meta.url);
const KIND = "video";
const SUBMIT_PATH = "/api/v1/toolhub/tool/video_generate/invoke";
const QUERY_PATH = "/api/v1/toolhub/tool/video_generate/tasks/query";
const SUBMIT_TIMEOUT_MS = 60_000;
const QUERY_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
const RETRY_DELAY_MS = 5_000;
const SUBMIT_MAX_ATTEMPTS = 4;
const POLL_INTERVAL_MS = 8_000;
const DEFAULT_WAIT_SEC = 220;
const MIN_DURATION = 4;
const MAX_DURATION = 30;
const RATIOS = ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9", "adaptive"];
const MAX_IMAGES = 9;
const MAX_VIDEOS = 3;
const MAX_AUDIOS = 3;
const VIDEO_TYPES = { "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm" };

const CODE_TEXT = {
  3001: "请求参数不合法（提示词为空、素材格式或数量不对等）",
  3002: "请求过于频繁，请稍后再试",
  3101: "当前账号在所选范围内没有有效的 Coding Plan 订阅",
  3701: "视频生成服务暂不可用，请稍后再试",
  3702: "同一请求正在处理中，请稍后再试",
  3703: "提交被拒绝（可能是内容未通过审核、素材不合规或上游繁忙），没有创建任务，可调整后重新生成",
  3704: "任务不存在、已过期，或不是当前账号提交的",
  3705: "视频生成接口不存在，当前 ZCode 服务端可能还未开放该能力",
  3706: "当前账号无法使用视频生成：需要关联 Z.ai 账号并绑定手机号（海外账号需绑定邮箱）",
  3707: "素材为空、过大或类型不支持（本地上传仅支持 png / jpeg / webp 图片，最大 10 MiB）",
  2005: "素材上传失败，请稍后重试",
  2007: "服务端或上游暂时故障，请稍后重试",
};

const OPTIONS = {
  help: { type: "boolean" },
  duration: { type: "string" },
  ratio: { type: "string" },
  audio: { type: "string" },
  image: { type: "list" },
  video: { type: "list" },
  "audio-file": { type: "list" },
  "first-frame": { type: "string" },
  "last-frame": { type: "string" },
  out: { type: "string" },
  "wait-sec": { type: "number" },
  "request-id": { type: "string" },
  "dry-run": { type: "boolean" },
};

const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

// ── 参数 ──

function durationArg(value) {
  if (value === undefined) return undefined;
  const number = text(value) ? Number(text(value)) : NaN;
  if (!Number.isInteger(number) || (number !== -1 && (number < MIN_DURATION || number > MAX_DURATION))) {
    throw usage(`--duration 必须是 ${MIN_DURATION} 到 ${MAX_DURATION} 的整数秒，或 -1（由模型决定）。`);
  }
  return number;
}

function ratioArg(value, hasFirstFrame) {
  if (value === undefined) return undefined;
  const ratio = text(value)?.toLowerCase();
  if (!RATIOS.includes(ratio)) throw usage(`--ratio 只能是 ${RATIOS.join(" / ")}。`);
  if (hasFirstFrame && ratio !== "adaptive") {
    throw usage("用了 --first-frame 时画幅跟随首帧图：--ratio 请不传或传 adaptive。");
  }
  return ratio;
}

function generateAudioArg(value) {
  if (value === undefined) return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  throw usage("--audio 只能是 true 或 false，不确定时不要传。");
}

function remoteOnly(value, label) {
  const item = text(value);
  if (!item || !/^(https|asset):\/\//i.test(item)) throw usage(`${label} 只能是 https 或 asset:// 地址，不支持本地文件：${value}`);
  return item;
}

/** 组装提交体。dryRun 时只校验素材、不上传。 */
async function buildSubmitBody(ctx, values, prompt, { dryRun = false } = {}) {
  const images = (values.image ?? []).map((value) => text(value)).filter(Boolean);
  const videos = (values.video ?? []).map((value) => remoteOnly(value, "--video"));
  const audios = (values["audio-file"] ?? []).map((value) => text(value)).filter(Boolean);
  const firstFrame = text(values["first-frame"]);
  const lastFrame = text(values["last-frame"]);
  if (lastFrame && !firstFrame) throw usage("传 --last-frame 时必须同时传 --first-frame。");
  if (firstFrame && images.length + videos.length + audios.length) {
    throw usage("首尾帧（--first-frame / --last-frame）与参考图 / 视频 / 音频不能同时使用，请二选一。");
  }
  if (images.length > MAX_IMAGES || videos.length > MAX_VIDEOS || audios.length > MAX_AUDIOS) {
    throw usage(`参考图最多 ${MAX_IMAGES} 个、参考视频最多 ${MAX_VIDEOS} 个、参考音频最多 ${MAX_AUDIOS} 段。`);
  }
  const duration = durationArg(values.duration);
  const ratio = ratioArg(values.ratio, Boolean(firstFrame));
  const generateAudio = generateAudioArg(values.audio);

  const image = async (value, label) => {
    const prepared = await readImage(value, label);
    return prepared.href ?? (dryRun ? "(本地图片，提交时先上传)" : await uploadBytes(ctx, prepared, label));
  };
  const audio = async (value, label) => {
    if (dryRun) {
      if (!/^(https|asset|data):/i.test(value)) {
        // 只做校验：本地音频是否存在、格式和大小是否合规。
        await resolveAudio(ctx, value, label);
        return "(本地音频，提交时内联为 data URL)";
      }
    }
    return resolveAudio(ctx, value, label);
  };

  const body = { query: prompt };
  if (duration !== undefined) body.duration = duration;
  if (ratio !== undefined) body.ratio = ratio;
  if (generateAudio !== undefined) body.generate_audio = generateAudio;
  if (firstFrame) {
    body.first_frame = await image(firstFrame, "首帧图");
    if (lastFrame) body.last_frame = await image(lastFrame, "尾帧图");
  } else {
    if (images.length) body.images = await Promise.all(images.map((value, index) => image(value, `参考图 ${index + 1}`)));
    if (videos.length) body.videos = videos;
    if (audios.length) body.audios = await Promise.all(audios.map((value, index) => audio(value, `参考音频 ${index + 1}`)));
  }
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) {
    throw usage("请求体超过 4 MiB：请减少内联的本地音频或 base64 素材，或改用 https 地址。");
  }
  return body;
}

// ── 提交与查询 ──

/**
 * 提交任务。超时、断线、2007、UNKNOWN、CALLING 都用同一个 Idempotency-Key 重放：
 * 成功过的提交不会重复扣费。结果始终不明时把 request_id 交回，由下次调用原样带回继续重放。
 */
async function submitTask(ctx, body, requestId) {
  const key = requestId || randomUUID();
  const headers = { "Content-Type": "application/json", "Idempotency-Key": key };
  let uncertain = Boolean(requestId);
  let lastIssue = "提交结果未确认";
  const unconfirmed = async (issue) => {
    const saved = await savePending(KIND, key, body);
    const warning =
      saved === "saved"
        ? ""
        : "\n注意：本地没能保存这次的请求记录，带 request_id 重放会被拒绝。请把情况告诉用户，由用户决定是否重新提交（可能重复扣费）。";
    throw new ToolError(
      `视频任务提交未确认（${issue}）。任务可能已经创建，为避免重复扣费，请稍后用相同的参数重试并带上 request_id：${key}${warning}`,
      EXIT.transient,
      { state: "transient", request_id: key, unconfirmed: true },
    );
  };
  for (let attempt = 1; attempt <= SUBMIT_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) await delay(RETRY_DELAY_MS);
    let result;
    try {
      result = await apiRequest({
        ...ctx,
        path: SUBMIT_PATH,
        headers,
        body: JSON.stringify(body),
        timeoutMs: SUBMIT_TIMEOUT_MS,
        codeText: CODE_TEXT,
      });
    } catch (error) {
      if (!uncertain || !(error instanceof ToolError)) throw error;
      if (error instanceof ApiError) {
        throw new ApiError(`${error.message}\n本次提交的 request_id：${key}（任务可能已经创建）`, error.kind);
      }
      throw await unconfirmed(error.message);
    }
    if (result.transient) {
      uncertain = true;
      lastIssue = result.message;
      continue;
    }
    if (result.code !== undefined) {
      if (uncertain) throw await unconfirmed(result.message);
      throw new ToolError(`提交失败：${result.message}`, EXIT.failed, { state: "failed", code: result.code });
    }
    const { state, output, upstream_req_id: upstreamId, invocation_id: invocationId } = result.data;
    const taskId = text(output?.task_id) ?? text(upstreamId);
    if (state === "SUCCEEDED" && taskId) {
      await dropPending(KIND, key);
      return { taskId, invocationId: invocationId ?? null };
    }
    if (state === "UNKNOWN" || state === "CALLING") {
      uncertain = true;
      lastIssue = state === "CALLING" ? "上一次提交仍在处理" : "上游未确认提交结果";
      continue;
    }
    if (uncertain) throw await unconfirmed(`state=${typeof state === "string" ? state.slice(0, 40) : "未知"}`);
    throw new ToolError(`提交没有返回 task_id（state=${typeof state === "string" ? state.slice(0, 40) : "未知"}）。`, EXIT.failed, {
      state: "failed",
    });
  }
  throw await unconfirmed(lastIssue);
}

const taskReminder = (taskId) => `视频任务已提交，task_id：${taskId}\n问题解决后请用 result 子命令继续查询，不要重新提交（会重复扣费）。`;

/** 轮询到终态或用完本次等待时间；暂时性故障只退避，不重新提交。 */
async function waitForTask(ctx, taskId, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let result;
    try {
      result = await apiRequest({
        ...ctx,
        path: QUERY_PATH,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ task_id: taskId }),
        timeoutMs: QUERY_TIMEOUT_MS,
        codeText: CODE_TEXT,
      });
    } catch (error) {
      // 任务已经提交成功：除非它已到终态，否则报错里必须带上 task_id，问题恢复后才能接回。
      const exitCode = error instanceof ToolError ? error.exitCode : EXIT.failed;
      const state =
        error instanceof ToolError ? (error.state ?? (exitCode === EXIT.transient ? "transient" : "failed")) : "failed";
      throw new ToolError(`${error.message}\n${taskReminder(taskId)}`, exitCode, {
        state,
        task_id: taskId,
        ...(error instanceof ApiError ? { kind: error.kind } : {}),
      });
    }
    if (result.code !== undefined) {
      const ended = result.code === 3704;
      throw new ToolError(
        `查询视频任务失败：${result.message}${ended ? "" : `\n${taskReminder(taskId)}`}`,
        ended ? EXIT.failed : EXIT.transient,
        { state: ended ? "failed" : "transient", code: result.code, task_id: taskId, task_ended: ended },
      );
    }
    const status = text(result.data.status)?.toLowerCase() ?? "unknown";
    if (status === "succeeded") {
      const videoUrl = text(result.data.output?.video_url);
      if (!videoUrl) throw new ToolError("任务已完成，但没有返回视频地址。", EXIT.failed, { state: "failed", task_id: taskId, task_ended: true });
      return { done: true, videoUrl };
    }
    if (status === "failed") {
      const failure = result.data.failure && typeof result.data.failure === "object" ? result.data.failure : {};
      const reason = [failure.code, failure.message].filter((value) => typeof value === "string" && value.trim()).join("：") || "未知原因";
      throw new ToolError(`视频生成失败（${reason.slice(0, 300)}）。可调整提示词或素材后重新生成。`, EXIT.failed, {
        state: "failed",
        task_id: taskId,
        task_ended: true,
      });
    }
    if (Date.now() + POLL_INTERVAL_MS > deadline) return { done: false, status };
    await delay(POLL_INTERVAL_MS);
  }
}

async function finish(ctx, taskId, { prompt, out, waitSec, invocationId }) {
  const outcome = await waitForTask(ctx, taskId, waitSec * 1000);
  if (!outcome.done) {
    return {
      state: "running",
      task_id: taskId,
      status: outcome.status,
      path: null,
      video_url: null,
      message: "视频还在生成。请稍后继续等待，不要重新提交（会重复扣费）。",
      next_command: `node "${self}" result ${taskId}`,
    };
  }
  const output = out ?? defaultOutputPath({ directory: "generated-videos", description: prompt ?? "video", extension: ".mp4" });
  const result = {
    state: "succeeded",
    task_id: taskId,
    invocation_id: invocationId ?? null,
    video_url: outcome.videoUrl,
    note: "video_url 是临时链接，会过期，请以保存的文件为准。",
  };
  try {
    const saved = await downloadToFile(outcome.videoUrl, output, {
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      maxBytes: MAX_VIDEO_BYTES,
      renameByType: { table: VIDEO_TYPES, fallback: ".mp4" },
    });
    return { ...result, path: saved.path, bytes: saved.bytes, type: saved.type };
  } catch (error) {
    // 视频已经生成并计费：下载失败也要把临时链接交回去。
    return { ...result, path: null, warning: `视频已生成，但保存失败，可直接使用临时链接。${error.message}` };
  }
}

// ── 命令 ──

function usage(message) {
  return new ToolError(message, EXIT.usage, { state: "usage", detail: HELP });
}

const HELP = `Seedance 生视频
用法：
  node seedance.mjs "<视频描述>" [--duration <4-30|-1>] [--ratio <比例>] [--audio <true|false>]
                         [--image <路径|https>]... [--video <https|asset:>]... [--audio-file <路径|https>]...
                         [--first-frame <路径|https>] [--last-frame <路径|https>]
                         [--out <文件>] [--wait-sec <秒>] [--request-id <id>] [--dry-run]
  node seedance.mjs result <task_id> [--out <文件>] [--wait-sec <秒>]
退出码：0 成功或仍在进行；1 失败；2 用法错误；3 依赖缺失；4 需要登录；5 账号没有对应能力；6 暂时性故障。`;

async function generateCommand(values, positionals) {
  const prompt = positionals.join(" ").trim();
  if (!prompt) throw usage("缺少视频描述。");
  const waitSec = values["wait-sec"] ?? DEFAULT_WAIT_SEC;
  const out = values.out ? await resolveOutputPath(values.out, "--out") : undefined;
  const requestId = text(values["request-id"]);
  const dryRun = Boolean(values["dry-run"]);

  const identity = await openSession({ selfPath: self });
  const ctx = { identity, scenario: SCENARIOS.seedance };
  let body;
  if (requestId) {
    if (dryRun) throw usage("--dry-run 不能和 --request-id 一起用。");
    // 重放必须逐字节复用首次的请求体：重新上传素材会换地址，同一个键会被判成 3702。
    body = await loadPending(KIND, requestId);
    if (!body) {
      throw new ToolError(
        `找不到 request_id ${requestId} 对应的提交记录（可能已过期或已清理），无法确认原任务是否已创建。请把情况告诉用户，由用户决定是否重新提交（可能重复扣费）。`,
        EXIT.failed,
        { state: "failed" },
      );
    }
  } else {
    body = await buildSubmitBody(ctx, values, prompt, { dryRun });
  }
  if (dryRun) {
    return {
      state: "dry_run",
      scenario: SCENARIOS.seedance,
      path: SUBMIT_PATH,
      body,
      output: out ?? defaultOutputPath({ directory: "generated-videos", description: prompt, extension: ".mp4" }),
      wait_sec: waitSec,
    };
  }
  const { taskId, invocationId } = await submitTask(ctx, body, requestId);
  return finish(ctx, taskId, { prompt, out, waitSec, invocationId });
}

async function resultCommand(values, positionals) {
  const taskId = text(positionals[1]);
  if (!taskId) throw usage("result 需要一个 task_id。");
  const waitSec = values["wait-sec"] ?? DEFAULT_WAIT_SEC;
  const out = values.out ? await resolveOutputPath(values.out, "--out") : undefined;
  const identity = await openSession({ selfPath: self });
  return finish({ identity, scenario: SCENARIOS.seedance }, taskId, { prompt: text(values.prompt), out, waitSec });
}

await runCli(async () => {
  const { values, positionals } = parseArgs(process.argv.slice(2).filter((arg) => arg !== "--json"), {
    options: { ...OPTIONS, prompt: { type: "string" } },
  });
  if (values.help) return { state: "usage", message: HELP };
  return positionals[0] === "result" ? resultCommand(values, positionals) : generateCommand(values, positionals);
});
