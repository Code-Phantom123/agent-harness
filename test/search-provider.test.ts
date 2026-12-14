import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultHost } from "../src/core/preset";
import type { PresetSpec } from "../src/core/preset";
import {
  resolveWebSearchProvider,
  resolveWebSearchTool,
} from "../src/core/tools/websearch/provider";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("搜索 Provider 选择", () => {
  it("SEARCH_PROVIDER 优先于自动探测", () => {
    vi.stubEnv("SEARCH_PROVIDER", "deepseek");
    vi.stubEnv("SERPER_API_KEY", "present");
    expect(resolveWebSearchProvider()).toBe("deepseek");

    vi.stubEnv("SEARCH_PROVIDER", "serper");
    expect(resolveWebSearchTool().label).toBe("Serper / Google Search");

    vi.stubEnv("SEARCH_PROVIDER", "firecrawl");
    expect(resolveWebSearchTool().label).toBe("Firecrawl Search");
  });

  it("存在 Serper Key 时自动选择 Serper", () => {
    vi.stubEnv("SEARCH_PROVIDER", "");
    vi.stubEnv("SERPER_API_KEY", "present");
    expect(resolveWebSearchProvider()).toBe("serper");
  });

  it("未知 Provider 给出明确错误", () => {
    vi.stubEnv("SEARCH_PROVIDER", "unknown");
    expect(() => resolveWebSearchProvider()).toThrow("未知搜索 Provider");
  });

  it("web_search 插件按 preset 选项选择 Serper", () => {
    const preset: PresetSpec = {
      name: "serper-test",
      plugins: [{ name: "web_search", options: { provider: "serper" } }],
      providers: [],
    };
    const result = createDefaultHost().loadPreset(preset);
    const tool = result.registry.list().find((item) => item.name === "web_search");
    expect(tool?.description).toContain("Serper");
  });

  it("web_search 插件按 preset 选项选择 Firecrawl", () => {
    const preset: PresetSpec = {
      name: "firecrawl-test",
      plugins: [{ name: "web_search", options: { provider: "firecrawl" } }],
      providers: [],
    };
    const result = createDefaultHost().loadPreset(preset);
    const tool = result.registry.list().find((item) => item.name === "web_search");
    expect(tool?.description).toContain("Firecrawl");
  });
});
