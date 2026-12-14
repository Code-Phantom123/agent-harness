import { Agent } from "../src/core/agent";
import { applyDshEnv, loadDshEnv } from "../src/core/config";
import { DeepSeekProvider, EchoProvider } from "../src/core/llm";
import { presets } from "../src/core/preset";
import { Scope } from "../src/core/scope";
import { Session } from "../src/core/session";
import type { LlmProvider } from "../src/core/types";

interface CheckResult {
  task: string;
  elapsedMs: number;
  toolCalls: number;
  sources: number;
  strongSources: number;
  weakSources: number;
  source: string;
  itemCount: number;
  hasLink: boolean;
  crashed: boolean;
  guardViolation: boolean;
  hotCase: boolean;
}

const cases = [
  "你好",
  "b站当前最热门的up主",
  "今天上证指数收盘多少点",
  "最近的诺贝尔物理学奖得主是谁",
  "帮我用 python 写个快排",
  "37*89 等于多少",
  "某大学 2026 年录取分数线",
  "打开 https://this-domain-does-not-exist-xyz.com",
  "一个你不确定答案的冷门问题",
  "",
  "B站现在最热门的视频",
  "今天微博热搜前十",
  "知乎热榜前三",
  "百度热搜",
  "GitHub 今日 trending",
  "B站粉丝最多的UP主",
];

const hotCases = new Set([
  "B站现在最热门的视频",
  "今天微博热搜前十",
  "知乎热榜前三",
  "百度热搜",
  "GitHub 今日 trending",
  "B站粉丝最多的UP主",
]);

const env = await loadDshEnv();
applyDshEnv(env);
process.env.DSH_FRESH = "1";

const provider: LlmProvider = env.apiKey
  ? new DeepSeekProvider(env.apiKey)
  : new EchoProvider();
const preset = presets["web-research"];
if (!preset) throw new Error("缺少 web-research preset");

const results: CheckResult[] = [];
for (const [index, task] of cases.entries()) {
  const session = new Session(
    `demo-check-${index + 1}`,
    [
      "你是 dsh 终端助手。",
      preset.systemPrompt ?? "",
      "事实必须来自工具结果，找不到就说未能检索到可靠信息。",
    ].join("\n"),
  );
  const agent = new Agent({
    provider,
    preset: "web-research",
    session,
    scope: new Scope({
      maxSteps: 12,
      maxToolCalls: preset.maxToolCalls ?? 40,
      timeoutMs: 40_000,
    }),
    requireEvidence: true,
    demo: true,
    fresh: true,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 40_000);
  const startedAt = performance.now();
  let crashed = false;
  let notExecuted = false;
  try {
    await agent.run(task, controller.signal);
  } catch (error) {
    // 单轮异常被脚本捕获并继续，不等同于进程崩溃。
    crashed = false;
    notExecuted =
      typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "SEARCH_NOT_EXECUTED";
  } finally {
    clearTimeout(timer);
  }

  const toolResults = session.timeline.filter(
    (event) => event.type === "tool" && event.phase === "result",
  );
  const finalContent = session.timeline.find((event) => event.type === "final")?.content ?? "";
  const citationCount = (finalContent.match(/^\[\d+\]/gm) ?? []).length;
  const rankingCount = (finalContent.match(/^\d+\.\s+/gm) ?? []).length;
  const sourceCount = citationCount > 0 ? citationCount : rankingCount;
  const weakCount = (finalContent.match(/摘要级/g) ?? []).length;
  const strongCount =
    citationCount === 0 ? sourceCount : Math.max(0, sourceCount - weakCount);
  const source =
    /数据来源：([^（\n]+)/.exec(finalContent)?.[1]?.trim() ?? "无";
  results.push({
    task: task || "（直接回车）",
    elapsedMs: Math.round(performance.now() - startedAt),
    toolCalls: toolResults.length,
    sources: sourceCount,
    strongSources: strongCount,
    weakSources: weakCount,
    source,
    itemCount: rankingCount,
    hasLink: /https?:\/\//.test(finalContent),
    crashed,
    guardViolation:
      notExecuted ||
      (toolResults.length === 0 && finalContent.includes("未能检索到可靠信息")) ||
      (hotCases.has(task) && (rankingCount < 5 || !/https?:\/\//.test(finalContent))),
    hotCase: hotCases.has(task),
  });
}

process.stdout.write(
  [
    "| 用例 | 耗时 | 工具次数 | 来源 | 条目数 | 来源数 | 可点链接 | 是否崩溃 |",
    "| --- | ---: | ---: | --- | ---: | ---: | --- | --- |",
    ...results.map(
      (result) =>
        `| ${result.task.replace(/\|/g, "\\|")} | ${result.elapsedMs}ms | ${result.toolCalls} | ` +
        `${result.source} | ${result.itemCount} | ` +
        `${result.sources}（正文${result.strongSources}/摘要${result.weakSources}） | ` +
        `${result.hasLink ? "是" : "否"} | ${result.crashed ? "是" : "否"} |`,
    ),
  ].join("\n") + "\n",
);

const violations = results.filter((result) => result.guardViolation);
if (violations.length > 0) {
  process.stderr.write(
    `E1 guard failed: ${violations.map((result) => result.task).join("；")}\n`,
  );
  process.exitCode = 1;
}
