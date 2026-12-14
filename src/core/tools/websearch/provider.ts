import type { Tool } from "../registry";
import { deepseekSearchTool } from "../deepseek/tools";
import { firecrawlSearchTool } from "../firecrawl/tools";
import { serperSearchTool } from "../serper/tools";

export type WebSearchProviderName = "deepseek" | "serper" | "firecrawl";

export interface WebSearchProviderSelection {
  name: WebSearchProviderName;
  label: string;
  tool: Tool;
}

function normalizedProvider(value: unknown): WebSearchProviderName | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "deepseek") return "deepseek";
  if (normalized === "serper" || normalized === "google") return "serper";
  if (normalized === "firecrawl" || normalized === "fc") return "firecrawl";
  return undefined;
}

/** 显式值优先，其次读取 SEARCH_PROVIDER；未指定时保持 Serper/DeepSeek 的原有探测规则。 */
export function resolveWebSearchProvider(value?: unknown): WebSearchProviderName {
  const explicit = normalizedProvider(value);
  if (explicit) return explicit;
  const environment = process.env.SEARCH_PROVIDER?.trim();
  if (environment) {
    const resolved = normalizedProvider(environment);
    if (!resolved) {
      throw new Error(
        `未知搜索 Provider：${environment}（可选 deepseek/serper/firecrawl）`,
      );
    }
    return resolved;
  }
  return process.env.SERPER_API_KEY?.trim() ? "serper" : "deepseek";
}

export function resolveWebSearchTool(value?: unknown): WebSearchProviderSelection {
  const name = resolveWebSearchProvider(value);
  if (name === "serper") {
    return {
      name,
      label: "Serper / Google Search",
      tool: serperSearchTool,
    };
  }
  if (name === "firecrawl") {
    return {
      name,
      label: "Firecrawl Search",
      tool: firecrawlSearchTool,
    };
  }
  return {
    name,
    label: "DeepSeek Search",
    tool: deepseekSearchTool,
  };
}

/** 兼容旧 web_search 名称，具体实现由当前 Provider 决定。 */
export const configuredWebSearchTool: Tool = {
  spec: {
    name: "web_search",
    description:
      "联网搜索；当前实现可由 SEARCH_PROVIDER 在 DeepSeek、Serper 与 Firecrawl 间切换",
    required: ["query"],
    parameters: {
      query: { type: "string", description: "搜索词" },
      count: { type: "integer", description: "返回条数，默认 10" },
    },
  },
  run(args, signal) {
    return resolveWebSearchTool().tool.run(
      {
        ...args,
        ori_question:
          typeof args.ori_question === "string" && args.ori_question.trim()
            ? args.ori_question
            : String(args.query ?? ""),
        need_content: args.need_content !== false,
      },
      signal,
    );
  },
};
