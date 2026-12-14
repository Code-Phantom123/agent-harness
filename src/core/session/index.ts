import type { HarnessEvent, HarnessEventType, Message } from "../types";
import { sanitizeToolHistory } from "./history";

/**
 * 会话：消息序列 + 事件时间线。
 * 消息序列给模型看，事件时间线给人看；两者用同一个 seq 递增，便于对照排查。
 */
export class Session {
  private readonly messages: Message[] = [];
  private readonly events: HarnessEvent[] = [];
  private readonly pendingEvents: HarnessEvent[] = [];
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private seq = 0;

  constructor(
    readonly id: string,
    systemPrompt: string,
    readonly createdAt = new Date(),
  ) {
    this.messages.push({ role: "system", content: systemPrompt });
  }

  append(message: Message): void {
    this.messages.push(message);
  }

  record(
    type: HarnessEventType,
    detail: string,
    metadata: Omit<HarnessEvent, "seq" | "type" | "detail"> = {},
  ): HarnessEvent {
    this.seq += 1;
    const event: HarnessEvent = { seq: this.seq, type, detail, ...metadata };
    this.events.push(event);
    this.pendingEvents.push(event);
    for (const listener of [...this.listeners]) {
      listener(event);
    }
    return event;
  }

  /** 订阅实时事件，返回取消订阅函数。 */
  onEvent(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 消费尚未处理的事件，返回后清空待处理队列。 */
  drain(): HarnessEvent[] {
    const drained = [...this.pendingEvents];
    this.pendingEvents.length = 0;
    return drained;
  }

  /** 从落盘记录恢复历史，不触发监听器，也不进入待消费队列。 */
  restore(messages: readonly Message[], events: readonly HarnessEvent[]): void {
    this.messages.push(...messages);
    this.events.push(...events);
    for (const event of events) {
      this.seq = Math.max(this.seq, event.seq);
    }
  }

  /** 清理内存中的孤儿或末尾不完整 tool_calls，返回修复处数。 */
  repairToolHistory(): number {
    const [systemMessage, ...rest] = this.messages;
    const repaired = sanitizeToolHistory(rest);
    const nextMessages =
      systemMessage?.role === "system"
        ? [systemMessage, ...repaired.messages]
        : repaired.messages;
    this.messages.splice(0, this.messages.length, ...nextMessages);
    return repaired.repairedCount;
  }

  get history(): readonly Message[] {
    return this.messages;
  }

  get timeline(): readonly HarnessEvent[] {
    return this.events;
  }

  snapshot(): { id: string; messages: number; events: number; seq: number } {
    return {
      id: this.id,
      messages: this.messages.length,
      events: this.events.length,
      seq: this.seq,
    };
  }
}
