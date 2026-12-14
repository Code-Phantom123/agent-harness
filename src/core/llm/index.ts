import type { LlmProvider, LlmResponse, Message, ToolSpec } from "../types";

interface DeepSeekToolCall {
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface DeepSeekMessage {
  content?: string | null;
  tool_calls?: DeepSeekToolCall[];
}

interface DeepSeekResponse {
  choices?: Array<{
    message?: DeepSeekMessage;
  }>;
}

export class DeepSeekApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    readonly requestId: string | undefined,
    readonly model: string,
  ) {
    super(`DeepSeek 调用失败：${status} ${body}`);
    this.name = "DeepSeekApiError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseToolArguments(value: string | undefined, toolName: string): Record<string, unknown> {
  if (!value) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`DeepSeek 工具 ${toolName} 的参数不是合法 JSON`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`DeepSeek 工具 ${toolName} 的参数必须是 JSON 对象`);
  }
  return parsed;
}

function attachmentImageUrls(content: string): string[] {
  const urls = new Set<string>();
  for (const match of content.matchAll(
    /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/gi,
  )) {
    if (match[1]) urls.add(match[1]);
  }
  return [...urls];
}

/**
 * 离线可复现的 provider：不访问网络，按规则决定「是否调用工具 / 何时收尾」。
 * 作用是把 agent 循环跑通并能被测试固定下来，避免 demo 依赖外部 API。
 */
export class EchoProvider implements LlmProvider {
  readonly name = "echo";

  async complete(
    messages: Message[],
    tools: ToolSpec[],
    _signal?: AbortSignal,
  ): Promise<LlmResponse> {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const toolResults = messages.filter((m) => m.role === "tool");

    const url = lastUser ? /https?:\/\/[^\s，。]+/.exec(lastUser.content)?.[0] : undefined;
    const canFetch = tools.some((t) => t.name === "fetch_text");

    // 第一次：有 URL 且注册了 fetch_text，就发起一次工具调用
    if (url && canFetch && toolResults.length === 0) {
      return {
        content: "",
        toolCalls: [{ id: "call_fetch_1", name: "fetch_text", args: { url, limit: 160 } }],
      };
    }

    // 第二次：拿到工具结果后收尾
    const latest = toolResults.at(-1);
    if (latest) {
      return {
        content: `已抓取目标页面，返回内容摘要：${latest.content.slice(0, 120)}`,
        toolCalls: [],
      };
    }

    return { content: "任务中没有需要执行的动作，直接结束。", toolCalls: [] };
  }
}

/** 真实 provider：调用 DeepSeek 的 chat/completions，并执行原生函数调用。 */
export class DeepSeekProvider implements LlmProvider {
  readonly name = "deepseek";

  constructor(
    private readonly apiKey: string,
    readonly model = "deepseek-flash",
    private readonly baseUrl = "https://api.deepseek.com",
  ) {}

  /** 演示启动时用最小请求检查 model 与 key 是否可用。 */
  async preflight(signal?: AbortSignal): Promise<void> {
    const timeoutSignal = AbortSignal.timeout(1_800);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      signal: requestSignal,
      body: JSON.stringify({
        model: this.model,
        thinking: { type: "disabled" },
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
      }),
    });
    if (!res.ok) {
      throw new DeepSeekApiError(
        res.status,
        await res.text(),
        res.headers.get("x-request-id") ?? res.headers.get("request-id") ?? undefined,
        this.model,
      );
    }
  }

  async complete(
    messages: Message[],
    tools: ToolSpec[],
    signal?: AbortSignal,
  ): Promise<LlmResponse> {
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n");
    const apiMessages = messages
      .filter((message) => message.role !== "system")
      .map((message) => {
        if (message.role === "assistant") {
          return {
            role: message.role,
            content: message.content || null,
            ...(message.toolCalls && message.toolCalls.length > 0
              ? {
                  tool_calls: message.toolCalls.map((toolCall) => ({
                    id: toolCall.id,
                    type: "function",
                    function: {
                      name: toolCall.name,
                      arguments: JSON.stringify(toolCall.args),
                    },
                  })),
                }
              : {}),
          };
        }
        if (message.role === "tool") {
          return {
            role: message.role,
            tool_call_id: message.toolCallId ?? "",
            content: message.content,
          };
        }
        const imageUrls =
          message.role === "user" ? attachmentImageUrls(message.content) : [];
        if (imageUrls.length > 0) {
          return {
            role: message.role,
            content: [
              { type: "text", text: message.content },
              ...imageUrls.map((url) => ({
                type: "image_url",
                image_url: { url },
              })),
            ],
          };
        }
        return { role: message.role, content: message.content };
      });
    const requestTools = tools.map((tool) => {
      const properties =
        tool.parameters ??
        Object.fromEntries(
          tool.required.map((name) => [
            name,
            {
              type: "string" as const,
              description: `参数 ${name}`,
            },
          ]),
        );
      return {
        type: "function" as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: {
            type: "object",
            properties,
            required: tool.required,
            additionalProperties: false,
          },
        },
      };
    });
    const requestBody = {
      model: this.model,
      thinking: { type: "disabled" as const },
      messages: [
        { role: "system", content: system },
        ...apiMessages,
      ],
      ...(requestTools.length > 0
        ? {
            tools: requestTools,
            tool_choice: "auto" as const,
          }
        : {}),
    };

    const timeoutSignal = AbortSignal.timeout(30_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      signal: requestSignal,
      body: JSON.stringify(requestBody),
    });

    if (!res.ok) {
      throw new DeepSeekApiError(
        res.status,
        await res.text(),
        res.headers.get("x-request-id") ?? res.headers.get("request-id") ?? undefined,
        this.model,
      );
    }
    const data = (await res.json()) as DeepSeekResponse;
    const message = data.choices?.[0]?.message;
    const toolCalls =
      message?.tool_calls?.flatMap((toolCall, index) => {
        const name = toolCall.function?.name;
        if (!name) return [];
        return [
          {
            id: toolCall.id ?? `deepseek_call_${index}`,
            name,
            args: parseToolArguments(toolCall.function?.arguments, name),
          },
        ];
      }) ?? [];
    return { content: message?.content ?? "", toolCalls };
  }
}

export function createProviderFromEnv(): LlmProvider {
  const key = process.env.DEEPSEEK_API_KEY;
  return key ? new DeepSeekProvider(key) : new EchoProvider();
}
