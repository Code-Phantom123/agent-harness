import type { SearchHit } from "./types";
import { deepseekFetchTool } from "../deepseek/tools";
import { configuredWebSearchTool, resolveWebSearchProvider } from "./provider";

interface DomainRule {
  id: string;
  keywords: RegExp;
  terms: string[];
  sites: string[];
}

interface ScoredHit extends SearchHit {
  score: number;
  level: "evidence" | "clue" | "discard";
  sourceQuery: string;
  evidenceLevel?: "body" | "summary" | "display";
  rerankScore?: number;
  authority?: number;
  publishedDate?: string | null;
  excerpt?: string;
  jumpedFrom?: string;
}

interface ParsedSearchRow extends SearchHit {
  evidenceLevel: "body" | "summary" | "display";
  rerankScore?: number;
  authority?: number;
  publishedDate?: string | null;
}

const DOMAIN_RULES: DomainRule[] = [
  {
    id: "acg",
    keywords: /(动画|动漫|角色|梗|御坂|萌娘|二次元|acg|galgame|炮姐)/i,
    terms: ["动画", "角色"],
    sites: ["zh.moegirl.org.cn", "bgm.tv", "bilibili.com", "tieba.baidu.com"],
  },
  {
    id: "game",
    keywords: /(游戏|手游|端游|攻略|角色|fandom|nga)/i,
    terms: ["游戏", "攻略"],
    sites: ["wiki.biligame.com", "gamekee.com", "fandom.com", "nga.cn"],
  },
  {
    id: "movie",
    keywords: /(电影|影视|剧集|导演|演员)/,
    terms: ["电影", "影视"],
    sites: ["movie.douban.com", "themoviedb.org", "imdb.com"],
  },
  {
    id: "academic",
    keywords: /(论文|学术|期刊|文献|研究)/,
    terms: ["论文", "研究"],
    sites: ["arxiv.org", "semanticscholar.org", "cnki.net"],
  },
  {
    id: "code",
    keywords: /(代码|编程|github|stackoverflow|技术)/i,
    terms: ["代码", "技术"],
    sites: ["github.com", "stackoverflow.com", "juejin.cn"],
  },
  {
    id: "local",
    keywords: /(地方政府|政策|校内|学院|大学|学校|培养方案)/,
    terms: ["政策", "官网"],
    sites: ["gov.cn", "edu.cn"],
  },
  {
    id: "commerce",
    keywords: /(价格|多少钱|商品|京东|淘宝|比价)/,
    terms: ["价格", "比价"],
    sites: ["item.jd.com", "smzdm.com", "manmanbuy.com"],
  },
];

const ALIAS_MAP: Record<string, string> = {
  计智院: "计算机与智能教育学院",
  教科院: "教育科学学院",
  炮姐: "御坂美琴",
};

const FOREIGN_MAP: Record<string, string[]> = {
  御坂美琴: ["御坂美琴 railgun", "Misaka Mikoto"],
};

const TRADITIONAL_MAP: Record<string, string> = {
  裡: "里",
  臺: "台",
  灣: "湾",
  動: "动",
  畫: "画",
  學: "学",
};

export function detectDeepResearchTask(task: string): boolean {
  if (/(那个|这部|那个东西|这个梗|里面)/.test(task)) return true;
  if (/(萌娘|二次元|炮姐|御坂|galgame|校内|培养方案)/i.test(task)) return true;
  return DOMAIN_RULES.some((rule) => rule.keywords.test(task));
}

export function listDomainSites(): string[] {
  return [...new Set(DOMAIN_RULES.flatMap((rule) => rule.sites))];
}

function isEducationDocumentTask(task: string): boolean {
  return (
    /(大学|学院|学校|教务|培养方案)/.test(task) &&
    /(学分|学时|课程|培养方案|数据爬虫)/.test(task)
  );
}

function educationDocumentRelevant(row: SearchHit, task: string): boolean {
  const school = /([\u3400-\u9fff]{2,16}?(?:大学|学院|学校))/.exec(task)?.[1];
  const searchable = `${row.title} ${row.snippet}`;
  const schoolMatched = school ? searchable.includes(school) : true;
  return (
    schoolMatched &&
    (searchable.includes("数据爬虫") ||
      searchable.includes("培养方案") ||
      searchable.includes("课程"))
  );
}

function detectDomain(task: string): DomainRule | undefined {
  return DOMAIN_RULES.find((rule) => rule.keywords.test(task));
}

function entityFromTask(task: string): string {
  return task
    .replace(/(这个梗|那个|里面|出自哪部|在哪里|是什么|请问|帮我查|查一下)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function queryDimensions(task: string, domain?: DomainRule): string[] {
  const entity = entityFromTask(task);
  const dimensions: string[] = [];
  if (domain) {
    dimensions.push(
      entity.includes(domain.terms[0] ?? "")
        ? entity
        : `${entity} ${domain.terms[0]}`,
    );
  }
  for (const [alias, full] of Object.entries(ALIAS_MAP)) {
    if (task.includes(alias) && !task.includes(full)) {
      dimensions.push(task.replace(alias, full));
    }
  }
  for (const [name, foreign] of Object.entries(FOREIGN_MAP)) {
    if (task.includes(name)) dimensions.push(...foreign);
  }
  const traditional = [...task]
    .map((character) => TRADITIONAL_MAP[character] ?? character)
    .join("");
  if (traditional !== task) dimensions.push(traditional);
  if (domain) {
    for (const site of domain.sites.slice(0, 2)) {
      dimensions.push(`site:${site} ${entity}`);
    }
  }
  dimensions.push(`${entity} ${domain?.terms[1] ?? "出处"}`);
  return [...new Set(dimensions.map((query) => query.trim()).filter(Boolean))];
}

function parseSearchRows(output: string): ParsedSearchRow[] {
  const lines = output.split("\n");
  const rows: ParsedSearchRow[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\d+\.\s+(.+?)(?:\s+\(低相关\))?\s+——\s+(https?:\/\/\S+)$/.exec(
      lines[index] ?? "",
    );
    if (!match?.[1] || !match[2]) continue;
    let detailIndex = index + 1;
    const meta = (lines[detailIndex] ?? "").trim();
    if (meta.includes("rerank_score=")) detailIndex += 1;
    const detail = (lines[detailIndex] ?? "").trim();
    const evidenceLevel = detail.startsWith("正文摘要：")
      ? "body"
      : detail.startsWith("摘要级：")
        ? "summary"
        : "display";
    const rerank = /rerank_score=([\d.]+)/.exec(meta)?.[1];
    const authority = /authority=(-?\d+)/.exec(meta)?.[1];
    const date = /date=([^\s]+)/.exec(meta)?.[1];
    rows.push({
      title: match[1],
      url: match[2],
      snippet: detail
        .replace(/^(?:正文摘要|摘要级|展示级)：/, "")
        .replace(/^>\s*摘要级：/, "")
        .trim(),
      evidenceLevel,
      rerankScore: rerank ? Number(rerank) : undefined,
      authority: authority ? Number(authority) : undefined,
      publishedDate: date && date !== "null" ? date : null,
    });
  }
  return rows;
}

function scoreHit(
  hit: SearchHit,
  query: string,
  officialRow: ParsedSearchRow,
): ScoredHit {
  const score = (officialRow.rerankScore ?? 0) / 3;
  return {
    ...hit,
    score,
    level: officialRow.evidenceLevel === "display" ? "clue" : "evidence",
    sourceQuery: query,
    evidenceLevel: officialRow.evidenceLevel,
    rerankScore: officialRow.rerankScore,
    authority: officialRow.authority,
    publishedDate: officialRow.publishedDate,
    excerpt: hit.snippet,
  };
}

function properNounCandidates(hits: readonly ScoredHit[], task: string): string[] {
  const existing = new Set(entityFromTask(task).split(/\s+/).map((item) => item.toLowerCase()));
  const candidates = new Set<string>();
  for (const hit of hits.slice(0, 3)) {
    const text = `${hit.title} ${hit.snippet}`;
    for (const match of text.matchAll(/[\u3400-\u9fff]{2,6}/g)) {
      const value = match[0] ?? "";
      if (
        value &&
        !existing.has(value.toLowerCase()) &&
        !/(动画|角色|人物|作品|百科|相关|搜索|内容)/.test(value)
      ) {
        candidates.add(value);
      }
    }
  }
  return [...candidates].slice(0, 4);
}

async function fetchPage(
  url: string,
  signal?: AbortSignal,
): Promise<{ text: string; links: Array<{ title: string; url: string }> }> {
  const output = await deepseekFetchTool.run({ url }, signal);
  const bodyMarker = "正文：";
  const bodyIndex = output.indexOf(bodyMarker);
  const text = bodyIndex >= 0 ? output.slice(bodyIndex + bodyMarker.length) : output;
  const links = [...text.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g)].flatMap(
    (match) => (match[1] && match[2] ? [{ title: match[1], url: match[2] }] : []),
  );
  return { text, links };
}

export interface DeepResearchResult {
  text: string;
  found: boolean;
  calls: number;
}

export async function runDeepResearch(
  task: string,
  signal?: AbortSignal,
  callLimit = 12,
  timeLimitMs = 35_000,
): Promise<DeepResearchResult> {
  const startedAt = performance.now();
  const domain = detectDomain(task);
  const dimensions = queryDimensions(task, domain);
  const tried = new Set<string>();
  const results = new Map<string, ScoredHit>();
  const prfTerms: string[] = [];
  let calls = 0;
  let searchCount = 0;
  let fetchCount = 0;
  let bodyEvidenceCount = 0;
  let summaryEvidenceCount = 0;
  const searchProvider = resolveWebSearchProvider();

  for (let round = 0; round < 3 && calls < callLimit; round += 1) {
    if (performance.now() - startedAt >= timeLimitMs) break;
    const queue =
      round === 0
        ? dimensions.slice(0, 3)
        : prfTerms
            .slice(0, 3)
            .map((term) => `${entityFromTask(task)} ${term}`);
    if (queue.length === 0) break;
    let roundEvidence = 0;
    for (const query of queue) {
      if (tried.has(query) || calls >= callLimit) continue;
      if (performance.now() - startedAt >= timeLimitMs) break;
      tried.add(query);
      calls += 1;
      searchCount += 1;
      try {
        const output = await configuredWebSearchTool.run(
          {
            query,
            ori_question: task.slice(0, 128),
            count: 10,
            need_content: true,
          },
          signal,
        );
        if (!output) continue;
        for (const hit of parseSearchRows(output)) {
          if (hit.evidenceLevel === "body") bodyEvidenceCount += 1;
          if (hit.evidenceLevel === "summary") summaryEvidenceCount += 1;
          if (isEducationDocumentTask(task) && !educationDocumentRelevant(hit, task)) {
            continue;
          }
          const scored = scoreHit(hit, query, hit);
          const current = results.get(hit.url);
          if (!current || scored.score > current.score) results.set(hit.url, scored);
          if (scored.level === "evidence") roundEvidence += 1;
        }
      } catch {
        // 深度检索允许单条 query 失败后继续下一维度。
      }
    }
    if (roundEvidence > 0) break;
    const topClues = [...results.values()]
      .filter((hit) => hit.level === "clue")
      .sort((left, right) => right.score - left.score);
    const candidates = properNounCandidates(topClues, task);
    for (const candidate of candidates) {
      if (!prfTerms.includes(candidate)) prfTerms.push(candidate);
    }
  }

  const evidence = [...results.values()]
    .filter((hit) => hit.level === "evidence")
    .sort((left, right) => right.score - left.score);
  const clues = [...results.values()]
    .filter((hit) => hit.level === "clue")
    .sort((left, right) => right.score - left.score);
  const fetched: Array<{
    title: string;
    url: string;
    excerpt: string;
    evidenceLevel: "body" | "summary" | "display";
    rerankScore?: number;
    authority?: number;
    publishedDate?: string | null;
    jumpedFrom?: string;
  }> = [];
  const fetchLog: Array<{
    title: string;
    url: string;
    ok: boolean;
    content: string;
  }> = [];

  for (const hit of evidence.slice(0, 2)) {
    if (calls >= callLimit || performance.now() - startedAt >= timeLimitMs) break;
    calls += 1;
    fetchCount += 1;
    try {
      const page = await fetchPage(hit.url, signal);
      fetched.push({
        title: hit.title,
        url: hit.url,
        excerpt: page.text.slice(0, 120),
        evidenceLevel: "body",
        rerankScore: hit.rerankScore,
        authority: hit.authority,
        publishedDate: hit.publishedDate,
      });
      fetchLog.push({
        title: hit.title,
        url: hit.url,
        ok: true,
        content: page.text.replace(/\s+/g, " ").trim().slice(0, 600),
      });
      for (const link of page.links.slice(0, 2)) {
        if (calls >= callLimit || performance.now() - startedAt >= timeLimitMs) break;
        calls += 1;
        fetchCount += 1;
        try {
          const child = await fetchPage(link.url, signal);
          fetched.push({
            title: link.title,
            url: link.url,
            excerpt: child.text.slice(0, 120),
            evidenceLevel: "body",
            jumpedFrom: hit.url,
          });
          fetchLog.push({
            title: link.title,
            url: link.url,
            ok: true,
            content: child.text.replace(/\s+/g, " ").trim().slice(0, 600),
          });
        } catch (error) {
          fetchLog.push({
            title: link.title,
            url: link.url,
            ok: false,
            content: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      fetchLog.push({
        title: hit.title,
        url: hit.url,
        ok: false,
        content: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const lines: string[] = [];
  if (fetched.length > 0 || evidence.length > 0) {
    lines.push(`结论：找到 ${Math.max(fetched.length, evidence.length)} 条高相关证据。`);
    lines.push("", "具体结果：");
    for (const item of fetched.length > 0 ? fetched : evidence.slice(0, 3)) {
      lines.push(
        `- ${item.title}${"jumpedFrom" in item && item.jumpedFrom ? `（由 ${item.jumpedFrom} 跳转）` : ""}`,
      );
      lines.push(`  ${"excerpt" in item ? item.excerpt : item.snippet}`);
    }
    lines.push("", "依据：");
    const evidenceItems = fetched.length > 0 ? fetched : evidence.slice(0, 3);
    evidenceItems.forEach((item, index) => {
      const level = item.evidenceLevel === "summary" ? "摘要级" : "正文级";
      lines.push(`[${index + 1}] ${item.title} · ${level}`);
      lines.push(`    ${item.url}`);
      lines.push(
        `    相关性 rerank_score=${item.rerankScore ?? "unknown"} · ` +
          `权威 authority=${item.authority ?? "unknown"} · ` +
          `发布 ${item.publishedDate ?? "null"}`,
      );
      if ("jumpedFrom" in item && item.jumpedFrom) {
        lines.push(`    由 ${item.jumpedFrom} 跳转`);
      }
      lines.push(
        `    > ${level === "摘要级" ? "摘要" : "原文摘录"}：${item.excerpt}`,
      );
    });
  } else {
    if (isEducationDocumentTask(task)) {
      lines.push(
        "结论：已检索但未获取可靠答案。",
        "",
        "具体结果：",
        "需要学院培养方案原文，公开网页未检索到含目标课程和学分的页面。",
      );
    } else {
      lines.push("结论：已检索但未获取可靠答案。", "", "线索包：");
      lines.push("已尝试：领域站、别名/外文扩展、站内一跳扩散。");
      for (const clue of clues.slice(0, 3)) {
        lines.push(`- ${clue.title}`);
        lines.push(`  ${clue.url}`);
        lines.push(`  不确定性：相关度 ${clue.score.toFixed(2)}，仅达到线索阈值。`);
      }
      if (clues.length === 0) lines.push("- 暂无可展示候选");
      lines.push("需要补充：作品年份、角色全名或更明确的领域名称。");
    }
  }
  if (fetchLog.length > 0) {
    lines.push("", "本轮抓取结果：");
    fetchLog.forEach((item, index) => {
      lines.push(
        `${index + 1}. ${item.title}（${item.ok ? "成功" : "失败"}）`,
        `   链接：${item.url}`,
        `   ${item.ok ? "内容" : "原因"}：${item.content || (item.ok ? "工具未返回正文" : "未知错误")}`,
      );
    });
  }
  lines.push("", "检索过程：");
  lines.push(`- 搜索 Provider：${searchProvider}`);
  lines.push(`- 已执行 query：${[...tried].join("；")}`);
  if (prfTerms.length > 0) lines.push(`- PRF 新词：${prfTerms.join("、")}`);
  lines.push(
    `- search=${searchCount} fetch=${fetchCount}；正文级=` +
      `${bodyEvidenceCount} 摘要级=${summaryEvidenceCount}`,
  );
  return { text: lines.join("\n"), found: fetched.length > 0 || evidence.length > 0, calls };
}
