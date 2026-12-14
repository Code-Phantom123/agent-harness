import { plugins, presets } from "./builtin";
import { createPluginHost } from "./host";
import type { PluginHost } from "./host";

/** Agent 未显式指定时使用的 preset。 */
export const DEFAULT_PRESET = "web-research";

/** 创建注册了全部内置插件的宿主。 */
export function createDefaultHost(): PluginHost {
  const host = createPluginHost();
  for (const plugin of plugins) {
    host.register(plugin);
  }
  return host;
}

export { createPluginHost };
export { plugins, presets };
export type {
  Plugin,
  PluginContext,
  PluginMeta,
  PresetLoadResult,
  PresetSpec,
} from "./types";
