import type { Tool } from "../registry";
import {
  deepseekFetchTool,
  deepseekSearchTool,
  postDeepSeekJson,
} from "./tools";

const CHAT_URL = "https://api.deepseek.com/chat/completions";
const MAX_IMAGE_RESULTS = 10;

interface ImageHit {
  title: string;
  imageUrl: string;
  pageUrl?: string;
  provider?: string;
}

interface SearchPage {
  title: string;
  url: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function httpUrl(value: unknown): string | undefined {
  return typeof value === "string" && /^https?:\/\//i.test(value)
    ? value
    : undefined;
}

function messageFrom(data: unknown): Record<string, unknown> {
  if (!isRecord(data) || !Array.isArray(data.choices)) {
    throw new Error("DeepSeek 图片搜索响应缺少 choices");
  }
  const first = data.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) {
    throw new Error("DeepSeek 图片搜索响应缺少 message");
  }
  return first.message;
}

/** 只从官方 server_tool_calls 中提取带 image_url 的图片结果。 */
export function extractImageHits(message: Record<string, unknown>): ImageHit[] {
  const hits: ImageHit[] = [];
  const seen = new Set<string>();

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isRecord(value)) return;

    const imageUrl = httpUrl(value.image_url);
    if (imageUrl && !seen.has(imageUrl)) {
      seen.add(imageUrl);
      const pageUrl = httpUrl(value.url);
      const title =
        typeof value.title === "string" && value.title.trim()
          ? value.title.trim()
          : new URL(imageUrl).hostname;
      hits.push({
        title,
        imageUrl,
        provider: "DeepSeek image_search",
        ...(pageUrl && pageUrl !== imageUrl ? { pageUrl } : {}),
      });
    }

    for (const child of Object.values(value)) visit(child);
  };

  visit(message.server_tool_calls);
  return hits.slice(0, MAX_IMAGE_RESULTS);
}

export function formatImageHits(hits: readonly ImageHit[]): string {
  const providers = [...new Set(hits.map((hit) => hit.provider ?? "图片搜索"))];
  return [
    `图片检索结果（${hits.length} 条）：`,
    ...hits.flatMap((hit, index) => [
      `${index + 1}. ${hit.title}`,
      `   图片链接：${hit.imageUrl}`,
      ...(hit.pageUrl ? [`   来源页面：${hit.pageUrl}`] : []),
    ]),
    "",
    `来源：${providers.join("、")}`,
  ].join("\n");
}

function decodeHtml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function cleanImageQuery(query: string): string {
  return query
    .replace(/(?:请|帮我|给我|搜索|查找|找一张|找几张|来一张|来几张)/g, " ")
    .replace(/(?:的?(?:图片|图像|照片)(?:链接|地址)?|(?:链接|地址|下载))\s*$/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function relevanceWords(query: string): string[] {
  const cleaned = cleanImageQuery(query)
    .replace(/(?:图片|图像|照片|链接|地址|下载)/g, " ")
    .replace(/[，。！？、,:：；;()（）"'“”]/g, " ")
    .trim()
    .toLowerCase();
  const words = new Set<string>();
  for (const part of cleaned.split(/\s+/)) {
    if (!part) continue;
    for (const latin of part.match(/[a-z0-9]{2,}/g) ?? []) words.add(latin);
    const chinese = [...part].filter((char) => /[\u3400-\u9fff]/.test(char));
    for (let size = 2; size <= Math.min(4, chinese.length); size += 1) {
      for (let start = 0; start + size <= chinese.length; start += 1) {
        words.add(chinese.slice(start, start + size).join(""));
      }
    }
  }
  return [...words];
}

/** 只解析 Bing 图片卡片的 murl 图片直链，普通网页 URL 一律忽略。 */
export function parseBingImageResults(html: string, query = ""): ImageHit[] {
  const queryWords = relevanceWords(query);
  const hits: ImageHit[] = [];
  const seen = new Set<string>();
  const pattern = /<a\b[^>]*\bclass="[^"]*\biusc\b[^"]*"[^>]*\bm="([^"]+)"/gi;
  for (const match of html.matchAll(pattern)) {
    if (!match[1]) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(decodeHtml(match[1])) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const imageUrl = httpUrl(parsed.murl);
    if (!imageUrl || seen.has(imageUrl)) continue;
    seen.add(imageUrl);
    const pageUrl = httpUrl(parsed.purl);
    let title =
      typeof parsed.t === "string" && parsed.t.trim() ? parsed.t.trim() : "图片";
    const description = typeof parsed.desc === "string" ? parsed.desc : "";
    try {
      if (title === "图片") title = new URL(pageUrl ?? imageUrl).hostname;
    } catch {
      // 保留默认标题。
    }
    const searchable = `${title} ${description} ${pageUrl ?? ""}`.toLowerCase();
    if (
      queryWords.length > 0 &&
      !queryWords.some((word) => searchable.includes(word))
    ) {
      continue;
    }
    hits.push({
      title,
      imageUrl,
      provider: "Bing 图片",
      ...(pageUrl ? { pageUrl } : {}),
    });
    if (hits.length >= MAX_IMAGE_RESULTS) break;
  }
  return hits;
}

async function fetchBingPage(
  searchQuery: string,
  relevanceQuery: string,
  signal?: AbortSignal,
): Promise<ImageHit[]> {
  const url =
    `https://cn.bing.com/images/search?q=${encodeURIComponent(searchQuery)}` +
    "&mkt=zh-CN&setlang=zh-Hans";
  const response = await fetch(url, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      "accept-language": "zh-CN,zh;q=0.9",
      "cache-control": "no-cache",
    },
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      : AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Bing 图片搜索失败（HTTP ${response.status}）`);
  return parseBingImageResults(await response.text(), relevanceQuery);
}

async function fetchBingImages(
  query: string,
  signal?: AbortSignal,
): Promise<ImageHit[]> {
  const keyword = cleanImageQuery(query) || query;
  const memeLike = /(奶娃|奶龙|表情|梗|搞笑|抽象|动画|动漫|角色)/.test(keyword);
  const suffixes = memeLike
    ? ["表情包", "图片", "高清"]
    : ["图片", "高清", "壁纸"];
  const hits: ImageHit[] = [];
  const seen = new Set<string>();
  for (const suffix of suffixes) {
    const pageHits = await fetchBingPage(`${keyword} ${suffix}`, keyword, signal);
    for (const hit of pageHits) {
      if (seen.has(hit.imageUrl)) continue;
      seen.add(hit.imageUrl);
      hits.push(hit);
      if (hits.length >= MAX_IMAGE_RESULTS) return hits;
    }
    if (hits.length >= 5) break;
  }
  return hits;
}

function searchPages(output: string): SearchPage[] {
  const pages: SearchPage[] = [];
  for (const line of output.split("\n")) {
    const match = /^\d+\.\s+(.+?)\s+——\s+(https?:\/\/\S+)$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    pages.push({ title: match[1].trim(), url: match[2] });
  }
  return pages;
}

function imageFromFilePage(page: SearchPage): ImageHit | undefined {
  let parsed: URL;
  try {
    parsed = new URL(page.url);
  } catch {
    return undefined;
  }
  const pathname = decodeURIComponent(parsed.pathname);
  const last = pathname.split("/").at(-1) ?? "";
  const fileName = last.replace(/^(?:File|文件):/i, "");
  const isImageUrl = /\.(?:jpe?g|png|gif|webp|avif)$/i.test(parsed.pathname);
  const isFilePage = /(?:\/|^)(?:File|文件):/i.test(pathname);
  if (!isFilePage) {
    return isImageUrl
      ? {
          title: page.title,
          imageUrl: page.url,
          pageUrl: page.url,
          provider: "DeepSeek Search/Fetch",
        }
      : undefined;
  }
  if (!fileName || !/\.(?:jpe?g|png|gif|webp|avif)$/i.test(fileName)) {
    return undefined;
  }
  const redirectPath = parsed.pathname.includes("/wiki/")
    ? "/wiki/Special:Redirect/file/"
    : "/Special:Redirect/file/";
  return {
    title: page.title,
    imageUrl: new URL(`${redirectPath}${encodeURIComponent(fileName)}`, parsed.origin).toString(),
    pageUrl: page.url,
    provider: "DeepSeek Search/Fetch",
  };
}

function imageUrlsFromMarkdown(
  markdown: string,
  pageUrl: string,
  title: string,
): ImageHit[] {
  const hits: ImageHit[] = [];
  const seen = new Set<string>();
  for (const match of markdown.matchAll(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const rawUrl = match[2];
    if (!rawUrl) continue;
    let imageUrl: string;
    try {
      imageUrl = new URL(rawUrl, pageUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(imageUrl) || seen.has(imageUrl)) continue;
    seen.add(imageUrl);
    hits.push({
      title: match[1]?.trim() || title,
      imageUrl,
      pageUrl,
      provider: "DeepSeek Search/Fetch",
    });
  }
  return hits;
}

async function deepseekPageImageFallback(
  query: string,
  signal?: AbortSignal,
): Promise<ImageHit[]> {
  const searchOutput = await deepseekSearchTool.run(
    {
      query: `${query} gif png jpg 图片`,
      ori_question: query,
      count: 20,
      need_content: true,
    },
    signal,
  );
  const pages = searchPages(searchOutput);
  const directImages = pages
    .map(imageFromFilePage)
    .filter((hit): hit is ImageHit => hit !== undefined);
  if (directImages.length > 0) {
    const seen = new Set<string>();
    return directImages
      .filter((hit) => {
        if (seen.has(hit.imageUrl)) return false;
        seen.add(hit.imageUrl);
        return true;
      })
      .slice(0, MAX_IMAGE_RESULTS);
  }
  const fetched = await Promise.all(
    pages.slice(0, 3).map(async (page) => {
      try {
        const output = await deepseekFetchTool.run({ url: page.url }, signal);
        const marker = "正文：";
        const index = output.indexOf(marker);
        const markdown = index >= 0 ? output.slice(index + marker.length) : output;
        return imageUrlsFromMarkdown(markdown, page.url, page.title);
      } catch {
        return [];
      }
    }),
  );
  const seen = new Set<string>();
  return fetched
    .flat()
    .filter((hit) => {
      if (seen.has(hit.imageUrl)) return false;
      seen.add(hit.imageUrl);
      return true;
    })
    .slice(0, MAX_IMAGE_RESULTS);
}

async function fallbackImageSearch(
  query: string,
  signal?: AbortSignal,
): Promise<ImageHit[]> {
  try {
    const bingHits = await fetchBingImages(query, signal);
    if (bingHits.length > 0) return bingHits;
  } catch {
    // Bing 不可用时继续走 DeepSeek 文件页兜底。
  }
  return deepseekPageImageFallback(query, signal);
}

export const deepseekImageSearchTool: Tool = {
  spec: {
    name: "image_search",
    description:
      "搜索图片并返回图片直链；DeepSeek 图片结果优先，Bing 图片直链与官方文件页兜底",
    required: ["query"],
    parameters: {
      query: { type: "string", description: "图片搜索关键词" },
    },
  },
  async run(args, signal) {
    const query = String(args.query ?? "").trim();
    if (!query) throw new Error("参数 query 必须是非空字符串");
    const data = await postDeepSeekJson(
      CHAT_URL,
      {
        model: "deepseek-flash",
        thinking: { type: "disabled" },
        tools: [{ type: "deepseek_web_search" }],
        messages: [
          {
            role: "user",
            content: `请使用图片搜索，查找与“${query}”相关的图片并给出图片链接。`,
          },
        ],
      },
      "chat",
      signal,
    );
    const message = messageFrom(data);
    let hits = extractImageHits(message);
    if (hits.length === 0) {
      hits = await fallbackImageSearch(query, signal);
    }
    if (hits.length === 0) throw new Error("DeepSeek 图片搜索未返回图片链接");
    return formatImageHits(hits);
  },
};
