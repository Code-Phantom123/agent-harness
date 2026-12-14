import type { Message } from "../types";

export interface HistoryRepairResult {
  messages: Message[];
  repairedCount: number;
}

function interruptedToolResult(toolCallId: string): Message {
  return {
    role: "tool",
    toolCallId,
    content: '{"error":"interrupted"}',
  };
}

/** 修复 assistant.tool_calls 与紧随其后的 tool 结果配对关系。 */
export function sanitizeToolHistory(messages: readonly Message[]): HistoryRepairResult {
  const repaired: Message[] = [];
  let repairedCount = 0;
  let index = 0;

  while (index < messages.length) {
    const message = messages[index];
    if (!message) break;

    if (message.role === "tool") {
      repairedCount += 1;
      index += 1;
      continue;
    }

    if (message.role !== "assistant" || !message.toolCalls || message.toolCalls.length === 0) {
      repaired.push(message);
      index += 1;
      continue;
    }

    const expectedIds = message.toolCalls.map((toolCall) => toolCall.id);
    const expected = new Set(expectedIds);
    const followingTools: Message[] = [];
    let nextIndex = index + 1;
    while (nextIndex < messages.length && messages[nextIndex]?.role === "tool") {
      const toolMessage = messages[nextIndex];
      if (toolMessage) followingTools.push(toolMessage);
      nextIndex += 1;
    }

    const matched = new Map<string, Message>();
    let discardedTools = 0;
    for (const toolMessage of followingTools) {
      const id = toolMessage.toolCallId;
      if (!id || !expected.has(id) || matched.has(id)) {
        discardedTools += 1;
        continue;
      }
      matched.set(id, toolMessage);
    }

    if (matched.size === 0) {
      repairedCount += 1;
      if (discardedTools > 0) repairedCount += discardedTools;
      index = nextIndex;
      continue;
    }

    repaired.push(message);
    for (const id of expectedIds) {
      const toolMessage = matched.get(id);
      if (toolMessage) {
        repaired.push(toolMessage);
      } else {
        repaired.push(interruptedToolResult(id));
        repairedCount += 1;
      }
    }
    if (discardedTools > 0) repairedCount += discardedTools;
    index = nextIndex;
  }

  return { messages: repaired, repairedCount };
}
