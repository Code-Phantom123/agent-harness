import type { Tool } from "../tools/registry";
import { ToolRegistry } from "../tools/registry";
import type {
  Plugin,
  PluginContext,
  PluginMeta,
  PresetLoadResult,
  PresetSpec,
} from "./types";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 按 preset 声明顺序装配插件的宿主。 */
export class PluginHost {
  private readonly plugins = new Map<string, Plugin>();

  /** 注册插件，同名插件不允许静默替换。 */
  register(plugin: Plugin): this {
    if (this.plugins.has(plugin.meta.name)) {
      throw new Error(`插件重名：${plugin.meta.name}`);
    }
    this.plugins.set(plugin.meta.name, plugin);
    return this;
  }

  /** 列出当前宿主已注册的全部插件元信息。 */
  list(): PluginMeta[] {
    return [...this.plugins.values()].map((plugin) => plugin.meta);
  }

  /** 按 plugins 数组顺序检查依赖并执行 setup，生成独立工具注册表。 */
  loadPreset(spec: PresetSpec): PresetLoadResult {
    const tools = new Map<string, Tool>();
    const toolOwners = new Map<string, string>();
    const loaded: string[] = [];
    const warnings: string[] = [];

    for (const entry of spec.plugins) {
      const plugin = this.plugins.get(entry.name);
      if (!plugin) {
        throw new Error(`插件 ${entry.name} 未注册，无法加载 preset ${spec.name}`);
      }

      const missingRequires = plugin.meta.requires.filter(
        (requiredName) => !loaded.includes(requiredName),
      );
      if (missingRequires.length > 0) {
        throw new Error(
          `插件 ${plugin.meta.name} 缺少依赖：${missingRequires.join(", ")}（requires 必须先加载）`,
        );
      }

      const context: PluginContext = {
        options: entry.options ?? {},
        registerTool: (toolSpec, run) => {
          const previousOwner = toolOwners.get(toolSpec.name);
          if (previousOwner !== undefined) {
            warnings.push(
              `warning: 插件 ${plugin.meta.name} 覆盖工具 ${toolSpec.name}，原插件 ${previousOwner}`,
            );
          }
          tools.set(toolSpec.name, { spec: toolSpec, run });
          toolOwners.set(toolSpec.name, plugin.meta.name);
        },
      };

      try {
        plugin.setup(context);
      } catch (error) {
        throw new Error(`插件 ${plugin.meta.name} 加载失败：${errorMessage(error)}`, {
          cause: error,
        });
      }
      loaded.push(plugin.meta.name);
    }

    const registry = new ToolRegistry();
    for (const tool of tools.values()) {
      registry.register(tool);
    }
    return { registry, loaded, warnings };
  }
}

/** 创建空插件宿主。 */
export function createPluginHost(): PluginHost {
  return new PluginHost();
}
