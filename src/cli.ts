import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Agent } from "./core/agent";
import { applyDshEnv, loadDshEnv, redactApiKey } from "./core/config";
import { humanizeError, writeErrorLog } from "./core/error-log";
import { DeepSeekProvider, EchoProvider } from "./core/llm";
import { DEFAULT_PRESET, presets } from "./core/preset";
import { Scope } from "./core/scope";
import { DEFAULT_MAX_TOOL_CALLS } from "./core/scope";
import { Session } from "./core/session";
import { SessionLogStore } from "./core/session/store";
import type { LlmProvider } from "./core/types";
import {
  resolveWebSearchProvider,
  resolveWebSearchTool,
} from "./core/tools/websearch/provider";
import { runOnce, runTui } from "./tui/app";
import type { DemoStatusLine } from "./tui/app";
import { ANSI, createRenderer } from "./tui/render";

interface CliOptions {
  once?: string;
  provider: string;
  searchProvider: string;
  preset: string;
  sessionDir?: string;
  maxToolCalls?: number;
  demo?: boolean;
  fresh?: boolean;
  noPrecheck?: boolean;
  verbosePrecheck?: boolean;
}

interface ProviderBundle {
  provider: LlmProvider;
  apiKey?: string;
}

const renderer = createRenderer();
let activeApiKey = process.env.DEEPSEEK_API_KEY?.trim();

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    provider: "echo",
    searchProvider: resolveWebSearchProvider(),
    preset: DEFAULT_PRESET,
  };

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];
    if (!argument) continue;

    if (argument === "--demo") {
      options.demo = true;
      continue;
    }
    if (argument === "--fresh") {
      options.fresh = true;
      continue;
    }
    if (argument === "--no-precheck") {
      options.noPrecheck = true;
      continue;
    }
    if (argument === "--verbose-precheck" || argument === "-v") {
      options.verbosePrecheck = true;
      continue;
    }
    if (argument === "--once") {
      if (!value) throw new Error("--once 缺少查询内容");
      options.once = value;
      index += 1;
      continue;
    }
    if (argument === "--provider") {
      if (!value) throw new Error("--provider 缺少名称");
      options.provider = value;
      index += 1;
      continue;
    }
    if (argument === "--search-provider") {
      if (!value) throw new Error("--search-provider 缺少名称");
      options.searchProvider = value;
      index += 1;
      continue;
    }
    if (argument === "--preset") {
      if (!value) throw new Error("--preset 缺少名称");
      options.preset = value;
      index += 1;
      continue;
    }
    if (argument === "--session") {
      if (!value) throw new Error("--session 缺少目录");
      options.sessionDir = value;
      index += 1;
      continue;
    }
    if (argument === "--max-tool-calls") {
      if (!value) throw new Error("--max-tool-calls 缺少次数");
      const maxToolCalls = Number(value);
      if (!Number.isInteger(maxToolCalls) || maxToolCalls <= 0) {
        throw new Error("--max-tool-calls 必须是正整数");
      }
      options.maxToolCalls = maxToolCalls;
      index += 1;
      continue;
    }
    throw new Error(`未知参数：${argument}`);
  }
  return options;
}

function createProvider(name: string): ProviderBundle {
  if (name === "echo") {
    return { provider: new EchoProvider() };
  }
  if (name === "deepseek") {
    const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("--provider deepseek 需要设置 DEEPSEEK_API_KEY");
    }
    return { provider: new DeepSeekProvider(apiKey), apiKey };
  }
  throw new Error(`未知 provider：${name}`);
}

function providerModel(provider: LlmProvider): string {
  const model = (provider as LlmProvider & { readonly model?: unknown }).model;
  return typeof model === "string" ? `${provider.name}/${model}` : provider.name;
}

function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return path.resolve(input);
}

function createSession(sessionId: string, presetPrompt?: string): Session {
  const basePrompt =
    "你是 dsh 终端助手。先按需调用工具，再基于工具结果简洁作答，不要臆造内容。";
  return new Session(
    sessionId,
    presetPrompt ? `${basePrompt}\n\n${presetPrompt}` : basePrompt,
  );
}

function createAgent(
  session: Session,
  provider: LlmProvider,
  preset: string,
  maxToolCalls: number,
  demo: boolean,
  fresh: boolean,
): Agent {
  return new Agent({
    provider,
    preset,
    session,
    scope: new Scope({ maxSteps: 12, maxToolCalls, timeoutMs: 40_000 }),
    requireEvidence: false,
    enableSpecialResearch: false,
    demo,
    fresh,
  });
}

interface PreflightResult {
  lines: DemoStatusLine[];
  modelName: string;
  modelAvailable: boolean;
  sessionWritable: boolean;
  searchAvailable: boolean;
  searchProvider: string;
}

async function runPreflight(
  sessionDir: string,
  provider: LlmProvider,
): Promise<PreflightResult> {
  const configuredModel =
    (provider as LlmProvider & { readonly model?: unknown }).model;
  const modelName =
    typeof configuredModel === "string" ? configuredModel : provider.name;
  const search = resolveWebSearchTool();
  const [writable, officialSearch, model] = await Promise.all([
    (async () => {
      try {
        await mkdir(sessionDir, { recursive: true, mode: 0o700 });
        await access(sessionDir, fsConstants.W_OK);
        return true;
      } catch {
        return false;
      }
    })(),
    (async () => {
      try {
        await search.tool.run({
          query: "test",
          ori_question: "test",
          count: 1,
          need_content: false,
        });
        return { available: true, text: `搜索 API: ${search.label} ✓` };
      } catch (error) {
        return {
          available: false,
          text: `搜索 API 不可用：${humanizeError(error)}`,
        };
      }
    })(),
    (async () => {
      if (!(provider instanceof DeepSeekProvider)) {
        return { text: "模型: echo ✓", level: "normal" as const, available: true };
      }
      try {
        await provider.preflight();
        return {
          text: `模型: ${provider.model} ✓`,
          level: "normal" as const,
          available: true,
        };
      } catch (error) {
        return {
          text: `模型 ${provider.model} 不可用：${humanizeError(error)}；建议检查 Key 或模型名`,
          level: "error" as const,
          available: false,
        };
      }
    })(),
  ]);
  const lines: DemoStatusLine[] = [
    model,
    {
      text: officialSearch.text,
      level: officialSearch.available ? ("normal" as const) : ("error" as const),
    },
    writable
      ? { text: "session 目录: ✓", level: "normal" as const }
      : { text: "session 目录不可写；建议更换 --session 路径", level: "warning" as const },
  ];
  return {
    lines,
    modelName,
    modelAvailable: model.available,
    sessionWritable: writable,
    searchAvailable: officialSearch.available,
    searchProvider: search.label,
  };
}

function compactPreflight(result: PreflightResult): DemoStatusLine[] {
  const lines: DemoStatusLine[] = [
    {
      text: `模型: ${result.modelName} ${result.modelAvailable ? "✓" : "✗"}`,
      level: result.modelAvailable ? "normal" : "error",
    },
  ];
  if (!result.modelAvailable) {
    lines.push({ text: "⚠ 模型不可用", level: "warning" });
  }
  if (!result.searchAvailable) {
    lines.push({ text: `⚠ ${result.searchProvider} 不可用`, level: "warning" });
  }
  if (!result.sessionWritable) {
    lines.push({ text: "⚠ session 目录不可写", level: "warning" });
  }
  return lines;
}

async function main(): Promise<void> {
  const envResult = await loadDshEnv();
  for (const warning of envResult.warnings) {
    renderer.line(renderer.color(warning, ANSI.yellow));
  }
  if (envResult.apiKey) {
    activeApiKey = envResult.apiKey;
  }
  applyDshEnv(envResult);
  const options = parseArgs(process.argv.slice(2));
  process.env.SEARCH_PROVIDER = resolveWebSearchProvider(options.searchProvider);
  if (options.fresh || options.demo) {
    process.env.DSH_FRESH = "1";
  }
  const preset = presets[options.preset];
  if (!preset) {
    throw new Error(`未知 preset：${options.preset}`);
  }

  const bundle = createProvider(options.provider);
  const sessionRoot = options.sessionDir
    ? expandHome(options.sessionDir)
    : path.join(os.homedir(), ".dsh", "sessions");
  const sessionId = options.sessionDir
    ? createHash("sha256").update(sessionRoot).digest("hex").slice(0, 16)
    : randomBytes(8).toString("hex");
  const sessionDir = path.join(sessionRoot, sessionId);
  const store = new SessionLogStore(sessionDir, sessionId, bundle.apiKey);
  const session = createSession(sessionId, preset.systemPrompt);
  const maxToolCalls =
    options.maxToolCalls ?? preset.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const restored = await store.load(session);
  const preflight = options.noPrecheck
    ? undefined
    : await runPreflight(sessionDir, bundle.provider);
  const demoStatus = options.demo
    ? options.noPrecheck
      ? [{ text: "预检已跳过", level: "warning" as const }]
      : preflight
        ? options.verbosePrecheck
          ? preflight.lines
          : compactPreflight(preflight)
        : undefined
    : undefined;
  const agent = createAgent(
    session,
    bundle.provider,
    options.preset,
    maxToolCalls,
    options.demo === true,
    options.fresh === true || options.demo === true,
  );
  const tuiOptions = {
    agent,
    session,
    sessionStore: store,
    presetName: options.preset,
    providerModel: providerModel(bundle.provider),
    secret: bundle.apiKey,
    restoredCount: restored.restoredCount,
    skippedCount: restored.skippedCount,
    startupWarnings: restored.warnings,
    demo: options.demo,
    demoStatus,
  };

  if (options.once !== undefined) {
    const exitCode = await runOnce(tuiOptions, options.once);
    if (exitCode !== 0) process.exitCode = exitCode;
    return;
  }
  await runTui(tuiOptions);
}

try {
  await main();
} catch (error) {
  await writeErrorLog(error, "cli-startup", activeApiKey);
  renderer.line(
    renderer.color(redactApiKey(humanizeError(error), activeApiKey), ANSI.yellow),
  );
  process.exitCode = 1;
}
