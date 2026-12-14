import type { LlmProvider, ToolCall, ToolResult } from "../types";
import type { Scope } from "../scope";
import type { Session } from "../session";
import { ToolRegistry } from "../tools/registry";
import { throwIfAborted } from "../abort";

export interface GenericAgentLoopOptions {
  provider: LlmProvider;
  tools: ToolRegistry;
  session: Session;
  scope: Scope;
}

const BUDGET_PROMPT =
  "工具调用预算已用尽。不要再请求工具，请依据当前会话中已经获得的信息直接给出最终答案。";

function remainingBudget(scope: Scope): string {
  return (
    `当前剩余预算：${Math.max(0, scope.limits.maxSteps - scope.used.steps)} 步、` +
    `${scope.remainingToolCalls} 次工具调用。预算不足时优先收尾，不要重复相同查询。`
  );
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, stableValue(child)]),
  );
}

function cacheKey(call: ToolCall): string {
  return `${call.name}:${JSON.stringify(stableValue(call.args))}`;
}

/**
 * 与题目类别无关的通用工具循环。
 * 模型自行决定是否检索、抓取、写文件或直接回答；代码不注入领域关键词和固定来源。
 */
export async function runGenericAgentLoop(
  options: GenericAgentLoopOptions,
  task: string,
  signal?: AbortSignal,
): Promise<string> {
  const { provider, tools, session, scope } = options;

  scope.resetTurn();
  throwIfAborted(signal);
  if (!task.trim()) return "请输入要执行的任务。";

  session.append({ role: "user", content: task });
  session.record("step", "收到任务");
  const resultCache = new Map<string, Promise<ToolResult>>();

  for (;;) {
    throwIfAborted(signal);
    const step = scope.tickStep();
    const canUseTools = scope.remainingToolCalls > 0;
    const budgetPrompt = canUseTools ? remainingBudget(scope) : BUDGET_PROMPT;

    const response = await provider.complete(
      [...session.history, { role: "system", content: budgetPrompt }],
      canUseTools ? tools.list() : [],
      signal,
    );
    throwIfAborted(signal);
    session.record(
      "llm",
      `第 ${step} 步：provider=${provider.name}，返回工具调用 ${response.toolCalls.length} 个`,
    );

    if (response.toolCalls.length === 0) {
      const content = response.content.trim();
      if (!content) throw new Error("模型没有返回文本答案或工具调用");
      session.append({ role: "assistant", content });
      session.record("final", "模型返回最终答案", {
        content,
        outcome: "ok",
      });
      return content;
    }

    session.append({
      role: "assistant",
      content: response.content,
      toolCalls: response.toolCalls,
    });

    for (const call of response.toolCalls) {
      scope.tickToolCall();
      session.record("tool", `${call.name} 开始`, {
        phase: "call",
        toolName: call.name,
        toolArgs: call.args,
      });
    }

    const pending = new Map<string, Promise<ToolResult>>();
    const started = new Map<string, number>();
    const execute = (call: ToolCall): Promise<ToolResult> => {
      const key = cacheKey(call);
      const cached = resultCache.get(key);
      if (cached) return cached;
      const request = tools.invoke(call.name, call.args, signal);
      resultCache.set(key, request);
      return request;
    };

    // 文件写入保持串行，搜索、抓取等只读工具可并行执行。
    const parallelCalls = response.toolCalls.filter(
      (call) => call.name !== "write_file",
    );
    await Promise.all(
      parallelCalls.map((call) => {
        started.set(call.id, Date.now());
        const request = execute(call);
        pending.set(call.id, request);
        return request;
      }),
    );
    for (const call of response.toolCalls.filter(
      (item) => item.name === "write_file",
    )) {
      started.set(call.id, Date.now());
      const result = await execute(call);
      pending.set(call.id, Promise.resolve(result));
    }

    for (const call of response.toolCalls) {
      const result = await pending.get(call.id)!;
      const durationMs = Date.now() - (started.get(call.id) ?? Date.now());
      session.record(
        "tool",
        `${call.name} -> ${result.ok ? "ok" : "failed"}`,
        {
          phase: "result",
          toolName: call.name,
          toolArgs: call.args,
          toolOk: result.ok,
          toolOutput: result.output,
          durationMs,
        },
      );
      session.append({
        role: "tool",
        toolCallId: call.id,
        content: result.output,
      });
    }
  }
}
