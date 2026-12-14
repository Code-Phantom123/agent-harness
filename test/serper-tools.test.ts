import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetSerperSearchMetrics,
  serperSearchTool,
} from "../src/core/tools/serper/tools";
import { ToolRegistry } from "../src/core/tools/registry";

describe("Serper 搜索工具", () => {
  const originalKey = process.env.SERPER_API_KEY;

  beforeEach(() => {
    process.env.SERPER_API_KEY = "serper-test-key";
    resetSerperSearchMetrics();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalKey === undefined) delete process.env.SERPER_API_KEY;
    else process.env.SERPER_API_KEY = originalKey;
  });

  it("调用 Serper Google Search 并格式化为摘要级结果", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          organic: [
            {
              title: "OpenAI",
              link: "https://openai.com/",
              snippet: "OpenAI 官方网站与产品信息。",
            },
            {
              title: "OpenAI News",
              link: "https://openai.com/news/",
              snippet: "最新公告。",
              date: "Dec 10, 2026",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const output = await serperSearchTool.run({ query: "OpenAI", count: 2 });
    expect(output).toContain("1. OpenAI —— https://openai.com/");
    expect(output).toContain("摘要级：OpenAI 官方网站");
    expect(output).toContain("来源：Serper / Google Search");

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://google.serper.dev/search");
    expect(new Headers(init?.headers).get("X-API-KEY")).toBe("serper-test-key");
    expect(JSON.parse(String(init?.body))).toEqual({ q: "OpenAI", num: 2 });
  });

  it("没有结果时返回 not_found", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ organic: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(serperSearchTool.run({ query: "非常冷门的问题" })).resolves.toBe(
      "not_found：Serper 未返回搜索结果",
    );
  });

  it("缺少 Key 或鉴权失败时给出不泄露 Key 的错误", async () => {
    delete process.env.SERPER_API_KEY;
    const missing = await new ToolRegistry()
      .register(serperSearchTool)
      .invoke("serper_search", { query: "OpenAI" });
    expect(missing.ok).toBe(false);
    expect(missing.output).toContain("SERPER_API_KEY 未配置");

    process.env.SERPER_API_KEY = "secret-serper-key";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 }),
    );
    const unauthorized = await new ToolRegistry()
      .register(serperSearchTool)
      .invoke("serper_search", { query: "OpenAI" });
    expect(unauthorized.ok).toBe(false);
    expect(unauthorized.output).toContain("HTTP 401");
    expect(unauthorized.output).not.toContain("secret-serper-key");
  });
});
