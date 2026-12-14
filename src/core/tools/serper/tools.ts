import type { Tool } from "../registry";

const SEARCH_URL = "https://google.serper.dev/search";
const QUERY_LIMIT = 512;
const RESULT_LIMIT = 100;
const REQUEST_TIMEOUT_MS = 10_000;

interface SerperOrganicResult {
  title: string;
  url: string;
  snippet: string;
  date?: string;
}

export interface SerperSearchMetrics {
  searchCount: number;
  successCount: number;
  resultCount: number;
  summaryEvidenceCount: number;
  displayEvidenceCount: number;
}

let metrics: SerperSearchMetrics = emptyMetrics();

export class SerperApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Serper 搜索失败（HTTP ${status}）`);
    this.name = "SerperApiError";
  }
}

function emptyMetrics(): SerperSearchMetrics {
  return {
    searchCount: 0,
    successCount: 0,
    resultCount: 0,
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

function normalizeResults(value: unknown): SerperOrganicResult[] {
  if (!isRecord(value)) throw new Error("Serper 响应格式无效");
  if (value.organic === undefined || value.organic === null) return [];
  if (!Array.isArray(value.organic)) throw new Error("Serper 响应 organic 字段无效");

  const results: SerperOrganicResult[] = [];
  const seen = new Set<string>();
  for (const item of value.organic) {
    if (!isRecord(item)) continue;
    const url = stringField(item, "link");
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    const title = cleanInline(stringField(item, "title")) || url;
    const snippet = cleanInline(stringField(item, "snippet"));
    const date = cleanInline(stringField(item, "date"));
    seen.add(url);
    results.push({
      title,
      url,
      snippet,
      ...(date ? { date } : {}),
    });
  }
  return results;
}

function formatResults(results: readonly SerperOrganicResult[]): string {
  if (results.length === 0) return "not_found：Serper 未返回搜索结果";
  const lines: string[] = [];
  results.forEach((result, index) => {
    lines.push(`${index + 1}. ${result.title} —— ${result.url}`);
    if (result.snippet) {
      const date = result.date ? `（${result.date}）` : "";
      lines.push(`   摘要级：${date}${result.snippet.slice(0, 280)}`);
    } else {
      lines.push("   展示级：Google 搜索未返回摘要");
    }
  });
  lines.push("来源：Serper / Google Search");
  return lines.join("\n");
}

function serperApiKey(): string {
  const key = process.env.SERPER_API_KEY?.trim();
  if (!key) throw new Error("SERPER_API_KEY 未配置，请检查 ~/.dsh.env");
  return key;
}

export function resetSerperSearchMetrics(): void {
  metrics = emptyMetrics();
}

export function getSerperSearchMetrics(): SerperSearchMetrics {
  return { ...metrics };
}

export const serperSearchTool: Tool = {
  spec: {
    name: "serper_search",
    description: "通过 Serper API 获取 Google 网页搜索结果",
    required: ["query"],
    parameters: {
      query: { type: "string", description: `1–${QUERY_LIMIT} 字符的搜索词` },
      count: { type: "integer", description: "返回条数 1–100，默认 10" },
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

    metrics.searchCount += 1;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetch(SEARCH_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-API-KEY": serperApiKey(),
        },
        body: JSON.stringify({ q: query, num: count }),
        signal: requestSignal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (timeout.aborted) throw new Error("Serper 搜索请求超时");
      throw new Error(
        `Serper 网络请求失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const body = await response.text();
    if (!response.ok) throw new SerperApiError(response.status, body.slice(0, 500));

    let data: unknown;
    try {
      data = JSON.parse(body) as unknown;
    } catch {
      throw new Error("Serper 返回非法 JSON");
    }
    const results = normalizeResults(data).slice(0, count);
    metrics.resultCount += results.length;
    if (results.length > 0) metrics.successCount += 1;
    for (const result of results) {
      if (result.snippet) metrics.summaryEvidenceCount += 1;
      else metrics.displayEvidenceCount += 1;
    }
    return formatResults(results);
  },
};
