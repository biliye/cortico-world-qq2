import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GifWriter } from 'omggif';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { cachedGifPreview } from '../src/gif-preview.ts';
import { movingGif } from './helpers/gif.ts';

let dir: string;
const hash = 'a'.repeat(64);
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'qq2-gif-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const palette = [0x000000, 0xff0000, 0x00ff00, 0x0000ff];
function animation(size: number, draw: (w: GifWriter) => void): Buffer {
  const bytes = Buffer.alloc(1024 * 1024);
  const writer = new GifWriter(bytes, size, size, { palette });
  draw(writer);
  return bytes.subarray(0, writer.end());
}

function tiles(bytes: Buffer, edge = 8, x = 0, y = 0): number[] {
  const png = PNG.sync.read(cachedGifPreview(dir, hash, bytes)!.overview);
  expect([png.width, png.height]).toEqual([4 * edge + 9, 4 * edge + 9]);
  return Array.from({ length: 16 }, (_, i) => {
    const row = Math.floor(i / 4) * (edge + 3) + y;
    const col = (i % 4) * (edge + 3) + x;
    return png.data.readUIntBE((row * png.width + col) * 4, 3);
  });
}

it.each([121, 800])('保留 %i 帧里的瞬间动作、首尾和先后顺序，跳过旧版缓存', count => {
  const gif = animation(8, w => {
    for (let i = 0; i < count; i++) {
      const color = i === 23 ? 1 : i === 81 ? 2 : i === count - 1 ? 3 : 0;
      w.addFrame(0, 0, 8, 8, Array(64).fill(color));
    }
  });
  writeFileSync(join(dir, hash + '.gif-preview.png'), 'legacy');
  const frames = tiles(gif);
  expect(frames[0]).toBe(0);
  expect(frames.at(-1)).toBe(palette[3]);
  expect(frames.filter(Boolean)).toEqual(palette.slice(1));
  expect(tiles(gif)).toEqual(frames);
});

it('局部透明帧合成后再选，恢复前一画面和清背景都生效', () => {
  const gif = animation(8, w => {
    w.addFrame(0, 0, 8, 8, Array(64).fill(1));
    w.addFrame(0, 0, 2, 1, [2, 0], { transparent: 0, disposal: 3 });
    w.addFrame(0, 0, 1, 1, [3], { disposal: 2 });
    for (let i = 3; i < 16; i++) w.addFrame(7, 7, 1, 1, [1], { delay: 1 });
  });
  expect(tiles(gif).slice(0, 4)).toEqual([palette[1], palette[2], palette[3], 0]);
  expect(tiles(gif, 8, 1, 0)).toEqual(Array(16).fill(palette[1]));
});

it('全帧解码超过预算时仍能跨独立帧取到结尾', () => {
  const gif = animation(512, w => {
    const pixels = Array(512 * 512).fill(1);
    for (let i = 0; i < 130; i++) w.addFrame(0, 0, 512, 512, i === 129 ? pixels.fill(2) : pixels);
  });
  expect(tiles(gif, 240)).toEqual([...Array(15).fill(palette[1]), palette[2]]);
});

it('减少候选帧时，仍合成未选中的局部更新和清除操作', () => {
  const gif = animation(512, w => {
    w.addFrame(0, 0, 3, 1, [1, 1, 1], { delay: 2 });
    // Compositing every restore-to-previous would exceed 32M pixels.
    for (let i = 1; i < 128; i++) {
      if (i === 124) w.addFrame(2, 0, 1, 1, [2], { disposal: 2 });
      else if (i === 126) w.addFrame(0, 0, 1, 1, [2], { delay: 2 });
      else w.addFrame(0, 0, 1, 1, [3], { disposal: 3 });
    }
    w.addFrame(0, 0, 1, 1, [3], { disposal: 3 });
    w.addFrame(2, 2, 1, 1, [1], { delay: 2 });
  });
  expect(tiles(gif, 240).at(-1)).toBe(palette[2]);
  expect(tiles(gif, 240, 1).at(-1)).toBe(0);
});

it('相同幅度的变化优先取停留较久的画面', () => {
  const gif = animation(8, w => {
    for (let i = 0; i < 30; i++) {
      w.addFrame(0, 0, 8, 8, Array(64).fill(i === 1 ? 1 : i === 2 ? 2 : 0), { delay: i === 2 ? 40 : 2 });
    }
  });
  expect(tiles(gif)[1]).toBe(palette[2]);
});

it('大幅移动额外投一张按帧号排序的九宫图，像素与总览不重复，读缓存保持一致', () => {
  const gif = movingGif();
  const preview = cachedGifPreview(dir, hash, gif)!;
  const motion = preview.motion!;
  const png = PNG.sync.read(motion.png);
  expect([png.width, png.height]).toEqual([342, 30]);
  expect(motion.detailFrames).toHaveLength(9);
  expect(new Set([...motion.overviewFrames, ...motion.detailFrames]).size).toBe(25);
  expect(motion.detailFrames).toEqual([...motion.detailFrames].sort((a, b) => a - b));
  motion.detailFrames.forEach((frame, i) => {
    const offset = Math.floor(i / 3) * 11 * png.width + i % 3 * 115;
    expect(png.data[(offset + frame - 1) * 4]).toBe(255);
    expect(png.data[(offset + frame - 2) * 4]).toBe(0);
  });
  expect(cachedGifPreview(dir, hash, gif)).toEqual(preview);
});

it.each([0, 15])('静止或轻微变化只投总览（对比度 %i）', contrast => {
  const preview = cachedGifPreview(dir, hash, movingGif(contrast))!;
  expect(preview.overview).toBeDefined();
  expect(preview.motion).toBeUndefined();
});

it('反复切换两幅画面不补重复帧', () => {
  const gif = animation(8, w => {
    for (let i = 0; i < 100; i++) w.addFrame(0, 0, 8, 8, Array(64).fill(i % 2));
  });
  expect(cachedGifPreview(dir, hash, gif)!.motion).toBeUndefined();
});

it('超过帧数上限时保留原有兜底', () => {
  const gif = animation(8, w => {
    for (let i = 0; i < 2049; i++) w.addFrame(0, 0, 1, 1, [1]);
  });
  expect(cachedGifPreview(dir, hash, gif)).toBeUndefined();
});
