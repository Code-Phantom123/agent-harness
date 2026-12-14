import { describe, expect, it } from "vitest";
import { createPluginHost } from "../src/core/preset/host";
import type { Plugin, PresetSpec } from "../src/core/preset/types";

const makePreset = (pluginNames: string[]): PresetSpec => ({
  name: "test-preset",
  plugins: pluginNames.map((name) => ({ name })),
  providers: [],
});

describe("PluginHost", () => {
  it("requires 未加载时抛出带插件名和依赖名的错误", () => {
    const host = createPluginHost();
    const dependentPlugin: Plugin = {
      meta: {
        name: "dependent",
        version: "0.1.0",
        description: "依赖未加载插件",
        requires: ["foundation"],
      },
      setup() {},
    };
    host.register(dependentPlugin);

    expect(() => host.loadPreset(makePreset(["dependent"]))).toThrow(
      "插件 dependent 缺少依赖：foundation",
    );
  });

  it("同名工具由后加载插件覆盖并产生 warning", async () => {
    const host = createPluginHost();
    const firstPlugin: Plugin = {
      meta: {
        name: "first",
        version: "0.1.0",
        description: "先注册同名工具",
        requires: [],
      },
      setup(context) {
        context.registerTool(
          { name: "shared", description: "第一版", required: [] },
          async () => "first",
        );
      },
    };
    const secondPlugin: Plugin = {
      meta: {
        name: "second",
        version: "0.1.0",
        description: "后注册并覆盖同名工具",
        requires: [],
      },
      setup(context) {
        context.registerTool(
          { name: "shared", description: "第二版", required: [] },
          async () => "second",
        );
      },
    };
    host.register(firstPlugin).register(secondPlugin);

    const result = host.loadPreset(makePreset(["first", "second"]));
    const invoked = await result.registry.invoke("shared", {});

    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("shared");
    expect(invoked.ok).toBe(true);
    expect(invoked.output).toBe("second");
  });

  it("setup 抛错时错误信息包含插件名与原始原因", () => {
    const host = createPluginHost();
    host.register({
      meta: {
        name: "broken",
        version: "0.1.0",
        description: "故意加载失败",
        requires: [],
      },
      setup() {
        throw new Error("原始故障");
      },
    });

    expect(() => host.loadPreset(makePreset(["broken"]))).toThrow(
      "插件 broken 加载失败：原始故障",
    );
  });
});
