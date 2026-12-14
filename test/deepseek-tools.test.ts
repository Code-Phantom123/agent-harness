import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolRegistry } from "../src/core/tools/registry";
import {
  deepseekSearchTool,
  officialWebSearchTool,
  resetDeepSeekSearchMetrics,
} from "../src/core/tools/deepseek/tools";

describe("DeepSeek 官方检索工具", () => {
  const originalKey = process.env.DEEPSEEK_API_KEY;

  beforeEach(() => {
    process.env.DEEPSEEK_API_KEY = "test-key";
    resetDeepSeekSearchMetrics();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalKey === undefined) {
      delete process.env.DEEPSEEK_API_KEY;
    } else {
      process.env.DEEPSEEK_API_KEY = originalKey;
    }
  });

  it("按官方文档拒绝空 query 和超过 128 字符的 query", async () => {
    const tools = new ToolRegistry().register(deepseekSearchTool);

    const blank = await tools.invoke("deepseek_search", { query: "   " });
    expect(blank.ok).toBe(false);
    expect(blank.output).toContain("query 长度必须为 1–128 字符");

    const tooLong = await tools.invoke("deepseek_search", {
      query: "测".repeat(129),
    });
    expect(tooLong.ok).toBe(false);
    expect(tooLong.output).toContain("query 长度必须为 1–128 字符");
  });

  it("按正文级、摘要级和展示级格式化，并保留官方质量字段", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          results: [
            {
              rerank_score: 1.9,
              title: "御坂美琴",
              url: "https://example.com/body",
              snippet: "短摘要",
              summary: "长摘要",
              content: "正文事实",
              site_name: "示例站",
              site_icon: null,
              date: "2026-01-02T03:04:05+00:00",
              authority: 3,
            },
            {
              rerank_score: 1.1,
              title: "炮姐别名",
              url: "https://example.com/summary",
              snippet: "展示摘要",
              summary: "摘要级事实",
              content: "",
              site_name: null,
              site_icon: null,
              date: null,
              authority: 1,
            },
            {
              rerank_score: 1,
              title: "展示级结果",
              url: "https://example.com/display",
              snippet: "只能用于挑 URL",
              summary: "",
              content: "",
              site_name: null,
              site_icon: null,
              date: null,
              authority: 2,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const output = await officialWebSearchTool.run({
      query: "御坂美琴 炮姐",
      ori_question: "御坂美琴为什么叫炮姐",
    });
    expect(output).toContain("rerank_score=1.9 authority=3");
    expect(output).toContain("date=2026-01-02T03:04:05+00:00 等级=body");
    expect(output).toContain("等级=summary");
    expect(output).toContain("等级=display");

    const request = fetchMock.mock.calls[0]?.[1];
    const body = JSON.parse(String(request?.body)) as Record<string, unknown>;
    expect(body.query).toBe("御坂美琴 炮姐");
    expect(body.ori_question).toBe("御坂美琴为什么叫炮姐");
    expect(body.count).toBe(10);
    expect(body.need_content).toBe(true);
  });

  it("Search 返回空数组时给出 not_found，而不是抛出错误", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const result = await new ToolRegistry()
      .register(deepseekSearchTool)
      .invoke("deepseek_search", {
        query: "冷门问题",
        ori_question: "一个冷门问题",
      });

    expect(result.ok).toBe(true);
    expect(result.output).toBe("not_found：官方 Search 未返回结果");
  });
});
