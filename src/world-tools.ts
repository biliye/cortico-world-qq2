/**
 * QQ2 World 的工具处理器装配（qq2_mode / draft / confirm / say / history / image / file / attachment）。
 */
import { createHash } from 'node:crypto';
import type { BlobInput, Logger, ToolDef, ToolOutcome, WorldHost } from 'cortico/core/types.ts';
import { COUNT_MAX, validCountValue, type QQCountConfig, VOICE_DEFAULTS, type QQVoiceConfig } from './config.ts';
import { extOf, formatBytes, type FileLibrary } from './files.ts';
import { isGif } from './gif-preview.ts';
import type { ImageLibrary } from './images.ts';
import { IMAGE_KIND_IDS, kindLabel, normalizeKind, type LabelStore } from './labels.ts';
import { MODE_LABEL, MODE_RECEIPT, QQ_MODES, normalizeQQMode, type QQMode } from './modes.ts';
import { sameConversation, type Conv } from './onebot/conversation.ts';
import type { OneBotDriver } from './onebot/driver.ts';
import { createHistoryTools } from './onebot/history-tools.ts';
import { detectImageMime, MIME_EXT } from './onebot/image-download.ts';
import type { VisionService } from './onebot/vision.ts';
import {
  CONFIRM_DECL,
  DRAFT_DECL,
  EVENT_SOURCE,
  GET_ATTACHMENT_DECL,
  GET_IMAGE_DECL,
  IMAGE_LIST_DECL,
  IMAGE_TAG_DECL,
  MODE_DECL,
  READ_FILE_DECL,
  SAY_DECL,
  VIEW_IMAGE_DECL,
  renameQqTool,
} from './tool-decls.ts';
import { billableChars, planVoiceBars, type SayResult } from './voice.ts';
import {
  attachImage,
  imageNotFound,
  normalizeFileId,
  normalizeImageId,
  parseImageId,
} from './world-media.ts';
import {
  DRAFT_SEND_IN_PROGRESS,
  readDraftFile,
  type KnownMessageRecord,
  type PendingDraft,
  type SendPartsOptions,
  type SendResult,
} from './world-send.ts';

export interface WorldToolsContext {
  timezone: string;
  getVoiceCfg: () => QQVoiceConfig | undefined;
  vision?: VisionService;
  images?: ImageLibrary;
  files?: FileLibrary;
  labels?: LabelStore;
  say?: (text: string) => Promise<SayResult>;
  knownMessages: Map<string, KnownMessageRecord>;
  host: () => WorldHost | undefined;
  driver: () => OneBotDriver | undefined;
  log: () => Logger;
  getPendingDraft: () => PendingDraft | null;
  setPendingDraft: (draft: PendingDraft | null) => void;
  getSendingDraft: () => boolean;
  setSendingDraft: (sending: boolean) => void;
  getLastSendReceipt: () => string | null;
  setLastSendReceipt: (receipt: string | null) => void;
  setMode: (mode: QQMode, count?: QQCountConfig) => QQMode;
  currentCount: () => QQCountConfig;
  currentDigestMinutes: () => number;
  setDigestMinutes: (minutes: number) => number;
  targetDesc: (target: Conv) => string;
  resolveTarget: (to: string | undefined, replyToId: string | undefined) => Conv | { error: string };
  resolveReplyMessageId: (replyTo: unknown) => { mid?: string } | { error: string };
  sendParts: (target: Conv, opts: SendPartsOptions) => Promise<SendResult>;
  sendFile: (target: Conv, file: NonNullable<PendingDraft['file']>) => Promise<string>;
}

/**
 * 装配 QQ2 World 的全部运行态工具列表。顺序与 `QQ2_TOOL_DECLS` 对齐。
 */
export function buildWorldTools(ctx: WorldToolsContext): ToolDef[] {
  // 0.2.0 起框架那份历史工具多要两项:时间参数按本地时区读、以及 `#编号 → 首次见到的时刻`。
  const history = createHistoryTools({
    source: EVENT_SOURCE,
    host: () => ctx.host(),
    messageTs: (mid) => ctx.knownMessages.get(mid)?.ts,
    timezone: ctx.timezone,
  }).map((tool) => ({ ...tool, name: renameQqTool(tool.name) }));

  const list = [
    modeTool(ctx),
    draftTool(ctx),
    confirmTool(ctx),
    sayTool(ctx),
    ...history,
  ];
  // 看图追问依赖 IMG-N(外挂视觉),随视觉出现/消失
  if (ctx.vision) list.push(viewImageTool(ctx));
  // 按编号取回旧图:两条路各自有取字节的能力,哪条在就挂哪条;都不在就不摆这个工具
  if (ctx.vision || ctx.images) {
    list.push(getImageTool(ctx));
    // 标签库要有图才谈得上贴标签;没有 dataDir 时整个标签库不建。
    if (ctx.labels) list.push(imageTagTool(ctx), imagesTool(ctx));
  }
  // 读文件只有文件库在时才有意义(它也是「够不着盘上那个目录」的补丁)
  if (ctx.files) list.push(readFileTool(ctx));
  if (ctx.files || ctx.images || ctx.vision) list.push(getAttachmentTool(ctx));
  return list;
}

/** 群聊模式开关（攒批 / 按条数 / 压缩 / 睡眠，兼容旧 focus）。 */
function modeTool(ctx: WorldToolsContext): ToolDef {
  return {
    ...MODE_DECL,
    handler: async (args) => {
      const rawMode = args.mode;
      const mode = normalizeQQMode(rawMode);
      if (!mode) return `[bad input] mode must be one of ${QQ_MODES.join(', ')}`;
      const settings = ctx.currentCount();
      for (const key of ['count', 'seconds'] as const) {
        const value = args[key];
        if (value === undefined) continue;
        if (mode !== 'count') return '[bad input] count and seconds require mode="count"';
        if (!validCountValue(value, key)) return `[bad input] ${key} must be an integer from 1 to ${COUNT_MAX[key]}`;
        settings[key] = value;
      }
      if (mode === 'count') {
        if (args.minutes !== undefined) return '[bad input] use seconds for count mode';
        ctx.setMode(mode, settings);
        return `[mode → 按条数(count)] 每群 ${settings.count} 条，首条起最多等 ${settings.seconds} 秒。${MODE_RECEIPT.count}`;
      }
      const rawMinutes = args.minutes;
      if (rawMinutes !== undefined) {
        const n = Number(rawMinutes);
        if (!Number.isFinite(n) || n <= 0 || n > 1440) {
          return '[bad input] minutes must be a positive number of minutes (up to 1440)';
        }
        ctx.setDigestMinutes(n);
      }
      ctx.setMode(mode);
      const mergedNote = rawMode === 'focus' ? '（原专注档已合并进攒批档）' : '';
      const period = `现在每 ${ctx.currentDigestMinutes()} 分钟结一次账。`;
      return `[mode → ${MODE_LABEL[mode]}(${mode})]${mergedNote} ${MODE_RECEIPT[mode]}`
        + `${mode === 'digest' || rawMinutes !== undefined ? ` ${period}` : ''}`;
    },
  };
}

function draftTool(ctx: WorldToolsContext): ToolDef {
  return {
    ...DRAFT_DECL,
    handler: async (args, toolCtx) => {
      const host = ctx.host();
      const driver = ctx.driver();
      if (!host || !driver) return '[tool failed] QQ module not started';
      if (ctx.getSendingDraft()) return DRAFT_SEND_IN_PROGRESS;
      const rawText = typeof args.text === 'string' ? args.text : '';
      const imageArg =
        typeof args.image === 'string' && args.image.trim() ? args.image.trim() : undefined;
      const fileArg = typeof args.file === 'string' ? args.file.trim() : '';
      if (args.file != null && !fileArg) return '[bad input] file must be a FILE-N, log: or mem: reference';
      if (!fileArg && args.filename != null) return '[bad input] filename requires file';
      if (!rawText.trim() && !imageArg && !fileArg) return '[bad input] provide text, image or file';
      // 纯空白正文视为不带字(避免只发图时混进一个空白 text 段)
      const text = rawText.trim() ? rawText : '';

      const toArg = typeof args.to === 'string' && args.to.trim() ? args.to.trim() : undefined;
      const replyToId =
        args.reply_to !== undefined && args.reply_to !== null && String(args.reply_to) !== ''
          ? String(args.reply_to).trim().replace(/^#/, '')
          : undefined;
      if (fileArg && (!toArg || text || imageArg || replyToId !== undefined)) {
        return '[bad input] a file draft requires an explicit to and cannot include text, image or reply_to';
      }

      const target = ctx.resolveTarget(toArg, replyToId);
      if ('error' in target) return `[send failed] ${target.error}`;

      const rep = ctx.resolveReplyMessageId(args.reply_to);
      if ('error' in rep) return `[send failed] ${rep.error}`;

      // 引用回复必须与发送目标同会话(否则 reply 段带的是别会话的 message_id)
      if (replyToId !== undefined) {
        const replyConv = ctx.knownMessages.get(replyToId)?.conv;
        if (replyConv && !sameConversation(replyConv, target)) {
          return `[send failed] #${replyToId} is not in ${ctx.targetDesc(target)}; cannot quote-reply across conversations`;
        }
      }

      // 图片:句柄走 host.blob;IMG-N 走图片库/视觉缓存。都当场确认取得到,
      // 并用字节内容弹出已有的识别描述作为 preview(省一次 qq2_view_image)。
      let imageRef: string | undefined;
      let previewLine = '';
      let file: PendingDraft['file'];
      if (fileArg) {
        const original = await readDraftFile(ctx.files, fileArg, args.filename, host);
        // 读取期间可能确认了上一份草稿，复检通过后才复制字节。
        if (ctx.getSendingDraft()) return DRAFT_SEND_IN_PROGRESS;
        if ('error' in original) return original.error;
        // mem: 可以改写。确认时上传起草时核对过的这份字节。
        file = { name: original.name, bytes: Buffer.from(original.bytes) };
        previewLine = `File: ${file.name} (${formatBytes(file.bytes.byteLength)})`;
      }
      if (imageArg) {
        const imgId = parseImageId(imageArg);
        if (imgId) {
          const got = await readStoredImage(ctx, imgId);
          if (!got) return `[send failed] ${imageNotFound(imgId)}`;
          if (!got.mime.startsWith('image/')) return `[send failed] ${imgId} is ${got.mime}, not an image`;
          imageRef = imgId;
          const desc = ctx.vision?.descriptionByHash(createHash('sha256').update(got.bytes).digest('hex'));
          previewLine = desc
            ? `[will send image: ${imgId} — cached description: ${desc}]`
            : `[will send image: ${imgId}]`;
        } else {
          const got = host.blob(imageArg);
          if (!got) return `[send failed] no blob for ${imageArg}; use an IMG-N, a log: handle from a [blob ...] line, or a mem: handle from your workspace`;
          // 原 GIF 等原件交接句柄以 application/octet-stream 落库，按文件头字节识别是不是图
          const mime = detectImageMime(got.bytes) ?? got.mime;
          if (!mime.startsWith('image/')) return `[send failed] ${imageArg} is ${got.mime}, not an image`;
          imageRef = imageArg;
          const desc = ctx.vision?.descriptionByHash(createHash('sha256').update(got.bytes).digest('hex'));
          previewLine = desc
            ? `[will send image: ${imageArg} — cached description: ${desc}]`
            : `[will send image: ${imageArg}]`;
        }
      }

      ctx.setPendingDraft({ target, text, replyMessageId: rep.mid, imageRef, file });
      ctx.setLastSendReceipt(null);

      // 排出当下已积、尚未投递的QQ会话事件(consume-once)。正文不能伪装成
      // draft 工具结果:交回 loop 按常规投递,本轮下一次推理前它们就在眼前,
      // 要不要据此改口由 agent 决定。
      const drained = await host.drainPendingEvents((e) => e.source === EVENT_SOURCE);
      toolCtx.queueExternalEvents?.(drained);

      const lines = [`[draft staged → ${ctx.targetDesc(target)}]`];
      if (!file) lines.push(text ? `Text: ${text}` : '(image only, no text)');
      if (previewLine) lines.push(previewLine);
      lines.push(
        '',
        drained.length > 0
          ? `${drained.length} message(s) arrived while staging; they are queued for delivery.`
          : 'No messages arrived while staging.',
        'Review once, then call confirm(decision="send") to send or confirm(decision="cancel") to discard. An unconfirmed draft is dropped at end of turn.',
      );
      return lines.join('\n');
    },
  };
}

function confirmTool(ctx: WorldToolsContext): ToolDef {
  return {
    ...CONFIRM_DECL,
    handler: async (args) => {
      const host = ctx.host();
      const driver = ctx.driver();
      if (!host || !driver) return '[tool failed] QQ module not started';
      if (ctx.getSendingDraft()) return DRAFT_SEND_IN_PROGRESS;
      const draft = ctx.getPendingDraft();
      const lastReceipt = ctx.getLastSendReceipt();
      if (!draft) {
        return lastReceipt
          ? `${lastReceipt}\n[no draft to confirm; 上次回执，未重复提交]`
          : '[no draft to confirm; draft one first]';
      }

      if (args.decision === 'cancel') {
        ctx.setPendingDraft(null);
        return `[draft discarded (${ctx.targetDesc(draft.target)})]`;
      }
      if (args.decision === 'send') {
        ctx.setSendingDraft(true);
        try {
          if (draft.file) {
            const receipt = await ctx.sendFile(draft.target, draft.file);
            if (ctx.getPendingDraft() === draft) ctx.setPendingDraft(null);
            ctx.setLastSendReceipt(receipt);
            return receipt;
          }
          // 图片草稿只记引用，发送时再取回字节。
          let imageBytes: Uint8Array | undefined;
          let imageMime: string | undefined;
          if (draft.imageRef) {
            const imgId = parseImageId(draft.imageRef);
            if (imgId) {
              const got = await readStoredImage(ctx, imgId);
              if (!got) return `[send failed] ${imageNotFound(imgId)} (draft kept)`;
              imageBytes = got.bytes;
              imageMime = got.mime;
            } else {
              const got = host.blob(draft.imageRef);
              if (!got) return `[send failed] blob ${draft.imageRef} is gone (draft kept)`;
              imageBytes = got.bytes;
              imageMime = detectImageMime(got.bytes) ?? got.mime;
            }
          }
          const receipt = (await ctx.sendParts(draft.target, {
            text: draft.text,
            replyMessageId: draft.replyMessageId,
            imageRef: draft.imageRef,
            imageBytes,
            imageMime,
          })).receipt;
          if (ctx.getPendingDraft() === draft) ctx.setPendingDraft(null);
          ctx.setLastSendReceipt(receipt);
          return receipt;
        } catch (e) {
          return `[send failed] ${e instanceof Error ? e.message : String(e)} (draft kept; confirm again to retry or cancel)`;
        } finally {
          ctx.setSendingDraft(false);
        }
      }
      return '[bad input] decision must be send or cancel';
    },
  };
}

/** 说话(`qq2_say`):把一段话念成**语音条**发出去。 */
function sayTool(ctx: WorldToolsContext): ToolDef {
  return {
    ...SAY_DECL,
    handler: async (args) => {
      const host = ctx.host();
      const driver = ctx.driver();
      if (!host || !driver) return '[tool failed] QQ module not started';

      const cfg = ctx.getVoiceCfg();
      if (cfg?.enabled === false) {
        return '[voice off] 语音开关关着(worlds.qq2.voice.enabled),他说了才算。先用 qq2_draft 发文字。';
      }
      const text = String(args.text ?? '').trim();
      if (!text) return '[bad input] text 不能为空';

      const toArg = typeof args.to === 'string' && args.to.trim() ? args.to.trim() : undefined;
      const target = ctx.resolveTarget(toArg, undefined);
      if ('error' in target) return `[send failed] ${target.error}`;

      // 群聊那道硬开关是他的:关着时她连试都不必试,回执要说得像人话,别像报错。
      if (target.kind === 'group' && cfg?.groupEnabled !== true) {
        return '群里发语音他还没打开(控制台的「QQ · 语音 → 允许在群聊里发语音」)。'
          + '私聊可以发;群里先用 qq2_draft 发文字。';
      }
      if (!ctx.say) {
        return '[tool failed] 这个部署没有接上嗓子(装配时没建合成器);先用 qq2_draft 发文字。';
      }

      const plan = planVoiceBars(text, {
        maxCharsPerBar: cfg?.maxCharsPerBar ?? VOICE_DEFAULTS.maxCharsPerBar,
        maxBars: cfg?.maxBars ?? VOICE_DEFAULTS.maxBars,
      });
      if ('tooLong' in plan) return `[not spoken] ${plan.tooLong}`;

      const blobs: BlobInput[] = [];
      const receipts: string[] = [];
      const ids: string[] = [];
      let spokenMs = 0;
      for (let i = 0; i < plan.bars.length; i += 1) {
        const bar = plan.bars[i]!;
        const made = await ctx.say(bar);
        if (!made.ok) {
          // 回执是给她看的;这一行是给他查的(合成层拿不到 World 的 logger,在这里补)。
          ctx.log().warn('语音合成没成', { kind: made.kind, detail: made.detail, chars: billableChars(bar) });
          if (i === 0) return `[not spoken] ${made.error}`;
          // 第一条已经出去了:不重发、不假装,如实说哪条没出来。
          return `[spoken${ids.length ? ` ${ids.join(' ')}` : ''} → ${ctx.targetDesc(target)},`
            + ` 第 ${i + 1}/${plan.bars.length} 条没合成出来: ${made.error}]\n`
            + '已经发出去的那条别重发;剩下的改用文字发。';
        }
        try {
          const sent = await ctx.sendParts(target, {
            text: '',
            voice: { bytes: made.bytes, mime: made.mime },
          });
          receipts.push(sent.receipt);
          ids.push(...sent.ids);
          if (sent.state !== 'confirmed') {
            return `${receipts.join('\n')}\n后续 ${plan.bars.length - i - 1} 条语音未提交；别重发整段，也别直接换成文字补发。`;
          }
          spokenMs += made.ms;
        } catch (e) {
          const why = e instanceof Error ? e.message : String(e);
          if (i === 0) return `[send failed] ${why}（语音没发出去,QQ 上什么也没有）`;
          return `[spoken${ids.length ? ` ${ids.join(' ')}` : ''} → ${ctx.targetDesc(target)},`
            + ` 第 ${i + 1}/${plan.bars.length} 条没发出去: ${why}]\n`
            + '已经发出去的那条别重发;剩下的改用文字发。';
        }
        // 交回给她:core 把字节落成 log: 句柄,她以后能再发同一条 / 存进工作区
        blobs.push({
          bytes: made.bytes,
          mime: made.mime,
          name: `qq-voice-${i + 1}.mp3`,
          fallbackText: '你发出的语音',
        });
      }

      const secs = spokenMs > 0 ? `,${Math.round(spokenMs / 100) / 10} 秒` : '';
      const note =
        plan.bars.length > 1
          ? `已念成 ${plan.bars.length} 条语音发到 ${ctx.targetDesc(target)}${secs}。`
          : `已念成一条语音发到 ${ctx.targetDesc(target)}${secs}。`;
      return {
        text: `${receipts.join('\n')}\n${note}下方的音频句柄可用于保存音频，不能传给 qq2_say 重发语音条。`,
        blobs,
      };
    },
  };
}

function readFileTool(ctx: WorldToolsContext): ToolDef {
  return {
    ...READ_FILE_DECL,
    handler: async (args) => {
      const files = ctx.files;
      if (!files) return '[tool failed] this World has no file store to read from';
      const raw = String(args.file_id ?? '').trim();
      const id = normalizeFileId(raw);
      if (!/^FILE-\d+$/.test(id)) {
        return `[bad input] file_id must look like a file id, e.g. FILE-3 (got "${raw}")`;
      }
      const offset = Number.isFinite(Number(args.offset)) ? Number(args.offset) : 1;
      const limit = Number.isFinite(Number(args.limit)) ? Number(args.limit) : 200;
      const got = files.read(id, offset, limit);
      return got.failed ? { text: got.text, failed: true } : got.text;
    },
  };
}

function getImageTool(ctx: WorldToolsContext): ToolDef {
  return {
    ...GET_IMAGE_DECL,
    handler: async (args) => {
      const raw = String(args.image_id ?? '').trim();
      const id = normalizeImageId(raw);
      if (!/^IMG-\d+$/.test(id)) {
        return `[bad input] image_id must look like an image id, e.g. IMG-3 (got "${raw}")`;
      }
      const original = args.original === true;
      if (ctx.vision) return getImageViaVision(ctx.vision, id, original);
      if (ctx.images) return getImageViaLibrary(ctx.images, id, original);
      return '[tool failed] this World has no image store to read from';
    },
  };
}

function getAttachmentTool(ctx: WorldToolsContext): ToolDef {
  return {
    ...GET_ATTACHMENT_DECL,
    handler: async ({ attachment_id }) => {
      const id = typeof attachment_id === 'string' ? attachment_id.trim().toUpperCase() : '';
      if (!/^(IMG|FILE)-\d+$/.test(id)) {
        return { text: '请提供完整的 QQ 附件编号，例如 IMG-3 或 FILE-8。', failed: true };
      }
      try {
        const original = id.startsWith('FILE-')
          ? await ctx.files?.readOriginal(id)
          : await readOriginalImage(ctx, id);
        if (!original) return { text: `取不到 ${id} 的原件。请检查编号或 QQ2 缓存。`, failed: true };
        // Core 会把 image/* 附件送给视觉模型，原图交接使用二进制句柄。
        const asBinary = original.mime.startsWith('image/') || isGif(original.bytes);
        return {
          text: `已取回 ${id} 的原件「${original.name}」（${formatBytes(original.bytes.byteLength)}）。可将下方 log: 句柄和文件名交给需要原件的工具。`,
          blobs: [{ ...original, mime: asBinary ? 'application/octet-stream' : original.mime, fallbackText: `QQ 原件 ${id}` }],
        };
      } catch (err) {
        return { text: `取回 ${id} 失败：${err instanceof Error ? err.message : String(err)}`, failed: true };
      }
    },
  };
}

function imageTagTool(ctx: WorldToolsContext): ToolDef {
  return {
    ...IMAGE_TAG_DECL,
    handler: async (args) => {
      const raw = String(args.image_id ?? '').trim();
      const id = parseImageId(raw);
      if (!id) {
        return `[bad input] image_id must look like an image id, e.g. IMG-3 (got "${raw}")`;
      }
      const label = typeof args.label === 'string' ? args.label : '';
      if (!label.trim()) return '[bad input] label must not be empty';
      const kind = normalizeKind(args.kind);
      if (!kind) {
        return `[bad input] kind must be one of ${IMAGE_KIND_IDS.join(', ')} (or 表情包/合影/信/截图/其他)`;
      }
      const labels = ctx.labels;
      if (!labels) return '[tool failed] this World has no label store (no data directory)';
      const hash = await hashOfImage(ctx, id);
      if (!hash) {
        return `[tag failed] ${id} has no stored bytes yet; wait for it to be fetched, or call qq2_get_image("${id}") first`;
      }
      const saved = typeof args.saved === 'string' && args.saved.trim() ? args.saved.trim() : undefined;
      try {
        const rec = labels.tag({ hash, imageId: id, label, kind, ...(saved ? { saved } : {}) });
        return `[tagged] ${id} = ${rec.label} / ${kindLabel(rec.kind)}${rec.saved ? ` / ${rec.saved}` : ''}`
          + `;同内容的 ${rec.imageIds.length} 个编号共用这条标签`;
      } catch (e) {
        return `[tag failed] ${e instanceof Error ? e.message : String(e)}`;
      }
    },
  };
}

function imagesTool(ctx: WorldToolsContext): ToolDef {
  return {
    ...IMAGE_LIST_DECL,
    handler: async (args) => {
      const labels = ctx.labels;
      if (!labels) return '[tool failed] this World has no label store';
      const kindRaw = args.kind;
      const kind = kindRaw === undefined ? undefined : normalizeKind(kindRaw);
      if (kindRaw !== undefined && !kind) {
        return `[bad input] kind must be one of ${IMAGE_KIND_IDS.join(', ')} (or 表情包/合影/信/截图/其他)`;
      }
      // 生成 md 时默认多给一些(200 条),不然大相册会被 50 条默认值悄悄截断。
      const limit = Number.isFinite(Number(args.limit))
        ? Number(args.limit)
        : args.format === 'md'
          ? 200
          : undefined;
      const rows = labels.list({
        ...(typeof args.query === 'string' ? { query: args.query } : {}),
        ...(kind ? { kind } : {}),
        ...(limit ? { limit } : {}),
      });
      if (args.format === 'md') return labels.formatMd(rows);
      if (!rows.length) {
        return args.query || kind
          ? '没有匹配的标签。'
          : '还没有贴过标签。先用 qq2_image_tag 给表情包/合影等起个名字。';
      }
      const lines = rows.map((rec) => {
        const id = rec.imageIds[rec.imageIds.length - 1] ?? '—';
        return `- ${id} | ${rec.label} | ${kindLabel(rec.kind)}${rec.saved ? ` | ${rec.saved}` : ''}`;
      });
      return [`共 ${rows.length} 条:`, ...lines].join('\n');
    },
  };
}

function viewImageTool(ctx: WorldToolsContext): ToolDef {
  return {
    ...VIEW_IMAGE_DECL,
    handler: async (args) => {
      const vision = ctx.vision;
      if (!vision) return '[tool failed] auxiliary vision not configured';
      const id = normalizeImageId(String(args.image_id ?? ''));
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!prompt) return '[bad input] prompt must not be empty';
      if (!vision.hasImage(id)) {
        return `[bad input] image ${id} not found (may be from an earlier run or cleared)`;
      }
      try {
        return await vision.ask(id, prompt);
      } catch (e) {
        return `[tool failed] ${e instanceof Error ? e.message : String(e)}`;
      }
    },
  };
}

/** 标签库要的 hash:取图库直接有;视觉那条要现算一次。 */
async function hashOfImage(ctx: WorldToolsContext, id: string): Promise<string | undefined> {
  if (ctx.images) {
    const rec = ctx.images.get(id);
    if (rec?.hash) return rec.hash;
    if (rec) return (await ctx.images.resolve(id)).record.hash;
    return undefined;
  }
  if (ctx.vision?.hasImage(id)) {
    try {
      const got = await ctx.vision.getImageBytes(id);
      return got ? createHash('sha256').update(got.buffer).digest('hex') : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** 按 IMG-N 从任一条图片路读原始字节(发送图片、给标签算 hash 用)。 */
async function readStoredImage(
  ctx: WorldToolsContext,
  id: string,
): Promise<{ bytes: Uint8Array; mime: string } | null> {
  if (ctx.images) {
    if (!ctx.images.has(id)) return null;
    const cached = await ctx.images.readBytes(id);
    if (cached) return cached;
    const got = await ctx.images.resolve(id);
    return got.bytes && got.mime ? { bytes: got.bytes, mime: got.mime } : null;
  }
  if (ctx.vision?.hasImage(id)) {
    try {
      const got = await ctx.vision.getImageBytes(id);
      return got ? { bytes: got.buffer, mime: got.mime } : null;
    } catch {
      return null;
    }
  }
  return null;
}

async function readOriginalImage(
  ctx: WorldToolsContext,
  id: string,
): Promise<{ bytes: Uint8Array; mime: string; name: string } | null> {
  const original = await readStoredImage(ctx, id);
  if (!original) return null;
  const name = ctx.images?.filename(id) ?? ctx.vision?.filename(id);
  const detectedMime = detectImageMime(original.bytes);
  const mime = detectedMime ?? original.mime;
  const extension = detectedMime && MIME_EXT[detectedMime];
  if (!extension) return { bytes: original.bytes, mime, name: name ?? `${id}.img` };
  const ext = `.${extension}`;
  const suffix = name ? extOf(name) : '';
  if (name && (suffix === ext || (ext === '.jpg' && suffix === '.jpeg'))) {
    return { bytes: original.bytes, mime, name };
  }
  const stem = name ? name.slice(0, name.length - suffix.length) : id;
  return { bytes: original.bytes, mime, name: `${stem}${ext}` };
}

/** 取图库那条路:先读盘上那份(离线可),盘上没有才现取一次 —— 地址多半已过期,失败也照实回。 */
async function getImageViaLibrary(
  images: ImageLibrary,
  id: string,
  original: boolean,
): Promise<string | ToolOutcome> {
  if (!images.has(id)) return imageNotFound(id);
  let got = await images.readBytes(id);
  if (!got) {
    const res = await images.resolve(id);
    if (!res.bytes) return `[取回失败] ${res.text}`;
    got = { bytes: res.bytes, mime: res.mime ?? 'image/jpeg' };
  }
  const preview = original ? undefined : images.readGifPreview(id, got.bytes);
  return preview
    ? attachImage(id, preview.overview, 'image/png', images.describeId(id), true, {
        bytes: got.bytes,
        name: images.filename(id),
      }, preview.motion)
    : attachImage(id, got.bytes, got.mime, images.describeId(id));
}

/** 辅助视觉那条路:它的缓存里也有原始字节(已下载读本地,否则现下载)。 */
async function getImageViaVision(
  vision: VisionService,
  id: string,
  original: boolean,
): Promise<string | ToolOutcome> {
  if (!vision.hasImage(id)) return imageNotFound(id);
  try {
    const got = original ? await vision.getImageBytes(id) : await vision.getDisplayImage(id);
    if (!got) return imageNotFound(id);
    const isPreview = 'preview' in got && got.preview === true;
    const orig = isPreview ? await vision.getImageBytes(id).catch(() => null) : null;
    return attachImage(
      id,
      got.buffer,
      got.mime,
      undefined,
      isPreview,
      orig ? { bytes: orig.buffer, name: vision.filename(id) } : undefined,
      'motion' in got ? got.motion : undefined,
    );
  } catch (e) {
    return `[取回失败] ${e instanceof Error ? e.message : String(e)}`;
  }
}
