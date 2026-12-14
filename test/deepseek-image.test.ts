import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent } from "../src/core/agent";
import { EchoProvider } from "../src/core/llm";
import { Scope } from "../src/core/scope";
import { Session } from "../src/core/session";
import {
  deepseekImageSearchTool,
  extractImageHits,
  parseBingImageResults,
} from "../src/core/tools/deepseek/image";
import { ToolRegistry } from "../src/core/tools/registry";

describe("DeepSeek 图片检索", () => {
  const originalKey = process.env.DEEPSEEK_API_KEY;

  beforeEach(() => {
    process.env.DEEPSEEK_API_KEY = "test-key";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalKey === undefined) {
      delete process.env.DEEPSEEK_API_KEY;
    } else {
      process.env.DEEPSEEK_API_KEY = originalKey;
    }
  });

  it("只提取 server_tool_calls 中的 image_url 并给出链接", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "找到图片",
                server_tool_calls: [
                  {
                    calls: [
                      {
                        kind: "deep_image_search",
                        sources: [
                          {
                            title: "奶娃大笑",
                            url: "https://example.com/meme",
                            image_url: "https://cdn.example.com/meme.jpg",
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const output = await deepseekImageSearchTool.run({
      query: "奶娃捧腹大笑",
    });
    expect(output).toContain("图片链接：https://cdn.example.com/meme.jpg");
    expect(output).toContain("来源页面：https://example.com/meme");

    const request = fetchMock.mock.calls[0]?.[1];
    const body = JSON.parse(String(request?.body)) as Record<string, unknown>;
    expect(body.tools).toEqual([{ type: "deepseek_web_search" }]);
    expect(body.tool_choice).toBeUndefined();
  });

  it("从嵌套 server_tool_calls 提取图片并去重", () => {
    const hits = extractImageHits({
      server_tool_calls: [
        {
          calls: [
            {
              sources: [
                {
                  title: "图片 A",
                  image_url: "https://cdn.example.com/a.jpg",
                },
                {
                  title: "图片 A 重复",
                  image_url: "https://cdn.example.com/a.jpg",
                },
              ],
            },
          ],
        },
      ],
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.title).toBe("图片 A");
  });

  it("解析 Bing 图片卡片中的 murl 直链", () => {
    const html =
      '<a class="iusc" m="{&quot;purl&quot;:&quot;https://example.com/page&quot;,' +
      '&quot;murl&quot;:&quot;https://cdn.example.com/image.jpg&quot;,' +
      '&quot;t&quot;:&quot;奶娃捧腹大笑表情包&quot;}"></a>' +
      '<a class="iusc" m="{&quot;purl&quot;:&quot;https://example.com/milk&quot;,' +
      '&quot;murl&quot;:&quot;https://cdn.example.com/milk.jpg&quot;,' +
      '&quot;t&quot;:&quot;奶制品分类图片&quot;}"></a>';
    const hits = parseBingImageResults(html, "奶娃捧腹大笑");
    expect(hits).toEqual([
      {
        title: "奶娃捧腹大笑表情包",
        imageUrl: "https://cdn.example.com/image.jpg",
        pageUrl: "https://example.com/page",
        provider: "Bing 图片",
      },
    ]);
  });

  it("服务端未返回 image_url 时，用官方 Search/Fetch 从 Markdown 提取图片", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "找到相关网页",
                  server_tool_calls: [],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response("<html></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("<html></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("<html></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            results: [
              {
                rerank_score: 1.8,
                title: "奶娃图片页",
                url: "https://example.com/images",
                snippet: "图片",
                summary: "图片页",
                content: "",
                site_name: "示例",
                site_icon: null,
                date: null,
                authority: 3,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            title: "奶娃图片页",
            content: "# 奶娃\n\n![奶娃大笑](https://cdn.example.com/fallback.jpg)",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

    const output = await deepseekImageSearchTool.run({
      query: "奶娃捧腹大笑",
    });
    expect(output).toContain("图片链接：https://cdn.example.com/fallback.jpg");
    expect(output).toContain("来源页面：https://example.com/images");
  });

  it("官方 Search 命中文件页时生成站点自己的图片直链", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "找到文件页", server_tool_calls: [] } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response("<html></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("<html></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("<html></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            results: [
              {
                rerank_score: 1.2,
                title: "文件:奶龙捧腹大笑.png",
                url: "https://commons.example.org/File:%E5%A5%B6%E9%BE%99.png",
                snippet: "文件",
                summary: "图片文件",
                content: "",
                site_name: "示例",
                site_icon: null,
                date: null,
                authority: 2,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

    const output = await deepseekImageSearchTool.run({
      query: "奶龙捧腹大笑",
    });
    expect(output).toContain(
      "图片链接：https://commons.example.org/Special:Redirect/file/%E5%A5%B6%E9%BE%99.png",
    );
  });

  it("图片意图直接执行 image_search，并保存带链接的最终结果", async () => {
    const imageUrl = "https://cdn.example.com/final.jpg";
    const session = new Session("image-agent", "测试");
    const agent = new Agent({
      provider: new EchoProvider(),
      session,
      tools: new ToolRegistry().register({
        spec: { name: "image_search", description: "image", required: ["query"] },
        async run() {
          return `图片检索结果（1 条）：\n1. 结果图\n   图片链接：${imageUrl}`;
        },
      }),
      scope: new Scope({ maxSteps: 2, maxToolCalls: 2, timeoutMs: 5_000 }),
      requireEvidence: true,
      enableSpecialResearch: true,
    });

    const answer = await agent.run("给我一张奶娃捧腹大笑的图片");
    expect(answer).toContain(`图片链接：${imageUrl}`);
    expect(session.timeline.find((event) => event.type === "final")?.content).toContain(
      imageUrl,
    );
  });
});
