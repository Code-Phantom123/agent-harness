import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { runGenericAgentLoop } from "./core/agent-loop/generic";
import {
  applyDshEnv,
  loadDshEnv,
  redactApiKey,
} from "./core/config";
import { humanizeError } from "./core/error-log";
import { DeepSeekProvider } from "./core/llm";
import { Scope } from "./core/scope";
import { Session } from "./core/session";
import { ToolRegistry, type Tool } from "./core/tools/registry";
import { firecrawlSearchTool } from "./core/tools/firecrawl/tools";
import { serperSearchTool } from "./core/tools/serper/tools";
import type { Message } from "./core/types";

const ANSWER_LIMIT = 1024 * 1024;
const TRACE_LIMIT = 4 * 1024 * 1024;
const FILE_LIMIT = 12 * 1024 * 1024;
const FILE_COUNT_LIMIT = 100;
const RESCUE_TIMEOUT_MS = 20_000;
const FETCH_TEXT_LIMIT = 12_000;
const FIRECRAWL_SCRAPE_URL = "https://api.firecrawl.dev/v2/scrape";
const HEADLESS_SEARCH_LIMIT = 6;

interface HeadlessOptions {
  baseUrl: string;
  apiKey: string;
  prompt: string;
}

interface OutputFile {
  path: string;
  content: string;
}

interface MessageTraceRecord {
  seq: number;
  turn: number;
  time: number;
  role: "system" | "user" | "assistant";
  content: string;
}

interface ToolTraceRecord {
  seq: number;
  turn: number;
  time: number;
  role: "tool";
  name: string;
  arguments: Record<string, unknown>;
  result: string;
  end_time?: number;
}

type TraceRecord = MessageTraceRecord | ToolTraceRecord;

function parseOptions(args: readonly string[]): HeadlessOptions {
  const expected = ["--baseurl", "<url>", "--key", "<key>", "prompt", "<prompt>"];
  const valid =
    args.length === expected.length &&
    args[0] === "--baseurl" &&
    args[2] === "--key" &&
    args[4] === "prompt";
  if (!valid) {
    throw new Error(
      "用法：dsh --baseurl <模型地址> --key <临时凭据> prompt \"<完整提示词>\"",
    );
  }

  const baseUrl = args[1]?.trim();
  const apiKey = args[3];
  const prompt = args[5];
  if (!baseUrl) throw new Error("--baseurl 不能为空");
  if (!apiKey) throw new Error("--key 不能为空");
  if (prompt === undefined) throw new Error("prompt 不能为空");

  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error("--baseurl 必须是有效的 HTTP/HTTPS 地址");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("--baseurl 只支持 HTTP/HTTPS");
  }
  return { baseUrl, apiKey, prompt };
}

function completionBaseUrl(value: string): string {
  return value.replace(/\/chat\/completions\/?$/i, "").replace(/\/+$/, "");
}

function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} 必须是正整数`);
  }
  return value;
}

function workspacePath(root: string, input: unknown): {
  absolute: string;
  relative: string;
} {
  const text = typeof input === "string" ? input.trim() : "";
  if (!text) throw new Error("path 不能为空");
  const absolute = path.resolve(root, text);
  const relative = path.relative(root, absolute);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("path 必须指向本题工作目录内的文件");
  }
  return {
    absolute,
    relative: relative.split(path.sep).join("/"),
  };
}

function createWriteFileTool(
  root: string,
  files: Map<string, OutputFile>,
): Tool {
  return {
    spec: {
      name: "write_file",
      description:
        "在本题工作目录写入 UTF-8 文本文件；需要交付文件时必须使用此工具。相对路径会保留到 outputs 中。",
      required: ["path", "content"],
      parameters: {
        path: {
          type: "string",
          description: "工作目录内的相对路径，例如 answer.txt 或 reports/result.md",
        },
        content: {
          type: "string",
          description: "完整的 UTF-8 文件内容",
        },
      },
    },
    async run(args) {
      const target = workspacePath(root, args.path);
      const content = typeof args.content === "string" ? args.content : "";
      const size = Buffer.byteLength(content, "utf8");
      if (size > FILE_LIMIT) {
        throw new Error(`单个文件超过 ${FILE_LIMIT} 字节限制`);
      }
      if (!files.has(target.relative) && files.size >= FILE_COUNT_LIMIT) {
        throw new Error(`产物数量不能超过 ${FILE_COUNT_LIMIT} 个`);
      }
      await mkdir(path.dirname(target.absolute), { recursive: true });
      await writeFile(target.absolute, content, {
        encoding: "utf8",
        mode: 0o600,
      });
      files.set(target.relative, { path: target.relative, content });
      return `已写入 ${target.relative}（${size} 字节）`;
    },
  };
}

function plainTextHtml(value: string): string {
  return value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function createSafeFetchTool(): Tool {
  return {
    spec: {
      name: "fetch_text",
      description:
        "通过 Firecrawl Scrape 抓取网页 Markdown 正文；不会调用任何第三方大模型接口。",
      required: ["url"],
      parameters: {
        url: { type: "string", description: "要抓取的 HTTP/HTTPS 地址" },
      },
    },
    async run(args, signal) {
      let url: URL;
      try {
        url = new URL(String(args.url ?? "").trim());
      } catch {
        throw new Error("url 必须是有效的 HTTP/HTTPS 地址");
      }
      if (!["http:", "https:"].includes(url.protocol)) {
        throw new Error("url 只支持 HTTP/HTTPS");
      }

      if (/\.(?:png|jpe?g|gif|webp|svg|bmp|pdf)$/i.test(url.pathname)) {
        try {
          const response = await fetch(url, {
            method: "HEAD",
            redirect: "follow",
            signal: signal
              ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
              : AbortSignal.timeout(5_000),
          });
          if (response.ok) {
            const mediaType =
              response.headers.get("content-type")?.toLowerCase() || "附件资源";
            return `标题：${url.pathname.split("/").at(-1) || url.hostname}\nURL：${url.toString()}\n正文：附件资源 ${mediaType}`;
          }
        } catch {
          // 某些站点不支持 HEAD，继续尝试 Firecrawl Scrape。
        }
      }

      const apiKey = process.env.FIRECRAWL_API_KEY?.trim();
      if (!apiKey) {
        throw new Error("FIRECRAWL_API_KEY 未配置，无法抓取网页");
      }

      const timeout = AbortSignal.timeout(12_000);
      const requestSignal = signal
        ? AbortSignal.any([signal, timeout])
        : timeout;
      let response: Response;
      try {
        response = await fetch(FIRECRAWL_SCRAPE_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            url: url.toString(),
            formats: ["markdown"],
            onlyMainContent: true,
          }),
          signal: requestSignal,
        });
      } catch (error) {
        if (timeout.aborted) throw new Error("Firecrawl 网页抓取超时");
        throw new Error(
          `Firecrawl 网页抓取失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (!response.ok) {
        throw new Error(`Firecrawl 网页抓取失败（HTTP ${response.status}）`);
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new Error("Firecrawl Scrape 返回非法 JSON");
      }
      if (
        typeof payload !== "object" ||
        payload === null ||
        !("data" in payload) ||
        typeof payload.data !== "object" ||
        payload.data === null
      ) {
        throw new Error("Firecrawl Scrape 响应缺少 data 对象");
      }
      const data = payload.data as Record<string, unknown>;
      if ("success" in payload && payload.success === false) {
        throw new Error("Firecrawl Scrape 抓取失败");
      }
      const rawBody =
        typeof data.markdown === "string"
          ? data.markdown
          : typeof data.content === "string"
            ? data.content
            : "";
      const body = plainTextHtml(rawBody).slice(0, FETCH_TEXT_LIMIT);
      if (!body) throw new Error("网页没有可读取的文本正文");
      const metadata =
        typeof data.metadata === "object" && data.metadata !== null
          ? (data.metadata as Record<string, unknown>)
          : {};
      const title =
        typeof metadata.title === "string" && metadata.title.trim()
          ? metadata.title.trim()
          : url.hostname;
      return [
        `标题：${plainTextHtml(title) || url.hostname}`,
        `URL：${url.toString()}`,
        `正文：${body}`,
      ].join("\n");
    },
  };
}

function createHeadlessSearchTool(): Tool {
  if (process.env.SERPER_API_KEY?.trim()) {
    return {
      ...serperSearchTool,
      spec: {
        ...serperSearchTool.spec,
        name: "web_search",
        description:
          "通过 Serper 快速获取 Google 搜索摘要；先搜索少量结果，再按需抓取正文。",
      },
      run(args, signal) {
        const requested = Number(args.count ?? args.limit ?? HEADLESS_SEARCH_LIMIT);
        const count = Number.isFinite(requested)
          ? Math.min(HEADLESS_SEARCH_LIMIT, Math.max(1, Math.trunc(requested)))
          : HEADLESS_SEARCH_LIMIT;
        return serperSearchTool.run({ ...args, count }, signal);
      },
    };
  }
  if (process.env.FIRECRAWL_API_KEY?.trim()) {
    return {
      ...firecrawlSearchTool,
      spec: {
        ...firecrawlSearchTool.spec,
        name: "web_search",
        description:
          "通过 Firecrawl 获取搜索结果；默认不抓正文，正文由 fetch_text 按需获取。",
      },
      run(args, signal) {
        const requested = Number(args.count ?? args.limit ?? HEADLESS_SEARCH_LIMIT);
        const count = Number.isFinite(requested)
          ? Math.min(HEADLESS_SEARCH_LIMIT, Math.max(1, Math.trunc(requested)))
          : HEADLESS_SEARCH_LIMIT;
        return firecrawlSearchTool.run(
          { ...args, count, need_content: false },
          signal,
        );
      },
    };
  }
  throw new Error("headless 需要 FIRECRAWL_API_KEY 或 SERPER_API_KEY 作为搜索后端");
}

function valueText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function redactAttachmentUrls(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "![$1](attachment)")
    .replace(/\[附件\s*([^\]]+)\]\([^)]+\)/gi, "[附件 $1](attachment)");
}

function traceRecords(session: Session, startedAt: number): TraceRecord[] {
  const records: TraceRecord[] = [];
  const calls = new Map<
    string,
    { name: string; args: Record<string, unknown> }
  >();
  let seq = 0;
  let elapsed = 0;

  const pushMessage = (role: MessageTraceRecord["role"], content: string): void => {
    records.push({
      seq,
      turn: role === "system" ? 0 : 1,
      time: startedAt + elapsed,
      role,
      content,
    });
    seq += 1;
    elapsed += 1;
  };

  const pushTool = (
    name: string,
    args: Record<string, unknown>,
    result: string,
  ): void => {
    records.push({
      seq,
      turn: 1,
      time: startedAt + elapsed,
      role: "tool",
      name,
      arguments: args,
      result,
      end_time: startedAt + elapsed + 1,
    });
    seq += 1;
    elapsed += 1;
  };

  const addMessage = (message: Message): void => {
    if (message.role === "tool") {
      const call = message.toolCallId ? calls.get(message.toolCallId) : undefined;
      pushTool(
        call?.name ?? "unknown_tool",
        call?.args ?? {},
        message.content,
      );
      return;
    }
    if (message.toolCalls) {
      for (const call of message.toolCalls) {
        calls.set(call.id, { name: call.name, args: call.args });
      }
    }
    pushMessage(message.role, message.content);
  };

  for (const message of session.history) addMessage(message);
  if (records.length === 0) {
    pushMessage("system", "headless agent");
  }
  return records;
}

function renderTrace(
  records: readonly TraceRecord[],
  apiKey: string,
): string {
  const sanitized = records.map((record) => {
    return JSON.parse(
      JSON.stringify(record, (_key, value: unknown) =>
        typeof value === "string"
          ? redactAttachmentUrls(redactApiKey(value, apiKey))
          : value,
      ),
    ) as TraceRecord;
  });
  const serialize = (): string =>
    `${sanitized.map((record) => JSON.stringify(record)).join("\n")}\n`;
  let content = serialize();

  // 超限时优先丢弃较早的工具记录，但始终保留首条和最终回答，
  // 并重新连续编号，避免 Runner 因跳号拒绝轨迹。
  while (Buffer.byteLength(content, "utf8") > TRACE_LIMIT && sanitized.length > 2) {
    const toolIndex = sanitized.findIndex((record) => record.role === "tool");
    sanitized.splice(toolIndex >= 0 ? toolIndex : 1, 1);
    sanitized.forEach((record, index) => {
      record.seq = index;
    });
    content = serialize();
  }
  if (Buffer.byteLength(content, "utf8") > TRACE_LIMIT) {
    throw new Error("轨迹文件超过 4 MiB 限制");
  }
  return content;
}

function safeAnswer(value: string, apiKey: string): string {
  let answer = redactApiKey(value, apiKey)
    .replaceAll("<hb_result>", "[hb_result]")
    .replaceAll("</hb_result>", "[/hb_result]")
    .trim();
  if (!answer) answer = "任务已完成，但没有返回文本答案。";
  if (Buffer.byteLength(answer, "utf8") > ANSWER_LIMIT) {
    let low = 0;
    let high = answer.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (Buffer.byteLength(answer.slice(0, middle), "utf8") <= ANSWER_LIMIT) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    answer = answer.slice(0, low);
  }
  return answer;
}

function sensitiveValues(apiKey: string): string[] {
  return [
    apiKey,
    process.env.DEEPSEEK_API_KEY?.trim(),
    process.env.SERPER_API_KEY?.trim(),
    process.env.FIRECRAWL_API_KEY?.trim(),
  ].filter((value): value is string => Boolean(value));
}

function redactSecrets(value: string, secrets: readonly string[]): string {
  return secrets.reduce(
    (text, secret) => redactApiKey(text, secret),
    value,
  );
}

function staticFailureAnswer(session: Session, error: unknown): string {
  const toolResults = session.history
    .filter((message) => message.role === "tool" && message.content.trim())
    .slice(-3)
    .map((message) => message.content.replace(/\s+/g, " ").trim().slice(0, 600));
  return [
    "结论：本轮未能在执行预算内完成完整核验。",
    "",
    "已有检索结果：",
    ...(toolResults.length > 0
      ? toolResults.map((result, index) => `${index + 1}. ${result}`)
      : ["无可用工具结果。"]),
    "",
    `执行状态：${humanizeError(error)}`,
  ].join("\n");
}

async function rescueAnswer(
  provider: DeepSeekProvider,
  session: Session,
  error: unknown,
  secrets: readonly string[],
): Promise<string> {
  try {
    const response = await provider.complete(
      [
        ...session.history,
        {
          role: "system",
          content:
            "执行预算已结束。请仅根据当前会话中的工具结果给出最终答案；" +
            "优先直接回答用户问题，保留关键来源链接，不补写未获取的事实。",
        },
      ],
      [],
      AbortSignal.timeout(RESCUE_TIMEOUT_MS),
    );
    if (response.content.trim()) {
      session.append({ role: "assistant", content: response.content });
      session.record("final", "预算异常后完成救援收尾", {
        content: response.content,
        outcome: "ok",
      });
      return response.content;
    }
  } catch {
    // 救援模型不可用时继续使用本地静态兜底。
  }
  const fallback = staticFailureAnswer(session, error);
  session.append({ role: "assistant", content: fallback });
  session.record("final", "预算异常后使用本地兜底", {
    content: fallback,
    outcome: "no_evidence",
  });
  return fallback;
}

function registerHeadlessTools(tools: ToolRegistry, root: string): {
  outputs: () => OutputFile[];
} {
  const files = new Map<string, OutputFile>();
  tools.register(createWriteFileTool(root, files));
  tools.register(createSafeFetchTool());
  tools.register(createHeadlessSearchTool());
  return {
    outputs: () => [...files.values()],
  };
}

function outputDescription(file: OutputFile, answer: string): string {
  const extension = path.extname(file.path).toLowerCase();
  const kind =
    [".txt", ".md", ".csv", ".json", ".jsonl", ".html", ".xml", ".yaml", ".yml"].includes(
      extension,
    )
      ? "文本产物"
      : extension
        ? `${extension.slice(1).toUpperCase()} 产物`
        : "文件产物";
  const answerSummary = answer.replace(/\s+/g, " ").trim().slice(0, 160);
  return `${kind} ${file.path}（${Buffer.byteLength(file.content, "utf8")} 字节）${
    answerSummary ? `；答案摘要：${answerSummary}` : ""
  }`;
}

export async function runHeadless(
  args: readonly string[] = process.argv.slice(2),
  root = process.cwd(),
): Promise<void> {
  const options = parseOptions(args);
  const startedAt = Date.now();

  const envResult = await loadDshEnv();
  applyDshEnv(envResult);

  const session = new Session(
    `headless-${startedAt}`,
    [
      "你是 dsh headless Agent。直接完成用户任务，不要请求人工确认，不要输出交互式菜单。",
      `当前日期是 ${new Date().toISOString().slice(0, 10)}；涉及“最新”信息时应以实际检索结果为准。`,
      "先判断任务是否需要联网。无需实时信息时直接回答；需要时优先使用已有上下文和少量高质量来源。",
      "默认最多进行 2 条搜索查询。可以在同一步并行调用多个搜索或抓取工具；不要重复相同查询。",
      "搜索后只抓取最相关的 1-2 个页面，证据足够就立即作答，不要为了穷举而继续检索。",
      `本题工作目录是 ${root}。需要交付文件时，必须调用 write_file，并使用相对路径。`,
      "最终回答应简洁、完整，并严格遵循用户要求的格式；不要自行输出 hb_result 标记。",
    ].join("\n"),
  );
  const scope = new Scope({
    maxSteps: positiveInteger("DSH_MAX_STEPS", 10),
    maxToolCalls: positiveInteger("DSH_MAX_TOOL_CALLS", 16),
    timeoutMs: positiveInteger("DSH_TIMEOUT_MS", 170_000),
  });
  const model = process.env.DSH_MODEL?.trim() || "deepseek-flash";
  const provider = new DeepSeekProvider(
    options.apiKey,
    model,
    completionBaseUrl(options.baseUrl),
  );
  const tools = new ToolRegistry();
  const { outputs } = registerHeadlessTools(tools, root);

  const secrets = sensitiveValues(options.apiKey);
  let answerText: string;
  try {
    answerText = await runGenericAgentLoop(
      { provider, tools, session, scope },
      options.prompt,
    );
  } catch (error) {
    const message = redactSecrets(humanizeError(error), secrets);
    process.stderr.write(`${message}\n`);
    answerText = await rescueAnswer(provider, session, error, secrets);
  }
  const answer = redactSecrets(safeAnswer(answerText, options.apiKey), secrets);
  const tracePath = path.resolve(root, "dsh_trace.jsonl");
  let trace = renderTrace(traceRecords(session, startedAt), options.apiKey);
  trace = redactSecrets(trace, secrets);
  await writeFile(tracePath, trace, { encoding: "utf8", mode: 0o600 });

  const result = {
    answer,
    outputs: outputs().map((file) => ({
      path: file.path,
      content: outputDescription(file, answer),
    })),
    trace: tracePath,
  };
  process.stdout.write(
    `<hb_result>\n${JSON.stringify(result, null, 2)}\n</hb_result>\n`,
  );
}

if (import.meta.url === new URL(process.argv[1] ?? "", "file:").href) {
  try {
    await runHeadless();
  } catch (error) {
    const secret = process.argv[4];
    process.stderr.write(`${redactApiKey(humanizeError(error), secret)}\n`);
    process.exitCode = 1;
  }
}
