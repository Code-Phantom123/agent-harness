import { describe, expect, it } from "vitest";
import { sanitizeToolHistory } from "../src/core/session/history";
import { Session } from "../src/core/session";
import type { Message } from "../src/core/types";

describe("tool history repair", () => {
  it("为 assistant 缺失的 tool_call_id 补 interrupted 结果", () => {
    const messages: Message[] = [
      { role: "system", content: "system" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "call_1", name: "one", args: {} },
          { id: "call_2", name: "two", args: {} },
        ],
      },
      { role: "tool", toolCallId: "call_1", content: "ok" },
      { role: "user", content: "continue" },
    ];

    const repaired = sanitizeToolHistory(messages);
    expect(repaired.repairedCount).toBe(1);
    expect(repaired.messages.map((message) => message.role)).toEqual([
      "system",
      "assistant",
      "tool",
      "tool",
      "user",
    ]);
    expect(repaired.messages[3]).toMatchObject({
      role: "tool",
      toolCallId: "call_2",
      content: '{"error":"interrupted"}',
    });
  });

  it("没有 tool 结果或位于末尾的未完成 assistant 会被丢弃", () => {
    const repaired = sanitizeToolHistory([
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_1", name: "one", args: {} }],
      },
      { role: "user", content: "next" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_2", name: "two", args: {} }],
      },
    ]);

    expect(repaired.messages).toEqual([{ role: "user", content: "next" }]);
    expect(repaired.repairedCount).toBeGreaterThan(0);
  });

  it("Session 内存历史可在落盘前原地修复", () => {
    const session = new Session("repair", "system");
    session.append({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call_1", name: "one", args: {} }],
    });

    expect(session.repairToolHistory()).toBe(1);
    expect(session.history.filter((message) => message.role === "assistant")).toHaveLength(0);
  });
});
