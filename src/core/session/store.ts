import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { HarnessEvent, Message } from "../types";
import { redactApiKey } from "../config";
import { writeErrorLog } from "../error-log";
import { sanitizeToolHistory } from "./history";
import type { Session } from "./index";

type SessionLogEntry =
  | { ts: string; type: "message"; payload: Message }
  | { ts: string; type: "event"; payload: HarnessEvent };

export interface SessionTurn {
  id: string;
  path: string;
}

export interface RestoreResult {
  restoredCount: number;
  skippedCount: number;
  repairedCount: number;
  warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isMessage(value: unknown): value is Message {
  if (!isRecord(value)) return false;
  const role = value.role;
  return (
    (role === "system" || role === "user" || role === "assistant" || role === "tool") &&
    typeof value.content === "string" &&
    (value.toolCallId === undefined || typeof value.toolCallId === "string")
  );
}

function isHarnessEvent(value: unknown): value is HarnessEvent {
  if (!isRecord(value)) return false;
  const type = value.type;
  return (
    typeof value.seq === "number" &&
    Number.isInteger(value.seq) &&
    (type === "step" || type === "llm" || type === "tool" || type === "final") &&
    typeof value.detail === "string"
  );
}

function parseLogEntry(line: string): SessionLogEntry | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.ts !== "string") return undefined;
  if (parsed.type === "message" && isMessage(parsed.payload)) {
    return { ts: parsed.ts, type: "message", payload: parsed.payload };
  }
  if (parsed.type === "event" && isHarnessEvent(parsed.payload)) {
    return { ts: parsed.ts, type: "event", payload: parsed.payload };
  }
  return undefined;
}

/** 按轮写入 JSONL，并负责启动时回放同一目录中的历史。 */
export class SessionLogStore {
  constructor(
    readonly sessionDir: string,
    readonly sessionId: string,
    private readonly apiKey?: string,
  ) {}

  /** 生成当前轮 UUID 与即将写入的绝对路径。 */
  startTurn(): SessionTurn {
    const id = randomUUID();
    return {
      id,
      path: path.resolve(this.sessionDir, id, "session.jsonl"),
    };
  }

  /** 按文件时间顺序恢复消息与事件。 */
  async load(session: Session): Promise<RestoreResult> {
    const warnings: string[] = [];
    let restoredCount = 0;
    let skippedCount = 0;
    let repairedCount = 0;
    const messages: Message[] = [];
    const events: HarnessEvent[] = [];

    try {
      await mkdir(this.sessionDir, { recursive: true, mode: 0o700 });
      const entries = await readdir(this.sessionDir, { withFileTypes: true });
      const candidatePaths: string[] = [];
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          candidatePaths.push(path.join(this.sessionDir, entry.name));
        }
        if (entry.isDirectory()) {
          candidatePaths.push(path.join(this.sessionDir, entry.name, "session.jsonl"));
        }
      }
      const files = await Promise.all(
        candidatePaths.map(async (filePath) => {
          try {
            const fileStat = await stat(filePath);
            return fileStat.isFile() ? { filePath, mtimeMs: fileStat.mtimeMs } : undefined;
          } catch {
            return undefined;
          }
        }),
      );
      const existingFiles = files.filter(
        (file): file is { filePath: string; mtimeMs: number } => file !== undefined,
      );
      existingFiles.sort(
        (left, right) =>
          left.mtimeMs - right.mtimeMs || left.filePath.localeCompare(right.filePath),
      );

      for (const file of existingFiles) {
        try {
          const content = await readFile(file.filePath, "utf8");
          for (const line of content.split(/\r?\n/)) {
            if (!line.trim()) continue;
            const entry = parseLogEntry(line);
            if (!entry) {
              skippedCount += 1;
              warnings.push(`历史记录格式无效：${file.filePath}`);
              continue;
            }
            restoredCount += 1;
            if (entry.type === "message") {
              messages.push(entry.payload);
            } else {
              events.push(entry.payload);
            }
          }
        } catch (error) {
          warnings.push(`读取历史失败：${file.filePath}：${errorMessage(error)}`);
        }
      }
      const repaired = sanitizeToolHistory(messages);
      repairedCount = repaired.repairedCount;
      if (repaired.repairedCount > 0) {
        warnings.push(`已修复 ${repaired.repairedCount} 处不完整历史`);
        await writeErrorLog(
          new Error(`已修复 ${repaired.repairedCount} 处不完整历史`),
          "history-repair",
          this.apiKey,
        );
      }
      session.restore(repaired.messages, events);
    } catch (error) {
      warnings.push(`读取历史失败：${this.sessionDir}：${errorMessage(error)}`);
    }
    return {
      restoredCount,
      skippedCount,
      repairedCount,
      warnings,
    };
  }

  /** 追加本轮新增消息与事件；调用方负责把失败降级为 warning。 */
  async persistTurn(
    session: Session,
    turn: SessionTurn,
    messageStart: number,
    eventStart: number,
  ): Promise<number> {
    const repaired = sanitizeToolHistory(session.history.slice(messageStart));
    const messages = repaired.messages;
    const events = session.timeline.slice(eventStart);
    const entries: SessionLogEntry[] = [
      ...messages.map((payload) => ({
        ts: new Date().toISOString(),
        type: "message" as const,
        payload,
      })),
      ...events.map((payload) => ({
        ts: new Date().toISOString(),
        type: "event" as const,
        payload,
      })),
    ];
    const content = entries
      .map((entry) => this.redact(JSON.stringify(entry)))
      .join("\n");

    await mkdir(path.dirname(turn.path), { recursive: true, mode: 0o700 });
    await appendFile(turn.path, `${content}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await chmod(turn.path, 0o600);
    if (repaired.repairedCount > 0) {
      await writeErrorLog(
        new Error(`落盘前修复 ${repaired.repairedCount} 处不完整历史`),
        "history-persist-repair",
        this.apiKey,
      );
    }
    return repaired.repairedCount;
  }

  private redact(value: string): string {
    return redactApiKey(value, this.apiKey);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
