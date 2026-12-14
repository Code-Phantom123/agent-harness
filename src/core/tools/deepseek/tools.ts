import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { Tool } from "../registry";

const SEARCH_URL = "https://api.deepseek.com/v1/tools/search";
const FETCH_URL = "https://api.deepseek.com/v1/tools/fetch";
const MAX_CONCURRENCY = 8;
const QUERY_LIMIT = 128;
const URL_LIMIT = 8192;

interface SearchResult {
  rerank_score: number;
  title: string;
  url: string;
  snippet: string;
  summary: string;
  content: string;
  site_name: string;
  site_icon: string;
  date: string | null;
  authority: number;
}

export interface DeepSeekSearchMetrics {
  searchCount: number;
  fetchCount: number;
  successCount: number;
  billedCount: number;
  rerankTotal: number;
  rerankCount: number;
  bodyEvidenceCount: number;
  summaryEvidenceCount: number;
}

let metrics: DeepSeekSearchMetrics = emptyMetrics();
let activeRequests = 0;
let concurrencyLimit = MAX_CONCURRENCY;
const waiters: Array<() => void> = [];

export class DeepSeekToolError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    readonly requestId: string | undefined,
  ) {
    super(deepSeekErrorMessage(status, body));
    this.name = "DeepSeekToolError";
  }
}

function emptyMetrics(): DeepSeekSearchMetrics {
  return {
    searchCount: 0,
    fetchCount: 0,
    successCount: 0,
    billedCount: 0,
    rerankTotal: 0,
    rerankCount: 0,
    bodyEvidenceCount: 0,
    summaryEvidenceCount: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizeSearchResults(value: unknown): SearchResult[] {
  if (!isRecord(value) || !Array.isArray(value.results)) {
    throw new Error("DeepSeek Search 响应缺少 results 数组");
  }
  return value.results.map((item, index) => {
    if (!isRecord(item)) {
      throw new Error(`DeepSeek Search 第 ${index + 1} 条结果格式无效`);
    }
    const url = stringField(item, "url");
    if (!/^https?:\/\//i.test(url)) {
      throw new Error(`DeepSeek Search 第 ${index + 1} 条结果 URL 无效`);
    }
    const rawDate = item.date;
    return {
      rerank_score: numberField(item, "rerank_score"),
      title: stringField(item, "title") || url,
      url,
      snippet: stringField(item, "snippet"),
      summary: stringField(item, "summary"),
      content: stringField(item, "content"),
      site_name: stringField(item, "site_name"),
      site_icon: stringField(item, "site_icon"),
      date: typeof rawDate === "string" ? rawDate : null,
      authority: numberField(item, "authority"),
    };
  });
}

export function resetDeepSeekSearchMetrics(): void {
  metrics = emptyMetrics();
}

export function getDeepSeekSearchMetrics(): DeepSeekSearchMetrics {
  return { ...metrics };
}

function apiKey(): string {
  const value = process.env.DEEPSEEK_API_KEY?.trim();
  if (!value) throw new Error("DeepSeek API Key 未配置，请检查 ~/.dsh.env");
  return value;
}

function deepSeekErrorMessage(
  status: number,
  body: string,
): string {
  if (status === 400) return "参数错误（本地请求 bug，已记录日志）";
  if (status === 401) return "API Key 无效，请检查 ~/.dsh.env";
  if (status === 402) return "余额不足，请充值后再演示";
  if (status === 403) return "该页面被 DeepSeek Fetch 安全策略拒绝";
  if (status === 404) return "该页无正文（可能为 PDF 或需登录）";
  if (status === 408) return "DeepSeek 请求读取超时";
  if (status === 413) return "页面正文过大";
  if (status === 429) return "DeepSeek 请求频率超限";
  if (status === 504) return "DeepSeek 下游超时";
  if (status >= 500) return "DeepSeek 服务暂不可用";
  return `DeepSeek 请求失败（HTTP ${status}）`;
}

async function logDeepSeek(detail: string): Promise<void> {
  try {
    const directory = path.resolve(process.cwd(), "logs");
    await mkdir(directory, { recursive: true });
    await appendFile(path.join(directory, "deepseek-search.log"), `${detail}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // 日志失败不影响搜索。
  }
}

async function acquire(): Promise<void> {
  if (activeRequests < concurrencyLimit) {
    activeRequests += 1;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
  activeRequests += 1;
}

function release(): void {
  activeRequests = Math.max(0, activeRequests - 1);
  waiters.shift()?.();
}

export async function postDeepSeekJson(
  url: string,
  payload: Record<string, unknown>,
  operation: "search" | "fetch" | "chat",
  signal?: AbortSignal,
): Promise<unknown> {
  await acquire();
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let response: Response;
      const timeoutMs =
        operation === "search" ? 8_000 : operation === "fetch" ? 10_000 : 40_000;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey()}`,
          },
          body: JSON.stringify(payload),
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        await logDeepSeek(
          `[${new Date().toISOString()}] network_error operation=${operation} ` +
            `url=${url} error=${message}`,
        );
        throw new Error(
          /timeout|timed out/i.test(message)
            ? "DeepSeek 请求超时，请稍后重试"
            : "DeepSeek 网络不可达，请检查网络",
        );
      }
      const text = await response.text();
      const requestId =
        response.headers.get("x-request-id") ??
        response.headers.get("request-id") ??
        undefined;
      if (response.ok) {
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new Error("DeepSeek 返回非法 JSON");
        }
      }
      const retryable =
        response.status === 408 ||
        response.status === 429 ||
        response.status === 504 ||
        response.status >= 500;
      if (retryable && attempt === 0) {
        if (response.status === 429) {
          concurrencyLimit = Math.max(1, Math.floor(concurrencyLimit / 2));
        }
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        continue;
      }
      await logDeepSeek(
        `[${new Date().toISOString()}] status=${response.status} ` +
          `request_id=${requestId ?? "unknown"} url=${url} body=${text.slice(0, 500)}`,
      );
      throw new DeepSeekToolError(response.status, text, requestId);
    }
    throw new Error("DeepSeek 请求失败");
  } finally {
    release();
  }
}

function classifyResult(result: SearchResult): "body" | "summary" | "display" | "drop" {
  if (result.content.trim()) return "body";
  if (result.summary.trim()) return "summary";
  return "display";
}

function formatSearchResults(results: readonly SearchResult[]): string {
  const usable = results
    .map((result) => ({ result, level: classifyResult(result) }))
    .filter((item) => item.level !== "drop");
  if (usable.length === 0) return "not_found：官方 Search 未返回相关结果";

  const lines: string[] = [];
  usable.forEach(({ result, level }, index) => {
    const quality =
      result.rerank_score >= 1.5 || result.authority >= 3
        ? "优质"
        : "相关性一般";
    lines.push(
      `${index + 1}. ${result.title} —— ${result.url}`,
      `   rerank_score=${result.rerank_score} authority=${result.authority} ` +
        `date=${result.date ?? "null"} 等级=${level} ${quality}`,
    );
    if (level === "body") lines.push(`   正文摘要：${result.content.slice(0, 400)}`);
    else if (level === "summary") {
      lines.push(`   摘要级：${result.summary.slice(0, 240)}`);
    } else {
      lines.push(`   展示级：${result.snippet.slice(0, 200)}`);
    }
  });
  lines.push("来源：DeepSeek Search");
  return lines.join("\n");
}

export const deepseekSearchTool: Tool = {
  spec: {
    name: "deepseek_search",
    description: "DeepSeek 官方联网搜索，支持官方 site:/lang:/after:/before: 语法",
    required: ["query"],
    parameters: {
      query: { type: "string", description: "1–128 字符的官方检索式" },
      count: { type: "integer", description: "返回条数 1–50，默认 10" },
      ori_question: { type: "string", description: "用户原始问题，最多 128 字符" },
      need_content: { type: "boolean", description: "是否返回网页正文" },
      localization: { type: "string", description: "用于本地化搜索结果的 IP 地址" },
    },
  },
  async run(args, signal) {
    const query = String(args.query ?? "").trim();
    if (!query || Array.from(query).length > QUERY_LIMIT) {
      throw new Error(`query 长度必须为 1–${QUERY_LIMIT} 字符`);
    }
    const oriQuestion =
      Array.from(String(args.ori_question ?? query).trim()).slice(0, 128).join("");
    const requestedCount = Number(args.count ?? 10);
    const count = Number.isFinite(requestedCount)
      ? Math.min(50, Math.max(1, Math.trunc(requestedCount)))
      : 10;
    const needContent = args.need_content === true;
    const startedAt = performance.now();
    metrics.searchCount += 1;
    const data = await postDeepSeekJson(
      SEARCH_URL,
      {
        query,
        count,
        ori_question: oriQuestion,
        need_content: needContent,
      },
      "search",
      signal,
    );
    const results = normalizeSearchResults(data);
    const durationMs = Math.round(performance.now() - startedAt);
    if (results.length > 0) {
      metrics.successCount += 1;
      metrics.billedCount += 1;
      for (const result of results) {
        const level = classifyResult(result);
        if (level === "drop") continue;
        metrics.rerankTotal += result.rerank_score;
        metrics.rerankCount += 1;
        if (level === "body") metrics.bodyEvidenceCount += 1;
        if (level === "summary") metrics.summaryEvidenceCount += 1;
      }
    }
    await logDeepSeek(
      `[${new Date().toISOString()}] type=search query=${query} duration_ms=${durationMs} ` +
        `results=${results.length}\n` +
        results
          .slice(0, 3)
          .map(
            (result) =>
              `  rerank=${result.rerank_score} authority=${result.authority} ` +
              `date=${result.date ?? "null"} url=${result.url}`,
          )
          .join("\n"),
    );
    return results.length === 0
      ? "not_found：官方 Search 未返回结果"
      : formatSearchResults(results);
  },
};

export const deepseekFetchTool: Tool = {
  spec: {
    name: "deepseek_fetch",
    description: "用 DeepSeek 官方 Fetch 获取指定 URL 的 Markdown 正文",
    required: ["url"],
    parameters: {
      url: { type: "string", description: "不超过 8192 字符的 HTTP/HTTPS URL" },
    },
  },
  async run(args, signal) {
    const url = String(args.url ?? "").trim();
    if (Array.from(url).length > URL_LIMIT) throw new Error("URL 超过 8192 字符");
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("URL 格式无效");
    }
    if (
      !parsed.hostname ||
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error("URL 必须是含 host 的 http/https 地址，且不能包含账号密码");
    }
    metrics.fetchCount += 1;
    const startedAt = performance.now();
    const data = await postDeepSeekJson(FETCH_URL, { url }, "fetch", signal);
    if (!isRecord(data)) throw new Error("DeepSeek Fetch 响应格式无效");
    const content = stringField(data, "content");
    if (!content.trim()) throw new Error("该页无正文（可能为 PDF 或需登录）");
    metrics.successCount += 1;
    metrics.billedCount += 1;
    await logDeepSeek(
      `[${new Date().toISOString()}] type=fetch url=${url} ` +
        `duration_ms=${Math.round(performance.now() - startedAt)} content_chars=${content.length}`,
    );
    return `标题：${stringField(data, "title") || parsed.hostname}\nURL：${url}\n正文：${content}`;
  },
};

function officialToolAlias(
  name: string,
  description: string,
  source: Tool,
  required = source.spec.required,
): Tool {
  return {
    spec: { name, description, required },
    run: (args, signal) => source.run(args, signal),
  };
}

export const officialWebSearchTool: Tool = {
  spec: {
    name: "web_search",
    description: "DeepSeek 官方联网搜索（兼容原 web_search 名称）",
    required: ["query"],
  },
  run(args, signal) {
    return deepseekSearchTool.run(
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

export const officialFetchTextTool = officialToolAlias(
  "fetch_text",
  "DeepSeek 官方 Fetch 正文（兼容原 fetch_text 名称）",
  deepseekFetchTool,
);
