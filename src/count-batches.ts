import type { BlobInput, EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import { nowIso } from 'cortico/core/util.ts';
import type { QQCountConfig } from './config.ts';
import { EVENT_SOURCE } from './tool-decls.ts';

type Input = Parameters<WorldHost['pushEvent']>[0];

interface Batch {
  entries: { message: boolean; id?: string; text: string; blobs?: BlobInput[] }[];
  messages: number;
  start: number;
  timer?: ReturnType<typeof setTimeout>;
  state: { discarded: boolean };
}

/** 原件已逐条入库。只保留正文与附件句柄，整批投递不再写入单个会话的历史。 */
export class CountBatches {
  private readonly groups = new Map<number, Batch>();

  constructor(
    private readonly host: WorldHost,
    private readonly timezone: string,
    private readonly settings: () => QQCountConfig,
    private readonly active: () => boolean,
  ) {}

  add(group: number, event: Input, stored: EventEnvelope): void {
    const message = event.type === 'qq.message';
    const at = message && typeof event.meta?.receivedAtMs === 'number' ? event.meta.receivedAtMs : Date.now();
    let batch = this.groups.get(group);
    if (!batch) {
      batch = { entries: [], messages: 0, start: at, state: { discarded: false } };
      this.groups.set(group, batch);
    }
    // 独立通知也有超时出口，但不会占用条数或缩短首条正文的等待时间。
    if (message) {
      if (!batch.messages) batch.start = at;
      batch.messages++;
    }
    const mid = event.meta?.ofMessageId ?? event.meta?.message_id;
    batch.entries.push({
      message, id: mid == null ? undefined : String(mid), text: event.text,
      blobs: stored.blobs?.map(({ handle, fallbackText }) => ({ handle, fallbackText })),
    });
    this.check(group, batch);
  }

  pending(group: number): { discarded: boolean } | undefined {
    return this.groups.get(group)?.state;
  }

  recall(group: number, id: string): void {
    const batch = this.groups.get(group);
    if (!batch) return;
    batch.entries = batch.entries.filter(entry => entry.id !== id);
    batch.messages = batch.entries.filter(entry => entry.message).length;
    if (!batch.entries.length) this.discard(group);
  }

  refresh(): void {
    for (const [group, batch] of this.groups) this.check(group, batch);
  }

  private check(group: number, batch: Batch): void {
    clearTimeout(batch.timer);
    const { count, seconds } = this.settings();
    const remaining = batch.start + seconds * 1000 - Date.now();
    if (batch.messages >= count || remaining <= 0) {
      void this.flush(group);
      return;
    }
    batch.timer = setTimeout(() => {
      // 重新读取热配置，特别是控制台切睡眠或延长等待的情况。
      if (this.active() && this.groups.get(group) === batch) this.check(group, batch);
    }, remaining);
  }

  discard(group: number): void {
    const batch = this.groups.get(group);
    if (!batch) return;
    clearTimeout(batch.timer);
    batch.state.discarded = true;
    this.groups.delete(group);
  }

  close(discard: boolean): void {
    for (const group of this.groups.keys()) {
      if (discard) this.discard(group);
      else void this.flush(group);
    }
  }

  async flush(group: number, trigger: 'flush' | 'piggyback' = 'flush'): Promise<void> {
    const batch = this.groups.get(group);
    if (!batch) return;
    // 在第一次 await 前摘掉整批，计时器、点名和下一条消息不会重复取走它。
    this.groups.delete(group);
    clearTimeout(batch.timer);
    const blobs = batch.entries.flatMap(entry => entry.blobs ?? []);
    try {
      await this.host.pushEvent({
        type: 'qq.count',
        source: EVENT_SOURCE,
        ts: nowIso(this.timezone),
        text: batch.entries.map(entry => entry.text).join('\n'),
        meta: { group, count: batch.messages },
        ...(blobs.length ? { blobs } : {}),
      }, { trigger });
    } catch (error) {
      this.host.log.warn('按条数投递失败，原文仍在群历史中', { group, err: String(error) });
    }
  }
}
