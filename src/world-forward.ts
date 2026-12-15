/**
 * QQ 合并转发记录的异步展开、嵌套摊平、身份塌陷识别、私聊自身节点补回与图片预取。
 */
import type { WorldHost } from 'cortico/core/types.ts';
import type { ImageLibrary } from './images.ts';
import { eventInConversation } from './onebot/conversation.ts';
import type { OneBotDriver } from './onebot/driver.ts';
import { renderSegmentsPlain, type Segment } from './onebot/normalize.ts';
import type { VisionService } from './onebot/vision.ts';
import { EVENT_SOURCE } from './tool-decls.ts';
import { extractImageName, extractImageUrl, looksLikeGif } from './world-media.ts';

/** QQ 在查不到账号资料时返回的昵称占位,等于「没有名字」。 */
const PLACEHOLDER_NICKNAME = 'QQ用户';

/** 合并转发里再套合并转发时,往里摊几层。现实里极少超过两层。 */
const MAX_FORWARD_NEST = 2;

/** 一次展开最多列多少行:一份转发记录可以是几百条,别让它把一条事件的正文撑爆。 */
const MAX_FORWARD_LINES = 300;

/**
 * 一份转发记录里最多给几张图编号。转发正文只给编号、不挂附件(附件每轮重发),
 * 所以编号多了没有代价;真正有代价的是**取回**(下载 + 落盘),所以要有个上限。
 */
const MAX_FORWARD_IMAGES = 12;

type PushedEvent = Parameters<WorldHost['pushEvent']>[0];
export type ForwardFollowUpPush = (
  event: Pick<PushedEvent, 'type' | 'text' | 'meta' | 'blobs'>,
) => ReturnType<WorldHost['pushEvent']>;

export interface ForwardLookupContext {
  host: WorldHost;
  driver: OneBotDriver;
  images?: ImageLibrary;
  vision?: VisionService;
}

interface ForwardNode {
  line: string;
  /** 正文(不带发言人前缀),身份塌掉时重新渲染用 */
  body: string;
  /** 协议给了可用的发言人名字(不是空、也不是「QQ用户」占位) */
  named: boolean;
  /**
   * 我们自己插的说明行(「下面这层是转发里又套着的一份转发记录」那种),不是协议里的话。
   * 身份塌掉判定与自身节点补回都要把它们排除掉。
   */
  note?: boolean;
  time?: number;
  userId?: string;
  messageType?: string;
}

/** 转发里登记好编号的一张图:正文给句柄,字节由 lookupForward 在后台取回。 */
interface ForwardImage {
  id: string;
  gif: boolean;
}

/** 一次转发展开里收集的图(以及「超过上限没给编号」的计数)。 */
interface ForwardImageSink {
  images: ForwardImage[];
  skipped: number;
}

/** 解开 NapCat 记录与 OneBot 标准 node 段这两种外壳,拿到装着字段的那一层。 */
function unwrapNode(value: unknown): Record<string, unknown> {
  const outer =
    value !== null && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : {};
  const data = outer.data;
  return outer.type === 'node' && data !== null && typeof data === 'object'
    ? (data as Record<string, unknown>)
    : outer;
}

/**
 * 转发节点里的一段:图片换成 `[图片 IMG-N]`,别的段原样返回。
 *
 * 为什么只给编号、不挂附件:附件随上下文每轮重发,一份转发十几张图会把她的上下文
 * 压死;编号 + `qq2_get_image` 是按需取(见那条工具的说明)。字节仍会在后台取回来
 * 落进取图库(`prefetchForwardImages`)—— 转发里那些 URL 会过期,等她要时再抓就晚了。
 *
 * 没有取图库/视觉、或已经到单次上限时,保持框架的 `[图片]`:不给她一个取不回来的编号。
 */
function forwardSegment(
  ctx: ForwardLookupContext,
  seg: Segment,
  sink?: ForwardImageSink,
): Segment {
  if (seg.type !== 'image' || !sink) return seg;
  if (sink.images.length >= MAX_FORWARD_IMAGES) {
    sink.skipped += 1;
    return seg;
  }
  const data = (seg.data ?? {}) as Record<string, unknown>;
  const url = extractImageUrl(data);
  if (!url) return seg;
  const gif = looksLikeGif(data);
  const name = extractImageName(data);
  const id = ctx.images
    ? ctx.images.register(url, { gif, name })
    : ctx.vision?.registerImage(url, { gif, name });
  if (!id) return seg;
  sink.images.push({ id, gif });
  return { type: 'text', data: { text: `[图片 ${id}${gif ? '(GIF)' : ''}]` } };
}

/**
 * 转发消息的单个节点(发言人+内容)。
 *
 * 内容段里的 `forward` **不算正文**:节点里只有一张转发卡片时,正文留空,由
 * `expandForwardNodes` 往里走一层摊开(见那里的理由)。
 *
 * 图片段换成**带编号的文字段**(见 `forwardSegment`):否则框架只渲染成 `[图片]`,
 * 她既看不见、也没有句柄去取 —— 他 2026-10-17 报的就是这个。
 */
function renderForwardNode(
  ctx: ForwardLookupContext,
  value: unknown,
  sink?: ForwardImageSink,
): ForwardNode {
  const n = unwrapNode(value);
  const sender =
    n.sender !== null && typeof n.sender === 'object'
      ? (n.sender as Record<string, unknown>)
      : {};
  const uidValue = sender.user_id ?? n.user_id;
  const uid =
    typeof uidValue === 'string' || typeof uidValue === 'number'
      ? uidValue
      : undefined;
  const nicknameValue = sender.nickname ?? sender.card ?? n.nickname;
  const nickname =
    typeof nicknameValue === 'string' && nicknameValue && nicknameValue !== PLACEHOLDER_NICKNAME
      ? nicknameValue
      : undefined;
  const selfId = ctx.driver.confirmedSelfId;
  const isSelf = uid !== undefined && selfId !== undefined && String(uid) === String(selfId);
  const name = isSelf ? '你' : (nickname ?? (uid !== undefined ? String(uid) : '?'));
  const raw = n.content ?? n.message ?? n.raw_message;
  const segs = Array.isArray(raw) ? (raw as Segment[]) : [];
  const body =
    typeof raw === 'string'
      ? raw
      : renderSegmentsPlain(
          segs
            .filter((seg) => seg.type !== 'forward')
            .map((seg) => forwardSegment(ctx, seg, sink)),
        );
  return {
    line: `${name}${uid !== undefined ? `(${uid})` : ''}: ${body}`,
    body,
    named: isSelf || nickname !== undefined,
    time: typeof n.time === 'number' ? n.time : undefined,
    userId: uid !== undefined ? String(uid) : undefined,
    messageType: typeof n.message_type === 'string' ? n.message_type : undefined,
  };
}

/**
 * 摊开一条转发记录的节点,**包括里面还套着的转发记录**。
 *
 * 「把一份合并转发再转发出去」在 QQ 里很常见。这时 NapCat 回的外层记录里,每个
 * 节点的内容本身就是一段 `forward` —— 只看节点自己的段,就只能渲染出
 * `[转发消息]`(她 2026-10-15 收到的那次:他转了两份记录,她看到两行空壳)。
 * 好消息是 NapCat 4.18 会把内层内容**内联**在 `forward.data.content` 里,往里走
 * 一层就是真话;没有内联内容的(老版本)留一句说明,别假装展开成功。
 */
function expandForwardNodes(
  ctx: ForwardLookupContext,
  value: unknown,
  depth: number,
  sink?: ForwardImageSink,
): ForwardNode[] {
  const node = renderForwardNode(ctx, value, sink);
  const n = unwrapNode(value);
  const raw = n.content ?? n.message;
  const nested = Array.isArray(raw)
    ? (raw as Segment[]).filter((seg) => seg.type === 'forward')
    : [];
  if (!nested.length) return [node];
  const out: ForwardNode[] = [];
  // 节点自己除了转发卡片以外还有话(正文+卡片混排)时,照常给一行;没有就整行省掉
  if (node.body) out.push(node);
  for (const seg of nested) {
    const data = (seg.data ?? {}) as Record<string, unknown>;
    const inner = Array.isArray(data.content) ? data.content : [];
    const innerId = String(data.id ?? '');
    const note = (text: string): ForwardNode => ({ line: text, body: text, named: true, note: true });
    if (inner.length && depth < MAX_FORWARD_NEST) {
      out.push(note(`(下面是转发里又套着的一份转发记录,${inner.length} 条)`));
      for (const item of inner) out.push(...expandForwardNodes(ctx, item, depth + 1, sink));
    } else if (inner.length) {
      out.push(note(`(里面还套着一份转发记录,${inner.length} 条;层级太深,没往里展开)`));
    } else {
      out.push(note(`(里面套着一份转发记录,没能自动展开;id=${innerId})`));
    }
  }
  return out;
}

/**
 * NapCat 对「私聊合并转发被转发进群」只提供协议兼容路径:该路径下所有节点的
 * 发言人一律填成转发者本人、昵称落回「QQ用户」占位,身份信息实质丢失。命中时
 * 调用方去掉发言人前缀只留正文,并在标题注明身份未取到,避免把多人对话误读
 * 成一个人的独白。
 */
function forwardIdentityCollapsed(nodes: ForwardNode[]): boolean {
  const real = nodes.filter((n) => !n.note);
  if (real.length < 2 || real.some((n) => n.named)) return false;
  const ids = new Set(real.map((n) => n.userId));
  return ids.size === 1 && !ids.has(undefined);
}

function forwardMessages(data: unknown): unknown[] {
  if (data === null || typeof data !== 'object') return [];
  const response = data as Record<string, unknown>;
  if (Array.isArray(response.messages)) return response.messages;
  return Array.isArray(response.message) ? response.message : [];
}

/**
 * NapCat 目前会把私聊合并转发中 bot 自己的节点全部漏掉。事件库已经捕获了这些
 * qq.self 消息；只在协议结果完全没有自身节点时，按同一私聊和紧邻时间补回。
 */
function recoverForwardSelfNodes(
  ctx: ForwardLookupContext,
  nodes: ForwardNode[],
): ForwardNode[] {
  const selfId = ctx.driver.confirmedSelfId;
  // 说明行不是协议里的话,不参与「有没有自身节点」与其后的时间窗判断
  const real = nodes.filter((n) => !n.note);
  if (selfId === undefined || real.some((n) => n.userId === String(selfId))) {
    return [];
  }
  const timed = real.filter(
    (n): n is ForwardNode & { time: number } =>
      n.messageType === 'private' && n.time !== undefined,
  );
  if (timed.length !== real.length || timed.length === 0) return [];
  const peerIds = new Set(
    timed.map((n) => n.userId).filter((id): id is string => Boolean(id)),
  );
  peerIds.delete(String(selfId));
  if (peerIds.size !== 1) return [];
  const peerId = Number([...peerIds][0]);
  if (!Number.isSafeInteger(peerId)) return [];

  const recoveryWindowSeconds = 120;
  const from = Math.min(...timed.map((n) => n.time));
  const to = Math.max(...timed.map((n) => n.time)) + recoveryWindowSeconds;
  return ctx.host.store
    .range({
      source: EVENT_SOURCE,
      senderKey: String(selfId),
    })
    .filter(
      (event) =>
        event.type === 'qq.self' &&
        eventInConversation(event, { kind: 'private', id: peerId }) &&
        Date.parse(event.ts) / 1000 >= from &&
        Date.parse(event.ts) / 1000 <= to,
    )
    .filter((event) => {
      const eventTime = Date.parse(event.ts) / 1000;
      return timed.some(
        (node) =>
          eventTime >= node.time &&
          eventTime <= node.time + recoveryWindowSeconds,
      );
    })
    .map((event) => {
      const marker = '] 你: ';
      const markerAt = event.text.indexOf(marker);
      const body = markerAt >= 0 ? event.text.slice(markerAt + marker.length) : event.text;
      return {
        line: `你(${selfId}): ${body} [本地记录补回]`,
        body: `${body} [本地记录补回]`,
        named: true,
        time: Date.parse(event.ts) / 1000,
        userId: String(selfId),
        messageType: 'private',
      };
    });
}

/**
 * 把转发里登记的图的字节取回来 **存进取图库**(不推事件、不进上下文)。
 * 两个并发就够了:这是后台活,别跟她的正常收发抢带宽。
 */
function prefetchForwardImages(images: ImageLibrary | undefined, picked: ForwardImage[]): void {
  if (!images || !picked.length) return;
  const queue = picked.slice();
  const worker = async (): Promise<void> => {
    for (;;) {
      const item = queue.shift();
      if (!item) return;
      await images.resolve(item.id).catch(() => undefined);
    }
  };
  void Promise.all([worker(), worker()]);
}

/**
 * 转发(合并转发)消息:异步用扩展动作 get_forward_msg 取具体内容,取到与否都
 * 追加一条系统事件;不阻塞当前消息投递(非阻塞延迟到达风格)。
 */
export function lookupForward(
  ctx: ForwardLookupContext,
  resId: string,
  ofMessageId: number | string,
  pushFollowUp: ForwardFollowUpPush,
): void {
  void ctx.driver.callApi('get_forward_msg', { message_id: resId }).then(
    (data) => {
      const sink: ForwardImageSink = { images: [], skipped: 0 };
      const nodes = forwardMessages(data).flatMap((m) => expandForwardNodes(ctx, m, 0, sink));
      const collapsed = forwardIdentityCollapsed(nodes);
      const recovered = recoverForwardSelfNodes(ctx, nodes);
      const all = [...nodes, ...recovered];
      const shown = all.slice(0, MAX_FORWARD_LINES);
      const lines = shown
        .map((node, order) => ({ node, order }))
        .sort((a, b) =>
          a.node.time !== undefined && b.node.time !== undefined
            ? a.node.time - b.node.time || a.order - b.order
            : a.order - b.order,
        )
        .map(({ node }) => (collapsed && !node.named ? node.body : node.line));
      if (all.length > shown.length) {
        lines.push(`(一共 ${all.length} 条,只列了前 ${shown.length} 条)`);
      }
      if (sink.skipped) {
        lines.push(`(这份转发里还有 ${sink.skipped} 张图没给编号:一次最多 ${MAX_FORWARD_IMAGES} 张)`);
      }
      const body = lines.length ? lines.join('\n') : '(转发记录是空的)';
      const header = collapsed
        ? `[系统] #${ofMessageId} 引用的转发消息展开如下(里面的发言人身份没能取到,可能是多个人在说话):`
        : `[系统] #${ofMessageId} 引用的转发消息展开如下:`;
      pushFollowUp({
        type: 'qq.forward',
        text: `${header}\n${body}`,
        meta: { forward_id: resId },
      })
        // 正文先出去;图的字节随后在后台取回(编号已给她,要的时候用 qq2_get_image)
        .then(() => prefetchForwardImages(ctx.images, sink.images))
        .catch((e) => ctx.host.log.warn('事件投递失败', { err: String(e) }));
    },
    (err) => {
      pushFollowUp({
        type: 'qq.forward',
        text: `[系统] #${ofMessageId} 转发的消息没能展开:${err instanceof Error ? err.message : String(err)}`,
        meta: { forward_id: resId },
      }).catch((e) => ctx.host.log.warn('事件投递失败', { err: String(e) }));
    },
  );
}
