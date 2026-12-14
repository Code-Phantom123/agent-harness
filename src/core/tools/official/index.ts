import type { Tool } from "../registry";
import { registerRetrievedOfficialText, isFromRetrievedOfficialText } from "./cache";
import { deepseekFetchTool } from "../deepseek/tools";
import { configuredWebSearchTool } from "../websearch/provider";

const OFFICIAL_SOURCES: Record<string, { label: string; url: string }> = {
  "yz.chsi.com.cn": {
    label: "研招网研考动态",
    url: "https://yz.chsi.com.cn/kyzx/kydt/",
  },
  "moe.gov.cn": {
    label: "教育部新闻发布",
    url: "https://www.moe.gov.cn/jyb_xwfb/",
  },
  "scs.gov.cn": {
    label: "国家公务员局",
    url: "https://www.scs.gov.cn/",
  },
  "stats.gov.cn": {
    label: "国家统计局",
    url: "https://www.stats.gov.cn/sj/zxfb/",
  },
};

export function isOfficialResearchTask(task: string): boolean {
  return /(考研|研招|国考|考公|公务员|统计数据|统计公报|GDP|人口数据)/i.test(task);
}

function cleanText(value: string): string {
  return value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function sourceConfig(source: string): { label: string; url: string } {
  const aliases: Record<string, string> = {
    研招网: "yz.chsi.com.cn",
    中国研究生招生信息网: "yz.chsi.com.cn",
    教育部: "moe.gov.cn",
    国家公务员局: "scs.gov.cn",
    国家统计局: "stats.gov.cn",
  };
  const aliasKey = Object.entries(aliases).find(([alias]) => source.includes(alias))?.[1];
  const key = aliasKey ?? Object.keys(OFFICIAL_SOURCES).find((host) => source.includes(host));
  const config = key ? OFFICIAL_SOURCES[key] : undefined;
  if (!config) {
    throw new Error(`不支持的官方源：${source}`);
  }
  return config;
}

function searchCandidates(
  output: string,
): Array<{ title: string; date: string; url: string; snippet: string }> {
  const lines = output.split("\n");
  const candidates: Array<{
    title: string;
    date: string;
    url: string;
    snippet: string;
  }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\d+\.\s+(.+?)\s+——\s+(https?:\/\/\S+)$/.exec(lines[index] ?? "");
    if (!match?.[1] || !match[2]) continue;
    let detailIndex = index + 1;
    const meta = (lines[detailIndex] ?? "").trim();
    if (meta.includes("rerank_score=")) detailIndex += 1;
    const detail = (lines[detailIndex] ?? "")
      .replace(/^(?:正文摘要|摘要级|展示级)：/, "")
      .trim();
    candidates.push({
      title: cleanText(match[1]),
      date: /date=(20\d{2}-\d{2}-\d{2})/.exec(meta)?.[1] ?? "",
      url: match[2],
      snippet: detail,
    });
  }
  return candidates;
}

export const listAnnouncementsTool: Tool = {
  spec: {
    name: "list_announcements",
    description:
      "从官方栏目索引抽取指定年份和关键词的公告候选链接；source 可用 yz.chsi.com.cn、moe.gov.cn、scs.gov.cn、stats.gov.cn",
    required: ["source", "year", "keyword"],
  },
  async run(args, signal) {
    const source = String(args.source);
    const year = String(args.year);
    const keyword = String(args.keyword);
    const config = sourceConfig(source);
    const hostname = new URL(config.url).hostname;
    const output = await configuredWebSearchTool.run(
      {
        query: `site:${hostname} ${year} ${keyword}`,
        ori_question: `${source} ${year} ${keyword}`,
        count: 8,
        need_content: false,
      },
      signal,
    );
    const terms = keyword
      .split(/[\s，。]/)
      .map((term) => term.trim())
      .filter((term) => Array.from(term).length >= 2);
    const candidates = searchCandidates(output)
      .filter(
        (candidate) =>
          `${candidate.title} ${candidate.snippet} ${candidate.date}`.includes(year) &&
          (terms.length === 0 ||
            terms.some(
              (term) =>
                candidate.title.includes(term) || candidate.snippet.includes(term),
            )),
      )
      .slice(0, 8);
    if (candidates.length === 0) {
      return `官方栏目：${config.label}\n未找到 ${year} 年包含“${keyword}”的候选公告`;
    }
    return [
      `官方栏目：${config.label}`,
      ...candidates.map(
        (candidate, index) =>
          `${index + 1}. ${candidate.date || "日期未知"}｜${candidate.title}｜${candidate.url}`,
      ),
    ].join("\n");
  },
};

export const fetchArticleTool: Tool = {
  spec: {
    name: "fetch_article",
    description: "抓取官方公告 URL 并返回纯文本正文",
    required: ["url"],
  },
  async run(args, signal) {
    const url = new URL(String(args.url));
    const allowed = Object.keys(OFFICIAL_SOURCES).some(
      (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
    );
    if (!allowed) throw new Error(`非官方域名，拒绝抓取：${url.hostname}`);
    const output = await deepseekFetchTool.run({ url: url.toString() }, signal);
    const title = /^标题：(.+)$/m.exec(output)?.[1]?.trim() || url.hostname;
    const marker = "正文：";
    const bodyIndex = output.indexOf(marker);
    const body = bodyIndex >= 0 ? output.slice(bodyIndex + marker.length).slice(0, 6000) : "";
    if (!body.trim()) throw new Error("官方公告无正文");
    registerRetrievedOfficialText(body);
    return `标题：${cleanText(title)}\nURL：${url.toString()}\n正文：${body}`;
  },
};

function contextAround(text: string, start: number, end: number): string {
  return text.slice(Math.max(0, start - 50), Math.min(text.length, end + 50)).trim();
}

export const extractNumbersTool: Tool = {
  spec: {
    name: "extract_numbers",
    description: "按正则从正文抽取报名人数、过审人数、报录比等数字及上下文",
    required: ["text", "patterns"],
  },
  async run(args) {
    const text = String(args.text);
    if (!isFromRetrievedOfficialText(text)) {
      return "拒绝抽取：text 必须逐字来自本轮 fetch_article 的正文输出";
    }
    const rawPatterns = Array.isArray(args.patterns)
      ? args.patterns.map(String)
      : [String(args.patterns ?? "")];
    const defaultPatterns = [
      "报名人数[^。；]{0,120}?\\d+(?:\\.\\d+)?\\s*万",
      "过审[^。；]{0,120}?\\d+(?:\\.\\d+)?\\s*人",
      "报录比[^。；]{0,60}?\\d+(?:\\.\\d+)?\\s*[:：]\\s*\\d+",
    ];
    const patterns =
      rawPatterns.filter(Boolean).length > 0
        ? rawPatterns.filter(Boolean)
        : defaultPatterns;
    const findings: Array<{ number: string; context: string }> = [];
    const collect = (pattern: string): void => {
      let regex: RegExp;
      try {
        regex = new RegExp(pattern, "gi");
      } catch {
        return;
      }
      for (const match of text.matchAll(regex)) {
        const number =
          /(\d+(?:\.\d+)?\s*万|\d+(?:\.\d+)?\s*人|\d+(?:\.\d+)?\s*[:：]\s*\d+)/.exec(
            match[0],
          )?.[1] ?? match[0];
        findings.push({
          number,
          context: contextAround(text, match.index ?? 0, (match.index ?? 0) + match[0].length),
        });
      }
    };
    for (const pattern of patterns) collect(pattern);
    if (findings.length === 0) {
      for (const pattern of defaultPatterns) collect(pattern);
    }
    if (findings.length === 0) return "未抽取到匹配数字";
    const unique = new Map<string, { number: string; context: string }>();
    for (const finding of findings) unique.set(`${finding.number}|${finding.context}`, finding);
    return [...unique.values()]
      .map((finding) => `数字：${finding.number}\n上下文：${finding.context}`)
      .join("\n\n");
  },
};
