/**
 * 作用域（scope）：给一次 agent 运行划出预算边界。
 * 没有预算的循环就是死循环，这里用「步数 / 工具调用次数 / 截止时间」三个闸门兜住。
 */
export interface ScopeLimits {
  maxSteps: number;
  maxToolCalls: number;
  timeoutMs: number;
}

export const DEFAULT_MAX_TOOL_CALLS = 8;

export class ScopeExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScopeExceededError";
  }
}

export class Scope {
  private steps = 0;
  private toolCalls = 0;
  private turnStartedAt: number;

  constructor(
    readonly limits: ScopeLimits,
    private readonly clock: () => number = Date.now,
  ) {
    this.turnStartedAt = this.clock();
  }

  /** 每次用户提交或 R 重试都开启独立预算窗口。 */
  resetTurn(): void {
    this.steps = 0;
    this.toolCalls = 0;
    this.turnStartedAt = this.clock();
  }

  tickStep(): number {
    this.steps += 1;
    if (this.steps > this.limits.maxSteps) {
      throw new ScopeExceededError(`超过最大步数 ${this.limits.maxSteps}`);
    }
    const remainingMs = this.limits.timeoutMs - this.elapsedMs;
    if (remainingMs <= 0) {
      throw new ScopeExceededError(`超过最长运行时间 ${this.limits.timeoutMs} ms`);
    }
    return this.steps;
  }

  tickToolCall(): number {
    this.toolCalls += 1;
    if (this.toolCalls > this.limits.maxToolCalls) {
      throw new ScopeExceededError(`超过最大工具调用次数 ${this.limits.maxToolCalls}`);
    }
    return this.toolCalls;
  }

  /** 在不超过预算的前提下消费多次调用，返回实际放行的数量。 */
  consumeToolCalls(count: number): number {
    const accepted = Math.min(Math.max(0, Math.floor(count)), this.remainingToolCalls);
    this.toolCalls += accepted;
    return accepted;
  }

  get remainingToolCalls(): number {
    return Math.max(0, this.limits.maxToolCalls - this.toolCalls);
  }

  get used(): { steps: number; toolCalls: number } {
    return { steps: this.steps, toolCalls: this.toolCalls };
  }

  get elapsedMs(): number {
    return this.clock() - this.turnStartedAt;
  }
}
