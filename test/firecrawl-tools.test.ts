import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetFirecrawlSearchMetrics,
  firecrawlSearchTool,
} from "../src/core/tools/firecrawl/tools";
import { ToolRegistry } from "../src/core/tools/registry";

describe("Firecrawl 搜索工具", () => {
  const originalKey = process.env.FIRECRAWL_API_KEY;

  beforeEach(() => {
    process.env.FIRECRAWL_API_KEY = "fc-test-key";
    resetFirecrawlSearchMetrics();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalKey === undefined) delete process.env.FIRECRAWL_API_KEY;
    else process.env.FIRECRAWL_API_KEY = originalKey;
  });

  it("调用 Firecrawl Search 并格式化为摘要级结果", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            web: [
              {
                title: "OpenAI",
                url: "https://openai.com/",
                description: "OpenAI 官方网站与产品信息。",
              },
              {
                title: "OpenAI News",
                url: "https://openai.com/news/",
                description: "最新公告。",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const output = await firecrawlSearchTool.run({
      query: "OpenAI",
      count: 2,
      need_content: false,
    });
    expect(output).toContain("1. OpenAI —— https://openai.com/");
    expect(output).toContain("摘要级：OpenAI 官方网站");
    expect(output).toContain("来源：Firecrawl Search");

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://api.firecrawl.dev/v2/search");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer fc-test-key",
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      query: "OpenAI",
      limit: 2,
      sources: ["web"],
      enrichment: false,
    });
  });

  it("需要正文时请求 Markdown 并输出正文摘要", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            web: [
              {
                title: "Example",
                url: "https://example.com/article",
                description: "页面描述",
                markdown: "# 标题\n\n[正文链接](https://example.com) 是可用的正文内容。",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const output = await firecrawlSearchTool.run({
      query: "Example",
      count: 1,
      need_content: true,
    });
    expect(output).toContain("正文摘要：标题 正文链接 是可用的正文内容。");
    const [, init] = fetchMock.mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toMatchObject({
      scrapeOptions: {
        formats: ["markdown"],
        onlyMainContent: true,
      },
    });
  });

  it("没有结果时返回 not_found", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: { web: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await expect(firecrawlSearchTool.run({ query: "非常冷门的问题" })).resolves.toBe(
      "not_found：Firecrawl 未返回搜索结果",
    );
  });

  it("缺少 Key 或鉴权失败时给出不泄露 Key 的错误", async () => {
    delete process.env.FIRECRAWL_API_KEY;
    const missing = await new ToolRegistry()
      .register(firecrawlSearchTool)
      .invoke("firecrawl_search", { query: "OpenAI" });
    expect(missing.ok).toBe(false);
    expect(missing.output).toContain("FIRECRAWL_API_KEY 未配置");

    process.env.FIRECRAWL_API_KEY = "fc-secret-key";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: false, error: "Unauthorized" }), {
        status: 401,
      }),
    );
    const unauthorized = await new ToolRegistry()
      .register(firecrawlSearchTool)
      .invoke("firecrawl_search", { query: "OpenAI" });
    expect(unauthorized.ok).toBe(false);
    expect(unauthorized.output).toContain("HTTP 401");
    expect(unauthorized.output).not.toContain("fc-secret-key");
  });
});
