import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runHeadless } from "../src/headless";

function chatResponse(message: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message }],
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

describe("Headless Runner 凭据", () => {
  let root: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  it("平台临时 Key 仅用于模型，搜索工具不调用第三方大模型", async () => {
    const platformKey = "platform-temp-key";
    const searchKey = "private-search-key";
    root = await mkdtemp(path.join(os.tmpdir(), "dsh-headless-test-"));

    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubEnv("SERPER_API_KEY", searchKey);
    vi.stubEnv("DSH_MAX_STEPS", "8");
    vi.stubEnv("DSH_MAX_TOOL_CALLS", "8");
    vi.stubEnv("DSH_TIMEOUT_MS", "5000");

    const modelAuthorizations: string[] = [];
    const searchAuthorizations: string[] = [];
    let modelCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);

      if (url === "https://google.serper.dev/search") {
        searchAuthorizations.push(headers.get("x-api-key") ?? "");
        return new Response(
          JSON.stringify({
            organic: [
              {
                title: "测试来源",
                link: "https://example.com/source",
                snippet: "测试事实来自示例来源",
              },
            ],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }

      if (url !== "https://bench.example/model/v1/chat/completions") {
        throw new Error(`未预期的请求：${url}`);
      }
      modelAuthorizations.push(headers.get("authorization") ?? "");
      modelCalls += 1;
      if (modelCalls === 1) {
        return chatResponse({
          content: "",
          tool_calls: [
            {
              id: "search-1",
              type: "function",
              function: {
                name: "web_search",
                arguments: JSON.stringify({ query: "测试实体 事实" }),
              },
            },
          ],
        });
      }
      if (modelCalls === 2) {
        return chatResponse({
          content: "",
          tool_calls: [
            {
              id: "search-2",
              type: "function",
              function: {
                name: "web_search",
                arguments: JSON.stringify({ query: "测试实体 出处" }),
              },
            },
          ],
        });
      }
      return chatResponse({
        content: "测试事实来自示例来源 [1]",
        tool_calls: [],
      });
    });
    const stdout = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    await runHeadless(
      [
        "--baseurl",
        "https://bench.example/model/v1",
        "--key",
        platformKey,
        "prompt",
        "测试实体是什么",
      ],
      root,
    );

    expect(process.env.SERPER_API_KEY).toBe(searchKey);
    expect(modelAuthorizations).toHaveLength(3);
    expect(new Set(modelAuthorizations)).toEqual(
      new Set([`Bearer ${platformKey}`]),
    );
    expect(searchAuthorizations).toHaveLength(2);
    expect(new Set(searchAuthorizations)).toEqual(
      new Set([searchKey]),
    );
    expect(modelCalls).toBe(3);

    const output = stdout.mock.calls.map((call) => String(call[0])).join("");
    expect(output.match(/<hb_result>/g)).toHaveLength(1);
    expect(output).toContain(`"trace": "${path.join(root, "dsh_trace.jsonl")}"`);
    const trace = await readFile(path.join(root, "dsh_trace.jsonl"), "utf8");
    expect(trace.trim().split("\n").every((line) => Boolean(JSON.parse(line)))).toBe(true);
  });

  it("步数预算耗尽时执行救援收尾，而不是返回 agent_failed", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "dsh-headless-rescue-test-"));

    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubEnv("SERPER_API_KEY", "search-key");
    vi.stubEnv("DSH_MAX_STEPS", "2");
    vi.stubEnv("DSH_MAX_TOOL_CALLS", "6");
    vi.stubEnv("DSH_TIMEOUT_MS", "5000");

    let modelCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "https://google.serper.dev/search") {
        return new Response(
          JSON.stringify({
            organic: [
              {
                title: "救援来源",
                link: "https://example.com/rescue",
                snippet: "救援事实",
              },
            ],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (url !== "https://bench.example/model/v1/chat/completions") {
        throw new Error(`未预期的请求：${url}`);
      }

      modelCalls += 1;
      if (modelCalls < 3) {
        return chatResponse({
          content: "",
          tool_calls: [
            {
              id: `search-${modelCalls}`,
              type: "function",
              function: {
                name: "web_search",
                arguments: JSON.stringify({ query: "预算测试事实" }),
              },
            },
          ],
        });
      }
      return chatResponse({
        content: "基于已有检索结果的救援答案 [1]",
        tool_calls: [],
      });
    });
    const stdout = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    await expect(
      runHeadless(
        [
          "--baseurl",
          "https://bench.example/model/v1",
          "--key",
          "platform-key",
          "prompt",
          "预算测试是什么",
        ],
        root,
      ),
    ).resolves.toBeUndefined();

    const output = stdout.mock.calls.map((call) => String(call[0])).join("");
    expect(output).toContain("基于已有检索结果的救援答案");
    expect(output.match(/<hb_result>/g)).toHaveLength(1);
    expect(modelCalls).toBe(3);
    const trace = await readFile(path.join(root, "dsh_trace.jsonl"), "utf8");
    expect(trace.trim().split("\n").every((line) => Boolean(JSON.parse(line)))).toBe(true);
  });
});
