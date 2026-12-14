import type { Tool, ToolRegistry } from "../tools/registry";

/** 插件元信息，用于查找、依赖检查与展示。 */
export interface PluginMeta {
  name: string;
  version: string;
  description: string;
  /** 必须在本插件之前完成加载的其他插件名。 */
  requires: string[];
}

/** 插件装配上下文，只暴露工具注册与当前插件配置。 */
export interface PluginContext {
  registerTool(spec: Tool["spec"], run: Tool["run"]): void;
  /** 来自 preset 中当前插件条目的 options。 */
  readonly options: Record<string, unknown>;
}

/** 可加载插件模块。 */
export interface Plugin {
  meta: PluginMeta;
  setup(context: PluginContext): void;
}

/** 声明式 preset；plugins 数组顺序就是装配顺序。 */
export interface PresetSpec {
  name: string;
  plugins: Array<{
    name: string;
    options?: Record<string, unknown>;
  }>;
  providers: string[];
  /** 未声明时由 CLI 回落到全局默认工具调用预算。 */
  maxToolCalls?: number;
  /** 切换到该 preset 时追加的 system prompt。 */
  systemPrompt?: string;
}

/** 一次 preset 装配结果。 */
export interface PresetLoadResult {
  registry: ToolRegistry;
  loaded: string[];
  warnings: string[];
}
