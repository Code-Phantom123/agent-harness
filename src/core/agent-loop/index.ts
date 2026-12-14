import type { LlmProvider, Message, ToolCall, ToolResult } from "../types";
import type { Scope } from "../scope";
import type { Session } from "../session";
import type { ToolRegistry } from "../tools/registry";
import { throwIfAborted } from "../abort";
import { isOfficialResearchTask } from "../tools/official";
import {
  detectDeepResearchTask,
  runDeepResearch,
} from "../tools/websearch/deep";

const BUDGET_EXHAUSTED_PROMPT =
  "工具调用预算已用尽，禁止再调用工具，请基于以上已获取的信息直接给出最终答案";
const FINALIZATION_PROMPT =
  "执行预算即将用尽。立即停止检索，禁止请求更多信息；" +
  "请基于已经获得的工具结果给出当前最完整、最直接的最终答案，并明确保留来源链接。" +
  "工具没有返回的事实不要补全。";
const FINALIZATION_RESERVE_MS = 25_000;
const FACT_RULES =
  "你的知识截止到训练时点，本轮所有事实必须来自工具返回内容；工具没返回的信息，就说不知道，不要补全。" +
  "先规划再检索，最多 5 条 query；每条 query 不超过 3 个语义单元，实体、属性和限定词必须保留。" +
  "query 迭代必须串行，上一批结果评分后再发下一条；同一条 query 对应的多个独立正文 URL 可以并行抓取。" +
  "搜索结果中的正文摘要是正文级证据，摘要级结果是弱证据，展示级结果只能用于挑选 URL。" +
  "答案中的每个事实句必须使用 [1][2] 形式引用正文级或摘要级证据。" +
  "数字、排名、时间必须有至少 2 个独立来源一致；不一致时并列展示并注明分歧。" +
  "检索失败时严禁用模型知识补全，只输出“未能检索到可靠信息”并列出尝试和建议。";
const OFFICIAL_RULES =
  "政策/统计数据必须先调用 list_announcements，候选存在时并行抓取 2-3 个 fetch_article 正文，再调用 extract_numbers；" +
  "没有抽取到同时包含目标年份和主题词的数字时不得声称已获得数据。官方源 0 命中后才使用 site 限定搜索。";
const DIRECT_RULES =
  "本轮属于寒暄、纯算术或纯代码请求。直接回答即可，但不得夹带任何未经验证的事实性断言。";

const COLLEGE_ABBREVIATIONS: Record<string, string> = {
  计智院: "计算机与智能教育学院",
  教科院: "教育科学学院",
  数统院: "数学与统计学院",
  文学院: "文学院",
};

const SCHOOL_DOMAINS: Record<string, string> = {
  岭南师范学院: "lingnan.edu.cn",
};

export interface AgentLoopDeps {
  provider: LlmProvider;
  tools: ToolRegistry;
  session: Session;
  scope: Scope;
  /** CLI 现场模式：事实类问题必须使用实时检索证据。 */
  requireEvidence?: boolean;
  /** --demo 模式追加现场声明。 */
  demo?: boolean;
  /** --fresh 模式关闭缓存。 */
  fresh?: boolean;
  /** 是否启用内置的图片/深度检索快捷路径；平台跑分模式应关闭。 */
  enableSpecialResearch?: boolean;
}

type TaskKind = "factual" | "direct" | "empty";

interface QueryPlan {
  entities: string[];
  intent: string;
  expectedForm: string;
  queries: string[];
  clarification?: string;
}

export interface ToolTrace {
  name: string;
  args: Record<string, unknown>;
  ok?: boolean;
  output: string;
  durationMs: number;
  fetchedAt?: string;
}

interface Evidence {
  title: string;
  url: string;
  fetchedAt: string;
  excerpt: string;
  rerankScore?: number;
  authority?: number;
  publishedDate?: string | null;
}

interface WeakEvidence {
  title: string;
  url: string;
  summary: string;
  searchedAt: string;
}

export class SearchNotExecutedError extends Error {
  readonly code = "SEARCH_NOT_EXECUTED";

  constructor(readonly request: string) {
    super("未执行检索（内部错误）");
    this.name = "SearchNotExecutedError";
  }
}

function classifyTask(task: string): TaskKind {
  const value = task.trim();
  if (!value) return "empty";
  if (/^(你好|您好|hi|hello|嗨|谢谢|thanks)[！!。.\s]*$/i.test(value)) return "direct";
  if (/^[\d\s+\-*/().%]+(?:\s*(?:等于|是)?\s*多少)?\s*[？?]?$/.test(value)) {
    return "direct";
  }
  if (
    /(python|javascript|typescript|代码|函数|算法|快排|排序)/i.test(value) &&
    /(写|实现|生成|示例|code)/i.test(value)
  ) {
    return "direct";
  }
  return "factual";
}

function extractNamedEntity(task: string): string | undefined {
  const patterns = [
    /([\u3400-\u9fffA-Za-z0-9]{2,20}?)这个梗/,
    /《([^》]{2,30})》/,
    /([\u3400-\u9fffA-Za-z0-9]{2,20}?)(?:这部|那部)(?:动画|作品|动漫|剧)/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(task);
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

function buildEntityStack(messages: readonly Message[]): string[] {
  const entities = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    const entity = extractNamedEntity(message.content);
    if (entity) entities.add(entity);
  }
  return [...entities];
}

function resolveContextTask(
  task: string,
  entityStack: readonly string[],
): { task: string; entity?: string; clarification?: string } {
  const hasPronoun = /(里面|那个|这部|那部|他|它)/.test(task);
  if (!hasPronoun) return { task };
  const entity = entityStack.at(-1);
  if (!entity) {
    return {
      task,
      clarification: "请确认“里面/那个”指哪部作品或事件；补充名称后我可以继续检索。",
    };
  }
  const focus = task
    .replace(/我记得|里面|那个|这部|那部|他|它|有|的|吗|呢|[？?]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return {
    task: `${entity} ${focus}`.trim(),
    entity,
  };
}

function cleanQueryTails(value: string): string {
  return value
    .replace(/(对应的|相关的|图片链接|链接|请问|帮我查|查一下)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function shortSearchQuery(value: string): string {
  const cleaned = cleanQueryTails(value);
  const domains = [
    ...cleaned.matchAll(/(?:^|\s)site:([^\s，。；]+)/gi),
  ].map((match) => match[1]).filter((domain): domain is string => Boolean(domain));
  const withoutSites = cleaned
    .replace(/(?:^|\s)site:[^\s，。；]+/gi, " ")
    .replace(/(^|\s)site(?=\s|$)/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const sitePrefix = domains.length > 0 ? `site:${domains[0]} ` : "";
  return `${sitePrefix}${withoutSites}`.trim();
}

function chineseCount(value: string): number | undefined {
  if (/^\d+$/.test(value)) return Number(value);
  const digits: Record<string, number> = {
    一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5,
    六: 6, 七: 7, 八: 8, 九: 9,
  };
  if (!value.includes("十")) return digits[value];
  const [tensText, onesText] = value.split("十");
  const tens = tensText ? digits[tensText] : 1;
  const ones = onesText ? digits[onesText] : 0;
  return tens === undefined || ones === undefined ? undefined : tens * 10 + ones;
}

function requestedYearWindow(task: string): { start: number; end: number } | undefined {
  const explicit = /(20\d{2})\s*(?:到|至|[-—])\s*(20\d{2})/.exec(task);
  if (explicit?.[1] && explicit[2]) {
    return { start: Number(explicit[1]), end: Number(explicit[2]) };
  }
  const recent = /(?:近|最近)([一二两三四五六七八九十\d]+)年/.exec(task);
  const count = recent?.[1] ? chineseCount(recent[1]) : undefined;
  if (!count || count < 1 || count > 20) return undefined;
  const now = new Date();
  const examYearTask = /(国考|考公|公务员)/.test(task);
  const end =
    examYearTask && now.getMonth() >= 9
      ? now.getFullYear() + 1
      : now.getFullYear();
  return { start: end - count + 1, end };
}

function deterministicQueryPlan(task: string): QueryPlan {
  const cleaned = cleanQueryTails(task);
  const knownSchool = Object.keys(SCHOOL_DOMAINS).find((school) => task.includes(school));
  const schoolMatch = /([\u3400-\u9fff]{2,10}?(?:大学|学院|学校))/.exec(task);
  const school = knownSchool ?? schoolMatch?.[1];
  const abbreviation = Object.keys(COLLEGE_ABBREVIATIONS).find((item) =>
    task.includes(item),
  );
  const attribute = /(学分|学时|价格|人数|时间|地点|比例)/.exec(task)?.[1];
  if (school && attribute) {
    const college = abbreviation ? COLLEGE_ABBREVIATIONS[abbreviation] : undefined;
    const topic = cleaned
      .replace(school, " ")
      .replace(abbreviation ?? "", " ")
      .replace(attribute, " ")
      .replace(/(请问|帮我查|查一下|多少|是什么|课程|培养方案)/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const domain = SCHOOL_DOMAINS[school];
    const queries = [
      ...(abbreviation && !college ? [`${school} ${abbreviation} 学院`] : []),
      shortSearchQuery(`${school} ${topic} ${attribute}`),
      domain
        ? `site:${domain} ${topic} ${attribute}`
        : shortSearchQuery(`${school} ${college ?? ""} ${topic} ${attribute}`),
    ];
    return {
      entities: [school, ...(college ? [college] : [])],
      intent: "教育培养方案",
      expectedForm: `${attribute}与出处`,
      queries: [...new Set(queries.filter(Boolean))].slice(0, 4),
    };
  }
  const entities = /御三家/.test(task)
    ? ["OpenAI", "Anthropic", "Google"]
    : [];
  const ambiguity =
    entities.length > 0 && /(AI|模型|大模型|美国|LLM)/i.test(task)
      ? "我按 OpenAI / Anthropic / Google 三家理解，如需其他组合请说明。"
      : undefined;
  const intent = /(最热|排名|榜|第一|多少|几)/.test(task)
    ? "排名与数据"
    : /(是什么|定义|介绍|谁)/.test(task)
      ? "事实定义"
      : "资料检索";
  const expectedForm = /(图片|链接)/.test(task) ? "带来源链接" : "事实与出处";
  const yearRange = requestedYearWindow(task);
  if (yearRange) {
    const { start, end } = yearRange;
    const entity = /考研/.test(task)
      ? "考研"
      : /(国考|考公)/.test(task)
        ? "国考"
        : entities[0] ?? cleaned.slice(0, 6);
    const qualifier = /(过审人数)/.test(task)
      ? "过审人数"
      : /(报名人数|考公人数|报考人数|人数)/.test(task)
        ? "报名人数"
        : /(分数线)/.test(task)
          ? "分数线"
          : "统计数据";
    const yearQueries: string[] = [];
    for (let year = end; year >= start; year -= 1) {
      yearQueries.push(
        `${year}年度${entity}${qualifier} after:${year - 1}-01-01 before:${year}-01-01`,
      );
    }
    return {
      entities: [entity],
      intent,
      expectedForm,
      queries: yearQueries,
      clarification: ambiguity,
    };
  }
  const candidates = [
    cleaned,
    entities.length > 0 ? `${entities.join(" ")} ${intent}` : `${cleaned} ${intent}`,
    /(萌娘|拟人|moe)/i.test(task)
      ? `site:zh.moegirl.org.cn ${cleaned}`
      : `${cleaned} ${expectedForm}`,
  ];
  return {
    entities,
    intent,
    expectedForm,
    queries: [...new Set(candidates.filter(Boolean).map(shortSearchQuery))].slice(0, 3),
    clarification: ambiguity,
  };
}

function parseQueryPlan(content: string, fallback: QueryPlan): QueryPlan {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end <= start) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.slice(start, end + 1));
  } catch {
    return fallback;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return fallback;
  }
  const record = parsed as Record<string, unknown>;
  const entities = Array.isArray(record.entities)
    ? record.entities.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : fallback.entities;
  const queries = Array.isArray(record.queries)
    ? record.queries
        .filter((item): item is string => typeof item === "string" && item.trim() !== "")
        .map(cleanQueryTails)
        .filter(Boolean)
    : [];
  const normalizedQueries = [...new Set(queries.map(shortSearchQuery))];
  const mergedQueries =
    normalizedQueries.length >= 2
      ? normalizedQueries.slice(0, 5)
      : [...new Set([...normalizedQueries, ...fallback.queries])].slice(0, 5);
  return {
    entities: entities.length > 0 ? entities : fallback.entities,
    intent: typeof record.intent === "string" ? record.intent : fallback.intent,
    expectedForm:
      typeof record.expectedForm === "string"
        ? record.expectedForm
        : fallback.expectedForm,
    queries: mergedQueries.length >= 2 ? mergedQueries : fallback.queries,
    clarification:
      typeof record.clarification === "string" && record.clarification.trim()
        ? record.clarification
        : fallback.clarification,
  };
}

async function createQueryPlan(
  provider: LlmProvider,
  task: string,
  signal?: AbortSignal,
): Promise<QueryPlan> {
  const fallback = deterministicQueryPlan(task);
  try {
    const response = await provider.complete(
      [
        {
          role: "system",
          content:
            "将用户问题拆成实体、意图、期望形式，并生成 1-5 条检索式；" +
            "每条最多包含实体、属性和限定 3 个语义单元，属性词不得删除。只返回 JSON：" +
            '{"entities":[],"intent":"","expectedForm":"","queries":[],"clarification":""}。' +
            "实体规范化，保留原词一条；萌娘/拟人内容加 site:zh.moegirl.org.cn；" +
            "site:/-site:/-词/\"精确短语\"/lang:/after:/before: 按官方语法直接输出。",
        },
        { role: "user", content: task },
      ],
      [],
      signal,
    );
    const parsed = parseQueryPlan(response.content, fallback);
    if (fallback.entities.length > 0 && fallback.clarification) {
      return {
        ...parsed,
        entities: fallback.entities,
        queries: fallback.queries,
        clarification: fallback.clarification,
      };
    }
    if (requestedYearWindow(task)) {
      return fallback;
    }
    if (/(大学|学院|学校)/.test(task) && /(学分|学时|价格|人数|时间|地点|比例)/.test(task)) {
      return fallback;
    }
    if (/(萌娘|拟人|moe)/i.test(task)) {
      const moeQuery = `site:zh.moegirl.org.cn ${cleanQueryTails(task)}`;
      return {
        ...parsed,
        queries: [...new Set([...parsed.queries.slice(0, 2), moeQuery])],
      };
    }
    return parsed;
  } catch (error) {
    if (signal?.aborted) throw error;
    return fallback;
  }
}

function applyPlannedSearches(
  toolCalls: readonly ToolCall[],
  plan: QueryPlan,
  executedQueries: ReadonlySet<string>,
): ToolCall[] {
  const isSearchCall = (call: ToolCall): boolean =>
    call.name === "web_search" || call.name === "deepseek_search";
  const existingSearches = toolCalls.filter(isSearchCall);
  const otherCalls = toolCalls.filter((call) => !isSearchCall(call));
  const nextQuery = plan.queries
    .slice(0, 5)
    .find((query) => !executedQueries.has(query));
  if (!nextQuery) return [...existingSearches.slice(0, 1), ...otherCalls];
  const searchCalls = [nextQuery].map((query, index) => {
    const existing = existingSearches[index];
    const limit = existing?.args.limit;
    return {
      id: existing?.id ?? `planned_search_${Date.now()}_${index}`,
      name: "web_search",
      args: {
        query,
        ...(typeof limit === "number" ? { limit } : {}),
      },
    };
  });
  return [...searchCalls, ...otherCalls];
}

function displayTime(date = new Date()): string {
  return date.toLocaleTimeString("zh-CN", { hour12: false });
}

function parseSearchTitles(traces: readonly ToolTrace[]): Map<string, string> {
  const titles = new Map<string, string>();
  for (const trace of traces) {
    if (
      (trace.name !== "web_search" && trace.name !== "deepseek_search") ||
      !trace.ok
    ) continue;
    for (const line of trace.output.split("\n")) {
      const match = /^\d+\.\s+(.+?)(?:\s+\(低相关\))?\s+——\s+(https?:\/\/\S+)$/.exec(line);
      if (match?.[1] && match[2]) titles.set(match[2], match[1]);
    }
  }
  return titles;
}

function parseOfficialSearchMetadata(
  traces: readonly ToolTrace[],
): Map<
  string,
  { rerankScore?: number; authority?: number; publishedDate?: string | null }
> {
  const metadata = new Map<
    string,
    { rerankScore?: number; authority?: number; publishedDate?: string | null }
  >();
  for (const trace of traces) {
    if (trace.name !== "web_search" && trace.name !== "deepseek_search") continue;
    const lines = trace.output.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const resultLine = /^\d+\.\s+.+?\s+——\s+(https?:\/\/\S+)$/.exec(lines[index] ?? "");
      const metaLine = lines[index + 1] ?? "";
      if (!resultLine?.[1] || !metaLine.includes("rerank_score=")) continue;
      const rerank = /rerank_score=([\d.]+)/.exec(metaLine)?.[1];
      const authority = /authority=(-?\d+)/.exec(metaLine)?.[1];
      const date = /date=([^\s]+)/.exec(metaLine)?.[1];
      metadata.set(resultLine[1], {
        rerankScore: rerank ? Number(rerank) : undefined,
        authority: authority ? Number(authority) : undefined,
        publishedDate: date && date !== "null" ? date : null,
      });
    }
  }
  return metadata;
}

function collectWeakEvidence(traces: readonly ToolTrace[]): WeakEvidence[] {
  const evidence = new Map<string, WeakEvidence>();
  const entityTokens = new Set<string>();
  for (const trace of traces) {
    if (trace.name !== "web_search" && trace.name !== "deepseek_search") continue;
    const query = typeof trace.args.query === "string" ? trace.args.query : "";
    for (const hint of [
      "考研",
      "研招",
      "国考",
      "公务员",
      "报名人数",
      "分数线",
      "统计公报",
      "GDP",
      "诺贝尔",
      "UP主",
    ]) {
      if (query.toLowerCase().includes(hint.toLowerCase())) {
        entityTokens.add(hint.toLowerCase());
      }
    }
    for (const token of query.split(/[\s，。、“”"'：:()（）/]+/)) {
      const normalized = token
        .replace(/20\d{2}年?/g, "")
        .replace(/(统计|对比|情况|数据|相关|最新|多少|排名)/g, "")
        .trim()
        .toLowerCase();
      if (Array.from(normalized).length >= 2) entityTokens.add(normalized);
      for (const latin of token.match(/[A-Za-z0-9]{2,}/g) ?? []) {
        entityTokens.add(latin.toLowerCase());
      }
    }
  }
  for (const trace of traces) {
    if (
      (trace.name !== "web_search" && trace.name !== "deepseek_search") ||
      !trace.ok
    ) continue;
    const lines = trace.output.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const match = /^(\d+)\.\s+(.+?)(?:\s+\(低相关\))?\s+——\s+(https?:\/\/\S+)$/.exec(
        lines[index] ?? "",
      );
      if (!match?.[2] || !match[3]) continue;
      let detailIndex = index + 1;
      const hasOfficialMeta = (lines[detailIndex] ?? "").includes("rerank_score=");
      if (hasOfficialMeta) detailIndex += 1;
      const detail = (lines[detailIndex] ?? "").trim();
      if (detail.startsWith("展示级：") || detail.startsWith("正文摘要：")) continue;
      if (hasOfficialMeta && !detail.startsWith("摘要级：")) continue;
      const summary = detail.replace(/^(?:摘要级：|>\s*摘要级：)/, "").trim();
      const searchable = `${match[2]} ${summary}`.toLowerCase();
      if (
        entityTokens.size > 0 &&
        ![...entityTokens].some((token) => searchable.includes(token))
      ) {
        continue;
      }
      evidence.set(match[3], {
        title: match[2],
        url: match[3],
        summary,
        searchedAt: trace.fetchedAt ?? displayTime(),
      });
    }
  }
  return [...evidence.values()];
}

function collectOfficialBodyEvidence(
  traces: readonly ToolTrace[],
): Evidence[] {
  const evidence: Evidence[] = [];
  const seen = new Set<string>();
  for (const trace of traces) {
    if (
      (trace.name !== "web_search" && trace.name !== "deepseek_search") ||
      !trace.ok
    ) continue;
    const lines = trace.output.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const match = /^\d+\.\s+(.+?)\s+——\s+(https?:\/\/\S+)$/.exec(
        lines[index] ?? "",
      );
      const meta = (lines[index + 1] ?? "").trim();
      const detail = (lines[index + 2] ?? "").trim();
      if (
        !match?.[1] ||
        !match[2] ||
        !meta.includes("rerank_score=") ||
        !detail.startsWith("正文摘要：") ||
        seen.has(match[2])
      ) {
        continue;
      }
      seen.add(match[2]);
      const rerank = /rerank_score=([\d.]+)/.exec(meta)?.[1];
      const authority = /authority=(-?\d+)/.exec(meta)?.[1];
      const date = /date=([^\s]+)/.exec(meta)?.[1];
      evidence.push({
        title: match[1],
        url: match[2],
        fetchedAt: trace.fetchedAt ?? displayTime(),
        excerpt: detail.replace(/^正文摘要：/, "").slice(0, 80),
        rerankScore: rerank ? Number(rerank) : undefined,
        authority: authority ? Number(authority) : undefined,
        publishedDate: date && date !== "null" ? date : null,
      });
    }
  }
  return evidence;
}

function extractFetchedBody(output: string): string {
  const articleMarker = "正文：";
  const articleIndex = output.indexOf(articleMarker);
  if (articleIndex >= 0) return output.slice(articleIndex + articleMarker.length);
  const marker = " body=";
  const index = output.indexOf(marker);
  return index >= 0 ? output.slice(index + marker.length) : output;
}

function isFetchTrace(trace: ToolTrace): boolean {
  return (
    trace.name === "fetch_text" ||
    trace.name === "deepseek_fetch" ||
    trace.name === "fetch_article"
  );
}

function traceTitle(trace: ToolTrace, url: string): string {
  const fromOutput = /^标题：(.+)$/m.exec(trace.output)?.[1]?.trim();
  if (fromOutput) return fromOutput;
  try {
    return new URL(url).hostname;
  } catch {
    return "抓取页面";
  }
}

/** 每个抓取调用都必须形成一条用户可见结果，包含对应 URL 和内容摘要。 */
function formatFetchResults(traces: readonly ToolTrace[]): string {
  const fetches = traces.filter(isFetchTrace);
  if (fetches.length === 0) return "";
  const lines = ["本轮抓取结果："];
  fetches.forEach((trace, index) => {
    const url = typeof trace.args.url === "string" ? trace.args.url : "";
    const title = traceTitle(trace, url);
    lines.push(
      `${index + 1}. ${title}（${trace.ok ? `成功，${trace.durationMs} ms` : "失败"}）`,
      `   链接：${url || "未提供"}`,
    );
    if (trace.ok) {
      const content = extractFetchedBody(trace.output)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 600);
      lines.push(`   内容：${content || "工具未返回正文"}`);
    } else {
      const reason = trace.output.replace(/\s+/g, " ").trim().slice(0, 240);
      lines.push(`   原因：${reason || "未知错误"}`);
    }
  });
  return lines.join("\n");
}

function traceResultLinks(task: string, traces: readonly ToolTrace[]): string {
  if (!/(链接|网址|url|link|地址)/i.test(task)) return "";
  const seen = new Set<string>();
  const lines = ["结果链接："];
  const fetchTraces = traces.filter(isFetchTrace);
  for (const trace of fetchTraces) {
    const url = typeof trace.args.url === "string" ? trace.args.url : "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    lines.push(`- ${traceTitle(trace, url)}`, `  ${url}`);
  }
  if (fetchTraces.length === 0) {
    for (const [url, title] of parseSearchTitles(traces)) {
      if (seen.has(url)) continue;
      seen.add(url);
      lines.push(`- ${title}`, `  ${url}`);
    }
  }
  return lines.length > 2 ? lines.join("\n") : "";
}

function collectEvidence(
  traces: readonly ToolTrace[],
  task?: string,
): Evidence[] {
  const titles = parseSearchTitles(traces);
  const officialMetadata = parseOfficialSearchMetadata(traces);
  const seen = new Set<string>();
  const evidence: Evidence[] = [];
  const relevanceTokens = task
    ? task
        .split(/[\s，。、“”"'：:()（）/]+/)
        .map((token) =>
          token
            .replace(/20\d{2}年?/g, "")
            .replace(/(统计|对比|情况|数据|相关|最新|多少|排名|请问|帮我查)/g, "")
            .trim()
            .toLowerCase(),
        )
        .filter((token) => Array.from(token).length >= 2)
    : [];
  for (const trace of traces) {
    if (
      trace.name !== "fetch_text" &&
      trace.name !== "fetch_article" &&
      trace.name !== "deepseek_fetch"
    ) continue;
    if (!trace.ok) continue;
    const url = typeof trace.args.url === "string" ? trace.args.url : "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const body = extractFetchedBody(trace.output).trim();
    if (!body) continue;
    const metadata = officialMetadata.get(url);
    if (task && isOfficialResearchTask(task) && metadata?.publishedDate) {
      const targetYears = [...task.matchAll(/20\d{2}/g)].map((match) => match[0] ?? "");
      const publishedYear = /^(20\d{2})/.exec(metadata.publishedDate)?.[1];
      if (
        targetYears.length > 0 &&
        publishedYear &&
        !targetYears.includes(publishedYear)
      ) {
        continue;
      }
    }
    const fetchedTitle = /^标题：(.+)$/m.exec(trace.output)?.[1] ?? "";
    if (
      !task ||
      !isOfficialResearchTask(task)
    ) {
      if (
        relevanceTokens.length > 0 &&
        !relevanceTokens.some((token) =>
          `${fetchedTitle} ${body}`.toLowerCase().includes(token),
        )
      ) {
        continue;
      }
    }
    if (task && isOfficialResearchTask(task)) {
      const years = [...task.matchAll(/20\d{2}/g)].map((match) => match[0] ?? "");
      const topics = ["考研", "报名", "国考", "公务员", "过审", "统计", "数据"];
      const combined = `${fetchedTitle} ${body}`;
      if (
        (years.length > 0 && !years.some((year) => combined.includes(year))) ||
        !topics.some((topic) => combined.includes(topic))
      ) {
        continue;
      }
    }
    let title = titles.get(url);
    if (!title) title = /^标题：(.+)$/m.exec(trace.output)?.[1]?.trim();
    if (!title) {
      try {
        title = new URL(url).hostname;
      } catch {
        title = "抓取页面";
      }
    }
    evidence.push({
      title,
      url,
      fetchedAt: trace.fetchedAt ?? displayTime(),
      excerpt: body.slice(0, 80),
      ...(metadata ?? {}),
    });
  }
  return evidence;
}

interface YearFact {
  year: number;
  count: string;
  title: string;
  url: string;
}

function collectYearFacts(
  traces: readonly ToolTrace[],
  task: string,
): YearFact[] {
  const window = requestedYearWindow(task);
  if (!window) return [];
  const targetYears = new Set<number>();
  for (let year = window.end; year >= window.start; year -= 1) {
    targetYears.add(year);
  }
  const facts = new Map<number, YearFact>();
  for (const trace of traces) {
    if (
      (trace.name !== "web_search" && trace.name !== "deepseek_search") ||
      !trace.ok
    ) {
      continue;
    }
    const queryYear = Number(/(20\d{2})/.exec(String(trace.args.query ?? ""))?.[1] ?? 0);
    if (!targetYears.has(queryYear) || facts.has(queryYear)) continue;
    const lines = trace.output.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const result = /^\d+\.\s+(.+?)\s+——\s+(https?:\/\/\S+)$/.exec(
        lines[index] ?? "",
      );
      if (!result?.[1] || !result[2]) continue;
      const block: string[] = [];
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        if (/^\d+\.\s+.+?\s+——\s+https?:\/\//.test(lines[cursor] ?? "")) break;
        block.push(lines[cursor] ?? "");
      }
      const text = block.join(" ").replace(/\s+/g, " ");
      const sentences = text.split(/[。；]/);
      const matchingSentence = sentences.find(
        (sentence) =>
          sentence.includes(String(queryYear)) &&
          /\d+(?:\.\d+)?\s*万/.test(sentence),
      );
      const count = /(\d+(?:\.\d+)?\s*万)/.exec(
        matchingSentence ?? (text.includes(String(queryYear)) ? text : ""),
      )?.[1];
      if (!count) continue;
      facts.set(queryYear, {
        year: queryYear,
        count: count.replace(/\s+/g, ""),
        title: result[1],
        url: result[2],
      });
      break;
    }
  }
  return [...facts.values()].sort((left, right) => right.year - left.year);
}

function answerHasYearList(
  answer: string,
  window: { start: number; end: number },
): boolean {
  const covered = new Set<number>();
  for (const match of answer.matchAll(/(20\d{2})[^\n]{0,160}?\d+(?:\.\d+)?\s*万/g)) {
    const year = Number(match[1]);
    if (year >= window.start && year <= window.end) covered.add(year);
  }
  return covered.size >= window.end - window.start + 1;
}

export function formatYearList(
  traces: readonly ToolTrace[],
  task: string,
): string {
  const window = requestedYearWindow(task);
  if (!window) return "";
  const facts = new Map(collectYearFacts(traces, task).map((fact) => [fact.year, fact]));
  const lines = ["逐年列表（按最新年份降序）："];
  for (let year = window.end; year >= window.start; year -= 1) {
    const fact = facts.get(year);
    if (!fact) {
      lines.push(`${window.end - year + 1}. ${year}：未检索到可靠数据`);
      continue;
    }
    lines.push(
      `${window.end - year + 1}. ${year}：${fact.count}`,
      `   来源：${fact.title}`,
      `   ${fact.url}`,
    );
  }
  return lines.join("\n");
}

function requiresTwoSources(task: string): boolean {
  return /(多少|排名|第[一二三四五六七八九十\d]+|最热|最多|最高|最新|最近|今天|今年|指数|得分|分数)/.test(
    task,
  );
}

function isEducationDocumentTask(task: string): boolean {
  return (
    /(大学|学院|学校|教务|培养方案)/.test(task) &&
    /(学分|学时|课程|培养方案|数据爬虫)/.test(task)
  );
}

function searchFailureMessage(task: string, traces: readonly ToolTrace[]): string {
  const queries = traces
    .filter(
      (trace) =>
        trace.name === "web_search" || trace.name === "deepseek_search",
    )
    .map((trace) => String(trace.args.query ?? task));
  const failures = traces
    .filter((trace) => !trace.ok)
    .map((trace) => `${trace.name}：${trace.output.replace(/\s+/g, " ").slice(0, 80)}`);
  const candidates = [...parseSearchTitles(traces).entries()]
    .slice(0, 3)
    .map(([url, title]) => `- ${title} · ${url}`);
  const fetchResults = formatFetchResults(traces);
  const requestedLinks = traceResultLinks(task, traces);
  if (isEducationDocumentTask(task)) {
    return [
      "结论：查不到可靠信息。",
      "",
      "具体结果：",
      "需要学院培养方案原文，公开网页未检索到。",
      "",
      "依据：",
      "无符合学校与课程主题的有效培养方案页面。",
      ...(requestedLinks ? ["", requestedLinks] : []),
      ...(fetchResults ? ["", fetchResults] : []),
      "",
      "检索过程：",
      `尝试过的 query：${queries.length > 0 ? [...new Set(queries)].join("；") : "无（未发生真实查询）"}`,
      `失败的源：${failures.length > 0 ? [...new Set(failures)].join("；") : "未取得正文证据"}`,
    ].join("\n");
  }
  return [
    "结论：查不到可靠信息。",
    "",
    "具体结果：",
    "没有取得可核验的正文证据。",
    `尝试过的 query：${queries.length > 0 ? [...new Set(queries)].join("；") : "无（未发生真实查询）"}`,
    "建议换个更具体的问法，或提供目标网站/关键词。",
    "",
    "依据：",
    ...(candidates.length > 0 ? ["相关入口：", ...candidates] : ["无可用依据"]),
    ...(requestedLinks ? ["", requestedLinks] : []),
    ...(fetchResults ? ["", fetchResults] : []),
    "",
    "检索过程：",
    `失败的源：${failures.length > 0 ? [...new Set(failures)].join("；") : "搜索或正文抓取未返回证据"}`,
  ].join("\n");
}

function answerOutcome(content: string): "ok" | "no_evidence" | "conflict" {
  if (
    content.includes("未能检索到可靠信息") ||
    content.includes("结论：查不到可靠信息") ||
    content.includes("已检索但未获取")
  ) {
    return "no_evidence";
  }
  if (/(证据.*冲突|相互冲突|存在分歧|不一致)/.test(content)) return "conflict";
  return "ok";
}

function validOfficialExtraction(output: string, task: string): boolean {
  if (output.includes("未抽取到") || !output.includes("数字：")) return false;
  const years = [...task.matchAll(/20\d{2}/g)].map((match) => match[0] ?? "");
  const topics = ["考研", "报名", "国考", "公务员", "过审", "统计", "数据"];
  return (
    (years.length === 0 || years.some((year) => output.includes(year))) &&
    topics.some((topic) => output.includes(topic))
  );
}

function hasOfficialAnswerFacts(content: string, task: string): boolean {
  const years = [...task.matchAll(/20\d{2}/g)].map((match) => match[0] ?? "");
  const topicMatched = /(考研|研招|国考|考公|公务员|统计|数据)/.test(content);
  const numberMatched = /\d+(?:\.\d+)?\s*(?:万|人|%|％)/.test(content);
  return (
    topicMatched &&
    numberMatched &&
    (years.length === 0 || years.some((year) => content.includes(year)))
  );
}

function officialNotAcquiredMessage(
  task: string,
  traces: readonly ToolTrace[],
  scope: Scope,
): string {
  const pages = traces.filter(
    (trace) =>
      (trace.name === "fetch_article" ||
        trace.name === "fetch_text" ||
        trace.name === "deepseek_fetch") &&
      trace.ok,
  );
  const queries = traces.filter(
    (trace) =>
      trace.name === "web_search" || trace.name === "deepseek_search",
  ).length;
  const fetchResults = formatFetchResults(traces);
  const yearList = formatYearList(traces, task);
  return [
    "结论：已检索但未获取符合年份和主题的官方数字。",
    "",
    "具体结果：",
    `已抓取正文页面 ${pages.length} 个，执行搜索 ${queries} 条，但没有通过年份+主题相关性校验的数字。`,
    ...(yearList ? ["", yearList] : []),
    "",
    "依据：",
    "无符合年份和主题双条件校验的官方数字。",
    ...(fetchResults ? ["", fetchResults] : []),
    "",
    "检索过程：",
    ...traces
      .filter((trace) => trace.name === "list_announcements" || trace.name === "fetch_article")
      .map((trace) => `${trace.name}：${trace.ok ? "成功" : "失败"}（${trace.durationMs}ms）`),
    `工具调用：${scope.used.toolCalls}/${scope.limits.maxToolCalls}`,
  ].join("\n");
}

function finalizeEvidenceAnswer(
  task: string,
  answer: string,
  traces: readonly ToolTrace[],
  scope: Scope,
  demo: boolean,
  clarification?: string,
): string {
  const fetchedEvidence = collectEvidence(traces, task);
  const bodyEvidence = collectOfficialBodyEvidence(traces);
  const strongEvidence = [...fetchedEvidence, ...bodyEvidence].filter(
    (item, index, values) =>
      values.findIndex((candidate) => candidate.url === item.url) === index,
  );
  const officialMetadata = parseOfficialSearchMetadata(traces);
  const weakEvidence =
    strongEvidence.length === 0
      ? collectWeakEvidence(traces).filter(
          (item) => !strongEvidence.some((strong) => strong.url === item.url),
        )
      : [];
  if (strongEvidence.length === 0 && weakEvidence.length === 0) {
    const failure = searchFailureMessage(task, traces);
    return clarification
      ? failure.replace(
          "\n\n依据：",
          `\n${clarification}\n\n依据：`,
        )
      : failure;
  }

  let body = answer.trim();
  let disclaimer: string | undefined;
  if (requiresTwoSources(task)) {
    const domains = new Set(
      [...strongEvidence, ...weakEvidence].map((item) => {
        try {
          return new URL(item.url).hostname;
        } catch {
          return item.url;
        }
      }),
    );
    if (domains.size < 2) {
      disclaimer = "未经二次核实";
    }
  }
  if (weakEvidence.length > 0) {
    disclaimer = "未取到原文";
  } else if (!/\[\d+\]/.test(body) && disclaimer === undefined) {
    disclaimer = "未经二次核实";
  }
  if (disclaimer) {
    body += `\n\n免责声明：${disclaimer}`;
  }
  if (clarification) {
    body += `\n\n${clarification}`;
  }

  const strongLines = strongEvidence.map(
    (item, index) =>
      `[${index + 1}] ${item.title} · 抓取于 ${item.fetchedAt}\n` +
      `    ${item.url}\n` +
      `    相关性 rerank_score=${item.rerankScore ?? "unknown"} · ` +
      `权威 authority=${item.authority ?? "unknown"} · ` +
      `发布 ${item.publishedDate ?? "null"}\n` +
      `    > 原文摘录：${item.excerpt}`,
  );
  const weakLines = weakEvidence.map(
    (item, index) =>
      `[${strongEvidence.length + index + 1}] ${item.title} · 摘要级 · 搜索于 ${item.searchedAt}\n` +
      `    ${item.url}\n` +
      `    相关性 rerank_score=${officialMetadata.get(item.url)?.rerankScore ?? "unknown"} · ` +
      `权威 authority=${officialMetadata.get(item.url)?.authority ?? "unknown"} · ` +
      `发布 ${officialMetadata.get(item.url)?.publishedDate ?? "null"}\n` +
      `    > 摘要：${item.summary}`,
  );
  const processLines = traces
    .filter(
      (trace) =>
        trace.name === "web_search" ||
        trace.name === "deepseek_search" ||
        trace.name === "fetch_text" ||
        trace.name === "fetch_article" ||
        trace.name === "deepseek_fetch",
    )
    .map((trace) => {
      if (trace.name === "web_search" || trace.name === "deepseek_search") {
        const source = /^来源：(.+)$/m.exec(trace.output)?.[1];
        const detail = trace.ok ? `${trace.durationMs}ms` : "失败，已切换";
        return `查询词：${String(trace.args.query ?? task)}（${source ? `${source}，` : ""}${detail}）`;
      }
      return `抓取：${String(trace.args.url ?? "")}（${trace.ok ? `${trace.durationMs}ms` : "失败，已切换"}）`;
    });
  const requestedLinks = traceResultLinks(task, traces);
  const fetchResults = formatFetchResults(traces);
  const yearWindow = requestedYearWindow(task);
  const yearList =
    yearWindow && !answerHasYearList(body, yearWindow)
      ? formatYearList(traces, task)
      : "";
  const partial = weakEvidence.length > 0 || body.includes("信息覆盖不足");
  return [
    partial ? "结论：仅能部分回答。" : "结论：能基于已抓取来源回答。",
    "",
    "具体结果：",
    body,
    ...(yearList ? ["", yearList] : []),
    ...(requestedLinks ? ["", requestedLinks] : []),
    ...(fetchResults ? ["", fetchResults] : []),
    "",
    "依据：",
    ...strongLines,
    ...weakLines,
    "",
    "检索过程：",
    ...(processLines.length > 0 ? processLines : [`查询词：${task}（失败）`]),
    `工具调用：${scope.used.toolCalls}/${scope.limits.maxToolCalls}`,
    ...(demo ? ["本轮全部信息来自实时检索，缓存已关闭"] : []),
  ].join("\n");
}

function remainingBudgetPrompt(scope: Scope): Message {
  return {
    role: "system",
    content:
      `工具调用预算：已用 ${scope.used.toolCalls}/${scope.limits.maxToolCalls} 次，` +
      `剩余 ${scope.remainingToolCalls} 次。剩余 ≤2 时必须停止检索并直接作答。`,
  };
}

function budgetError(
  scope: Scope,
  lastBlockedCall: ToolCall | undefined,
  lastExecutedCall: ToolCall | undefined,
): Error {
  const blockedName = lastBlockedCall?.name ?? lastExecutedCall?.name ?? "无";
  return new Error(
    `工具调用预算已用尽（已用 ${scope.used.toolCalls}/${scope.limits.maxToolCalls} 次，` +
      `最后一次被拦下的调用是 ${blockedName}）；禁用工具后模型仍未返回文本`,
  );
}

function isImageSearchTask(task: string): boolean {
  const imageWord = /(图片|图像|照片|海报|壁纸|头像|表情包)/;
  const actionWord = /(搜索|搜一下|找|给我|要|来一张|来几张|链接|地址|下载|高清)/;
  return imageWord.test(task) && actionWord.test(task);
}

async function runImageTask(
  task: string,
  deps: AgentLoopDeps,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!isImageSearchTask(task)) return undefined;
  const startedAt = performance.now();
  deps.session.record("tool", "调用 image_search", {
    phase: "call",
    toolName: "image_search",
    toolArgs: { query: task },
  });
  const accepted = deps.scope.consumeToolCalls(1);
  if (accepted === 0) {
    const text = "图片检索失败：工具调用预算已用尽";
    deps.session.record("final", "图片检索预算不足", {
      content: text,
      outcome: "no_evidence",
    });
    return text;
  }
  const result = await deps.tools.invoke("image_search", { query: task }, signal);
  const durationMs = Math.round(performance.now() - startedAt);
  deps.session.record("tool", `image_search -> ${result.ok ? "ok" : "failed"}`, {
    phase: "result",
    toolName: "image_search",
    toolOk: result.ok,
    toolOutput: result.output,
    durationMs,
  });
  const text = result.ok
    ? `图片检索完成。\n\n${result.output}`
    : `图片检索失败：${result.output}`;
  deps.session.append({ role: "assistant", content: text });
  deps.session.record("final", result.ok ? "图片检索完成" : "图片检索失败", {
    content: text,
    outcome: result.ok ? "ok" : "no_evidence",
  });
  return text;
}

async function runDeepTask(
  task: string,
  deps: AgentLoopDeps,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!detectDeepResearchTask(task)) return undefined;
  const startedAt = performance.now();
  deps.session.record("tool", "调用 deep_research", {
    phase: "call",
    toolName: "deep_research",
    toolArgs: { task },
  });
  const result = await runDeepResearch(
    task,
    signal,
    Math.min(12, deps.scope.remainingToolCalls),
    35_000,
  );
  deps.scope.consumeToolCalls(result.calls);
  deps.session.record(
    "tool",
    `deep_research -> ${result.found ? "ok" : "no_evidence"}`,
    {
      phase: "result",
      toolName: "deep_research",
      toolOk: result.found,
      toolOutput: result.found ? "深度检索完成" : "深度检索未获取强证据",
      durationMs: Math.round(performance.now() - startedAt),
    },
  );
  deps.session.record("final", "深度检索完成", {
    content: result.text,
    outcome: result.found ? "ok" : "no_evidence",
  });
  return result.text;
}

/**
 * core 的核心：一个「想 → 做 → 看结果 → 再想」的循环。
 * 1. 把任务写进会话
 * 2. 向 provider 要一次决策（可能附带工具调用）
 * 3. 有调用就执行，把结果作为 tool 消息回填
 * 4. 没有调用即收敛，返回最终回答
 * 全程受 Scope 预算约束，避免不收敛时把资源烧光。
 */
export async function runAgentLoop(
  deps: AgentLoopDeps,
  task: string,
  signal?: AbortSignal,
): Promise<string> {
  const {
    provider,
    tools,
    session,
    scope,
    requireEvidence = false,
    demo = false,
    enableSpecialResearch = false,
  } = deps;

  scope.resetTurn();
  throwIfAborted(signal);
  const taskKind = classifyTask(task);
  if (taskKind === "empty") return "请输入要查询的问题。";
  const entityStack = buildEntityStack(session.history);
  const contextTask = resolveContextTask(task, entityStack);
  const researchTask = contextTask.entity ? contextTask.task : task;
  session.append({ role: "user", content: task });
  session.record("step", `收到任务：${task}`);
  if (enableSpecialResearch) {
    const imageAnswer = await runImageTask(researchTask, deps, signal);
    if (imageAnswer !== undefined) return imageAnswer;
    const deepAnswer = await runDeepTask(researchTask, deps, signal);
    if (deepAnswer !== undefined) return deepAnswer;
  }
  const queryPlan =
    requireEvidence && taskKind === "factual"
      ? contextTask.entity
        ? {
            entities: [contextTask.entity],
            intent: "上下文追问",
            expectedForm: "事实与出处",
            queries: [
              shortSearchQuery(contextTask.task),
              shortSearchQuery(`${contextTask.task} 出处`),
            ],
            clarification: contextTask.clarification,
          }
        : await createQueryPlan(provider, contextTask.task, signal)
      : undefined;
  if (queryPlan && contextTask.clarification && !queryPlan.clarification) {
    queryPlan.clarification = contextTask.clarification;
  }
  if (queryPlan) {
    session.record(
      "llm",
      `查询计划：实体=${queryPlan.entities.join("/") || "无"}；query=${queryPlan.queries.join("；")}`,
    );
  }
  const toolTraces: ToolTrace[] = [];
  const traceById = new Map<string, ToolTrace>();
  const evidenceRules: Message[] =
    requireEvidence && taskKind === "factual"
      ? [
          { role: "system", content: FACT_RULES },
          ...(requestedYearWindow(task)
            ? [{
                role: "system" as const,
                content:
                  `本轮年份窗口为 ${requestedYearWindow(task)?.end} 至 ` +
                  `${requestedYearWindow(task)?.start}，必须按最新年份降序逐年检索。` +
                  "用户要求列表时必须逐行列出每个年份、人数、来源链接；缺失年份明确写未检索到。",
              }]
            : []),
          ...(contextTask.entity
            ? [
                {
                  role: "system" as const,
                  content: `指代解析：本轮“里面/那个”绑定到实体“${contextTask.entity}”；检索式必须包含该实体。`,
                },
              ]
            : []),
          ...(isOfficialResearchTask(task)
            ? [{ role: "system" as const, content: OFFICIAL_RULES }]
            : []),
          ...(queryPlan
            ? [
                {
                  role: "system" as const,
                  content:
                    `本轮检索式必须使用：${queryPlan.queries.join("；")}。` +
                    "每条 query 最多包含实体、属性和限定 3 个语义单元；属性词不得删除。" +
                    "query 迭代必须串行，不得把多条 query 并行发出。",
                },
              ]
            : []),
        ]
      : requireEvidence && taskKind === "direct"
        ? [{ role: "system", content: DIRECT_RULES }]
        : [];
  let forceFinalWithoutTools = false;
  let lastBlockedCall: ToolCall | undefined;
  let lastExecutedCall: ToolCall | undefined;
  let evidenceNudges = 0;
  let searchNudges = 0;
  let officialNudges = 0;
  let workNudges = 0;
  let officialExtractionValid = false;
  for (;;) {
    throwIfAborted(signal);
    const finalizationReserveMs = Math.min(
      FINALIZATION_RESERVE_MS,
      Math.max(1_000, Math.floor(scope.limits.timeoutMs / 3)),
    );
    if (
      !forceFinalWithoutTools &&
      (scope.used.steps >= Math.max(1, scope.limits.maxSteps - 1) ||
        scope.elapsedMs >=
          Math.max(0, scope.limits.timeoutMs - finalizationReserveMs))
    ) {
      session.append({ role: "system", content: FINALIZATION_PROMPT });
      session.record("step", "执行预算接近上限，进入强制收尾");
      forceFinalWithoutTools = true;
    }
    const step = forceFinalWithoutTools ? scope.used.steps + 1 : scope.tickStep();
    let response = await provider.complete(
      [...session.history, ...evidenceRules, remainingBudgetPrompt(scope)],
      forceFinalWithoutTools ? [] : tools.list(),
      signal,
    );
    throwIfAborted(signal);
    session.record(
      "llm",
      `第 ${step} 步：provider=${provider.name}，返回工具调用 ${response.toolCalls.length} 个`,
    );

    if (forceFinalWithoutTools) {
      if (response.content.trim()) {
        if (
          isOfficialResearchTask(researchTask) &&
          !officialExtractionValid &&
          (hasOfficialAnswerFacts(response.content, researchTask) ||
            collectYearFacts(toolTraces, researchTask).length > 0)
        ) {
          officialExtractionValid = true;
        }
        const finalContent =
          isOfficialResearchTask(researchTask) && !officialExtractionValid
            ? officialNotAcquiredMessage(researchTask, toolTraces, scope)
            : requireEvidence && taskKind === "factual"
            ? finalizeEvidenceAnswer(
                researchTask,
                response.content,
                toolTraces,
                scope,
                demo,
                queryPlan?.clarification,
              )
            : response.content;
        session.append({ role: "assistant", content: finalContent });
        session.record("final", "工具预算已用尽，强制收尾", {
          content: finalContent,
          outcome: answerOutcome(finalContent),
        });
        return finalContent;
      }
      throw budgetError(scope, lastBlockedCall, lastExecutedCall);
    }

    if (
      requireEvidence &&
      taskKind === "factual" &&
      toolTraces.length === 0 &&
      response.toolCalls.length === 0
    ) {
      if (searchNudges < 1) {
        session.append({
          role: "system",
          content: isOfficialResearchTask(researchTask)
            ? "本轮尚未检索。请先调用 list_announcements，再抓取候选正文并用 extract_numbers 抽取数字。"
            : "本轮尚未检索，请先调用 web_search，并基于正文级或摘要级结果作答。",
        });
        searchNudges += 1;
        continue;
      }
      throw new SearchNotExecutedError(task);
    }

    if (queryPlan && taskKind === "factual") {
      const executedQueries = new Set(
        toolTraces
          .filter((trace) => trace.name === "web_search" || trace.name === "deepseek_search")
          .map((trace) => String(trace.args.query ?? "")),
      );
      const plannedSearchAvailable = queryPlan.queries
        .slice(0, 5)
        .some((query) => !executedQueries.has(query));
      const hasSearchCall = response.toolCalls.some(
        (call) => call.name === "web_search" || call.name === "deepseek_search",
      );
      if (
        (response.toolCalls.length > 0 && plannedSearchAvailable) ||
        (hasSearchCall && executedQueries.size > 0)
      ) {
        response = {
          content: response.content,
          toolCalls: applyPlannedSearches(
            response.toolCalls,
            queryPlan,
            executedQueries,
          ),
        };
      }
    }

    if (response.content || response.toolCalls.length > 0) {
      session.append({
        role: "assistant",
        content: response.content,
        toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
      });
    }

    if (response.toolCalls.length === 0) {
      if (requireEvidence && taskKind === "factual") {
        const successfulPages = toolTraces.filter(
          (trace) =>
            (trace.name === "fetch_article" ||
              trace.name === "fetch_text" ||
              trace.name === "deepseek_fetch") &&
            trace.ok,
        ).length;
        const realSearchQueries = toolTraces.filter(
          (trace) =>
            (trace.name === "web_search" || trace.name === "deepseek_search") &&
            trace.ok,
        ).length;
        const officialBodyResults = collectOfficialBodyEvidence(toolTraces).length;
        const hasMinimumWork =
          successfulPages >= 2 ||
          realSearchQueries >= 2 ||
          officialBodyResults >= 2;
        if (!hasMinimumWork && workNudges < 1) {
          session.append({
            role: "system",
            content:
              "当前工作量不足：至少抓取 2 个正文页面，或执行至少 2 条真实搜索 query。" +
              "请继续检索，不要现在给出结论。",
          });
          workNudges += 1;
          continue;
        }
        if (!hasMinimumWork) {
          const bodyEvidence = collectOfficialBodyEvidence(toolTraces);
          const insufficient =
            collectWeakEvidence(toolTraces).length > 0 || bodyEvidence.length > 0
              ? finalizeEvidenceAnswer(
                  researchTask,
                  response.content,
                  toolTraces,
                  scope,
                  demo,
                  queryPlan?.clarification,
                )
              : searchFailureMessage(researchTask, toolTraces);
          session.append({ role: "assistant", content: insufficient });
          session.record("final", "检索工作量不足，未形成结论", {
            content: insufficient,
            outcome: "no_evidence",
          });
          return insufficient;
        }
        const officialBodyEvidence = collectOfficialBodyEvidence(toolTraces);
        if (
          isOfficialResearchTask(researchTask) &&
          collectYearFacts(toolTraces, researchTask).length > 0
        ) {
          officialExtractionValid = true;
        }
        if (
          isOfficialResearchTask(researchTask) &&
          !officialExtractionValid &&
          officialBodyEvidence.length > 0 &&
          hasOfficialAnswerFacts(response.content, researchTask)
        ) {
          officialExtractionValid = true;
        }
        if (
          isOfficialResearchTask(researchTask) &&
          !officialExtractionValid &&
          officialNudges < 1
        ) {
          if (officialBodyEvidence.length > 0) {
            session.append({
              role: "system",
              content:
                "搜索结果已返回正文级内容，无需再调用 extract_numbers。" +
                "请直接从正文逐条列出目标年份、数字、来源和发布年份；缺失年份明确写未检索到。",
            });
            officialNudges += 1;
            continue;
          }
          const pages = toolTraces.filter(
            (trace) => trace.name === "fetch_article" && trace.ok,
          ).length;
          session.append({
            role: "system",
            content:
              `官方任务尚未完成：已抓正文 ${pages} 个，但没有符合年份+主题的数字。` +
              "请继续 list_announcements、并行 fetch_article 2-3 篇并调用 extract_numbers；官方无命中才使用 site 搜索。",
          });
          officialNudges += 1;
          continue;
        }
        const hasFetchEvidence =
          collectEvidence(toolTraces, researchTask).length > 0 ||
          collectOfficialBodyEvidence(toolTraces).length > 0;
        if (!hasFetchEvidence) {
          if (evidenceNudges < 1) {
            const hasSearch = toolTraces.some(
              (trace) =>
                trace.name === "web_search" || trace.name === "deepseek_search",
            );
            const hasFetchAttempt = toolTraces.some(
              (trace) => trace.name === "fetch_text",
            );
            session.append({
              role: "system",
              content: hasFetchAttempt
                ? "此前抓取没有取得可用正文。可以更换一个搜索结果再 fetch_text；若仍失败，只能基于 summary 作为摘要级弱证据作答并明确标注。"
                : hasSearch
                  ? "你尚未抓取正文。优先从正文级搜索结果核验，或选择相关 URL 调用 fetch_text；官方 summary 只能作为摘要级弱证据。"
                  : "这是事实性问题。必须先调用 web_search 获取正文级或摘要级结果，禁止直接凭知识作答。",
            });
            evidenceNudges += 1;
            continue;
          }
          if (isOfficialResearchTask(researchTask) && !officialExtractionValid) {
            const notAcquired = officialNotAcquiredMessage(researchTask, toolTraces, scope);
            session.append({ role: "assistant", content: notAcquired });
            session.record("final", "官方任务已检索但未获取有效数字", {
              content: notAcquired,
              outcome: "no_evidence",
            });
            return notAcquired;
          }
          const weakEvidence = collectWeakEvidence(toolTraces);
          const failureContent = searchFailureMessage(researchTask, toolTraces);
          const fallback =
            weakEvidence.length > 0
              ? finalizeEvidenceAnswer(
                  researchTask,
                  response.content,
                  toolTraces,
                  scope,
                  demo,
                  queryPlan?.clarification,
                )
              : queryPlan?.clarification
                ? failureContent.replace(
                    "\n\n依据：",
                    `\n${queryPlan.clarification}\n\n依据：`,
                  )
                : failureContent;
          session.append({ role: "assistant", content: fallback });
          session.record("final", "使用弱证据或拒绝未经验证的答案", {
            content: fallback,
            outcome: answerOutcome(fallback),
          });
          return fallback;
        }
        const finalContent = finalizeEvidenceAnswer(
          researchTask,
          response.content,
          toolTraces,
          scope,
          demo,
          queryPlan?.clarification,
        );
        if (isOfficialResearchTask(researchTask) && !officialExtractionValid) {
          const notAcquired = officialNotAcquiredMessage(researchTask, toolTraces, scope);
          session.append({ role: "assistant", content: notAcquired });
          session.record("final", "官方任务已检索但未获取有效数字", {
            content: notAcquired,
            outcome: "no_evidence",
          });
          return notAcquired;
        }
        session.append({ role: "assistant", content: finalContent });
        session.record("final", "事实回答已完成正文取证", {
          content: finalContent,
          outcome: answerOutcome(finalContent),
        });
        return finalContent;
      }
      session.record("final", "无待执行工具，循环收敛", {
        content: response.content,
        outcome: "ok",
      });
      return response.content;
    }

    const acceptedCount = scope.consumeToolCalls(response.toolCalls.length);
    const acceptedCalls = response.toolCalls.slice(0, acceptedCount);
    const budgetBlockedCalls = response.toolCalls.slice(acceptedCount);
    const blockedOutputs = new Map<string, string>();

    for (const call of budgetBlockedCalls) {
      lastBlockedCall = call;
      blockedOutputs.set(
        call.id,
        `工具调用预算已用尽（已用 ${scope.used.toolCalls}/${scope.limits.maxToolCalls} 次）`,
      );
    }

    const invocableCalls: ToolCall[] = [];
    let acceptedSearch = false;
    for (const call of acceptedCalls) {
      if (call.name === "web_search" || call.name === "deepseek_search") {
        if (acceptedSearch) {
          lastBlockedCall = call;
          blockedOutputs.set(
            call.id,
            "同一轮 query 必须串行：本条搜索将在下一轮重新规划",
          );
          continue;
        }
        acceptedSearch = true;
      }
      invocableCalls.push(call);
    }

    for (const call of response.toolCalls) {
      throwIfAborted(signal);
      const trace: ToolTrace = {
        name: call.name,
        args: call.args,
        output: "",
        durationMs: 0,
      };
      toolTraces.push(trace);
      traceById.set(call.id, trace);
      session.record("tool", `调用 ${call.name}`, {
        phase: "call",
        toolName: call.name,
        toolArgs: call.args,
      });
    }

    const executeCall = async (call: ToolCall): Promise<{
      call: ToolCall;
      result: ToolResult;
      durationMs: number;
    }> => {
      const startedAt = performance.now();
      return {
        call,
        result: await tools.invoke(call.name, call.args, signal),
        durationMs: Math.round(performance.now() - startedAt),
      };
    };
    const isSearchCall = (call: ToolCall): boolean =>
      call.name === "web_search" || call.name === "deepseek_search";
    const searchCalls = invocableCalls.filter(isSearchCall);
    const otherCalls = invocableCalls.filter((call) => !isSearchCall(call));
    const completed: Array<{
      call: ToolCall;
      result: ToolResult;
      durationMs: number;
    }> = [];
    for (const call of searchCalls) {
      throwIfAborted(signal);
      completed.push(await executeCall(call));
    }
    completed.push(...(await Promise.all(otherCalls.map(executeCall))));
    throwIfAborted(signal);

    const completedById = new Map<string, { result: ToolResult; durationMs: number }>();
    for (const item of completed) {
      completedById.set(item.call.id, {
        result: item.result,
        durationMs: item.durationMs,
      });
      lastExecutedCall = item.call;
    }

    for (const call of response.toolCalls) {
      const completedCall = completedById.get(call.id);
      const result: ToolResult = completedCall?.result ?? {
        callId: call.id,
        name: call.name,
        ok: false,
        output: blockedOutputs.get(call.id) ?? "该调用未执行",
      };
      const durationMs = completedCall?.durationMs ?? 0;
      const flag = result.ok ? "ok" : "failed";
      if (
        call.name === "extract_numbers" &&
        result.ok &&
        validOfficialExtraction(result.output, task)
      ) {
        officialExtractionValid = true;
      }
      const trace = traceById.get(call.id);
      if (trace) {
        trace.ok = result.ok;
        trace.output = result.output;
        trace.durationMs = durationMs;
        trace.fetchedAt =
          call.name === "fetch_text" ||
          call.name === "deepseek_fetch" ||
          call.name === "web_search" ||
          call.name === "deepseek_search"
            ? displayTime()
            : undefined;
      }
      session.record("tool", `${call.name} -> ${flag}｜${result.output.slice(0, 64)}`, {
        phase: "result",
        toolName: call.name,
        toolOk: result.ok,
        toolOutput: result.output,
        durationMs,
      });
      session.append({ role: "tool", toolCallId: call.id, content: result.output });
    }

    if (scope.remainingToolCalls === 0) {
      session.append({ role: "system", content: BUDGET_EXHAUSTED_PROMPT });
      forceFinalWithoutTools = true;
    }
  }
}
