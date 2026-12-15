/**
 * QQ2 World 的出站发送与回录：文本拆句分条、图片/语音发送、普通文件上传与发送回执状态机。
 */
import type { Logger, WorldHost } from 'cortico/core/types.ts';
import { nowIso, shortTime } from 'cortico/core/util.ts';
import { SPLIT_DEFAULTS, sendSplitDelimiter, type QQSendSplitConfig } from './config.ts';
import { formatBytes, type FileLibrary } from './files.ts';
import type { Conv } from './onebot/conversation.ts';
import { OneBotDriver, OneBotNotConnectedError, RETCODE_UNSUPPORTED_ACTION } from './onebot/driver.ts';
import { buildOutgoing } from './onebot/normalize.ts';
import { splitForSending } from './split.ts';
import { EVENT_SOURCE } from './tool-decls.ts';
import { delay, parseImageId } from './world-media.ts';

/**
 * 发送一条消息愿意等多久回执。默认的 10 秒(`driver.ts` 的 `DEFAULT_API_TIMEOUT_MS`)对
 * 这条公网线太紧:协议端忙起来回执要 6~15 秒(实测 p99 约 7 秒、最长 15.8 秒)。超时那一刻
 * 消息**可能已经送达**,而回执写着「没发出去、草稿留着」,照着重发就是两条一样的话。
 *
 * 只给发送这一路放宽:查历史、取消息那种读操作失败得快一点更好,读错了重来没有副作用。
 */
export const SEND_TIMEOUT_MS = 30_000;
export const FILE_SEND_TIMEOUT_MS = 90_000;
export const MAX_OUTGOING_FILE_BYTES = 10 * 1024 * 1024;
export const DRAFT_SEND_IN_PROGRESS =
  '[已入队] 草稿正在发送，未重复提交。在途发送无法撤回，请等待原调用返回。';

export type SendResult = {
  state: 'queued' | 'confirmed' | 'unknown' | 'failed';
  receipt: string;
  ids: string[];
};

/** 暂存的草稿(单槽,一进一出;不确认到本轮末即作废) */
export interface PendingDraft {
  target: Conv;
  text: string;
  /** 引用回复的平台 message_id(已从游标解析好) */
  replyMessageId?: number | string;
  /** 要发送的图片的句柄(`log:` 她看见过的 / `mem:` 她收藏的);无=纯文本 */
  imageRef?: string;
  file?: { name: string; bytes: Buffer };
}

export interface SendPartsOptions {
  text: string;
  replyMessageId?: number | string;
  imageRef?: string;
  imageBytes?: Uint8Array;
  imageMime?: string;
  /** 语音条:字节 + (可选)它已有的句柄(句柄只影响回录时怎么记) */
  voice?: { bytes: Uint8Array; mime: string; ref?: string };
}

export interface KnownMessageRecord {
  conv: Conv;
  ts: string;
  senderId?: string;
}

export interface SendContext {
  host: WorldHost;
  driver: OneBotDriver;
  timezone: string;
  splitCfg?: QQSendSplitConfig;
  files?: FileLibrary;
  log: Logger;
  knownMessages: Map<string, KnownMessageRecord>;
  pendingSelfSentIds: Map<string, number>;
  convLabel: (conv: Conv) => string;
  targetDesc: (target: Conv) => string;
  resolveTarget: (to: string | undefined, replyToId: string | undefined) => Conv | { error: string };
}

/** 消息发送只有提交前未连接或桥明确拒绝才视为未发送。 */
export function definitelyNotSent(error: unknown): boolean {
  return error instanceof OneBotNotConnectedError
    || (error instanceof Error && 'retcode' in error && typeof error.retcode === 'number');
}

/** 断线期间保留的身份快照仅供提示词使用，发送回录只认本次连接。 */
export function confirmedSender(driver: OneBotDriver): {
  selfId: number | undefined;
  senderKey: string;
  meta: Record<string, unknown>;
} {
  const selfId = driver.confirmedSelfId;
  const nickname = driver.identityFresh && driver.identity?.selfId === selfId
    ? driver.identity?.nickname
    : undefined;
  return {
    selfId,
    senderKey: selfId === undefined ? 'self' : String(selfId),
    meta: {
      ...(selfId !== undefined ? { user_id: selfId } : {}),
      ...(nickname !== undefined ? { sender_name: nickname } : {}),
    },
  };
}

/**
 * 实际发送到目标会话。正文先按 `src/split.ts` 拆句,逐条发出(条与条之间留间隔);
 * 只有图没有正文时就是一条。引用与图片只挂首条——每句都挂一次引用会刷屏。
 *
 * **语音条是另一回事**:它是**独立的一条消息**(OneBot 的 `record` 段,不带文字/图片/引用),
 * 所以给了 `voice` 就只发它一条,拆句不参与。
 *
 * 回录按**每条**一条 `qq.self` 事件,各带自己的平台消息号:她以后能引用其中任何一条,
 * 历史里看到的也是她真正发出去的样子,而不是把一段压成一条。
 *
 * 仅发送前未连接/桥明确拒绝允许首条重试。超时、断线都不能证明没发出去。
 * 未拿到消息号就停下后续分条；回录失败也不能把桥确认降格成发送失败。
 */
export async function sendPartsToTarget(
  ctx: SendContext,
  target: Conv,
  opts: SendPartsOptions,
): Promise<SendResult> {
  const { host, driver } = ctx;
  let imageBase64: string | undefined;
  if (opts.imageBytes) {
    imageBase64 = Buffer.from(opts.imageBytes).toString('base64');
  }

  const splitCfg = ctx.splitCfg;
  const chunks =
    splitCfg?.enabled === false
      ? (opts.text.trim() ? [opts.text] : [])
      : splitForSending(opts.text, {
          maxChunks: splitCfg?.maxChunks ?? SPLIT_DEFAULTS.maxChunks,
          delimiter: sendSplitDelimiter(splitCfg),
        });
  if (!opts.voice && !imageBase64 && chunks.length === 0) {
    return { state: 'failed', ids: [], receipt: '[发送失败] 拆分后没有可发送的正文，请重写草稿。' };
  }
  const parts: Array<{ text: string; image: boolean; reply: boolean; voice: boolean }> = opts.voice
    ? [{ text: '', image: false, reply: false, voice: true }]
    : chunks.length
      ? chunks.map((text, i) => ({ text, image: i === 0 && !!imageBase64, reply: i === 0, voice: false }))
      : [{ text: '', image: !!imageBase64, reply: true, voice: false }];
  const intervalMs = Math.max(0, splitCfg?.intervalMs ?? SPLIT_DEFAULTS.intervalMs);
  const action = target.kind === 'group' ? 'send_group_msg' : 'send_private_msg';

  const sentIds: string[] = [];
  const recordWarnings: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (i > 0 && intervalMs > 0) await delay(intervalMs);
    const message = buildOutgoing({
      text: part.text,
      reply_to_message_id: part.reply ? opts.replyMessageId : undefined,
      image_base64: part.image ? imageBase64 : undefined,
      ...(part.voice && opts.voice ? { record_base64: Buffer.from(opts.voice.bytes).toString('base64') } : {}),
    });
    const params =
      target.kind === 'group' ? { group_id: target.id, message } : { user_id: target.id, message };
    let data: { message_id?: number | string };
    try {
      data = (await driver.callApi(action, params, SEND_TIMEOUT_MS)) as typeof data;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      const failed = definitelyNotSent(e);
      if (failed && i === 0) throw e;
      return {
        state: failed ? 'failed' : 'unknown',
        receipt:
          `[${failed ? '发送失败' : '未知'} → ${ctx.targetDesc(target)}] 第 ${i + 1}/${parts.length} 条${failed ? '被拒绝或未提交' : '结果未知，可能已经送达'}: ${why}\n`
          + `桥确认: ${sentIds.join(' ') || '无'}；后续 ${parts.length - i - 1} 条未提交。\n`
          + (failed ? '别重发整份草稿；核对后仅补未提交的部分。' : '没有自动重试；别重发，也别换成语音或文字再发同样内容。先核对 QQ 实际聊天记录；本地历史缺失不能证明未送达。')
          + recordWarnings.join(''),
        ids: sentIds,
      };
    }
    const messageId = data?.message_id;
    if (!(typeof messageId === 'number' && Number.isFinite(messageId))
      && !(typeof messageId === 'string' && /^-?\d+$/.test(messageId))) {
      return {
        state: 'queued',
        ids: sentIds,
        receipt: `[已入队 → ${ctx.targetDesc(target)}] 第 ${i + 1}/${parts.length} 条桥已受理，但未返回消息号，尚未确认发送完成。\n`
          + `桥确认: ${sentIds.join(' ') || '无'}；后续 ${parts.length - i - 1} 条未提交。别重发；先核对 QQ 实际聊天记录。`
          + recordWarnings.join(''),
      };
    }
    sentIds.push(`#${messageId}`);

    // 回录正文:文字 + (如有)图片/语音标记,保证自己发的图与语音在历史里也可见。
    // 行首保留平台消息号,使历史查询结果可引用自身消息。
    const imgMark = part.image && opts.imageRef ? `[图片: ${opts.imageRef}]` : '';
    const voiceMark = part.voice ? `[语音${opts.voice?.ref ? `: ${opts.voice.ref}` : ''}]` : '';
    const selfBody = [part.text, imgMark, voiceMark].filter(Boolean).join(' ');
    const idTag = messageId !== undefined ? `#${messageId} ` : '';
    try {
      const { selfId: confirmedSelfId, senderKey, meta } = confirmedSender(driver);
      const sentSeq = driver.connectionSeq;
      const env = await host.pushEvent(
        {
          type: 'qq.self',
          ts: nowIso(ctx.timezone),
          source: EVENT_SOURCE,
          text: `${idTag}[${ctx.convLabel(target)} ${shortTime(ctx.timezone)}] 你: ${selfBody}`,
          // 发出去的附件按句柄或字节附在自己这条记录上:时间线与吃图的模型都看得到发了什么。
          // 语音是**新合成的字节**(没有现成句柄),就按字节附——core 落成 log: 句柄,她以后能取回。
          ...(part.image && opts.imageBytes && parseImageId(opts.imageRef ?? '')
            ? { blobs: [{ bytes: opts.imageBytes, mime: opts.imageMime ?? 'image/jpeg', fallbackText: '你发出的图片' }] }
            : part.image && opts.imageRef
              ? { blobs: [{ handle: opts.imageRef, fallbackText: '你发出的图片' }] }
              : part.voice && opts.voice
                ? {
                    blobs: [
                      opts.voice.ref
                        ? { handle: opts.voice.ref, fallbackText: '你发出的语音' }
                        : { bytes: opts.voice.bytes, mime: opts.voice.mime, fallbackText: '你发出的语音' },
                    ],
                  }
                : {}),
          senderKey,
          meta: { message_id: messageId, ...meta, conv: target },
        },
        { deliver: false },
      );
      // 自己发出去的也进索引并记录当前连接确认的实际账号；若登录回包尚未到达，先记入待回填表并在后续引用时允许 get_msg 补判
      if (messageId !== undefined) {
        const midKey = String(messageId);
        ctx.knownMessages.set(midKey, {
          conv: target,
          ts: env.ts,
          ...(confirmedSelfId !== undefined ? { senderId: String(confirmedSelfId) } : {}),
        });
        if (confirmedSelfId === undefined) {
          ctx.pendingSelfSentIds.set(midKey, sentSeq);
        }
      }
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      recordWarnings.push(`\n#${messageId} 桥已确认，但本地回录失败: ${why}。别重发。`);
      ctx.log.warn('QQ 桥已确认，本地回录失败', { messageId, error: why });
    }
  }
  // 语音那条路每次只发一条(多句由 qq2_say 自己分条循环),所以这里最多是「拆 N 条」。
  const barNote = parts[0]?.voice ? '(语音)' : parts.length > 1 ? `(拆 ${parts.length} 条)` : '';
  return {
    state: 'confirmed',
    receipt: `[桥确认 ${sentIds.join(' ')} → ${ctx.targetDesc(target)}${barNote}] 桥已返回消息号，不代表对方已读。${recordWarnings.join('')}`,
    ids: sentIds,
  };
}

export async function readDraftFile(
  files: FileLibrary | undefined,
  ref: string,
  filename: unknown,
  host: WorldHost,
): Promise<{ name: string; bytes: Uint8Array } | { error: string }> {
  const fileId = /^FILE-\d+$/i.test(ref) ? ref.toUpperCase() : undefined;
  if (!fileId && !/^(?:log|mem):.+$/.test(ref)) {
    return { error: '[bad input] file must be a FILE-N, log: or mem: reference' };
  }
  const name = typeof filename === 'string' ? filename.trim() : '';
  if (!fileId && !name) return { error: '[bad input] filename is required for an attachment handle' };
  let original: { bytes: Uint8Array; name?: string } | null | undefined;
  try {
    original = fileId ? await files?.readOriginal(fileId) : host.blob(ref);
  } catch (e) {
    return { error: `[send failed] 无法读取文件: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!original) return { error: '[send failed] 文件原件不可用，请检查附件句柄或 QQ2 文件缓存。' };
  const displayName = filename == null ? original.name : name;
  // 两个桥接端都接收显示名。只传一个文件名，避免被平台解释为路径。
  if (!displayName || /[<>:"/\\|?*\x00-\x1f\x7f]/.test(displayName) || /[. ]$/.test(displayName)
    || Buffer.byteLength(displayName, 'utf8') > 255) {
    return { error: '[bad input] filename must be a valid filename of at most 255 UTF-8 bytes, with no path' };
  }
  if (!original.bytes.byteLength || original.bytes.byteLength > MAX_OUTGOING_FILE_BYTES) {
    return { error: '[send failed] 文件必须非空，且不能超过 10 MiB。' };
  }
  return { name: displayName, bytes: original.bytes };
}

export async function sendFileToTarget(
  ctx: SendContext,
  target: Conv,
  file: NonNullable<PendingDraft['file']>,
): Promise<string> {
  const { host, driver } = ctx;
  const dest = ctx.targetDesc(target);
  const allowed = ctx.resolveTarget(`${target.kind}:${target.id}`, undefined);
  if ('error' in allowed) {
    return `[发送失败 → ${dest}] 目标已不在监听名单，文件草稿已作废。请从监听名单选择收件人，重新起草。`;
  }

  const action = target.kind === 'group' ? 'upload_group_file' : 'upload_private_file';
  const recipient = target.kind === 'group' ? { group_id: target.id } : { user_id: target.id };
  let data: { file_id?: unknown } | null;
  try {
    data = await driver.callApi(action, {
      ...recipient,
      file: `base64://${file.bytes.toString('base64')}`,
      name: file.name,
    }, FILE_SEND_TIMEOUT_MS) as typeof data;
  } catch (e) {
    if (e instanceof OneBotNotConnectedError) throw e;
    const why = (e instanceof Error ? e.message : String(e))
      .replace(/base64:\/\/[A-Za-z0-9+/=]+/g, '[文件数据]').slice(0, 400);
    if (e instanceof Error && 'retcode' in e && e.retcode === RETCODE_UNSUPPORTED_ACTION) {
      return `[发送失败 → ${dest}] 当前 OneBot 桥不支持 ${action}，未上传文件。\n${why}`;
    }
    // Bridge errors can occur after the bytes were uploaded or the chat post was submitted.
    return `[未知 → ${dest}] 文件「${file.name}」未拿到成功回执: ${why}\n先核对 QQ 聊天记录或群文件，别直接重发。`;
  }

  const fileId = typeof data?.file_id === 'string' ? data.file_id.trim() : '';
  if (!fileId) {
    return `[已入队 → ${dest}] 桥已受理文件「${file.name}」，但未返回文件 ID。先核对 QQ，别直接重发。`;
  }
  const fileLabel = `「${file.name}」（${formatBytes(file.bytes.byteLength)}）`;
  const receipt = `[桥确认 → ${dest}] 桥已返回文件 ID，对应文件 ${fileLabel}。文件是否可见，以 QQ 聊天记录或群文件为准。`;
  try {
    const { senderKey, meta } = confirmedSender(driver);
    await host.pushEvent({
      type: 'qq.self',
      source: EVENT_SOURCE,
      ts: nowIso(ctx.timezone),
      text: `[${ctx.convLabel(target)} ${shortTime(ctx.timezone)}] 你: [桥已返回文件 ID] ${fileLabel}`,
      senderKey,
      meta: { conv: target, ...meta, file_id: fileId },
    }, { deliver: false });
  } catch {
    return `${receipt}\n本地回录失败，别重发。`;
  }
  return receipt;
}
