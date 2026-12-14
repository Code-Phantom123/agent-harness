import { describe, expect, it } from "vitest";
import { Agent } from "../src/core/agent";
import { Scope } from "../src/core/scope";
import { Session } from "../src/core/session";
import { ToolRegistry } from "../src/core/tools/registry";
import type { LlmProvider, LlmResponse, Message, ToolSpec } from "../src/core/types";

class ScriptedProvider implements LlmProvider {
  readonly name = "scripted";
  private index = 0;

  constructor(private readonly responses: LlmResponse[]) {}

  async complete(
    _messages: Message[],
    _tools: ToolSpec[],
  ): Promise<LlmResponse> {
    const response = this.responses[this.index];
    this.index += 1;
    if (!response) throw new Error("测试剧本已用完");
    return response;
  }
}

const queryPlan = (): LlmResponse => ({
  content:
    '{"entities":["示例文章"],"intent":"事实","expectedForm":"链接",' +
    '"queries":["示例文章"],"clarification":""}',
  toolCalls: [],
});

describe("抓取结果装配", () => {
  it("成功抓取必须给出正文摘要和对应链接", async () => {
    const url = "https://example.com/article";
    const session = new Session("fetch-result-ok", "测试");
    const provider = new ScriptedProvider([
      queryPlan(),
      {
        content: "",
        toolCalls: [{ id: "f1", name: "fetch_text", args: { url } }],
      },
      { content: "已读取示例文章。", toolCalls: [] },
      { content: "已读取示例文章。", toolCalls: [] },
    ]);
    const agent = new Agent({
      provider,
      session,
      tools: new ToolRegistry().register({
        spec: { name: "fetch_text", description: "fetch", required: ["url"] },
        async run() {
          return `标题：示例文章\nURL：${url}\n正文：这是抓取到的正文内容。`;
        },
      }),
      scope: new Scope({ maxSteps: 6, maxToolCalls: 6, timeoutMs: 5_000 }),
      requireEvidence: true,
    });

    const answer = await agent.run("示例文章是什么？请给出链接");
    expect(answer).toContain("本轮抓取结果");
    expect(answer).toContain(`链接：${url}`);
    expect(answer).toContain("这是抓取到的正文内容");
    expect(answer).toContain("结果链接");
    expect(session.timeline.find((event) => event.type === "final")?.content).toContain(
      "本轮抓取结果",
    );
  });

  it("抓取失败也必须给出对应链接和失败原因", async () => {
    const url = "https://example.com/blocked";
    const session = new Session("fetch-result-failed", "测试");
    const provider = new ScriptedProvider([
      queryPlan(),
      {
        content: "",
        toolCalls: [{ id: "f1", name: "fetch_text", args: { url } }],
      },
      { content: "没有取得内容。", toolCalls: [] },
      { content: "没有取得内容。", toolCalls: [] },
    ]);
    const agent = new Agent({
      provider,
      session,
      tools: new ToolRegistry().register({
        spec: { name: "fetch_text", description: "fetch", required: ["url"] },
        async run() {
          throw new Error("目标页面不可访问");
        },
      }),
      scope: new Scope({ maxSteps: 8, maxToolCalls: 6, timeoutMs: 5_000 }),
      requireEvidence: true,
    });

    const answer = await agent.run("示例文章是什么？请给出链接");
    expect(answer).toContain("本轮抓取结果");
    expect(answer).toContain(`链接：${url}`);
    expect(answer).toContain("失败");
    expect(answer).toContain("目标页面不可访问");
  });
});
