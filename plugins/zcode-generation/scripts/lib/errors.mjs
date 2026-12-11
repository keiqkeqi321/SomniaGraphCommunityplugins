/** 四个命令共用的错误类型与退出码。SKILL.md 里按这些退出码说明下一步，Agent 据此分支。 */

export const EXIT = Object.freeze({
  ok: 0,
  failed: 1,
  usage: 2,
  /** 运行依赖缺失：先执行 zcode-auth 的 setup。 */
  depsMissing: 3,
  /** 没有可用登录，或登录已被服务端拒绝：执行 zcode-auth 的 login。 */
  loginRequired: 4,
  /** 已登录但账号没有对应能力（未订阅 Coding Plan、账号未绑定等）：重新登录解决不了。 */
  planRequired: 5,
  /** 暂时性故障（限流、繁忙、网络）：稍后可以重试。 */
  transient: 6,
});

const KIND_STATE = { login_required: "login_required", plan_required: "plan_required", transient: "transient" };
const KIND_EXIT = { login_required: EXIT.loginRequired, plan_required: EXIT.planRequired, transient: EXIT.transient };

export class ToolError extends Error {
  constructor(message, exitCode = EXIT.failed, extra = {}) {
    super(message);
    this.name = "ToolError";
    this.exitCode = exitCode;
    Object.assign(this, extra);
  }
}

/** ZCode 服务端或网络返回的失败；kind 说明重新登录是否有用。 */
export class ApiError extends ToolError {
  constructor(message, kind = "failed", extra = {}) {
    super(message, KIND_EXIT[kind] ?? EXIT.failed, { state: KIND_STATE[kind] ?? "failed", kind, ...extra });
    this.name = "ApiError";
  }
}

/** 指向 zcode-auth 技能的固定提示；插件安装后技能名带 p_<插件>_<组件> 前缀。 */
export const AUTH_SKILL_HINT = "请加载 zcode-auth 技能（插件安装名为 p_zcode-generation_zcode-auth），先运行 status，再按结果执行 setup 或 login。";
