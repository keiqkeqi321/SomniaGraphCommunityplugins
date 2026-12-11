/**
 * Hyper3D 3D 建模。任务成功才扣费（每次 0.5 credit，失败不扣费），每次提交都是一个新任务。
 *
 * 用法：
 *   node hyper3d.mjs generate [--prompt "<文字>"] [--image <路径|https>]... [--label <视角>]...
 *                            [--mesh Raw|Quad] [--quality high|medium|low|extra-low]
 *                            [--material PBR|Shaded|All|Hybrid|None] [--format glb|usdz|fbx|obj|stl] [--ta-pose]
 *                            [--out-dir <目录>] [--wait-sec <秒>] [--request-id <id>] [--dry-run]
 *   node hyper3d.mjs polygen  (--task-id <gen:…> | --model-url <https> | --image <路径|https> | --prompt "<文字>")
 *                            [--label <视角>] [--face-count 200-10000] [--mesh Quad|Raw|NGon]
 *                            [--material PBR|Shaded|All|Hybrid|None] [--format obj|glb|usdz|fbx|stl]
 *                            [--transfer-texture <true|false>] [--uhd-texture] [同上公共选项]
 *   node hyper3d.mjs texture  --model-url <https> --image <路径|https> [--prompt "<文字>"]
 *                            [--material PBR|Shaded|All|Hybrid] [--format glb|usdz|fbx|obj|stl] [同上公共选项]
 *   node hyper3d.mjs rig      (--task-id <gen:…> | --model-url <https>) [--bone auto|human|quadruped|bird|dragon|kaiju]
 *                            [--animation <id>]... [--in-place] [--format glb|fbx|usdz] [同上公共选项]
 *   node hyper3d.mjs result <task_id> [--out-dir <目录>] [--wait-sec <秒>]        只查询，不重复提交、不扣费
 *   node hyper3d.mjs animations [--category <分类>] [--search <关键词>]            预设动画库，免费
 *
 * 只有文字描述时，最佳实践是先用 Seedream 生成一张参考图（单个物体、纯色背景、完整视角），
 * 再用图片生成 3D。不输出任何凭证。
 */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { apiRequest, cleanText } from "./lib/api.mjs";
import { parseArgs, runCli, scriptPath } from "./lib/cli.mjs";
import { SCENARIOS } from "./lib/config.mjs";
import { ApiError, EXIT, ToolError } from "./lib/errors.mjs";
import {
  downloadToFile,
  resolveOutputPath,
  sanitizeFileName,
  slugify,
  stamp,
  urlFileName,
  workspaceRoot,
} from "./lib/files.mjs";
import { readImage, uploadBytes } from "./lib/materials.mjs";
import { openSession } from "./lib/session.mjs";
import { dropPending, loadPending, savePending } from "./lib/tasks.mjs";

const self = scriptPath(import.meta.url);
const KIND = "hyper3d";
const SUBMIT_PATH = "/api/v1/toolhub/tool/hyper3d_model3d/invoke";
const QUERY_PATH = "/api/v1/toolhub/tool/hyper3d_model3d/tasks/query";
const SUBMIT_TIMEOUT_MS = 198_000;
const LIBRARY_TIMEOUT_MS = 60_000;
const QUERY_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;
const MAX_DOWNLOAD_FILES = 20;
const RETRY_DELAY_MS = 5_000;
const SUBMIT_MAX_ATTEMPTS = 4;
const POLL_INTERVAL_MS = 8_000;
const DEFAULT_WAIT_SEC = 220;
const ANIMATION_LIST_LINES = 200;

const ACTIONS = ["generate", "polygen", "texture", "rig"];
const MAX_PROMPT_CHARS = 1024;
const MAX_IMAGES = 5;
const IMAGE_LABELS = ["F", "FL", "FR", "B", "BL", "BR", "L", "R", "U", "D", "?"];
const MESH_MODES = ["Raw", "Quad", "NGon"];
const GENERATE_MESH_MODES = ["Raw", "Quad"];
const QUALITIES = ["high", "medium", "low", "extra-low"];
const GENERATE_MATERIALS = ["PBR", "Shaded", "All", "Hybrid", "None"];
const TEXTURE_MATERIALS = ["PBR", "Shaded", "All", "Hybrid"];
const MODEL_FORMATS = ["glb", "usdz", "fbx", "obj", "stl"];
const POLYGEN_FORMATS = ["obj", "glb", "usdz", "fbx", "stl"];
const RIG_FORMATS = ["glb", "fbx", "usdz"];
const MIN_FACE_COUNT = 200;
const MAX_FACE_COUNT = 10_000;
const BONE_TEMPLATES = ["auto", "human", "quadruped", "bird", "dragon", "kaiju"];
const MAX_ANIMATIONS = 10;
const ANIMATION_CATEGORIES = ["human", "canine", "bird", "fish", "heavyhooved", "leanhooved", "lizard", "rodentia", "seaturtle"];
const MODEL_URL_EXTENSIONS = {
  texture: [".obj", ".stl", ".gltf", ".glb", ".fbx", ".usdz"],
  rig: [".obj", ".glb", ".stl", ".fbx", ".usd", ".usda", ".usdz", ".usdc"],
  polygen: [".obj", ".glb", ".stl", ".fbx", ".usd", ".usda", ".usdz", ".usdc"],
};
/** 每种任务接受的请求体字段；给了不适用的参数直接报用法错误，不悄悄忽略。 */
const ACTION_FIELDS = {
  generate: ["prompt", "images", "image_labels", "mesh_mode", "quality", "material", "format", "ta_pose"],
  polygen: [
    "task_id",
    "model_url",
    "images",
    "image_labels",
    "prompt",
    "face_count",
    "mesh_mode",
    "material",
    "format",
    "transfer_texture",
    "uhd_texture",
  ],
  texture: ["model_url", "image", "prompt", "material", "format"],
  rig: ["task_id", "model_url", "bone_template", "animations", "in_place", "format"],
};
const OPTION_FIELDS = {
  prompt: "prompt",
  image: "images",
  label: "image_labels",
  mesh: "mesh_mode",
  quality: "quality",
  material: "material",
  format: "format",
  "ta-pose": "ta_pose",
  "task-id": "task_id",
  "model-url": "model_url",
  "face-count": "face_count",
  "transfer-texture": "transfer_texture",
  "uhd-texture": "uhd_texture",
  bone: "bone_template",
  animation: "animations",
  "in-place": "in_place",
};

const CODE_TEXT = {
  3001: "请求参数不合法（字段缺失或取值不对、图片或模型地址不被接受、task_id 类型与 action 不匹配等），没有创建任务",
  3002: "请求过于频繁，请稍后再试",
  3101: "当前账号在所选范围内没有有效的 Coding Plan 订阅",
  3701: "3D 建模服务暂不可用，请稍后再试",
  3702: "同一请求正在处理中，请稍后再试",
  3703: "提交被拒绝（上游拒绝、内容审核、参数不被上游接受、前一步任务尚未完成或上游限流等），没有创建任务，未扣费，可调整后重新提交",
  3704: "任务不存在、已过期，或不是当前账号提交的",
  3705: "3D 接口未在 ZCode 服务端开放",
  3706: "当前账号无法使用 3D 建模：需要关联 Z.ai 账号并绑定手机号（海外账号需绑定邮箱）",
  3707: "参考图为空、过大或类型不支持（本地上传仅支持 png / jpeg / webp，最大 10 MiB）",
  2005: "参考图上传失败，请稍后重试",
  2007: "服务端或上游暂时故障，请稍后重试",
};
/** 这两个码能证明任务没有被创建。 */
const DEFINITE_REJECTION_CODES = new Set([3703, 3707]);

const OPTIONS = {
  help: { type: "boolean" },
  prompt: { type: "string" },
  image: { type: "list" },
  label: { type: "list" },
  mesh: { type: "string" },
  quality: { type: "string" },
  material: { type: "string" },
  format: { type: "string" },
  "ta-pose": { type: "boolean" },
  "task-id": { type: "string" },
  "model-url": { type: "string" },
  "face-count": { type: "number" },
  "transfer-texture": { type: "boolean" },
  "uhd-texture": { type: "boolean" },
  bone: { type: "string" },
  animation: { type: "list" },
  "in-place": { type: "boolean" },
  "out-dir": { type: "string" },
  "wait-sec": { type: "number" },
  "request-id": { type: "string" },
  "dry-run": { type: "boolean" },
  category: { type: "string" },
  search: { type: "string" },
};

const HELP = `Hyper3D 3D 建模
用法：
  node hyper3d.mjs generate [--prompt "<文字>"] [--image <路径|https>]... [--label <视角>]...
                            [--mesh Raw|Quad] [--quality high|medium|low|extra-low]
                            [--material PBR|Shaded|All|Hybrid|None] [--format glb|usdz|fbx|obj|stl] [--ta-pose]
  node hyper3d.mjs polygen  (--task-id <gen:…> | --model-url <https> | --image <路径|https> | --prompt "<文字>")
                            [--face-count 200-10000] [--mesh Quad|Raw|NGon] [--material …] [--format obj|glb|usdz|fbx|stl]
                            [--transfer-texture <true|false>] [--uhd-texture]
  node hyper3d.mjs texture  --model-url <https> --image <路径|https> [--prompt "<文字>"] [--material PBR|Shaded|All|Hybrid] [--format …]
  node hyper3d.mjs rig      (--task-id <gen:…> | --model-url <https>) [--bone auto|human|quadruped|bird|dragon|kaiju]
                            [--animation <id>]... [--in-place] [--format glb|fbx|usdz]
  以上四类都可加：[--out-dir <目录>] [--wait-sec <秒>] [--request-id <id>] [--dry-run]
  node hyper3d.mjs result <task_id> [--out-dir <目录>] [--wait-sec <秒>]
  node hyper3d.mjs animations [--category <分类>] [--search <关键词>]
退出码：0 成功、仍在进行或动画库查询完成；1 失败；2 用法错误；3 依赖缺失；4 需要登录；5 账号没有对应能力；6 暂时性故障。`;

const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const present = (value) =>
  value !== undefined && value !== false && value !== "" && !(Array.isArray(value) && !value.length);
const stateText = (state) => cleanText(typeof state === "string" ? state : "", 40) || "未知";

function usage(message) {
  return new ToolError(message, EXIT.usage, { state: "usage", detail: HELP });
}

// ── 参数 ──

function enumArg(value, name, allowed) {
  if (value === undefined) return undefined;
  const wanted = text(value)?.toLowerCase();
  const match = allowed.find((candidate) => candidate.toLowerCase() === wanted);
  if (!match) throw usage(`${name} 只能是 ${allowed.join(" / ")}。`);
  return match;
}

function promptArg(value) {
  if (value === undefined) return undefined;
  const prompt = text(value);
  if (!prompt) return undefined;
  if (Array.from(prompt).length > MAX_PROMPT_CHARS) throw usage(`--prompt 不能超过 ${MAX_PROMPT_CHARS} 字。`);
  return prompt;
}

function opaqueTaskId(value) {
  if (value === undefined) return undefined;
  const taskId = text(value);
  if (!taskId) return undefined;
  if (/[\s\p{Cc}]/u.test(taskId)) throw usage("--task-id 不能含空白或控制字符，且必须原样传入。");
  return taskId;
}

function modelUrlArg(value, action) {
  if (value === undefined) return undefined;
  let url;
  try {
    url = new URL(text(value) ?? "");
  } catch {
    url = undefined;
  }
  const allowed = MODEL_URL_EXTENSIONS[action];
  if (!url || url.protocol !== "https:" || url.username || url.password || !allowed.includes(extname(url.pathname).toLowerCase())) {
    throw usage(`action=${action} 的 --model-url 必须是 https 地址，扩展名只能是 ${allowed.join(" / ")}；不接受本地文件。`);
  }
  return url.href;
}

function imageArgs(values, max) {
  const images = (values.image ?? []).map((value) => text(value)).filter(Boolean);
  if (images.length > max) throw usage(`--image 最多 ${max} 张。`);
  return images;
}

function imageLabelsArg(values, images, { exact }) {
  const labels = (values.label ?? []).map((value) => text(value)?.toUpperCase()).filter(Boolean);
  if (!labels.length) return undefined;
  if (labels.length > MAX_IMAGES) throw usage(`--label 最多 ${MAX_IMAGES} 个。`);
  for (const label of labels) {
    if (!IMAGE_LABELS.includes(label)) throw usage(`--label 只能是 ${IMAGE_LABELS.join(" / ")}。`);
  }
  if (exact && labels.length !== images.length) {
    throw usage(`--label 的个数必须和 --image 一致（--image ${images.length} 张，--label ${labels.length} 个）。`);
  }
  if (!exact && labels.length > images.length) {
    throw usage(`--label 不能比 --image 多（--image ${images.length} 张，--label ${labels.length} 个）；少给的按 ? 处理。`);
  }
  return labels;
}

/** 校验参数并组装请求体里除图片地址以外的字段；未给的参数不带进请求体。 */
function validateBody(action, values) {
  const allowed = new Set(ACTION_FIELDS[action]);
  for (const [option, field] of Object.entries(OPTION_FIELDS)) {
    // texture 的参考图在请求体里是单数的 image。
    const accepted = allowed.has(field) || (action === "texture" && option === "image");
    if (!accepted && present(values[option])) {
      const owners = ACTIONS.filter((name) => ACTION_FIELDS[name].includes(field)).join(" / ");
      throw usage(`--${option} 只用于 action=${owners}，action=${action} 不接受它。`);
    }
  }
  const body = { action };
  const put = (key, value) => {
    if (value !== undefined) body[key] = value;
  };
  const images = imageArgs(values, action === "texture" ? 1 : MAX_IMAGES);

  if (action === "generate") {
    const prompt = promptArg(values.prompt);
    if (!prompt && !images.length) throw usage(`generate 需要 --prompt 或 --image（1–${MAX_IMAGES} 张），至少给一个。`);
    put("prompt", prompt);
    put("image_labels", imageLabelsArg(values, images, { exact: true }));
    put("mesh_mode", enumArg(values.mesh, "generate 的 --mesh", GENERATE_MESH_MODES));
    put("quality", enumArg(values.quality, "--quality", QUALITIES));
    put("material", enumArg(values.material, "--material", GENERATE_MATERIALS));
    put("format", enumArg(values.format, "--format", MODEL_FORMATS));
    put("ta_pose", values["ta-pose"]);
  } else if (action === "polygen") {
    const taskId = opaqueTaskId(values["task-id"]);
    const modelUrl = modelUrlArg(values["model-url"], "polygen");
    const prompt = promptArg(values.prompt);
    if (!taskId && !modelUrl && !images.length && !prompt) {
      throw usage(
        "polygen 需要 --task-id（本插件 generate 任务的 task_id，gen: 开头）、--model-url、--image 或 --prompt，至少给一个。",
      );
    }
    if (taskId && modelUrl) throw usage("polygen 的 --task-id 和 --model-url 只能二选一。");
    if (taskId && !taskId.startsWith("gen:")) {
      throw usage("polygen 的 --task-id 只接受本插件 generate 任务的 task_id（gen: 开头）。");
    }
    if (modelUrl) {
      for (const option of ["prompt", "material", "uhd-texture"]) {
        if (present(values[option])) {
          throw usage(`polygen 传 --model-url 时 --${option} 不适用：贴图由 --transfer-texture 决定（默认迁移原贴图）。`);
        }
      }
    } else if (values["transfer-texture"] !== undefined) {
      throw usage("--transfer-texture 只在 polygen 传 --model-url 时可用；其他来源请用 --material。");
    }
    put("task_id", taskId);
    put("model_url", modelUrl);
    put("prompt", prompt);
    put("image_labels", imageLabelsArg(values, images, { exact: false }));
    put("face_count", values["face-count"]);
    if (values["face-count"] !== undefined && (values["face-count"] < MIN_FACE_COUNT || values["face-count"] > MAX_FACE_COUNT)) {
      throw usage(`--face-count 必须是 ${MIN_FACE_COUNT} 到 ${MAX_FACE_COUNT} 的整数。`);
    }
    put("mesh_mode", enumArg(values.mesh, "--mesh", MESH_MODES));
    put("format", enumArg(values.format, "--format", POLYGEN_FORMATS));
    if (modelUrl) put("transfer_texture", values["transfer-texture"]);
    else {
      put("material", enumArg(values.material, "--material", GENERATE_MATERIALS));
      put("uhd_texture", values["uhd-texture"]);
    }
  } else if (action === "texture") {
    const modelUrl = modelUrlArg(values["model-url"], "texture");
    if (!modelUrl) throw usage("texture 需要 --model-url（模型的 https 地址）。");
    if (images.length !== 1) throw usage("texture 需要且只能给一张 --image（贴图参考图）。");
    body.model_url = modelUrl;
    put("prompt", promptArg(values.prompt));
    put("material", enumArg(values.material, "--material", TEXTURE_MATERIALS));
    put("format", enumArg(values.format, "--format", MODEL_FORMATS));
  } else {
    const taskId = opaqueTaskId(values["task-id"]);
    const modelUrl = modelUrlArg(values["model-url"], "rig");
    if (taskId && modelUrl) throw usage("rig 的 --task-id 和 --model-url 只能二选一。");
    if (!taskId && !modelUrl) throw usage("rig 需要 --task-id（gen: 开头）或 --model-url（模型的 https 地址），二选一。");
    if (taskId && !taskId.startsWith("gen:")) throw usage("rig 的 --task-id 只接受本插件 generate 任务的 task_id（gen: 开头）。");
    let animations;
    if (values.animation?.length) {
      animations = values.animation.map((value) => text(value)).filter(Boolean);
      if (animations.length > MAX_ANIMATIONS) throw usage(`--animation 最多 ${MAX_ANIMATIONS} 个。`);
      if (new Set(animations).size !== animations.length) throw usage("--animation 不能重复。");
    }
    put("task_id", taskId);
    put("model_url", modelUrl);
    put("bone_template", enumArg(values.bone, "--bone", BONE_TEMPLATES));
    put("animations", animations);
    put("in_place", values["in-place"]);
    put("format", enumArg(values.format, "--format", RIG_FORMATS));
  }
  return body;
}

/** 校验通过后才上传本地图片，组装最终请求体。dryRun 时只校验、不上传。 */
async function buildSubmitBody(ctx, body, values, { dryRun = false } = {}) {
  const final = { ...body };
  const source = body.action === "texture" ? [text(values.image?.[0])] : (values.image ?? []).map((value) => text(value)).filter(Boolean);
  const resolved = [];
  for (const [index, value] of source.entries()) {
    const label = body.action === "texture" ? "贴图参考图" : `参考图 ${index + 1}`;
    const prepared = await readImage(value, label);
    resolved.push(prepared.href ?? (dryRun ? "(本地图片，提交时先上传)" : await uploadBytes(ctx, prepared, label)));
  }
  if (resolved.length) {
    if (body.action === "texture") final.image = resolved[0];
    else final.images = resolved;
  }
  return final;
}

// ── 提交与查询 ──

/**
 * 提交任务。超时、断线、2007、UNKNOWN、CALLING 都用同一个 Idempotency-Key 重放，不会重复扣费。
 * 出现过结果不明的尝试之后，无论以什么错误结束都把 request_id 交回，由下次调用原样带回继续重放；
 * 只有被明确拒绝（3703 / 3707）且这个键从没被受理过时，才能确定没有创建任务。
 */
async function submitTask(ctx, body, requestId) {
  const key = requestId || randomUUID();
  const headers = { "Content-Type": "application/json", "Idempotency-Key": key };
  let uncertain = Boolean(requestId);
  let accepted = false;
  let lastIssue = "提交结果未确认";
  const unconfirmed = async (issue) => {
    const saved = await savePending(KIND, key, body);
    const warning =
      saved === "saved"
        ? ""
        : "\n注意：本地没能保存这次的请求记录，带 request_id 重放会被拒绝。请把情况告诉用户，由用户决定是否重新提交（可能重复扣费）。";
    throw new ToolError(
      `Hyper3D 任务提交未确认（${issue}）。任务可能已经创建，为避免重复扣费，请稍后用相同的参数重试并带上 request_id：${key}${warning}`,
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
        forbiddenText: "当前账号没有使用 3D 建模的权限",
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
      // 2xx 但响应体读不完，或 3702（服务端正在处理这个键）：都算受理过。
      if (result.answered2xx || result.code === 3702) accepted = true;
      lastIssue = result.message;
      continue;
    }
    if (result.code !== undefined) {
      const failure = `提交失败：${result.message}`;
      const definite = DEFINITE_REJECTION_CODES.has(result.code);
      if (uncertain && definite && !accepted) {
        await dropPending(KIND, key);
        throw new ToolError(
          `${failure}\n服务端明确拒绝了这次提交：request_id ${key} 没有创建任务，不要再带这个 request_id 重放。` +
            "请调整输入后重新提交；如果是前一步任务尚未完成（3703），先用 result 等前一步完成再重新提交。",
          EXIT.failed,
          { state: "failed", code: result.code },
        );
      }
      if (uncertain) throw await unconfirmed(result.message);
      throw new ToolError(failure, EXIT.failed, { state: "failed", code: result.code });
    }
    const { state, output, invocation_id: invocationId } = result.data;
    // task_id 依次取 output.task_id、顶层 task_id、重放时的 upstream_req_id。
    const taskId = [output?.task_id, result.data.task_id, result.data.upstream_req_id].find(
      (value) => typeof value === "string" && value,
    );
    if ((state === "SUCCEEDED" || result.data.replayed === true) && taskId) {
      await dropPending(KIND, key);
      const invocation = typeof invocationId === "string" || typeof invocationId === "number" ? String(invocationId) : null;
      return { taskId, invocationId: invocation };
    }
    // code 0 说明服务端已受理：UNKNOWN / CALLING，或成功却没给 task_id，任务都可能已经建好，一律同键重放。
    uncertain = true;
    accepted = true;
    lastIssue =
      state === "CALLING"
        ? "上一次提交仍在处理"
        : state === "UNKNOWN"
          ? "上游未确认提交结果"
          : `提交已受理但没有返回 task_id（state=${stateText(state)}）`;
  }
  throw await unconfirmed(lastIssue);
}

/** 产物列表：output.files 里每项 { name, url }；succeeded 但文件还没出来时继续等。 */
function completedProducts(data) {
  const raw = Array.isArray(data.output?.files) ? data.output.files : Array.isArray(data.files) ? data.files : [];
  const files = raw
    .filter((file) => file && typeof file === "object" && typeof file.url === "string" && file.url.trim())
    .map((file) => ({ name: typeof file.name === "string" ? file.name : "", url: file.url.trim() }));
  return files.length ? files : undefined;
}

function taskKind(taskId) {
  const prefix = typeof taskId === "string" ? taskId.split(":")[0] : "";
  return { gen: "generate", poly: "polygen", tex: "texture", rig: "rig" }[prefix] ?? null;
}

const taskReminder = (taskId) =>
  `Hyper3D 任务已提交，task_id：${taskId}\n问题解决后请用 result 子命令继续查询，不要重新提交（会产生新任务、重复扣费）。`;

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
        forbiddenText: "当前账号没有使用 3D 建模的权限",
      });
    } catch (error) {
      const exitCode = error instanceof ToolError ? error.exitCode : EXIT.failed;
      const state = error instanceof ToolError ? (error.state ?? (exitCode === EXIT.transient ? "transient" : "failed")) : "failed";
      throw new ToolError(`${error.message}\n${taskReminder(taskId)}`, exitCode, {
        state,
        task_id: taskId,
        ...(error instanceof ApiError ? { kind: error.kind } : {}),
      });
    }
    if (result.tooLarge) throw new ToolError(`查询任务失败：${result.message}。`, EXIT.transient, { state: "transient", task_id: taskId });
    if (!result.transient && result.code === 3704) {
      throw new ToolError(`查询任务失败：${result.message}\ntask_id：${taskId}`, EXIT.failed, {
        state: "failed",
        code: 3704,
        task_id: taskId,
        task_ended: true,
      });
    }
    if (!result.transient && result.code !== undefined) {
      throw new ToolError(`查询任务失败：${result.message}\n${taskReminder(taskId)}`, EXIT.transient, {
        state: "transient",
        code: result.code,
        task_id: taskId,
      });
    }
    let status = "unknown";
    if (result.data) {
      status = text(result.data.status)?.toLowerCase() || "unknown";
      if (status === "succeeded") {
        const files = completedProducts(result.data);
        if (files) return { done: true, files };
        // 已成功（已计费）却迟迟没有产物：如实说明，并给一个停下来的条件。
        return {
          done: false,
          status: "succeeded_pending_products",
          message: "任务已成功（已按成功计费），但服务端还没有给出产物链接。如果再查询一次仍是这样，请停止查询，把 task_id 告诉用户，由用户决定怎么处理。",
        };
      }
      if (status === "failed") {
        const failure = result.data.failure && typeof result.data.failure === "object" ? result.data.failure : {};
        const reason = [failure.code, failure.message]
          .filter((value) => typeof value === "string" && value.trim())
          .map((value, index) => cleanText(value, index ? 300 : 100))
          .join("：") || "未知原因";
        throw new ToolError(`Hyper3D 任务失败（${reason}），未扣费，可调整后重新提交。`, EXIT.failed, {
          state: "failed",
          task_id: taskId,
          task_ended: true,
        });
      }
    }
    if (Date.now() + POLL_INTERVAL_MS > deadline) return { done: false, status };
    await delay(POLL_INTERVAL_MS);
  }
}

/** 默认产物目录：工作区下的 generated-3d/<时间戳>-<任务类型>-<描述>。 */
function outputDirectory({ action, taskId, outDir, slugSource }) {
  const kind = action ?? taskKind(taskId) ?? "model";
  return outDir ?? join(workspaceRoot(), "generated-3d", `${stamp()}-${kind}-${slugify(slugSource, "model")}`);
}

/** 下载产物到同一个目录（同名不覆盖），最多 20 个；没保存下来的附上链接。 */
async function deliverProducts(taskId, files, { action, outDir, slugSource, invocationId }) {
  const kind = action ?? taskKind(taskId) ?? "model";
  const directory = outputDirectory({ action, taskId, outDir, slugSource });
  await mkdir(directory, { recursive: true });
  const saved = [];
  const missed = [];
  for (const [index, file] of files.slice(0, MAX_DOWNLOAD_FILES).entries()) {
    const name = sanitizeFileName(file.name || urlFileName(file.url), `file-${index + 1}`);
    try {
      const result = await downloadToFile(file.url, join(directory, name), {
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        maxBytes: MAX_DOWNLOAD_BYTES,
      });
      saved.push({ name, path: result.path, bytes: result.bytes, url: file.url });
    } catch (error) {
      missed.push({ name, url: file.url, warning: error.message });
    }
  }
  for (const file of files.slice(MAX_DOWNLOAD_FILES)) {
    missed.push({ name: file.name, url: file.url, warning: `单次最多下载 ${MAX_DOWNLOAD_FILES} 个文件，未下载` });
  }
  return {
    state: "succeeded",
    task_id: taskId,
    action: action ?? null,
    kind,
    invocation_id: invocationId ?? null,
    output_dir: directory,
    files: saved,
    ...(missed.length ? { missed } : {}),
    note: "产物链接 7 天内有效、服务端不转存，请以保存的文件为准。",
    ...(kind === "generate"
      ? { hint: "需要低模或绑骨时，可以把这次的 task_id（gen: 开头）用于 polygen 或 rig。" }
      : {}),
  };
}

async function finish(ctx, taskId, { action, outDir, slugSource, waitSec, invocationId }) {
  const outcome = await waitForTask(ctx, taskId, waitSec * 1000);
  if (!outcome.done) {
    return {
      state: "running",
      task_id: taskId,
      status: outcome.status,
      files: [],
      message:
        outcome.message ??
        "任务还在进行。请稍后继续等待，不要重新提交（会产生新任务、重复扣费）。",
      next_command: `node "${self}" result ${taskId}${outDir ? ` --out-dir "${outDir}"` : ""}`,
    };
  }
  return deliverProducts(taskId, outcome.files, { action, outDir, slugSource, invocationId });
}

// ── 命令 ──

async function submitCommand(action, values) {
  const waitSec = values["wait-sec"] ?? DEFAULT_WAIT_SEC;
  const outDir = values["out-dir"]
    ? await resolveOutputPath(values["out-dir"], "--out-dir", { allowRoot: true })
    : undefined;
  const requestId = text(values["request-id"]);
  const dryRun = Boolean(values["dry-run"]);
  const body = validateBody(action, values);
  const slugSource = text(values.prompt) ?? text(values.image?.[0]) ?? null;
  const defaultDir = outputDirectory({ action, outDir, slugSource });

  const identity = await openSession({ selfPath: self });
  const ctx = { identity, scenario: SCENARIOS.hyper3d };
  let finalBody;
  if (requestId) {
    if (dryRun) throw usage("--dry-run 不能和 --request-id 一起用。");
    // 重放必须逐字节复用首次的请求体：重新上传素材会换地址，同一个键会被判成 3702。
    finalBody = await loadPending(KIND, requestId);
    if (!finalBody) {
      throw new ToolError(
        `找不到 request_id ${requestId} 对应的提交记录（可能已过期或已清理），无法确认原任务是否已创建。请把情况告诉用户，由用户决定是否重新提交（可能重复扣费）。`,
        EXIT.failed,
        { state: "failed" },
      );
    }
  } else {
    finalBody = await buildSubmitBody(ctx, body, values, { dryRun });
  }
  if (Buffer.byteLength(JSON.stringify(finalBody)) > MAX_BODY_BYTES) {
    throw usage("请求体超过 4 MiB：请缩短描述，或改用 https 地址。");
  }
  if (dryRun) {
    return { state: "dry_run", scenario: SCENARIOS.hyper3d, path: SUBMIT_PATH, body: finalBody, output_dir: outDir ?? defaultDir, wait_sec: waitSec };
  }
  const { taskId, invocationId } = await submitTask(ctx, finalBody, requestId);
  return finish(ctx, taskId, { action, outDir, slugSource, waitSec, invocationId });
}

async function resultCommand(values, positionals) {
  const taskId = opaqueTaskId(positionals[1]);
  if (!taskId) throw usage("result 需要一个 task_id。");
  const waitSec = values["wait-sec"] ?? DEFAULT_WAIT_SEC;
  const outDir = values["out-dir"]
    ? await resolveOutputPath(values["out-dir"], "--out-dir", { allowRoot: true })
    : undefined;
  const identity = await openSession({ selfPath: self });
  return finish({ identity, scenario: SCENARIOS.hyper3d }, taskId, { action: null, outDir, slugSource: null, waitSec });
}

function animationsOf(data) {
  const output = data.output;
  if (Array.isArray(output?.animations)) return output.animations;
  if (Array.isArray(data.animations)) return data.animations;
  if (Array.isArray(output)) return output;
  return undefined;
}

function describeAnimation(item) {
  if (typeof item === "string" || typeof item === "number") return { id: String(item), name: "", category: "" };
  if (!item || typeof item !== "object") return { id: "", name: "", category: "" };
  const pick = (...keys) => {
    for (const key of keys) {
      const value = item[key];
      if (typeof value === "string" || typeof value === "number") return String(value);
    }
    return "";
  };
  return {
    id: pick("action_id", "id", "animation_id"),
    name: pick("name", "title"),
    category: [pick("category"), pick("subcategory")].filter(Boolean).join("/"),
  };
}

/** 预设动画库：免费、同步返回。同键重放已完成的请求只回 replayed=true，此时换新键再查。 */
async function animationsCommand(values) {
  const category = enumArg(values.category, "--category", ANIMATION_CATEGORIES);
  const search = text(values.search);
  const identity = await openSession({ selfPath: self });
  const ctx = { identity, scenario: SCENARIOS.hyper3d };
  const body = { action: "animation_library" };
  if (category) body.category = category;
  const headers = { "Content-Type": "application/json", "Idempotency-Key": randomUUID() };
  let animations;
  let lastIssue = "服务端未返回结果";
  for (let attempt = 1; attempt <= SUBMIT_MAX_ATTEMPTS && !animations; attempt += 1) {
    if (attempt > 1) await delay(RETRY_DELAY_MS);
    const result = await apiRequest({
      ...ctx,
      path: SUBMIT_PATH,
      headers,
      body: JSON.stringify(body),
      timeoutMs: LIBRARY_TIMEOUT_MS,
      codeText: CODE_TEXT,
      forbiddenText: "当前账号没有使用 3D 建模的权限",
    });
    if (result.transient) {
      lastIssue = result.message;
      continue;
    }
    if (result.code !== undefined) {
      throw new ToolError(`查询预设动画失败：${result.message}。动画库查询免费，可以稍后再试。`, EXIT.failed, {
        state: "failed",
        code: result.code,
      });
    }
    const list = animationsOf(result.data);
    if (!list && result.data.replayed === true) {
      headers["Idempotency-Key"] = randomUUID();
      lastIssue = "重放结果不含动画列表";
      continue;
    }
    if (!list) {
      lastIssue = `服务端没有返回动画列表（state=${stateText(result.data.state)}）`;
      continue;
    }
    animations = list;
  }
  if (!animations) throw new ToolError(`查询预设动画失败：${lastIssue}。动画库查询免费，可以稍后再试。`, EXIT.transient, { state: "transient" });

  const needle = search?.toLowerCase() ?? "";
  const matched = animations
    .map(describeAnimation)
    .filter((item) => !needle || [item.id, item.name, item.category].some((value) => value.toLowerCase().includes(needle)));
  return {
    state: "succeeded",
    category: category ?? null,
    search: search ?? null,
    total: matched.length,
    animations: matched.slice(0, ANIMATION_LIST_LINES),
    ...(matched.length > ANIMATION_LIST_LINES ? { truncated: matched.length - ANIMATION_LIST_LINES } : {}),
    hint: "把选中的 id 填到 rig 的 --animation（最多 10 个、不能重复）。",
  };
}

await runCli(async () => {
  const { values, positionals } = parseArgs(process.argv.slice(2).filter((arg) => arg !== "--json"), { options: OPTIONS });
  if (values.help) return { state: "usage", message: HELP };
  const command = positionals[0] ?? "";
  if (command === "result") return resultCommand(values, positionals);
  if (command === "animations") return animationsCommand(values);
  if (ACTIONS.includes(command)) return submitCommand(command, values);
  throw usage(`第一个参数指定任务类型：${ACTIONS.join(" / ")}，或 result / animations。`);
});
