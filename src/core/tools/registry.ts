import type { ToolResult, ToolSpec } from "../types";
import { createAbortError, throwIfAborted } from "../abort";

/** 一个工具就是「描述 + 执行体」；执行体只关心参数，出参统一为字符串。 */
export interface Tool {
  spec: ToolSpec;
  run(args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
}

export class ToolNotFoundError extends Error {
  constructor(name: string) {
    super(`未注册的工具：${name}`);
    this.name = "ToolNotFoundError";
  }
}

export class ToolArgsError extends Error {
  constructor(name: string, missing: string[]) {
    super(`工具 ${name} 缺少必填参数：${missing.join(", ")}`);
    this.name = "ToolArgsError";
  }
}

/**
 * 工具注册表：负责登记、列举与安全调用。
 * 调用层统一把异常收束成 ToolResult{ ok:false }，让 agent 循环不会因为单个工具失败而中断。
 */
export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): this {
    if (this.tools.has(tool.spec.name)) {
      throw new Error(`工具重名：${tool.spec.name}`);
    }
    this.tools.set(tool.spec.name, tool);
    return this;
  }

  list(): ToolSpec[] {
    return [...this.tools.values()].map((t) => t.spec);
  }

  async invoke(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    throwIfAborted(signal);
    const tool = this.tools.get(name);
    if (!tool) {
      return { callId: "", name, ok: false, output: new ToolNotFoundError(name).message };
    }

    const missing = tool.spec.required.filter((k) => {
      const v = args[k];
      return v === undefined || v === null || v === "";
    });
    if (missing.length > 0) {
      return { callId: "", name, ok: false, output: new ToolArgsError(name, missing).message };
    }

    try {
      const output = await tool.run(args, signal);
      return { callId: "", name, ok: true, output };
    } catch (err) {
      if (signal?.aborted) {
        throw createAbortError();
      }
      const msg = err instanceof Error ? err.message : String(err);
      return { callId: "", name, ok: false, output: `执行失败：${msg}` };
    }
  }
}
