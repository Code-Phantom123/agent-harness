import { Agent } from "./core/agent";
import { createProviderFromEnv } from "./core/llm";
import { Scope } from "./core/scope";
import { Session } from "./core/session";
import { createRenderer } from "./tui/render";

const TOOL_LABEL = {
  step: "step ",
  llm: "llm  ",
  tool: "tool ",
  final: "final",
} as const;
const renderer = createRenderer();

const session = new Session(
  "sess_exp3_demo",
  "你是 dsh 的最小实现：先用工具取信息，再基于信息作答，不要臆造内容。",
);

const scope = new Scope({ maxSteps: 4, maxToolCalls: 3, timeoutMs: 30_000 });

const agent = new Agent({
  provider: createProviderFromEnv(),
  preset: "web-research",
  session,
  scope,
});
const tools = agent.deps.tools;

const task = "请抓取 https://example.com 并概括这个页面在讲什么";

renderer.line("=== dsh 最小 core · demo ===");
renderer.line(`provider = ${agent.providerName}   工具 = ${tools.list().map((t) => t.name).join(", ")}`);
renderer.line(
  `scope    = steps<=${scope.limits.maxSteps}, toolCalls<=${scope.limits.maxToolCalls}, timeout=${scope.limits.timeoutMs}ms`,
);
renderer.line("");

const answer = await agent.run(task);

renderer.line("=== 事件时间线 ===");
for (const e of session.timeline) {
  renderer.line(`#${String(e.seq).padStart(2, "0")} [${TOOL_LABEL[e.type]}] ${e.detail}`);
}

renderer.line("");
renderer.line("=== 最终回答 ===");
renderer.line(answer);
renderer.line("");
renderer.line(
  `=== 统计 === 消息 ${session.snapshot().messages} 条，步数 ${scope.used.steps}，工具调用 ${scope.used.toolCalls} 次，耗时 ${scope.elapsedMs} ms`,
);
