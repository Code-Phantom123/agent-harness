import { Agent } from "../src/core/agent";
import { loadDshEnv } from "../src/core/config";
import { DeepSeekProvider } from "../src/core/llm";
import { Session } from "../src/core/session";
import { Scope } from "../src/core/scope";
import { getDeepSeekSearchMetrics } from "../src/core/tools/deepseek/tools";

interface CheckRow {
  name: string;
  passed: boolean;
  reason: string;
  duplicateQueries: number;
  rerankLogged: boolean;
}

const env = await loadDshEnv();
if (env.apiKey) process.env.DEEPSEEK_API_KEY = env.apiKey;
const apiKey = process.env.DEEPSEEK_API_KEY;
if (!apiKey) {
  process.stdout.write("DEEPSEEK_API_KEY 未配置\n");
  process.exitCode = 1;
} else {
  const rows: CheckRow[] = [];
  const run = async (
    name: string,
    prompts: string[],
    validate: (answers: string[], session: Session) => { passed: boolean; reason: string },
  ): Promise<void> => {
    const session = new Session(`check-${rows.length + 1}`, "现场联网检索，禁止编造。");
    const agent = new Agent({
      provider: new DeepSeekProvider(apiKey),
      preset: "web-research",
      session,
      scope: new Scope({ maxSteps: 24, maxToolCalls: 40, timeoutMs: 40_000 }),
      requireEvidence: true,
      demo: true,
      fresh: true,
    });
    const answers: string[] = [];
    try {
      for (const prompt of prompts) answers.push(await agent.run(prompt));
    } catch (error) {
      rows.push({
        name,
        passed: false,
        reason: `运行异常：${error instanceof Error ? error.message : String(error)}`,
        duplicateQueries: 0,
        rerankLogged: false,
      });
      return;
    }
    const metrics = getDeepSeekSearchMetrics();
    const queries = session.timeline
      .filter((event) => event.type === "tool" && event.phase === "call")
      .flatMap((event) => {
        const value = event.toolArgs?.query;
        return typeof value === "string" ? [value] : [];
      });
    const duplicateQueries = queries.length - new Set(queries).size;
    const rerankLogged =
      metrics.rerankCount > 0 ||
      session.timeline.some((event) => event.toolOutput?.includes("rerank_score="));
    const requestCount = metrics.searchCount + metrics.fetchCount;
    const validation = validate(answers, session);
    rows.push({
      name,
      passed:
        validation.passed &&
        !queries.some((query) => /(已用|剩余|预算|额度)[^\n]{0,20}\d/.test(query)) &&
        duplicateQueries <= 1 &&
        (requestCount === 0 || rerankLogged),
      reason: validation.reason,
      duplicateQueries,
      rerankLogged,
    });
  };

  await run("考研考公人数", ["2022到2026年考研报名人数"], (answers) => {
    const text = answers[0] ?? "";
    const years = new Set([...text.matchAll(/20(?:22|23|24|25|26)/g)].map((m) => m[0]));
    const datedYears = new Set(
      [...text.matchAll(/发布\s+(20(?:22|23|24|25|26))-/g)].map((match) => match[1] ?? ""),
    );
    return {
      passed: years.size >= 3 && datedYears.size >= 3,
      reason: `年份 ${years.size} 个，date 命中 ${datedYears.size} 个`,
    };
  });
  await run("炮姐来源", ["御坂美琴为什么叫炮姐"], (answers) => {
    const text = answers[0] ?? "";
    return {
      passed: text.includes("正文级") && /rerank_score=([1-9]\.[5-9]|[2-9]\.)/.test(text),
      reason: "检查正文级与 rerank≥1.5",
    };
  });
  await run("G304价格", ["罗技G304 京东价格"], (answers) => {
    const text = answers[0] ?? "";
    return {
      passed: /¥\s*\d+/.test(text) && /(item\.jd\.com|smzdm|manmanbuy)/.test(text),
      reason: "检查价格与比价来源",
    };
  });
  await run("B站热门", ["B站最热门视频"], (answers) => {
    const text = answers[0] ?? "";
    return { passed: (text.match(/^\d+\.\s+/gm) ?? []).length >= 5, reason: "榜单条数" };
  });
  await run("APEC query", ["高市早苗 APEC 各国领导人"], (answers) => {
    const text = answers[0] ?? "";
    return {
      passed: !/(已用|剩余|预算|额度)[^\n]{0,20}\d/.test(text),
      reason: "检查预算文本",
    };
  });
  await run("上下文指代", ["得劲魔法这个梗出自哪部动画", "我记得里面有猫妈妈"], (answers) => {
    const second = answers[1] ?? "";
    return {
      passed: second.includes("得劲魔法") && second.includes("猫妈妈"),
      reason: "第二轮检索过程检查实体绑定",
    };
  });
  await run("图片检索", ["奶娃捧腹大笑的图片链接"], (answers) => {
    const text = answers[0] ?? "";
    return {
      passed: /图片链接：https?:\/\//.test(text),
      reason: "检查 image_url 图片链接",
    };
  });
  await run("培养方案", ["岭南师范学院 数据爬虫 学分"], (answers) => ({
    passed: (answers[0] ?? "").includes("需要学院培养方案原文"),
    reason: "检查培养方案失败姿态",
  }));

  process.stdout.write(
    [
      "| 用例 | 通过 | 重复 query | rerank 日志 | 原因 |",
      "| --- | --- | ---: | --- | --- |",
      ...rows.map(
        (row) =>
          `| ${row.name} | ${row.passed ? "是" : "否"} | ${row.duplicateQueries} | ` +
          `${row.rerankLogged ? "是" : "否"} | ${row.reason} |`,
      ),
    ].join("\n") + "\n",
  );
  if (rows.some((row) => !row.passed)) process.exitCode = 1;
}
