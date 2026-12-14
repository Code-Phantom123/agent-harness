import type { AgentLoopDeps } from "../agent-loop";
import { runAgentLoop } from "../agent-loop";
import { createDefaultHost, DEFAULT_PRESET, presets } from "../preset";
import { resetDeepSeekSearchMetrics } from "../tools/deepseek/tools";
import { resetSerperSearchMetrics } from "../tools/serper/tools";

/** 兼容直接传 tools，也支持只给 preset 名称后由插件宿主装配。 */
type AgentOptions =
  | AgentLoopDeps
  | (Omit<AgentLoopDeps, "tools"> & {
      preset?: string;
    });

/**
 * Agent 只是把四个零件装在一起：provider（想）、tools（做）、session（记）、scope（限）。
 * 这样 core 的依赖方向是单向的：agent -> agent-loop -> types，便于单独测试循环本身。
 */
export class Agent {
  readonly deps: AgentLoopDeps;

  constructor(options: AgentOptions) {
    if ("tools" in options) {
      this.deps = options;
      return;
    }

    const presetName = options.preset ?? DEFAULT_PRESET;
    const preset = presets[presetName];
    if (!preset) {
      throw new Error(`未知 preset：${presetName}`);
    }

    const result = createDefaultHost().loadPreset(preset);
    this.deps = {
      provider: options.provider,
      tools: result.registry,
      session: options.session,
      scope: options.scope,
      requireEvidence: options.requireEvidence,
      demo: options.demo,
      fresh: options.fresh,
      enableSpecialResearch: options.enableSpecialResearch,
    };
  }

  get providerName(): string {
    return this.deps.provider.name;
  }

  run(task: string, signal?: AbortSignal): Promise<string> {
    resetDeepSeekSearchMetrics();
    resetSerperSearchMetrics();
    return runAgentLoop(this.deps, task, signal);
  }
}
