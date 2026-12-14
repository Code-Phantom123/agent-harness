import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { redactApiKey } from "./config";
import { mapLlmError } from "./error-mapping";

/** 原始异常只写日志文件，不进入 TUI。 */
export async function writeErrorLog(
  error: unknown,
  context: string,
  secret?: string,
): Promise<void> {
  try {
    const directory = path.resolve(process.cwd(), "logs");
    await mkdir(directory, { recursive: true });
    const detail =
      error instanceof Error ? error.stack ?? error.message : String(error);
    const record =
      typeof error === "object" && error !== null
        ? (error as {
            status?: unknown;
            requestId?: unknown;
            body?: unknown;
            code?: unknown;
            request?: unknown;
          })
        : {};
    const metadata = [
      typeof record.status === "number" ? `status=${record.status}` : "",
      typeof record.requestId === "string" ? `request_id=${record.requestId}` : "",
      typeof record.body === "string"
        ? `body=${record.body.replace(/\s+/g, " ").slice(0, 200)}`
        : "",
      typeof record.code === "string" ? `code=${record.code}` : "",
      typeof record.request === "string"
        ? `request=${record.request.replace(/\s+/g, " ").slice(0, 300)}`
        : "",
    ]
      .filter(Boolean)
      .join(" ");
    const line =
      `[${new Date().toISOString()}] ${context}${metadata ? ` ${metadata}` : ""}\n` +
      `${detail}\n\n`;
    await appendFile(path.join(directory, "errors.log"), redactApiKey(line, secret), {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    // 日志失败不能影响主流程。
  }
}

/** 将常见底层异常压缩成现场可读的一行中文。 */
export function humanizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "SEARCH_NOT_EXECUTED"
  ) {
    return "未执行检索（内部错误）";
  }
  const record =
    typeof error === "object" && error !== null
      ? (error as {
          status?: unknown;
          body?: unknown;
          model?: unknown;
        })
      : {};
  const parsedStatus = /\b(400|401|402|403|404|429|5\d\d)\b/.exec(message)?.[1];
  const status =
    typeof record.status === "number"
      ? record.status
      : parsedStatus
        ? Number(parsedStatus)
        : undefined;
  const body = typeof record.body === "string" ? record.body : message;
  if (status !== undefined) {
    return mapLlmError(
      status,
      body,
      typeof record.model === "string" ? record.model : "unknown",
    );
  }
  if (/(401|402|403|quota|额度)/i.test(message)) return "API 鉴权或额度异常";
  if (/\b429\b/.test(message)) return "请求过频，已重试";
  if (/\b5\d\d\b/.test(message)) return "服务暂不可用，已切换";
  if (/(ENOTFOUND|ETIMEDOUT|ENETUNREACH|fetch failed|网络不可达)/i.test(message)) {
    return "网络不可达，已跳过该源";
  }
  return message.replace(/\s+/g, " ").slice(0, 120);
}
