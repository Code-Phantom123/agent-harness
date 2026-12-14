import { describe, expect, it } from "vitest";

import { runGenericAgentLoop } from "../src/core/agent-loop/generic";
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
    if (!response) throw new Error("没有更多脚本响应");
    return response;
  }
}

function call(id: string, name: string, args: Record<string, unknown>) {
  return { id, name, args };
}

describe("通用 Agent 循环性能约束", () => {
  it("同一步的只读工具并行执行", async () => {
    let started = 0;
    let bothStarted = false;
    let check = (): void => {};
    const barrier = new Promise<void>((resolve) => {
      check = (): void => {
        if (started === 2) {
          bothStarted = true;
          resolve();
        }
      };
      setTimeout(() => resolve(), 500);
    });
    const tool = {
      spec: { name: "search", description: "search", required: ["query"] },
      async run() {
        started += 1;
        check();
        await barrier;
        return "ok";
      },
    };
    const tools = new ToolRegistry().register(tool);
    const provider = new ScriptedProvider([
      {
        content: "",
        toolCalls: [
          call("a", "search", { query: "a" }),
          call("b", "search", { query: "b" }),
        ],
      },
      { content: "完成", toolCalls: [] },
    ]);

    const answer = await runGenericAgentLoop(
      {
        provider,
        tools,
        session: new Session("parallel", "test"),
        scope: new Scope({ maxSteps: 3, maxToolCalls: 4, timeoutMs: 2_000 }),
      },
      "test",
    );

    expect(answer).toBe("完成");
    expect(bothStarted).toBe(true);
  });

  it("重复工具调用命中缓存", async () => {
    let calls = 0;
    const tools = new ToolRegistry().register({
      spec: { name: "search", description: "search", required: ["query"] },
      async run() {
        calls += 1;
        return "cached";
      },
    });
    const provider = new ScriptedProvider([
      { content: "", toolCalls: [call("a", "search", { query: "same" })] },
      { content: "", toolCalls: [call("b", "search", { query: "same" })] },
      { content: "完成", toolCalls: [] },
    ]);

    await runGenericAgentLoop(
      {
        provider,
        tools,
        session: new Session("cache", "test"),
        scope: new Scope({ maxSteps: 4, maxToolCalls: 4, timeoutMs: 2_000 }),
      },
      "test",
    );

    expect(calls).toBe(1);
  });
});
