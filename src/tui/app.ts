import * as readline from "node:readline";
import type { Agent } from "../core/agent";
import { redactApiKey } from "../core/config";
import { humanizeError, writeErrorLog } from "../core/error-log";
import type { Session } from "../core/session";
import type { SessionLogStore, SessionTurn } from "../core/session/store";
import type { HarnessEvent } from "../core/types";
import { DSH_BANNER } from "./banner";
import { ANSI, createRenderer } from "./render";
import type { Renderer } from "./render";
import { getDeepSeekSearchMetrics } from "../core/tools/deepseek/tools";
import { getSerperSearchMetrics } from "../core/tools/serper/tools";

const BANNER_WIDTH = 20;

export interface TuiOptions {
  agent: Agent;
  session: Session;
  sessionStore: SessionLogStore;
  presetName: string;
  providerModel: string;
  secret?: string;
  restoredCount?: number;
  skippedCount?: number;
  startupWarnings?: readonly string[];
  demo?: boolean;
  demoStatus?: readonly DemoStatusLine[];
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}

export interface DemoStatusLine {
  text: string;
  level: "normal" | "warning" | "error";
}

type TuiInput = NodeJS.ReadStream & {
  setRawMode?(mode: boolean): void;
};

function formatToolArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return "{}";
  try {
    return JSON.stringify(args).replace(/":/g, '": ').replace(/,"/g, ', "');
  } catch {
    return "<参数无法序列化>";
  }
}

/** 将一条结构化事件实时渲染到终端。 */
export function renderHarnessEvent(
  renderer: Renderer,
  event: HarnessEvent,
  secret?: string,
): void {
  if (event.type === "tool" && event.phase === "call") {
    const toolName = event.toolName ?? "unknown";
    const line = redactApiKey(`● ${toolName} ${formatToolArgs(event.toolArgs)}`, secret);
    renderer.line(renderer.color(renderer.truncate(line), ANSI.yellow));
    return;
  }

  if (event.type === "tool" && event.phase === "result") {
    const durationMs = Math.round(event.durationMs ?? 0);
    const toolName = event.toolName ?? "unknown";
    const durationLine = `● ${toolName} · ${durationMs} ms`;
    renderer.line(
      event.toolOk
        ? renderer.color(durationLine, ANSI.gray)
        : renderer.color(durationLine, ANSI.red),
    );
    if (!event.toolOk) {
      const reason = redactApiKey(event.toolOutput ?? event.detail, secret);
      for (const line of renderer.wrap(reason)) {
        renderer.line(renderer.color(line, ANSI.red));
      }
    }
    return;
  }

  if (event.type === "final") {
    const answer = event.content ?? "";
    const outcome = event.outcome ?? "ok";
    const failed = outcome === "no_evidence";
    renderer.line();
    if (answer !== "") {
      renderer.lines(renderer.wrap(answer));
    }
    renderer.line();
    if (outcome === "no_evidence") {
      renderer.line(renderer.color("已检索但未获取", ANSI.gray));
    } else if (outcome === "conflict") {
      renderer.line(renderer.color("本轮完成（证据存在冲突）", ANSI.yellow));
    } else {
      renderer.line(renderer.color("本轮完成", ANSI.green));
    }
  }
}

function renderHeader(renderer: Renderer, options: TuiOptions): void {
  renderer.lines([
    ...DSH_BANNER.map((line) =>
      renderer.color(line.padEnd(BANNER_WIDTH), ANSI.boldCyan),
    ),
    "",
    "- agent-harness",
    "/help 帮助 · Esc 取消 · Ctrl+C 取消或退出",
    ...(options.demoStatus ?? []).map((line) =>
      renderer.color(
        line.text,
        line.level === "error"
          ? ANSI.red
          : line.level === "warning"
            ? ANSI.yellow
            : ANSI.gray,
      ),
    ),
  ]);
  renderer.separator();
}

function renderStatus(renderer: Renderer, options: TuiOptions, sessionJsonlPath: string): void {
  const pending = options.session.drain().length;
  const statusLine =
    renderer.color(
      renderer.truncate(
        `${options.providerModel} · 策略: ${options.presetName} · 待处理 ${pending}`,
      ),
      ANSI.gray,
    );
  const yceLine = ["/yce:", sessionJsonlPath].join(" ");
  renderer.lines([
    "━".repeat(renderer.columns),
    statusLine,
    "",
    yceLine,
  ]);
}

function renderStartupNotes(renderer: Renderer, options: TuiOptions): void {
  if ((options.restoredCount ?? 0) > 0) {
    renderer.line(
      renderer.color(`已恢复 ${options.restoredCount} 条历史`, ANSI.gray),
    );
  }
  if ((options.skippedCount ?? 0) > 0) {
    renderer.line(
      renderer.color(`已跳过 ${options.skippedCount} 条损坏历史`, ANSI.yellow),
    );
  }
  for (const warning of options.startupWarnings ?? []) {
    renderer.line(renderer.color(warning, ANSI.yellow));
  }
}

function subscribeSession(
  renderer: Renderer,
  session: Session,
  secret?: string,
): () => void {
  return session.onEvent(() => {
    for (const event of session.drain()) {
      renderHarnessEvent(renderer, event, secret);
    }
  });
}

async function runRound(
  renderer: Renderer,
  options: TuiOptions,
  task: string,
  signal: AbortSignal,
): Promise<"ok" | "cancelled" | "failed" | "no_evidence" | "conflict" | "not_executed"> {
  const timeoutSignal = AbortSignal.timeout(40_000);
  const requestSignal = AbortSignal.any([signal, timeoutSignal]);
  try {
    const answer = await options.agent.run(task, requestSignal);
    const final = [...options.session.timeline]
      .reverse()
      .find((event) => event.type === "final");
    if (final?.outcome === "no_evidence") return "no_evidence";
    if (final?.outcome === "conflict") return "conflict";
    return answer.replace(/^[\s*_`]+/, "").startsWith("未能检索到可靠信息")
      ? "no_evidence"
      : "ok";
  } catch (error) {
    await writeErrorLog(error, "agent-round", options.secret);
    if (signal.aborted) {
      renderer.line(renderer.color("已取消", ANSI.yellow));
      return "cancelled";
    }
    if (timeoutSignal.aborted) {
      renderer.line(
        renderer.color("本轮超过 40 秒，已中止并保留已获取信息", ANSI.yellow),
      );
      return "failed";
    }
    if (
      typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "SEARCH_NOT_EXECUTED"
    ) {
      renderer.line(renderer.color("未执行检索（内部错误）", ANSI.red));
      return "not_executed";
    }
    const message = humanizeError(error);
    renderer.line(
      renderer.color(
        renderer.truncate(`运行失败：${redactApiKey(message, options.secret)}`),
        ANSI.red,
      ),
    );
    return "failed";
  }
}

async function persistTurn(
  renderer: Renderer,
  options: TuiOptions,
  turn: SessionTurn,
  messageStart: number,
  eventStart: number,
): Promise<void> {
  const repairedCount = options.session.repairToolHistory();
  if (repairedCount > 0) {
    await writeErrorLog(
      new Error(`落盘前修复 ${repairedCount} 处不完整历史`),
      "history-persist-repair",
      options.secret,
    );
    renderer.line(
      renderer.color(`已修复 ${repairedCount} 处不完整历史`, ANSI.yellow),
    );
  }
  try {
    const persistedRepairCount = await options.sessionStore.persistTurn(
      options.session,
      turn,
      messageStart,
      eventStart,
    );
    if (persistedRepairCount > repairedCount) {
      renderer.line(
        renderer.color(
          `已修复 ${persistedRepairCount - repairedCount} 处不完整历史`,
          ANSI.yellow,
        ),
      );
    }
  } catch (error) {
    await writeErrorLog(error, "session-persist", options.secret);
    renderer.line(
      renderer.color(
        renderer.truncate(
          `落盘失败：${redactApiKey(humanizeError(error), options.secret)}`,
        ),
        ANSI.yellow,
      ),
    );
  }
}

function renderRoundStats(
  renderer: Renderer,
  session: Session,
  eventStart: number,
  elapsedMs: number,
): void {
  const events = session.timeline.slice(eventStart);
  const toolCalls = events.filter(
    (event) => event.type === "tool" && event.phase === "result",
  ).length;
  const finalContent =
    events.filter((event) => event.type === "final").at(-1)?.content ?? "";
  const evidenceSection = finalContent.includes("\n依据：\n")
    ? finalContent.split("\n依据：\n").at(-1)?.split("\n\n检索过程：")[0] ?? ""
    : "";
  const citations = evidenceSection.match(/^\[\d+\].*$/gm) ?? [];
  const rankingSources =
    citations.length === 0 && finalContent.includes("数据来源：")
      ? finalContent.match(/^\d+\.\s+/gm) ?? []
      : [];
  const sourceCount = citations.length + rankingSources.length;
  const weakCount = citations.filter((line) => line.includes("摘要级")).length;
  const strongCount = Math.max(0, sourceCount - weakCount);
  renderer.line(
    renderer.color(
      `耗时 ${Math.round(elapsedMs)} ms · 工具调用 ${toolCalls} · ` +
        `来源 ${sourceCount}（正文级 ${strongCount} / 摘要级 ${weakCount}）`,
      ANSI.gray,
    ),
  );
}

function renderSearchMetrics(renderer: Renderer): void {
  const metrics = getDeepSeekSearchMetrics();
  if (metrics.searchCount > 0 || metrics.fetchCount > 0) {
    const average =
      metrics.rerankCount > 0 ? metrics.rerankTotal / metrics.rerankCount : 0;
    renderer.line(
      renderer.color(
        `DeepSeek search=${metrics.searchCount} fetch=${metrics.fetchCount} ` +
          `成功=${metrics.successCount} 计费=${metrics.billedCount} ` +
          `平均rerank=${average.toFixed(2)} 正文级=${metrics.bodyEvidenceCount} ` +
          `摘要级=${metrics.summaryEvidenceCount}`,
        ANSI.gray,
      ),
    );
  }
  const serper = getSerperSearchMetrics();
  if (serper.searchCount > 0) {
    renderer.line(
      renderer.color(
        `Serper search=${serper.searchCount} 成功=${serper.successCount} ` +
          `结果=${serper.resultCount} 摘要级=${serper.summaryEvidenceCount} ` +
          `展示级=${serper.displayEvidenceCount}`,
        ANSI.gray,
      ),
    );
  }
}

/** 非交互模式：跑完一轮后一次性输出完整界面文本。 */
export async function runOnce(options: TuiOptions, task: string): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const renderer = createRenderer(stdout);
  const unsubscribe = subscribeSession(renderer, options.session, options.secret);
  const controller = new AbortController();
  const turn = options.sessionStore.startTurn();

  renderHeader(renderer, options);
  renderStartupNotes(renderer, options);
  renderer.line(`> ${task}`);
  if (options.demo) {
    renderer.line(renderer.color("正在联网检索…", ANSI.gray));
  }
  const messageStart = options.session.history.length;
  const eventStart = options.session.timeline.length;
  const startedAt = performance.now();
  const result = await runRound(renderer, options, task, controller.signal);
  if (result !== "ok" && result !== "cancelled") {
    await writeErrorLog(
      new Error(`本轮终态：${result}`),
      `round-outcome:${result}`,
      options.secret,
    );
  }
  const elapsedMs = performance.now() - startedAt;
  await persistTurn(renderer, options, turn, messageStart, eventStart);
  renderRoundStats(renderer, options.session, eventStart, elapsedMs);
  renderSearchMetrics(renderer);
  renderStatus(renderer, options, turn.path);
  unsubscribe();
  if (result === "no_evidence") return 2;
  if (result === "conflict") return 3;
  if (result === "not_executed") return 4;
  if (result === "failed") return 1;
  return 0;
}

/** readline 交互模式，按键取消依赖 keypress 与 raw mode。 */
export async function runTui(options: TuiOptions): Promise<void> {
  const stdout = options.stdout ?? process.stdout;
  const stdin = (options.stdin ?? process.stdin) as TuiInput;
  const renderer = createRenderer(stdout);
  const unsubscribe = subscribeSession(renderer, options.session, options.secret);
  const terminal = stdin.isTTY === true && stdout.isTTY === true;
  const rl = readline.createInterface({
    input: stdin,
    output: stdout,
    terminal,
  });

  readline.emitKeypressEvents(stdin, rl);
  const wasRaw = stdin.isRaw === true;
  if (stdin.isTTY === true) stdin.setRawMode?.(true);

  let running = false;
  let activeController: AbortController | undefined;
  let lastCtrlCAt = 0;
  let closed = false;
  let lastFailedTask: string | undefined;
  let currentTurn = options.sessionStore.startTurn();
  const handleKeypress = (_text: string, key: { name?: string }): void => {
    if (key.name === "escape" && activeController && !activeController.signal.aborted) {
      activeController.abort();
    }
    if (key.name === "r" && !running && lastFailedTask) {
      const retryTask = lastFailedTask;
      lastFailedTask = undefined;
      void handleLine(retryTask);
    }
  };

  const prompt = (): void => {
    if (!closed) rl.prompt(true);
  };

  const printChrome = (): void => {
    renderStatus(renderer, options, currentTurn.path);
    renderer.line();
  };

  const showHelp = (): void => {
    renderer.line("命令：");
    renderer.line("/help  显示帮助");
    renderer.line("/exit  退出");
    renderer.line("Esc    取消当前轮次");
    renderer.line("Ctrl+C 第一次提示，2 秒内再次按下退出");
  };

  const finish = (): void => {
    if (closed) return;
    closed = true;
    unsubscribe();
    stdin.off("keypress", handleKeypress);
    if (stdin.isTTY === true) stdin.setRawMode?.(wasRaw);
    rl.close();
    stdin.pause();
  };

  const handleCtrlC = (): void => {
    const now = Date.now();
    if (lastCtrlCAt !== 0 && now - lastCtrlCAt <= 2_000) {
      finish();
      return;
    }

    lastCtrlCAt = now;
    if (activeController && !activeController.signal.aborted) {
      activeController.abort();
    }
    renderer.clearLine();
    renderer.line(renderer.color("再按一次退出", ANSI.yellow));
    if (!running) {
      renderer.line();
      prompt();
    }
  };

  const handleLine = async (input: string): Promise<void> => {
    if (running) {
      renderer.line(renderer.color("当前轮次运行中，请按 Esc 取消", ANSI.yellow));
      return;
    }

    const command = input.trim();
    if (command === "/exit") {
      finish();
      return;
    }
    if (command === "/help") {
      showHelp();
      printChrome();
      prompt();
      return;
    }
    if (command.startsWith("/")) {
      renderer.line(renderer.color(`未知命令：${command}，输入 /help 查看帮助`, ANSI.yellow));
      printChrome();
      prompt();
      return;
    }
    if (command === "") {
      prompt();
      return;
    }

    running = true;
    activeController = new AbortController();
    const turn = currentTurn;
    const messageStart = options.session.history.length;
    const eventStart = options.session.timeline.length;
    if (options.demo) {
      renderer.line(renderer.color("正在联网检索…", ANSI.gray));
    }
    const startedAt = performance.now();
    const result = await runRound(renderer, options, input, activeController.signal);
    const elapsedMs = performance.now() - startedAt;
    lastFailedTask =
      result === "failed" || result === "no_evidence" || result === "not_executed"
        ? input
        : undefined;
    if (result !== "ok" && result !== "cancelled") {
      await writeErrorLog(
        new Error(`本轮终态：${result}`),
        `round-outcome:${result}`,
        options.secret,
      );
    }
    await persistTurn(renderer, options, turn, messageStart, eventStart);
    activeController = undefined;
    running = false;
    renderRoundStats(renderer, options.session, eventStart, elapsedMs);
    renderSearchMetrics(renderer);
    if (lastFailedTask) {
      renderer.line(renderer.color("按 R 重试同一问题", ANSI.yellow));
    }
    printChrome();
    currentTurn = options.sessionStore.startTurn();
    prompt();
  };

  renderHeader(renderer, options);
  renderStartupNotes(renderer, options);
  rl.setPrompt("> ");
  rl.prompt();

  rl.on("line", (line) => {
    void handleLine(line);
  });
  rl.on("SIGINT", handleCtrlC);
  stdin.on("keypress", handleKeypress);

  await new Promise<void>((resolve) => {
    rl.once("close", resolve);
  });
  unsubscribe();
  stdin.off("keypress", handleKeypress);
  if (stdin.isTTY === true) stdin.setRawMode?.(wasRaw);
}
