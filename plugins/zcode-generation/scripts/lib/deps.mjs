/**
 * 运行依赖按需准备。唯一依赖是 @napi-rs/keyring（访问系统凭据库的原生模块）：
 * 插件只分发 Skill 与脚本，不携带 node_modules，由 zcode-auth 的 setup 经现有本机权限链安装到独立目录。
 */
import { spawn } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { AUTH_SKILL_HINT, EXIT, ToolError } from "./errors.mjs";
import { KEYRING_PACKAGE, KEYRING_VERSION, paths } from "./config.mjs";

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function requireFrom(base) {
  return createRequire(base);
}

/** 从指定目录加载 keyring；目录里没装就返回 undefined，装了但加载不了则报错。 */
async function keyringFrom(dir) {
  if (!(await exists(join(dir, "node_modules", KEYRING_PACKAGE, "package.json")))) return undefined;
  try {
    const loaded = requireFrom(join(dir, "noop.js"))(KEYRING_PACKAGE);
    return typeof loaded?.AsyncEntry === "function" ? { AsyncEntry: loaded.AsyncEntry, dir } : undefined;
  } catch (error) {
    throw new ToolError(
      `已安装的 ${KEYRING_PACKAGE} 无法加载，可能和当前平台不匹配：${error?.message ?? error}`,
      EXIT.failed,
      { state: "deps_broken" },
    );
  }
}

/** 依次尝试：显式指定的目录 → 本插件的依赖目录 → 脚本自身可解析到的位置。 */
export async function loadKeyring(env = process.env, { selfPath } = {}) {
  const candidates = [];
  const explicit = env.SOMNIAGRAPH_ZCODE_KEYRING_DIR?.trim();
  if (explicit) candidates.push(explicit);
  candidates.push(paths(env).keyringDir);
  for (const dir of candidates) {
    const found = await keyringFrom(dir);
    if (found) return found;
  }
  try {
    const loaded = requireFrom(import.meta.url)(KEYRING_PACKAGE);
    if (typeof loaded?.AsyncEntry === "function") return { AsyncEntry: loaded.AsyncEntry, dir: "(resolved)" };
  } catch {
    // 脚本旁没有可解析的依赖属于正常情况，按缺失处理。
  }
  throw new ToolError(
    `运行依赖缺失：需要 ${KEYRING_PACKAGE}@${KEYRING_VERSION}（访问系统凭据库），插件不随包携带。`,
    EXIT.depsMissing,
    {
      state: "deps_missing",
      next: selfPath ? `node "${selfPath}" setup` : undefined,
      detail: AUTH_SKILL_HINT,
    },
  );
}

function npmCommand(env) {
  const execPath = env.npm_execpath?.trim();
  if (execPath && /\.m?js$/i.test(execPath)) return { command: process.execPath, args: [execPath] };
  const cli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  return { command: process.execPath, args: [cli], probe: cli };
}

async function runNpm(env, args) {
  const npm = npmCommand(env);
  if (npm.probe && !(await exists(npm.probe))) {
    // 少见布局：node.exe 旁没有 npm。退回 PATH 上的 npm，Windows 上只能经 shell 启动 .cmd。
    Object.assign(npm, { command: process.platform === "win32" ? "npm.cmd" : "npm", args: [], shell: process.platform === "win32" });
  }
  const finalArgs = [...npm.args, ...args];
  const quoted = npm.shell
    ? finalArgs.map((arg) => (/[\s"^&|<>()]/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg))
    : finalArgs;
  await new Promise((resolve, reject) => {
    const child = spawn(npm.command, quoted, { shell: npm.shell, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "";
    const collect = (chunk) => {
      output += chunk;
      // npm 的输出转到 stderr，stdout 只留本脚本自己的结果。
      process.stderr.write(chunk);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", (error) => reject(new ToolError(`无法启动 npm：${error.message}`, EXIT.failed)));
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else {
        const tail = output.trim().split("\n").slice(-3).join(" ");
        reject(new ToolError(`npm 安装失败（退出码 ${code}）：${tail}`, EXIT.failed));
      }
    });
  });
}

/** 安装固定版本的 keyring 到本插件的依赖目录，并验证可以加载。 */
export async function setupDeps({ env = process.env } = {}) {
  const dir = paths(env).keyringDir;
  await mkdir(dir, { recursive: true });
  const manifest = join(dir, "package.json");
  if (!(await exists(manifest))) {
    await writeFile(manifest, `${JSON.stringify({ name: "somniagraph-zcode-generation-deps", private: true }, null, 2)}\n`);
  }
  await runNpm(env, [
    "install",
    "--prefix",
    dir,
    "--no-save",
    "--no-package-lock",
    "--no-audit",
    "--no-fund",
    `${KEYRING_PACKAGE}@${KEYRING_VERSION}`,
  ]);
  const keyring = await loadKeyring(env);
  let installed = KEYRING_VERSION;
  try {
    installed = JSON.parse(await readFile(join(keyring.dir, "node_modules", KEYRING_PACKAGE, "package.json"), "utf8")).version;
  } catch {
    // 读不到版本号不影响使用。
  }
  return { deps_dir: keyring.dir, keyring_version: installed };
}
