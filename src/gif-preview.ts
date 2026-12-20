import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GifReader } from 'omggif';
import { PNG } from 'pngjs';

export const GIF_PREVIEW_VERSION = 3;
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

export interface GifMotion {
  png: Buffer;
  overviewFrames: number[];
  detailFrames: number[];
}

export interface GifPreview {
  overview: Buffer;
  motion?: GifMotion;
}

export function motionNote(motion: GifMotion): string {
  return `第一张是全程总览（帧 ${motion.overviewFrames.join(',')}），第二张补充同一段动作（帧 ${motion.detailFrames.join(',')}）。按帧号穿插理解，第二张不是后续剧情。`;
}

interface Sample {
  frame: number;
  rgb: Uint8Array;
}

interface Midpoint extends Sample {
  tile: PNG;
}

// Measure novelty against the entire overview, then against each extra tile
// already chosen. This suppresses static holds, repeated loops and hard cuts
// between a few fixed scenes. Scores are mean absolute channel differences.
function motionSheet(overview: Sample[], candidates: Midpoint[]): GifMotion | undefined {
  if (candidates.length < 9) return;
  const distance = (a: Sample, b: Sample) => changeScore(a.rgb, b.rgb, 0) / a.rgb.length;
  const ranked = candidates.map(mid => ({
    mid, score: Math.min(...overview.map(other => distance(mid, other))),
  }));
  const selected: Midpoint[] = [];
  while (selected.length < 9) {
    const best = ranked.reduce((a, b) => a.score >= b.score ? a : b);
    if (best.score < 12) return;
    selected.push(best.mid);
    for (const entry of ranked) entry.score = Math.min(entry.score, distance(entry.mid, best.mid));
  }
  selected.sort((a, b) => a.frame - b.frame);
  const { width, height } = selected[0]!.tile;
  const sheet = new PNG({ width: 3 * width + 2 * GUTTER, height: 3 * height + 2 * GUTTER });
  sheet.data.fill(255);
  selected.forEach(({ tile }, i) => {
    PNG.bitblt(tile, sheet, 0, 0, width, height, i % 3 * (width + GUTTER), Math.floor(i / 3) * (height + GUTTER));
  });
  return {
    png: PNG.sync.write(sheet, { colorType: 2, filterType: 0 }),
    overviewFrames: overview.map(s => s.frame),
    detailFrames: selected.map(s => s.frame),
  };
}

function renderGifPreview(bytes: Uint8Array): GifPreview | undefined {
  if (bytes.length < 14 || bytes.length > MAX_INPUT_BYTES) return undefined;
  const gif = new GifReader(bytes);
  const { width, height } = gif;
  const canvasPixels = width * height;
  const count = gif.numFrames();
  if (!count || count > MAX_FRAMES || !canvasPixels || canvasPixels > MAX_CANVAS_PIXELS) return undefined;
  const frames = Array.from({ length: count }, (_, index) => gif.frameInfo(index));
  for (const frame of frames) {
    const { x, y, width: w, height: h, data_offset: offset, data_length: length } = frame;
    const codeSize = bytes[offset];
    if (!w || !h || x + w > width || y + h > height || offset + length > bytes.length
      || codeSize === undefined || codeSize < 2 || codeSize > 8) return undefined;
  }

  // Thin out candidates only when necessary, never the dependencies needed
  // to render them. Keep the original total pixel budget for unsolicited GIFs.
  let samples = count;
  let steps = planFrames(frames, canvasPixels, samples);
  for (const limit of [64, 32, 16, 9]) {
    if (steps || limit >= samples) continue;
    samples = limit;
    steps = planFrames(frames, canvasPixels, samples);
  }
  if (!steps) return undefined;
  const grid = samples >= 16 ? 4 : 3;
  const scale = Math.min(1, TILE_LIMIT / Math.max(width, height));
  const tileWidth = Math.max(1, Math.round(width * scale));
  const tileHeight = Math.max(1, Math.round(height * scale));
  const sheet = new PNG({
    width: grid * tileWidth + (grid - 1) * GUTTER,
    height: grid * tileHeight + (grid - 1) * GUTTER,
  });
  sheet.data.fill(255);
  const canvas = Buffer.alloc(canvasPixels * 4);
  const clear = Buffer.alloc(4);
  const background = backgroundColor(bytes);
  if (background && frames[0]!.transparent_index === null) canvas.fill(background);
  let previous: Buffer | undefined;
  const overview: Sample[] = [];
  const midpoints: Midpoint[] = [];
  function paint(slot: number, target = sheet): void {
    const left = (slot % grid) * (tileWidth + GUTTER);
    const top = Math.floor(slot / grid) * (tileHeight + GUTTER);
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
      if (grid === 3) {
        while (slot < 9 && Math.round(slot * (samples - 1) / 8) === candidate) paint(slot++);
      } else if (candidate === samples - 1) {
        overview[15] = { frame: index + 1, rgb: signature(canvas, width, height) };
        paint(15);
      } else {
        // Reserve both endpoints and divide the interior into 14 nonempty
        // windows. A one-frame change can win against a long static hold.
        const next = candidate === 0 ? 0 : 1 + Math.floor((candidate - 1) * 14 / (samples - 2));
        if (next !== slot) {
          slot = next;
          anchor = winner;
          bestScore = -1;
        }
        const current = signature(canvas, width, height);
        // Only keep one additional downscaled tile per window. No second
        // decode pass or unbounded list of full resolution frames.
        if (samples >= 30 && next > 0 && candidate === 1 + Math.floor((next - 0.5) * (samples - 2) / 14)) {
          const tile = new PNG({ width: tileWidth, height: tileHeight });
          paint(0, tile);
          midpoints.push({ frame: index + 1, rgb: current, tile });
        }
        const score = anchor ? changeScore(current, anchor, frame.delay) : 0;
        if (score > bestScore) {
          bestScore = score;
          winner = current;
          overview[slot] = { frame: index + 1, rgb: current };
          paint(slot);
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
    overview: PNG.sync.write(sheet, { colorType: 2, filterType: 0 }),
    motion: motionSheet(overview, midpoints),
  };
}

function readMotion(path: string): GifMotion | undefined {
  if (!existsSync(path)) return;
  try {
    const { overviewFrames, detailFrames, png } = JSON.parse(readFileSync(path, 'utf8'));
    const valid = (frames: unknown, count: number) => Array.isArray(frames) && frames.length === count
      && frames.every(n => Number.isInteger(n) && n >= 1 && n <= MAX_FRAMES);
    if (!valid(overviewFrames, 16) || !valid(detailFrames, 9) || typeof png !== 'string') return;
    const bytes = Buffer.from(png, 'base64');
    if (bytes.readUInt32BE(0) === 0x89504e47) return { overviewFrames, detailFrames, png: bytes };
  } catch {
    // The main sheet remains usable if the optional detail file is damaged.
  }
}

/** Both sheets share the original GIF's hash and never participate in deduplication. */
export function cachedGifPreview(dir: string, hash: string, bytes: Uint8Array): GifPreview | undefined {
  if (!/^[a-f0-9]{64}$/.test(hash) || !isGif(bytes)) return undefined;
  const stem = join(dir, `${hash}.v${GIF_PREVIEW_VERSION}`);
  const path = stem + '.gif-preview.png';
  const extraPath = stem + '.gif-motion.json';
  let preview: GifPreview | undefined;
  try {
    if (existsSync(path)) return { overview: readFileSync(path), motion: readMotion(extraPath) };
    preview = renderGifPreview(bytes);
    if (preview?.motion) {
      const { png, ...frames } = preview.motion;
      writeFileSync(extraPath, JSON.stringify({ ...frames, png: png.toString('base64') }));
    }
    if (preview) writeFileSync(path, preview.overview);
  } catch {
    // Bad GIF data or an unavailable preview file must not prevent delivery of the original.
  }
  return preview;
}
