/**
 * 群聊投递模式。四档,全局一套(`worlds.qq2.mode`),只作用于**群**会话。
 *
 * core 的 `TriggerMode` 是「这一条事件怎么投」,模式是「这个 World 在群里的总策略」:
 * 收到一条群事件时,由 `planDelivery` 把它翻成一次投递决定。纯函数,好单测。
 *
 * 旧配置里的 `focus`（立即唤醒）已与 `batch`（攒批）合并，通过 `normalizeQQMode` 平滑兼容。
 *
 * `digest`(压缩)与 `count`(按条数)都先攒消息。
 * plan 里的 `accumulate: true` 是给包装器看的信号——这条交给账本,窗口到点再由
 * World 折成一份摘要投出去。
 */
import type { EventEnvelope, TriggerMode } from 'cortico/core/types.ts';

export type QQMode = 'batch' | 'count' | 'digest' | 'sleep';

export const QQ_MODES = ['batch', 'count', 'digest', 'sleep'] as const satisfies readonly QQMode[];

export const DEFAULT_MODE: QQMode = 'batch';

export function isQQMode(value: unknown): value is QQMode {
  return typeof value === 'string' && (QQ_MODES as readonly string[]).includes(value);
}

/** 识别合法模式，并把旧版 `focus` 平滑映射到 `batch`。 */
export function normalizeQQMode(value: unknown): QQMode | undefined {
  if (isQQMode(value)) return value;
  if (value === 'focus') return 'batch';
  return undefined;
}

export interface Conv {
  kind: 'group' | 'private';
  id: number;
}

/** 事件所属会话;读不出(不是会话事件)返回 null。 */
export function convOf(event: Pick<EventEnvelope, 'meta'>): Conv | null {
  const raw = event.meta?.conv as Partial<Conv> | undefined;
  if (!raw || (raw.kind !== 'group' && raw.kind !== 'private') || raw.id === undefined) return null;
  const id = Number(raw.id);
  if (!Number.isFinite(id)) return null;
  return { kind: raw.kind, id };
}

export interface DeliveryPlan {
  /** false = 仅落库,不进投递队列(睡眠、压缩)。 */
  deliver: boolean;
  /** 指定时覆盖调用方给的 trigger。 */
  trigger?: TriggerMode;
  /** true = 这条要先并进压缩窗口,到点再折成摘要(与 deliver:false 同时出现)。 */
  accumulate?: boolean;
  /** 仅落库，按群攒齐原文后再投递。 */
  count?: boolean;
}

/** 判断投递时用得上的、事件本身带的信息。 */
export interface DeliveryContext {
  /** 这条是**点名找她**的（群里被@、引用回复她的消息、或戳她）。各档下都会立刻唤醒她。 */
  mention?: boolean;
}

/**
 * 一次投递决定。私聊与非会话事件不受模式影响。
 *
 * - `batch`: 群消息走短合批（安静一会儿合并一批给她）；被@、引用回复她或戳她时立刻投递(`flush`)。
 * - `count`: 各群按条数或最长等待时间投递原文。
 * - `digest`: 群里的消息**先攒着**(只落库 + 进账本),周期到了由 World 折成一份摘要投一次;
 *   被@、引用回复她或戳她时仍然立刻叫醒她。私聊照旧。
 * - `sleep`: 群里的每一条都只落库,不投递也不进队列 —— 醒来没有积压。
 *   **例外:被@、引用回复她或戳她时仍然叫醒她**(`mention`)。
 */
export function planDelivery(mode: QQMode, conv: Conv | null, ctx: DeliveryContext = {}): DeliveryPlan {
  if (!conv || conv.kind !== 'group') return { deliver: true };
  if (mode === 'count') {
    return ctx.mention ? { deliver: true, trigger: 'flush' } : { deliver: false, count: true };
  }
  if (mode === 'sleep') return ctx.mention ? { deliver: true, trigger: 'flush' } : { deliver: false };
  if (mode === 'digest') {
    return ctx.mention
      ? { deliver: true, trigger: 'flush' }
      : { deliver: false, accumulate: true };
  }
  return ctx.mention ? { deliver: true, trigger: 'flush' } : { deliver: true };
}

/** 模式名(给控制台徽标与工具回执用)。 */
export const MODE_LABEL: Record<QQMode, string> = {
  batch: '攒批',
  count: '按条数',
  digest: '压缩',
  sleep: '睡眠',
};

/** 工具回执里当场把规矩说给她:各种模式各自意味着什么。 */
export const MODE_RECEIPT: Record<QQMode, string> = {
  batch: '群里的消息会短时间合批再给你；有人直接@你、引用回复你或戳你时会立刻叫醒你。私聊不受影响。',
  count: '各群单独攒原文，凑够条数或从首条等到时限就投递。有人@你、引用回复你或戳你时立刻叫醒你，并带上同群已攒的消息。私聊不受影响。',
  digest:
    '群里的消息先攒着,到周期后折成一份摘要给你一次(摘要里每条只留开头,细节用 qq2_read_history 翻);'
    + '**有人直接@你、引用回复你或戳你时仍然立刻叫醒你**。私聊也不受影响。周期可以在控制台改,调 qq2_mode 时带上 minutes 也能改。',
  sleep:
    '群里的消息只记进事件库,不叫醒你,也不会攒着等你醒来;想看用 qq2_read_history 自己翻。'
    + '**有人直接@你、引用回复你或戳你时仍然立刻叫醒你**;私聊也不受影响。',
};

/** 事件 meta 里点名找她用的键（被@、引用回复她、或戳她）。 */
export const MENTION_META_KEY = 'mention';
