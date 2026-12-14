/**
 * dsh 最小 core 的公共类型。
 * 只保留 agent 循环真正需要的字段：消息、工具描述、工具调用、工具结果、llm 响应、事件。
 */

export type Role = "system" | "user" | "assistant" | "tool";

export interface Message {
  role: Role;
  content: string;
  /** assistant 发起工具调用时保留完整调用，供后续请求回传配对历史。 */
  toolCalls?: ToolCall[];
  /** role === "tool" 时回填对应的调用 id，便于把结果和请求对上 */
  toolCallId?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** 必填参数名；最小实现只做存在性与非空校验 */
  required: string[];
  /** 可选的 JSON Schema 参数定义，供模型正确传入非必填参数。 */
  parameters?: Record<
    string,
    {
      type: "string" | "number" | "integer" | "boolean";
      description?: string;
    }
  >;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  callId: string;
  name: string;
  ok: boolean;
  output: string;
}

export interface LlmResponse {
  content: string;
  toolCalls: ToolCall[];
}

export interface LlmProvider {
  readonly name: string;
  complete(messages: Message[], tools: ToolSpec[], signal?: AbortSignal): Promise<LlmResponse>;
}

export type HarnessEventType = "step" | "llm" | "tool" | "final";

export interface HarnessEvent {
  seq: number;
  type: HarnessEventType;
  detail: string;
  /** tool 事件标记调用开始或调用完成。 */
  phase?: "call" | "result";
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolOk?: boolean;
  toolOutput?: string;
  /** 工具调用耗时，单位为整数毫秒。 */
  durationMs?: number;
  /** final 事件携带的最终回答。 */
  content?: string;
  /** 区分正常、无证据、冲突和未执行检索。 */
  outcome?: "ok" | "no_evidence" | "conflict" | "not_executed";
}
