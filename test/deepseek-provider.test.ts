import { afterEach, describe, expect, it, vi } from "vitest";
import { DeepSeekProvider } from "../src/core/llm";
import { humanizeError } from "../src/core/error-log";
import type { Message, ToolSpec } from "../src/core/types";

function parseObject(value: unknown): Record<string, unknown> {
  const parsed: unknown = JSON.parse(String(value));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("测试响应不是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

const webSearchTools: ToolSpec[] = [
  {
    name: "web_search",
    description: "联网搜索",
    required: ["query"],
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DeepSeekProvider tool calls", () => {
  it("将 400 tool_calls 与 model 错误映射为统一中文提示", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: {
              message:
                "An assistant message with tool_calls must be followed by tool messages",
            },
          }),
          { status: 400, headers: { "x-request-id": "req-1" } },
        ),
      ),
    );
    const provider = new DeepSeekProvider("test-key");
    let toolHistoryError: unknown;
    try {
      await provider.complete([], webSearchTools);
    } catch (error) {
      toolHistoryError = error;
    }
    expect(humanizeError(toolHistoryError)).toBe(
      "历史会话不完整，已尝试修复，建议新建 session",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { message: "model not found" } }), {
          status: 400,
        }),
      ),
    );
    let modelError: unknown;
    try {
      await provider.complete([], webSearchTools);
    } catch (error) {
      modelError = error;
    }
    expect(humanizeError(modelError)).toBe("模型名不存在：deepseek-flash");
  });

  it("模型预检发送 max_tokens=1 并记录 status 信息", async () => {
    let requestInit: RequestInit | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        requestInit = init;
        return new Response(JSON.stringify({ choices: [] }), { status: 200 });
      }),
    );
    const provider = new DeepSeekProvider("test-key");
    await provider.preflight();

    const requestBody = parseObject(requestInit?.body);
    expect(requestBody.max_tokens).toBe(1);
    expect(requestBody.model).toBe("deepseek-flash");
  });

  it("发送标准 tools 定义并解析原生 tool_calls", async () => {
    let requestInit: RequestInit | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        requestInit = init;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: {
                        name: "web_search",
                        arguments: '{"query":"阿里云 ECS 是什么"}',
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const provider = new DeepSeekProvider("test-key");
    const result = await provider.complete(
      [
        { role: "system", content: "系统提示" },
        { role: "user", content: "阿里云 ECS 是什么？用三句话说明" },
      ],
      webSearchTools,
    );

    const requestBody = parseObject(requestInit?.body);
    const requestTools = requestBody.tools;
    expect(Array.isArray(requestTools)).toBe(true);
    expect(requestTools).toHaveLength(1);
    const firstTool = (requestTools as unknown[])[0];
    expect(firstTool).toMatchObject({
      type: "function",
      function: {
        name: "web_search",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
          },
          required: ["query"],
        },
      },
    });
    expect(requestBody.tool_choice).toBe("auto");
    expect(String(JSON.stringify(requestBody))).not.toContain("可用工具：");

    expect(result.content).toBe("");
    expect(result.toolCalls).toEqual([
      {
        id: "call_1",
        name: "web_search",
        args: { query: "阿里云 ECS 是什么" },
      },
    ]);
  });

  it("将 assistant tool_calls 与 tool result 回传为配对历史", async () => {
    let requestInit: RequestInit | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        requestInit = init;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "基于检索结果的中文回答" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const messages: Message[] = [
      { role: "system", content: "系统提示" },
      { role: "user", content: "搜索" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "call_1",
            name: "web_search",
            args: { query: "阿里云 ECS" },
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "call_1",
        content: "检索结果",
      },
    ];
    const provider = new DeepSeekProvider("test-key");
    await provider.complete(messages, webSearchTools);

    const requestBody = parseObject(requestInit?.body);
    const apiMessages = requestBody.messages as unknown[];
    expect(apiMessages.slice(-2)).toMatchObject([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "web_search",
              arguments: '{"query":"阿里云 ECS"}',
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: "检索结果",
      },
    ]);
  });

  it("将 Markdown 图片附件转换为平台兼容的 image_url 内容", async () => {
    let requestInit: RequestInit | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        requestInit = init;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "图片中有 6 个骰子" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const provider = new DeepSeekProvider("test-key");
    await provider.complete(
      [
        {
          role: "user",
          content:
            "数出图片中的骰子数量 ![附件 1](https://example.com/input.png)",
        },
      ],
      [],
    );

    const requestBody = parseObject(requestInit?.body);
    const messages = requestBody.messages as Array<Record<string, unknown>>;
    expect(messages.find((message) => message.role === "user")).toMatchObject({
      role: "user",
      content: [
        {
          type: "text",
          text: "数出图片中的骰子数量 ![附件 1](https://example.com/input.png)",
        },
        {
          type: "image_url",
          image_url: { url: "https://example.com/input.png" },
        },
      ],
    });
  });
});
