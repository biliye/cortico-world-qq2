/**
 * QQ2 World 的静态工具声明与事件源常量。
 *
 * 工具的名字、描述、参数、标签只有一份，tools() 拿它拼 handler，
 * definition.ts 里的 describe.tools 也拿它，确保 check:extension 逐字一致。
 */
import type { ToolDef } from 'cortico/core/types.ts';
import { IMAGE_KIND_IDS } from './labels.ts';
import { COUNT_MAX } from './config.ts';
import { QQ_MODES } from './modes.ts';
import { HISTORY_TOOL_DECLS } from './onebot/history-tools.ts';

/** `qq_draft` → `qq2_draft`:本包的工具名与内建 qq World 的错开(内建那些名字已被占用)。 */
export function renameQqTool(name: string): string {
  return name.replace(/^qq_/, 'qq2_');
}

/**
 * 事件与历史查询用的 source,**沿用内置的 `qq`**,而不是本 World 的 id `qq2`。
 *
 * 这是有意的不一致,理由在数据那一侧:`source` 是历史命名空间——`store.range({source})`、
 * 历史工具、控制台事件面板、引用回复用的消息号索引,全部按它找。迁移那一刻事件库里已有
 * **682 条** source=qq 的记录(其中 534 条是他的消息);换成 `qq2` 就等于把她的 QQ 历史
 * 劈成两半,`qq2_read_history` 从此查不到迁移前说过的话,面板里也只剩一半。
 *
 * `source` 在 core 里只当过滤键用,不对照 World id(`event-store.ts:249/275`、
 * `web/server.ts:1302`),所以这样写没有副作用;唯一要守的是:内置那个 qq World 必须
 * 关掉(`worlds.qq.enabled: false`),否则两个 World 往同一个命名空间里写。
 */
export const EVENT_SOURCE = 'qq';

/** `qq2_mode` */
export const MODE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq2_mode',
  description:
    'Choose how group-chat QQ messages reach you. "batch": hold group messages briefly and hand them over as one batch '
    + 'once the room goes quiet; a direct @mention, quote-reply to your message, or poke to you still wakes you at once (the default). '
    + '"count": deliver full messages per group at count (default 5) or seconds from the first message (default 30), whichever comes first. '
    + 'Mentions, replies to you and pokes to you still wake you immediately. '
    + '"digest": keep group messages in a window and hand over one compact summary per window (default 10 minutes); '
    + 'a direct @mention, quote-reply to you, or poke to you still wakes you at once. '
    + '"sleep": keep recording group messages but stop waking you, and do not pile them up for later; read them '
    + 'back with qq2_read_history when you want; a direct @mention, quote-reply to you, or poke to you still wakes you at once. '
    + 'Group chats only: private messages are unaffected either way. '
    + 'The setting is written back to config and survives a restart.',
  tags: ['act'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      mode: {
        type: 'string',
        enum: [...QQ_MODES],
        description: 'batch=攒批(默认)、count=按条数、digest=压缩、sleep=睡眠。',
      },
      count: {
        type: 'integer', minimum: 1, maximum: COUNT_MAX.count,
        description: 'Only for "count": messages per group per batch (default 5). Omit to keep the setting.',
      },
      seconds: {
        type: 'integer', minimum: 1, maximum: COUNT_MAX.seconds,
        description: 'Only for "count": maximum seconds from the first message (default 30). Omit to keep the setting.',
      },
      minutes: {
        type: 'number',
        minimum: 0.1,
        maximum: 1440,
        description:
          'Only for "digest": how long one window lasts, in minutes (default 10). Omit to keep the current value. '
          + 'Written back to config, so it survives a restart.',
      },
    },
    required: ['mode'],
  },
};

/** `qq2_draft` */
export const DRAFT_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq2_draft',
  description:
    'Stage a QQ message or file without sending. This ends the current tool sequence so you can review the draft and any newly arrived user events once before calling confirm (send or cancel). An unconfirmed draft is discarded at end of turn.',
  tags: ['speak'],
  barrierAfter: true,
  parameters: {
    type: 'object',
    properties: {
      to: {
        type: 'string',
        description:
          'Target conversation: "group:<id>" or "private:<id>" (numeric QQ group/user id, not a name). Optional when reply_to is given (taken from the quoted message).',
      },
      text: { type: 'string', description: 'Message text. Optional if image is given.' },
      image: {
        type: 'string',
        description:
          'Optional. An image to send, given by IMG-N (e.g. IMG-3, for one that came through QQ even if you '
          + 'did not keep it), a log: handle from a [blob ...] line you saw, or a mem: handle of one kept '
          + 'in your workspace. Prefer mem: for pictures you want to keep sending; IMG-N stops working '
          + 'when the image cache is cleared.',
      },
      file: {
        type: 'string',
        description: 'Send one file (up to 10 MiB) to an explicit target. Use a FILE-N id or a log: or mem: attachment handle. Leave text, image and reply_to empty.',
      },
      filename: {
        type: 'string',
        description: 'Filename shown in QQ, including the extension. Required for a log: or mem: handle; a FILE-N id defaults to its original name.',
      },
      reply_to: {
        type: 'string',
        description:
          'Optional. The QQ message id to quote-reply — the `#<id>` shown at the start of that message line.',
      },
    },
    required: [],
  },
};

/** `qq2_confirm` */
export const CONFIRM_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq2_confirm',
  description:
    'Use decision="send" to submit the last draft or decision="cancel" to discard it. Receipts distinguish queued, bridge-confirmed, and unknown. '
    + 'Check QQ before resending anything queued or unknown. A failure before submission or a definite rejection can leave the draft available for retry. '
    + 'If a file recipient was removed from the watch list, the file draft is discarded. Stage a new draft with a watched recipient.',
  tags: ['speak'],
  parameters: {
    type: 'object',
    properties: {
      decision: {
        type: 'string',
        enum: ['send', 'cancel'],
        description: '"send" or "cancel".',
      },
    },
    required: ['decision'],
  },
};

/** `qq2_say` */
export const SAY_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq2_say',
  description:
    'Say it out loud: send a **QQ voice bar** (your own voice) to one conversation ("group:<id>" or "private:<id>"). '
    + 'A voice bar is a message of its own — it carries no text, no image and no quote-reply. '
    + 'Keep it short: what you would actually say out loud is one or two sentences. '
    + 'Longer text is split at sentence boundaries up to the configured limit (default 2 bars). If it still does not fit, use text instead. '
    + 'Voice must be enabled. Group chats also require the group voice switch. '
    + 'Save the returned audio using its handle. This tool accepts text only and cannot replay an audio handle. '
    + 'Queued or unknown receipts may already have been delivered: do not repeat them or send the same content as text.',
  tags: ['speak'],
  barrierAfter: true,
  parameters: {
    type: 'object',
    properties: {
      to: {
        type: 'string',
        description: 'Target conversation: "group:<id>" or "private:<id>" (numeric QQ group/user id, not a name).',
      },
      text: {
        type: 'string',
        description: 'What to say. Short — one or two sentences, like a person speaking.',
      },
    },
    required: ['to', 'text'],
  },
};

/** `qq2_read_file`(文件库在时才有) */
export const READ_FILE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq2_read_file',
  description:
    'Read a text file that came through QQ, by its FILE-N id, one stretch at a time. Small files already '
    + 'reach you in full inside the message; this is for the bigger ones, where the message only showed the '
    + 'first few lines. offset/limit count LINES and offset starts at 1. You get the text only — never raw bytes.',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      file_id: { type: 'string', description: 'File id from a "[文件 … FILE-3]" line, e.g. FILE-3 (file3 and 3 work too).' },
      offset: { type: 'integer', description: 'First line to read, 1-based. Defaults to 1.' },
      limit: { type: 'integer', description: 'How many lines to read. Defaults to 200.' },
    },
    required: ['file_id'],
  },
};

export const GET_ATTACHMENT_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq2_get_attachment',
  description:
    'Retrieve the original bytes of a QQ attachment by its IMG-N or FILE-N id. The receipt gives a filename '
    + 'and a Cortico log: handle you can pass to another tool, such as devshop_start. Choose an accepted '
    + 'destination filename if that tool rejects the original name. Image originals, '
    + 'including animated GIFs, are handed off as binary files. Use qq2_get_image to see the preview, or qq2_read_file to read text.',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      attachment_id: { type: 'string', description: 'The full QQ attachment id, e.g. IMG-3 or FILE-8.' },
    },
    required: ['attachment_id'],
  },
};

/** `qq2_get_image`(视觉或取图库任一在时才有) */
export const GET_IMAGE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq2_get_image',
  description:
    'Bring back a QQ image by its IMG-N id, using the local copy when available. '
    + 'For GIFs, returns a PNG overview, an optional extra grid of motion frames (interleave by frame number), and a binary log: handle for the original GIF '
    + '(use that original handle with save_blob or qq2_draft; do not save the preview grids). '
    + 'Set original=true to attach the original GIF directly as image/gif. '
    + 'If you want to keep an image, save_blob it: an attachment you do not save is out of reach again once this leaves your context.',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      image_id: {
        type: 'string',
        description: 'Image id from a "[图片 IMG-N …]" line, e.g. IMG-3 (img3 and 3 work too).',
      },
      original: { type: 'boolean', description: 'Attach the original GIF directly as image/gif instead of the PNG preview.' },
    },
    required: ['image_id'],
  },
};

/** `qq2_image_tag`(标签库在时才有) */
export const IMAGE_TAG_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq2_image_tag',
  description:
    'Give an image that came through QQ a name of your own and one fixed kind, so later copies of the '
    + 'same picture arrive as text you can recognize instead of bytes. The label is keyed by content: '
    + 'every copy with identical bytes shares it. Use it for stickers you want to find again, and for '
    + 'photos/letters/screenshots worth remembering. If you saved the picture with save_blob, pass the '
    + 'mem: handle as saved so the album can point at your copy.',
  tags: ['write'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      image_id: { type: 'string', description: 'Image id from a "[图片 IMG-N …]" line, e.g. IMG-3.' },
      label: { type: 'string', description: 'One short name of your own, e.g. "无语猫" (max 80 characters).' },
      kind: {
        type: 'string',
        enum: [...IMAGE_KIND_IDS],
        description: 'sticker=表情包, photo=合影, letter=信, screenshot=截图, other=其他.',
      },
      saved: {
        type: 'string',
        description: 'Optional mem: handle of the copy you kept in your workspace (from save_blob).',
      },
    },
    required: ['image_id', 'label', 'kind'],
  },
};

/** `qq2_images`(标签库在时才有) */
export const IMAGE_LIST_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq2_images',
  description:
    'List the images you have named, newest label first; filter with a word or a kind. With format="md" '
    + 'you get the lines to write into note/library/表情包.md (the label store stays the source of truth, '
    + 'so regenerate that file instead of editing it by hand). An image you have not named will not be '
    + 'listed; bring it back by its IMG-N with qq2_get_image first.',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: 'string', description: 'Match the label, kind, IMG-N or saved path. Omit for all.' },
      kind: {
        type: 'string',
        enum: [...IMAGE_KIND_IDS],
        description: 'Only this kind: sticker=表情包, photo=合影, letter=信, screenshot=截图, other=其他.',
      },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many to return. Default 50.' },
      format: {
        type: 'string',
        enum: ['text', 'md'],
        description: 'text (default): one line per image; md: ready to write into note/library/表情包.md.',
      },
    },
    required: [],
  },
};

/** `qq2_view_image`(配了辅助视觉才有) */
export const VIEW_IMAGE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'qq2_view_image',
  description: 'Ask the auxiliary vision model a specific question about an image.',
  tags: ['read'],
  parameters: {
    type: 'object',
    properties: {
      image_id: { type: 'string', description: 'Image id, e.g. IMG-3.' },
      prompt: { type: 'string', description: 'Your question about the image.' },
    },
    required: ['image_id', 'prompt'],
  },
};

/**
 * 历史工具那两条的声明是**框架给的**(`HISTORY_TOOL_DECLS`),这里只改名。
 * `tools()` 里跑的是 `createHistoryTools` 现造的那份 —— 两者出自框架同一个常量,名字与字段不会走偏。
 */
export const QQ2_HISTORY_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> =
  HISTORY_TOOL_DECLS.map((decl) => ({ ...decl, name: renameQqTool(decl.name) }));

/** 全部工具的静态声明,顺序与 `tools()` 一致;定义里的 `describe.tools` 直接取它。 */
export const QQ2_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  MODE_DECL,
  DRAFT_DECL,
  CONFIRM_DECL,
  SAY_DECL,
  ...QQ2_HISTORY_TOOL_DECLS,
  VIEW_IMAGE_DECL,
  GET_IMAGE_DECL,
  IMAGE_TAG_DECL,
  IMAGE_LIST_DECL,
  READ_FILE_DECL,
  GET_ATTACHMENT_DECL,
];
