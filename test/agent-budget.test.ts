import { afterEach, describe, expect, it, vi } from "vitest";

import { Agent } from "../src/core/agent";
import { SearchNotExecutedError } from "../src/core/agent-loop";
import { Scope } from "../src/core/scope";
import { Session } from "../src/core/session";
import { ToolRegistry } from "../src/core/tools/registry";
import type { LlmProvider, LlmResponse, Message, ToolSpec } from "../src/core/types";

class SequenceProvider implements LlmProvider {
  readonly name = "sequence";
  readonly calls: Array<{ messages: Message[]; tools: ToolSpec[] }> = [];
  private index = 0;

  constructor(private readonly responses: LlmResponse[]) {}

  async complete(messages: Message[], tools: ToolSpec[]): Promise<LlmResponse> {
    this.calls.push({ messages, tools });
    const response = this.responses[this.index];
    this.index += 1;
    if (!response) throw new Error("测试剧本已用完");
    return response;
  }
}

function makeSession(): Session {
  return new Session("budget-test", "测试 system prompt");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("agent tool budget", () => {
  it("零工具调用的未找到结论会被拦截并报未执行检索", async () => {
    const provider = new SequenceProvider([
      {
        content:
          '{"entities":[],"intent":"事实定义","expectedForm":"事实与出处","queries":["测试问题","测试问题 事实"],"clarification":""}',
        toolCalls: [],
      },
      { content: "未能检索到可靠信息", toolCalls: [] },
      { content: "未能检索到可靠信息", toolCalls: [] },
    ]);
    const agent = new Agent({
      provider,
      session: makeSession(),
      tools: new ToolRegistry().register({
        spec: { name: "web_search", description: "search", required: ["query"] },
        async run() {
          return "不应调用";
        },
      }),
      scope: new Scope({ maxSteps: 6, maxToolCalls: 10, timeoutMs: 5_000 }),
      requireEvidence: true,
    });

    await expect(agent.run("测试问题")).rejects.toBeInstanceOf(SearchNotExecutedError);
    expect(
      agent.deps.session.history.some(
        (message) =>
          message.role === "system" && message.content.includes("本轮尚未检索"),
      ),
    ).toBe(true);
  });

  it("恢复十分钟前的 Session 后仍从本轮提交时间获得完整预算", async () => {
    let now = 0;
    const scope = new Scope(
      { maxSteps: 4, maxToolCalls: 4, timeoutMs: 40_000 },
      () => now,
    );
    now = 600_000;
    const session = new Session("old-session", "system", new Date(now - 600_000));
    const provider: LlmProvider = {
      name: "instant",
      async complete() {
        return { content: "正常完成", toolCalls: [] };
      },
    };
    const agent = new Agent({
      provider,
      tools: new ToolRegistry(),
      session,
      scope,
    });

    await expect(agent.run("你好")).resolves.toBe("正常完成");
    expect(scope.elapsedMs).toBe(0);
  });

  it("预算耗尽后注入 system 消息并用空工具列表完成收尾", async () => {
    const provider = new SequenceProvider([
      {
        content: "",
        toolCalls: [{ id: "c1", name: "echo", args: { text: "ok" } }],
      },
      { content: "基于已有信息的最终答案", toolCalls: [] },
    ]);
    const session = makeSession();
    const agent = new Agent({
      provider,
      session,
      tools: new ToolRegistry().register({
        spec: { name: "echo", description: "echo", required: ["text"] },
        async run(args) {
          return String(args.text);
        },
      }),
      scope: new Scope({ maxSteps: 4, maxToolCalls: 1, timeoutMs: 5_000 }),
    });

    await expect(agent.run("测试软降级")).resolves.toBe("基于已有信息的最终答案");
    expect(provider.calls.map((call) => call.tools.length)).toEqual([1, 0]);
    expect(
      session.history.some(
        (message) =>
          message.role === "system" &&
          message.content.includes("工具调用预算已用尽"),
      ),
    ).toBe(true);
  });

  it("同一轮内的多个工具调用并行执行", async () => {
    let active = 0;
    let maxActive = 0;
    const provider = new SequenceProvider([
      {
        content: "",
        toolCalls: [
          { id: "c1", name: "slow", args: { value: "a" } },
          { id: "c2", name: "slow", args: { value: "b" } },
        ],
      },
      { content: "并行完成", toolCalls: [] },
    ]);
    const session = makeSession();
    const agent = new Agent({
      provider,
      session,
      tools: new ToolRegistry().register({
        spec: { name: "slow", description: "slow", required: ["value"] },
        async run(args) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 25));
          active -= 1;
          return String(args.value);
        },
      }),
      scope: new Scope({ maxSteps: 4, maxToolCalls: 4, timeoutMs: 5_000 }),
    });

    await expect(agent.run("并行测试")).resolves.toBe("并行完成");
    expect(maxActive).toBe(2);
    const toolEvents = session.timeline.filter((event) => event.type === "tool");
    expect(toolEvents.slice(0, 2).map((event) => event.phase)).toEqual(["call", "call"]);
  });

  it("超预算且强制收尾无文本时，错误包含已用额度和被拦调用", async () => {
    const provider = new SequenceProvider([
      {
        content: "",
        toolCalls: [
          { id: "c1", name: "echo", args: { text: "ok" } },
          { id: "c2", name: "blocked_tool", args: {} },
        ],
      },
      { content: "", toolCalls: [] },
    ]);
    const agent = new Agent({
      provider,
      session: makeSession(),
      tools: new ToolRegistry().register({
        spec: { name: "echo", description: "echo", required: ["text"] },
        async run(args) {
          return String(args.text);
        },
      }),
      scope: new Scope({ maxSteps: 4, maxToolCalls: 1, timeoutMs: 5_000 }),
    });

    await expect(agent.run("预算错误")).rejects.toThrow(
      "已用 1/1 次，最后一次被拦下的调用是 blocked_tool",
    );
  });

  it("正文抓取失败时使用带摘要级标记的弱证据收尾", async () => {
    const provider = new SequenceProvider([
      {
        content:
          '{"entities":["UGC"],"intent":"资料检索","expectedForm":"事实与出处","queries":["冷门 UGC 问题","冷门 UGC 讨论 答案"],"clarification":""}',
        toolCalls: [],
      },
      {
        content: "",
        toolCalls: [{ id: "s1", name: "web_search", args: { query: "冷门 UGC 问题" } }],
      },
      { content: "这是基于搜索结果摘要的答案 [1]", toolCalls: [] },
      { content: "这是基于搜索结果摘要的答案 [1]", toolCalls: [] },
    ]);
    const agent = new Agent({
      provider,
      session: makeSession(),
      tools: new ToolRegistry().register({
        spec: { name: "web_search", description: "search", required: ["query"] },
        async run() {
          return [
            "查询：冷门 UGC 问题（1 条，耗时 10 ms）",
            "1. 冷门 UGC 讨论 —— https://example.com/ugc",
            "   这是搜索结果里的 UGC 摘要内容",
          ].join("\n");
        },
      }),
      scope: new Scope({ maxSteps: 6, maxToolCalls: 10, timeoutMs: 5_000 }),
      requireEvidence: true,
    });

    const answer = await agent.run("一个冷门 UGC 问题");
    expect(answer).toContain("摘要级");
    expect(answer).toContain("免责声明：未取到原文");
    expect(answer).toContain("https://example.com/ugc");
  });

});
