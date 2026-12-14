/** 创建统一识别名称的取消错误。 */
export function createAbortError(message = "已取消"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/** 在异步边界前快速检查取消状态。 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

/** 判断异常是否来自主动取消。 */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
