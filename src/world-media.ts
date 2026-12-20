/**
 * QQ2 World 的媒体、附件、编号与通用异步辅助函数（纯逻辑，无 World 状态依赖）。
 */
import type { BlobInput, ToolOutcome } from 'cortico/core/types.ts';
import { extOf } from './files.ts';
import { motionNote, type GifMotion } from './gif-preview.ts';

export const GIF_PREVIEW_NOTE =
  '预览为 GIF 分帧图（从左到右、从上到下看同一段动画的动作、表情和字幕变化，间隔不固定）；保存或转发原 GIF 请用下方原件句柄，不要 save_blob 分帧图';

export function extractImageUrl(data: Record<string, unknown>): string {
  if (typeof data.url === 'string' && data.url) return data.url;
  if (typeof data.file === 'string' && data.file) return data.file;
  return '';
}

/** 使用 QQ 给出的文件名，跳过 URL、路径和协议端以哈希命名的占位值。 */
export function extractImageName(data: Record<string, unknown>): string | undefined {
  for (const value of [data.name, data.filename, data.file]) {
    if (typeof value !== 'string') continue;
    const name = value.trim();
    if (!name || name.length > 200 || /[<>:"/\\|?*\x00-\x1f\x7f]|\.$/.test(name)) continue;
    if (/^(?:[a-f0-9]{32}|[a-f0-9]{64})(?:\.[a-z0-9]+)?$/i.test(name)) continue;
    return name;
  }
  return undefined;
}

/** 渲染阶段的 GIF 提示仅依据 url/file 的 .gif 后缀。 */
export function looksLikeGif(data: Record<string, unknown>): boolean {
  const gifExt = /\.gif(\?|#|$)/i;
  const url = typeof data.url === 'string' ? data.url : '';
  const file = typeof data.file === 'string' ? data.file : '';
  return gifExt.test(url) || gifExt.test(file);
}

/** 归一化主 agent 写的图片 ID:"IMG-3"/"img3"/"3" → "IMG-3" */
export function normalizeImageId(raw: string): string {
  const m = raw.match(/(\d+)/);
  return m ? `IMG-${m[1]}` : raw.trim();
}

/**
 * 只把**看起来就是图片编号**的输入当 IMG-N;`log:...` / `mem:...` 里也有数字,
 * 不能拿 normalizeImageId 去猜。
 */
export function parseImageId(raw: string): string | null {
  const s = raw.trim();
  if (!/^(?:img-?)?\d+$/i.test(s)) return null;
  return normalizeImageId(s);
}

/** 在「[图片 …]」这类整行后面补一句;不是方括号行就另起一行。 */
export function withNote(text: string, note: string): string {
  return text.endsWith(']') ? `${text.slice(0, -1)};${note}]` : `${text}\n${note}`;
}

export function attachOffNote(id: string): string {
  return `本群自动看图已关,要看用 qq2_get_image("${id}")`;
}

/** 归一化文件编号,口径与图片一致:"FILE-3"/"file3"/"3" → "FILE-3" */
export function normalizeFileId(raw: string): string {
  const m = raw.match(/(\d+)/);
  return m ? `FILE-${m[1]}` : raw.trim();
}

/**
 * 限时等待:超时(或对方抛错)回 `null`,由调用方决定占位与稍后重取。
 *
 * 用它而不是 `Promise.race` 裸写,是因为要**清掉定时器** —— 否则每处理一条文件/语音
 * 就留一个挂着的 timer,量上来会拖住进程退出。
 */
export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), Math.max(0, ms));
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

/**
 * 取不回时的那句话。说清"可能为什么"比一句 not found 有用:编号是跨重启接着走的,
 * 所以不认识一个编号,多半是它属于上一次运行、或缓存被清过。顺带教她怎么翻还有哪些。
 */
export function imageNotFound(id: string): string {
  return `[not found] ${id} is not in the image store — the number is most likely from an earlier run, `
    + 'or the cache was cleared. Try another id, or search the history for the ones that exist: '
    + 'qq2_grep_history with pattern IMG-.';
}

export function ensureGifFilename(id: string, name?: string): string {
  if (!name) return `${id}.gif`;
  const suffix = extOf(name);
  if (suffix === '.gif') return name;
  const stem = suffix ? name.slice(0, name.length - suffix.length) : name;
  return `${stem || id}.gif`;
}

/** 原 GIF 的非视觉二进制附件句柄：不进视觉上下文，可直接 save_blob 保存真动图或传给 qq2_draft 发图。 */
export function gifOriginalAttachment(id: string, bytes: Uint8Array, name?: string): BlobInput {
  const fileName = ensureGifFilename(id, name);
  return {
    bytes,
    mime: 'application/octet-stream',
    name: fileName,
    fallbackText: `GIF 原件 ${id}（${fileName}，保存或转发动图请用此句柄，不要保存分帧图）`,
  };
}

export function gifPreviewNote(motion?: GifMotion): string {
  return motion ? GIF_PREVIEW_NOTE + '。' + motionNote(motion) : GIF_PREVIEW_NOTE;
}

export function imageAttachments(
  id: string, bytes: Uint8Array, mime: string, gifPreview = false, motion?: GifMotion,
): BlobInput[] {
  const blobs: BlobInput[] = [{ bytes, mime, name: id, fallbackText: `图片 ${id}${gifPreview ? '（GIF 分帧图）' : ''}` }];
  if (motion) blobs.push({
    bytes: motion.png, mime: 'image/png', name: `${id}-motion.png`,
    fallbackText: `图片 ${id}（GIF 动作补充图）`,
  });
  return blobs;
}

/** 按编号取回一张图片或它的 GIF 预览（GIF 预览同时附原件二进制句柄，避免误存分帧图）。 */
export function attachImage(
  id: string,
  bytes: Uint8Array,
  mime: string,
  described?: string,
  gifPreview = false,
  gifOriginal?: { bytes: Uint8Array; name?: string },
  motion?: GifMotion,
): ToolOutcome {
  const head = described ?? `[图片 ${id}${mime === 'image/gif' ? '(GIF)' : ''} ${Math.round(bytes.byteLength / 1024)}KB]`;
  const note = gifPreview
    ? ` ${gifPreviewNote(motion)}。若需直接以 image/gif 挂载给视觉模型，可设 original=true。`
    : '';
  const blobs = imageAttachments(id, bytes, mime, gifPreview, motion);
  if (gifPreview && gifOriginal) {
    blobs.push(gifOriginalAttachment(id, gifOriginal.bytes, gifOriginal.name));
  }
  const saveTip = gifPreview && gifOriginal
    ? '要留住真动图请用下方「GIF 原件」的 log: 句柄调用 save_blob 存成 .gif（不要存分帧图）。'
    : '要留就用 save_blob 存进你的工作区;不存的话它只在这次上下文里。';
  return {
    text: `${head} 取回来了。${note} ${saveTip}`,
    blobs,
  };
}

/** 逐条发送之间的停顿(拆句用)。 */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
