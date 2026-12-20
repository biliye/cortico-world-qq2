import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GifReader } from 'omggif';
import { PNG } from 'pngjs';
import { colorLabel, motionHints, validHints, type Motion, type MotionTile } from './gif-motion.ts';

export const GIF_PREVIEW_VERSION = 6;
const TILE_LIMIT = 240;
const GUTTER = 3;
// Bound the work from unsolicited files independently of the download limit.
const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_CANVAS_PIXELS = 2 * 1024 * 1024;
const MAX_FRAMES = 2048;
const MAX_DECODE_WORK = 32 * 1024 * 1024;
const decoder = new TextDecoder();

export function isGif(bytes: Uint8Array): boolean {
  const signature = decoder.decode(bytes.subarray(0, 6));
  return signature === 'GIF87a' || signature === 'GIF89a';
}

type Frame = ReturnType<GifReader['frameInfo']>;

// omggif 1.0.10 retains the last graphic control extension across images.
// Walk only the extension blocks between images, skipping comments and app
// data by length so their contents cannot be mistaken for a control block.
function hasFrameControl(bytes: Uint8Array, start: number, end: number): boolean {
  let pos = start;
  while (pos < end && bytes[pos] === 0x21) {
    if (bytes[pos + 1] === 0xf9) return true;
    pos += 2;
    while (pos < end && bytes[pos]) pos += 1 + bytes[pos];
    pos++;
  }
  return false;
}

function fillRect(canvas: Buffer, width: number, rect: Pick<Frame, 'x' | 'y' | 'width' | 'height'>, color: Buffer): void {
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    const start = (y * width + rect.x) * 4;
    canvas.fill(color, start, start + rect.width * 4);
  }
}

function backgroundColor(bytes: Uint8Array): Buffer | undefined {
  const packed = bytes[10] ?? 0;
  const index = bytes[11] ?? 0;
  const offset = 13 + index * 3;
  if (!(packed & 0x80) || index >= (2 << (packed & 7)) || offset + 2 >= bytes.length) return undefined;
  return Buffer.from([bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, 255]);
}

// Walk backwards from the requested samples. A partial frame needs the
// preceding canvas, an opaque full frame replaces it. A disposal of 2 only
// contributes a cleared rectangle, while 3 leaves no lasting change.
interface Step {
  sample: boolean;
  decode: boolean;
  clear: boolean;
  restore: boolean;
}

function planFrames(frames: Frame[], pixels: number, samples: number): Step[] | undefined {
  const targets = new Set(Array.from({ length: samples }, (_, i) =>
    Math.round(i * (frames.length - 1) / Math.max(1, samples - 1))));
  const steps: Step[] = [];
  let work = 0;
  let needCanvas = false;
  for (let i = frames.length - 1; i >= 0; i--) {
    const frame = frames[i];
    const area = frame.width * frame.height;
    const sample = targets.has(i);
    const clear: boolean = needCanvas && frame.disposal === 2;
    const keepPrevious: boolean = needCanvas && frame.disposal === 3;
    const decode: boolean = sample || (needCanvas && !clear && !keepPrevious);
    const restore = sample && keepPrevious;
    steps[i] = { sample, decode, clear, restore };
    if (decode) work += area;
    if (clear) work += area;
    if (restore) work += 2 * pixels;
    if (work > MAX_DECODE_WORK) return undefined;
    needCanvas = keepPrevious || (clear && area < pixels)
      || (decode && (area < pixels || frame.transparent_index !== null));
  }
  return steps;
}

// Compare the composited image with the last chosen tile. A small RGB sample
// avoids keeping a copy of every frame or re-decoding the animation.
function signature(canvas: Buffer, width: number, height: number): Uint8Array {
  const cols = Math.min(width, 32);
  const rows = Math.min(height, 32);
  const rgb = new Uint8Array(cols * rows * 3);
  let n = 0;
  for (let y = 0; y < rows; y++) {
    const row = Math.floor((y + 0.5) * height / rows) * width;
    for (let x = 0; x < cols; x++) {
      const p = (row + Math.floor((x + 0.5) * width / cols)) * 4;
      for (let c = 0; c < 3; c++) rgb[n++] = canvas[p + 3] ? canvas[p + c] : 255;
    }
  }
  return rgb;
}

function changeScore(current: Uint8Array, previous: Uint8Array, delay: number): number {
  let diff = 0;
  for (let i = 0; i < current.length; i++) diff += Math.abs(current[i] - previous[i]);
  // Break comparable changes in favour of a held pose, without letting a
  // single long pause dominate the entire sequence. GIF delays are in 10 ms.
  return diff * (1 + Math.min(delay, 50) / 100);
}

const PAGE_SIZE = 16;
const MAX_PAGES = 4;
const TAIL_SIZES = [12, 9, 6, 4];

export interface GifPreview {
  pages: Buffer[];
  frames: number[][];
  columns: number[];
  count: number;
  motion: Motion[];
}

export function pageNote(preview: GifPreview): string {
  const pages = preview.frames.map((frames, i) =>
    `第${i + 1}张（${frames.length / preview.columns[i]}行${preview.columns[i]}列，帧 ${frames.join(',')}）`);
  const frames = preview.frames.flat();
  function position(slot: number) {
    const page = Math.floor(slot / PAGE_SIZE), cell = slot % PAGE_SIZE;
    const cols = preview.columns[page];
    return `第${page + 1}张第${Math.floor(cell / cols) + 1}行第${cell % cols + 1}列`;
  }
  const hints = preview.motion.map(([rgb, first, last, x0, y0, x1, y1]) => {
    const color = colorLabel(rgb) + '色块';
    if (first === last) return `${color}仅在采样帧${frames[first]}（${position(first)}）检测到`;
    const horizontal = Math.abs(x1 - x0) < 6 ? '' : x1 < x0 ? '左' : '右';
    const vertical = Math.abs(y1 - y0) < 6 ? '' : y1 < y0 ? '上' : '下';
    const axis = !vertical ? '水平' : !horizontal ? '竖直' : '斜';
    const span = Math.floor(first / PAGE_SIZE) === Math.floor(last / PAGE_SIZE) ? ''
      : `，从${position(first)}跨页延续至${position(last)}`;
    return `${color}帧${frames[first]}–${frames[last]}：${axis}向${horizontal}${vertical}移动，(${x0},${y0})→(${x1},${y1})（连续${last - first + 1}格${span}）`;
  });
  const guide = '每格是独立画面，只比较格内位置，拼图换行不代表下移。判断闪现物时需检查所有页面，文字、数字或图形延续到下一页都不算单格出现。';
  const note = `原动图共${preview.count}帧，按图片顺序连续阅读。${pages.join('，')}。` + guide;
  if (!hints.length) return note;
  const summary = preview.motion.every(([, a, b]) => a !== b) && frames.every((_, i) =>
    preview.motion.some(([, a, b]) => a <= i && i <= b))
    ? '跟踪结果：单格新增色块为零。若无独立于这些轨迹的额外证据，单格标记应答无。' : '';
  return note + '格内色块中心实测（近似色，左上为原点，百分比坐标）。同色主体的方向以格内位移为准，不要添加拼图排版造成的位移。\n'
    + hints.join('\n') + '。' + summary;
}

// Fit complete grids first. Round only the final grid down, then resample
// the entire timeline so the last frame is never lost to rounding.
function pageSizes(count: number, samples: number): number[] {
  const budget = Math.min(samples, MAX_PAGES * PAGE_SIZE, Math.max(PAGE_SIZE, Math.floor(count / 3)));
  const sizes = Array<number>(Math.floor(budget / PAGE_SIZE)).fill(PAGE_SIZE);
  const tail = TAIL_SIZES.find(size => size <= budget % PAGE_SIZE);
  if (tail) sizes.push(tail);
  return sizes.length ? sizes : [budget]; // One to three actual frames.
}

function renderGifPreview(bytes: Uint8Array): GifPreview | undefined {
  if (bytes.length < 14 || bytes.length > MAX_INPUT_BYTES) return undefined;
  const gif = new GifReader(bytes);
  const { width, height } = gif;
  const canvasPixels = width * height;
  const count = gif.numFrames();
  if (!count || count > MAX_FRAMES || !canvasPixels || canvasPixels > MAX_CANVAS_PIXELS) return undefined;
  const frames = Array.from({ length: count }, (_, index) => gif.frameInfo(index));
  let previousEnd = 0;
  for (const frame of frames) {
    const { x, y, width: w, height: h, data_offset: offset, data_length: length } = frame;
    const codeSize = bytes[offset];
    if (!w || !h || x + w > width || y + h > height || offset + length > bytes.length
      || codeSize === undefined || codeSize < 2 || codeSize > 8) return undefined;
    if (previousEnd && !hasFrameControl(bytes, previousEnd, offset)) {
      // frameInfo returns the same object used by decodeAndBlitFrameRGBA.
      frame.transparent_index = null;
      frame.disposal = 0;
      frame.delay = 0;
    }
    previousEnd = offset + length;
  }

  // Thin out candidates only when necessary, never the dependencies needed
  // to render them. Keep the original total pixel budget for unsolicited GIFs.
  let samples = count;
  let steps = planFrames(frames, canvasPixels, samples);
  for (const limit of [64, 48, 32, 16, ...TAIL_SIZES]) {
    if (steps || limit >= samples) continue;
    samples = limit;
    steps = planFrames(frames, canvasPixels, samples);
  }
  if (!steps) return undefined;
  const sizes = pageSizes(count, samples);
  const total = sizes.reduce((sum, n) => sum + n, 0);
  const scale = Math.min(1, TILE_LIMIT / Math.max(width, height));
  const tileWidth = Math.max(1, Math.round(width * scale));
  const tileHeight = Math.max(1, Math.round(height * scale));
  const sheets = sizes.map(size => {
    // Put more columns on portrait GIFs, more rows on landscape GIFs.
    const longer = size === 3 ? 3 : Math.ceil(Math.sqrt(size));
    const columns = width <= height ? longer : size / longer;
    const rows = size / columns;
    const sheet = new PNG({
      width: columns * tileWidth + (columns - 1) * GUTTER,
      height: rows * tileHeight + (rows - 1) * GUTTER,
    });
    sheet.data.fill(255);
    return { sheet, columns, numbers: Array<number>(size) };
  });
  const canvas = Buffer.alloc(canvasPixels * 4);
  const clear = Buffer.alloc(4);
  const background = backgroundColor(bytes);
  if (background && frames[0]!.transparent_index === null) canvas.fill(background);
  let previous: Buffer | undefined;
  const tiles: MotionTile[] = [];
  function paint(slot: number, frameNumber: number): void {
    const { sheet: target, columns, numbers } = sheets[Math.floor(slot / PAGE_SIZE)]!;
    const cell = slot % PAGE_SIZE;
    numbers[cell] = frameNumber;
    const left = (cell % columns) * (tileWidth + GUTTER);
    const top = Math.floor(cell / columns) * (tileHeight + GUTTER);
    tiles[slot] = { data: target.data, stride: target.width, left, top, width: tileWidth, height: tileHeight };
    for (let y = 0; y < tileHeight; y++) {
      let dst = ((top + y) * target.width + left) * 4;
      const row = Math.floor(y * height / tileHeight) * width;
      for (let x = 0; x < tileWidth; x++, dst += 4) {
        const src = (row + Math.floor(x * width / tileWidth)) * 4;
        // A better candidate can replace an earlier, opaque tile.
        if (canvas[src + 3]) target.data.writeUInt32LE(canvas.readUInt32LE(src), dst);
        else target.data.writeUInt32LE(0xffffffff, dst);
      }
    }
  }

  let slot = 0;
  let bestScore = -1;
  let anchor: Uint8Array | undefined;
  let winner: Uint8Array | undefined;
  let candidate = 0;
  for (const [index, frame] of frames.entries()) {
    const step = steps[index];
    if (step.restore) {
      previous ??= Buffer.alloc(canvas.length);
      canvas.copy(previous);
    }
    if (step.decode) gif.decodeAndBlitFrameRGBA(index, canvas);
    if (step.sample) {
      if (count < PAGE_SIZE) {
        if (slot < total && Math.round(slot * (samples - 1) / Math.max(1, total - 1)) === candidate) {
          paint(slot++, index + 1);
        }
      } else if (candidate === samples - 1) {
        paint(total - 1, index + 1);
      } else {
        // One winner per interval across all pages, with both endpoints fixed.
        const next = candidate === 0 ? 0 : 1 + Math.floor((candidate - 1) * (total - 2) / (samples - 2));
        if (next !== slot) {
          slot = next;
          anchor = winner;
          bestScore = -1;
        }
        const current = signature(canvas, width, height);
        const score = anchor ? changeScore(current, anchor, frame.delay) : 0;
        if (score > bestScore) {
          bestScore = score;
          winner = current;
          paint(slot, index + 1);
        }
      }
      candidate++;
    }
    if (step.clear) {
      fillRect(canvas, width, frame, (frame.transparent_index === null && background) || clear);
    } else if (step.restore) {
      previous!.copy(canvas);
    }
  }
  return {
    pages: sheets.map(({ sheet }) => PNG.sync.write(sheet, { colorType: 2, filterType: 0 })),
    frames: sheets.map(({ numbers }) => numbers),
    columns: sheets.map(({ columns }) => columns),
    motion: motionHints(tiles),
    count,
  };
}

// The manifest is written last. Missing or incomplete pages trigger a local
// rebuild from the original rather than delivering a partial animation.
function readPreview(stem: string): GifPreview | undefined {
  if (!existsSync(stem + '.json')) return;
  try {
    const { count, frames, columns, lengths, motion } = JSON.parse(readFileSync(stem + '.json', 'utf8'));
    if (!Number.isInteger(count) || count < 1 || count > MAX_FRAMES
      || !Array.isArray(frames) || !frames.length || frames.length > MAX_PAGES
      || !Array.isArray(columns) || columns.length !== frames.length
      || !Array.isArray(lengths) || lengths.length !== frames.length) return;
    const pages: Buffer[] = [];
    let last = 0;
    for (const [i, numbers] of frames.entries()) {
      if (!Array.isArray(numbers) || !numbers.length || numbers.length > PAGE_SIZE) return;
      if ((i < frames.length - 1 && numbers.length !== PAGE_SIZE)
        || !Number.isInteger(columns[i]) || columns[i] < 1 || numbers.length % columns[i] !== 0) return;
      for (const n of numbers) {
        if (!Number.isInteger(n) || n <= last || n > count) return;
        last = n;
      }
      const page = readFileSync(`${stem}.${i}.gif-preview.png`);
      if (page.length !== lengths[i] || page.readUInt32BE(0) !== 0x89504e47) return;
      pages.push(page);
    }
    if (frames[0][0] === 1 && last === count && validHints(motion, frames.flat().length)) {
      return { pages, frames, columns, count, motion };
    }
  } catch {
    // Misses, stale manifests and interrupted writes are recoverable.
  }
}

/** Pages share the original GIF's hash and never participate in deduplication. */
export function cachedGifPreview(dir: string, hash: string, bytes: Uint8Array): GifPreview | undefined {
  if (!/^[a-f0-9]{64}$/.test(hash) || !isGif(bytes)) return undefined;
  const stem = join(dir, `${hash}.v${GIF_PREVIEW_VERSION}.gif`);
  const cached = readPreview(stem);
  if (cached) return cached;
  let preview: GifPreview | undefined;
  try {
    preview = renderGifPreview(bytes);
    if (preview) {
      const { pages, frames, count } = preview;
      const lengths = pages.map((page, i) => {
        writeFileSync(`${stem}.${i}.gif-preview.png`, page);
        return page.length;
      });
      writeFileSync(stem + '.json', JSON.stringify({ count, frames, lengths, columns: preview.columns, motion: preview.motion }));
    }
  } catch {
    // Bad GIF data or an unavailable preview file must not prevent delivery of the original.
  }
  return preview;
}
