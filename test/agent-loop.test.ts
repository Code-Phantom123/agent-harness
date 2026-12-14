import { describe, expect, it } from "vitest";
import { Agent } from "../src/core/agent";
import { Scope } from "../src/core/scope";
import { Session } from "../src/core/session";
import { echoTool } from "../src/core/tools/builtin";
import { ToolRegistry } from "../src/core/tools/registry";
import type { LlmProvider, LlmResponse, Message, ToolSpec } from "../src/core/types";

/** 固定剧本的 provider：按顺序吐预设响应，便于断言循环行为。 */
class ScriptedProvider implements LlmProvider {
  readonly name = "scripted";
  private i = 0;

  constructor(private readonly script: LlmResponse[]) {}

  async complete(_messages: Message[], _tools: ToolSpec[]): Promise<LlmResponse> {
    const next = this.script[this.i];
    this.i += 1;
    if (!next) throw new Error("剧本已用完");
    return next;
  }
}

class ForeverToolProvider implements LlmProvider {
  readonly name = "forever";
  async complete(): Promise<LlmResponse> {
    return {
      content: "",
      toolCalls: [{ id: "loop", name: "echo", args: { text: "ping" } }],
    };
  }
}

class BudgetAwareProvider implements LlmProvider {
  readonly name = "budget-aware";

  async complete(
    _messages: Message[],
    tools: ToolSpec[],
  ): Promise<LlmResponse> {
    if (tools.length > 0) {
      return {
        content: "",
        toolCalls: [{ id: "loop", name: "echo", args: { text: "ping" } }],
      };
    }
    return { content: "基于已有结果的预算内答案", toolCalls: [] };
  }
}

const makeSession = () => new Session("s_test", "测试用 system prompt");
const makeTools = () => new ToolRegistry().register(echoTool);

describe("agent loop", () => {
  it("执行工具调用并把结果回填进会话，随后收敛", async () => {
    const provider = new ScriptedProvider([
      { content: "", toolCalls: [{ id: "c1", name: "echo", args: { text: "hello" } }] },
      { content: "已完成", toolCalls: [] },
    ]);
    const session = makeSession();
    const agent = new Agent({
      provider,
      tools: makeTools(),
      session,
      scope: new Scope({ maxSteps: 4, maxToolCalls: 4, timeoutMs: 5_000 }),
    });

    const answer = await agent.run("说一句话");

    expect(answer).toBe("已完成");
    const toolMsg = session.history.find((m) => m.role === "tool");
    expect(toolMsg?.content).toBe("hello");
    expect(toolMsg?.toolCallId).toBe("c1");
    expect(session.timeline.some((e) => e.type === "final")).toBe(true);
  });

  it("步数接近上限时移除工具并强制模型收尾", async () => {
    const session = makeSession();
    const agent = new Agent({
      provider: new BudgetAwareProvider(),
      tools: makeTools(),
      session,
      scope: new Scope({ maxSteps: 3, maxToolCalls: 99, timeoutMs: 5_000 }),
    });

    await expect(agent.run("预算收尾测试")).resolves.toBe(
      "基于已有结果的预算内答案",
    );
    expect(session.history.filter((m) => m.role === "tool")).toHaveLength(2);
    expect(
      session.history.some(
        (message) =>
          message.role === "system" &&
          message.content.includes("执行预算即将用尽"),
      ),
    ).toBe(true);
  });

  it("模型无视无工具收尾时仍抛出可识别的预算错误", async () => {
    const session = makeSession();
    const agent = new Agent({
      provider: new ForeverToolProvider(),
      tools: makeTools(),
      session,
      scope: new Scope({ maxSteps: 3, maxToolCalls: 99, timeoutMs: 5_000 }),
    });

    await expect(agent.run("死循环测试")).rejects.toThrow(
      "禁用工具后模型仍未返回文本",
    );
  });
});
