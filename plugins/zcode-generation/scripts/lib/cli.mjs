/** 命令行解析、结果输出和统一的入口包装。 */
import { fileURLToPath } from "node:url";
import { EXIT, ToolError } from "./errors.mjs";
import { MIN_NODE_MAJOR } from "./config.mjs";

export function ensureNode(nodeVersion = process.versions.node) {
  const major = Number.parseInt(nodeVersion.split(".")[0], 10);
  if (!(major >= MIN_NODE_MAJOR)) {
    throw new ToolError(`需要 Node.js ${MIN_NODE_MAJOR} 或更高版本，当前是 ${nodeVersion}。`, EXIT.failed, {
      state: "node_unsupported",
    });
  }
}

export function scriptPath(importMetaUrl) {
  return fileURLToPath(importMetaUrl);
}

/**
 * 解析 `--key value`、`--key=value`、`--flag` 与位置参数。
 * options：{ key: { type: "string" | "number" | "boolean" | "list" } }。
 */
export function parseArgs(argv, { options = {} } = {}) {
  // 未出现的参数一律是 undefined；布尔参数显式写 =false 时才是 false，便于区分「没给」和「给了 false」。
  const values = {};
  for (const [name, spec] of Object.entries(options)) {
    values[name] = spec.type === "list" ? [] : undefined;
  }
  const positionals = [];
  const usage = (message) => new ToolError(message, EXIT.usage, { state: "usage" });
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const equal = arg.indexOf("=");
      const name = equal > 2 ? arg.slice(2, equal) : arg.slice(2);
      const spec = options[name];
      if (!spec) throw usage(`不支持的参数：--${name}`);
      let text;
      if (equal > 0) text = arg.slice(equal + 1);
      // 布尔参数可以写成 --flag、--flag=true，或 --flag true / --flag false。
      else if (spec.type === "boolean" && !["true", "false"].includes(argv[index + 1])) {
        values[name] = true;
        continue;
      } else {
        if (index + 1 >= argv.length) throw usage(`--${name} 缺少取值`);
        text = argv[++index];
      }
      if (spec.type === "boolean") {
        if (text !== "true" && text !== "false") throw usage(`--${name} 只能是 true 或 false`);
        values[name] = text === "true";
      } else if (spec.type === "number") {
        if (!/^-?\d+$/.test(text.trim())) throw usage(`--${name} 必须是整数`);
        values[name] = Number(text);
      } else if (spec.type === "list") values[name].push(text);
      else values[name] = text;
    } else {
      positionals.push(arg);
    }
  }
  return { values, positionals };
}

/** 文本模式逐行输出 `key=value`（数组每项一行），--json 输出结构化结果。 */
export function printResult(result, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const lines = [];
  const walk = (prefix, value) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) {
          lines.push(`${prefix}=${typeof item === "object" ? JSON.stringify(item) : item}`);
        }
      }
      return;
    }
    if (typeof value === "object") {
      for (const [key, child] of Object.entries(value)) walk(prefix ? `${prefix}.${key}` : key, child);
      return;
    }
    lines.push(`${prefix}=${value}`);
  };
  for (const [key, value] of Object.entries(result ?? {})) walk(key, value);
  process.stdout.write(lines.length ? `${lines.join("\n")}\n` : "");
}

/** 退出码回到状态名，供输出使用。 */
export function stateOfExit(exitCode) {
  return (
    Object.entries(EXIT).find(([, code]) => code === exitCode)?.[0]?.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`) ??
    "failed"
  );
}

/**
 * 运行一条命令：成功输出结果；失败输出 state、message（以及 kind / next），并设置对应退出码。
 * 结果里的 exitCode 决定退出码（默认 0），不会被打印。任何路径都不会输出凭证。
 */
export async function runCli(main) {
  const json = process.argv.includes("--json");
  try {
    const { exitCode = EXIT.ok, ...output } = (await main(json)) ?? {};
    printResult(output, json);
    process.exitCode = exitCode;
  } catch (error) {
    const known = error instanceof ToolError;
    const result = {
      state: known ? (error.state ?? stateOfExit(error.exitCode)) : "failed",
      message: known ? error.message : String(error?.message ?? error),
      ...(known && error.kind ? { kind: error.kind } : {}),
      ...(known && error.next ? { next: error.next } : {}),
      ...(known && error.detail ? { detail: error.detail } : {}),
    };
    printResult(result, json);
    process.exitCode = known ? error.exitCode : EXIT.failed;
  }
}
