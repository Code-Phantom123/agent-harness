import type { Tool } from "../registry";

const SEARCH_URL = "https://api.firecrawl.dev/v2/search";
const QUERY_LIMIT = 500;
const RESULT_LIMIT = 100;
const REQUEST_TIMEOUT_MS = 15_000;

interface FirecrawlWebResult {
  title: string;
  url: string;
  description: string;
  markdown?: string;
}

export interface FirecrawlSearchMetrics {
  searchCount: number;
  successCount: number;
  resultCount: number;
  bodyEvidenceCount: number;
  summaryEvidenceCount: number;
  displayEvidenceCount: number;
}

let metrics: FirecrawlSearchMetrics = emptyMetrics();

export class FirecrawlApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Firecrawl 搜索失败（HTTP ${status}）`);
    this.name = "FirecrawlApiError";
  }
}

function emptyMetrics(): FirecrawlSearchMetrics {
  return {
    searchCount: 0,
    successCount: 0,
    resultCount: 0,
    bodyEvidenceCount: 0,
    summaryEvidenceCount: 0,
    displayEvidenceCount: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value.trim() : "";
}

function cleanInline(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function cleanContent(value: string): string {
  return cleanInline(
    value
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[`*_>#]+/g, " "),
  );
}

function normalizeResults(value: unknown): FirecrawlWebResult[] {
  if (!isRecord(value)) throw new Error("Firecrawl 响应格式无效");
  if (value.success === false) throw new Error("Firecrawl 搜索请求失败");
  if (!isRecord(value.data)) throw new Error("Firecrawl 响应缺少 data 对象");
  if (value.data.web === undefined || value.data.web === null) return [];
  if (!Array.isArray(value.data.web)) {
    throw new Error("Firecrawl 响应 data.web 字段无效");
  }

  const results: FirecrawlWebResult[] = [];
  const seen = new Set<string>();
  for (const item of value.data.web) {
    if (!isRecord(item)) continue;
    const url = stringField(item, "url");
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    const title = cleanInline(stringField(item, "title")) || url;
    const description = cleanInline(
      stringField(item, "description") || stringField(item, "snippet"),
    );
    const markdown = cleanContent(stringField(item, "markdown"));
    seen.add(url);
    results.push({
      title,
      url,
      description,
      ...(markdown ? { markdown } : {}),
    });
  }
  return results;
}

function formatResults(results: readonly FirecrawlWebResult[]): string {
  if (results.length === 0) return "not_found：Firecrawl 未返回搜索结果";

  const lines: string[] = [];
  results.forEach((result, index) => {
    lines.push(`${index + 1}. ${result.title} —— ${result.url}`);
    if (result.markdown) {
      lines.push(`   正文摘要：${result.markdown.slice(0, 400)}`);
    } else if (result.description) {
      lines.push(`   摘要级：${result.description.slice(0, 280)}`);
    } else {
      lines.push("   展示级：Firecrawl 未返回摘要");
    }
  });
  lines.push("来源：Firecrawl Search");
  return lines.join("\n");
}

function firecrawlApiKey(): string {
  const key = process.env.FIRECRAWL_API_KEY?.trim();
  if (!key) throw new Error("FIRECRAWL_API_KEY 未配置，请检查 ~/.dsh.env");
  return key;
}

export function resetFirecrawlSearchMetrics(): void {
  metrics = emptyMetrics();
}

export function getFirecrawlSearchMetrics(): FirecrawlSearchMetrics {
  return { ...metrics };
}

export const firecrawlSearchTool: Tool = {
  spec: {
    name: "firecrawl_search",
    description: "通过 Firecrawl Search API 搜索网页，可同时获取 Markdown 正文",
    required: ["query"],
    parameters: {
      query: { type: "string", description: `1–${QUERY_LIMIT} 字符的搜索词` },
      count: { type: "integer", description: "返回条数 1–100，默认 10" },
      need_content: { type: "boolean", description: "是否同时抓取网页 Markdown 正文" },
      ori_question: { type: "string", description: "兼容通用搜索工具接口的原始问题" },
    },
  },
  async run(args, signal) {
    const query = String(args.query ?? "").trim();
    if (!query || Array.from(query).length > QUERY_LIMIT) {
      throw new Error(`query 长度必须为 1–${QUERY_LIMIT} 字符`);
    }
    const rawCount = Number(args.count ?? args.limit ?? 10);
    const count = Number.isFinite(rawCount)
      ? Math.min(RESULT_LIMIT, Math.max(1, Math.trunc(rawCount)))
      : 10;
    const needContent = args.need_content === true;
    const payload = {
      query,
      limit: count,
      sources: ["web"],
      enrichment: false,
      ...(needContent
        ? {
            scrapeOptions: {
              formats: ["markdown"],
              onlyMainContent: true,
            },
          }
        : {}),
    };

    metrics.searchCount += 1;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetch(SEARCH_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${firecrawlApiKey()}`,
        },
        body: JSON.stringify(payload),
        signal: requestSignal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (timeout.aborted) throw new Error("Firecrawl 搜索请求超时");
      throw new Error(
        `Firecrawl 网络请求失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const body = await response.text();
    if (!response.ok) {
      throw new FirecrawlApiError(response.status, body.slice(0, 500));
    }

    let data: unknown;
    try {
      data = JSON.parse(body) as unknown;
    } catch {
      throw new Error("Firecrawl 返回非法 JSON");
    }
    const results = normalizeResults(data).slice(0, count);
    metrics.resultCount += results.length;
    if (results.length > 0) metrics.successCount += 1;
    for (const result of results) {
      if (result.markdown) metrics.bodyEvidenceCount += 1;
      else if (result.description) metrics.summaryEvidenceCount += 1;
      else metrics.displayEvidenceCount += 1;
    }
    return formatResults(results);
  },
};
