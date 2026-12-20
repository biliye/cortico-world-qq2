import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GifWriter } from 'omggif';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { cachedGifPreview, pageNote } from '../src/gif-preview.ts';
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
  const preview = cachedGifPreview(dir, hash, bytes)!;
  return preview.pages.flatMap((page, pageIndex) => {
    const png = PNG.sync.read(page);
    const columns = (png.width + 3) / (edge + 3);
    const rows = (png.height + 3) / (edge + 3);
    expect(Number.isInteger(columns) && Number.isInteger(rows)).toBe(true);
    expect(rows * columns).toBe(preview.frames[pageIndex]!.length);
    return Array.from({ length: rows * columns }, (_, i) => {
      const row = Math.floor(i / columns) * (edge + 3) + y;
      const col = (i % columns) * (edge + 3) + x;
      return png.data.readUIntBE((row * png.width + col) * 4, 3);
    });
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

it('没有控制块的下一帧不继承透明色和恢复操作，局部更新保留正确底图', () => {
  const gif = animation(8, w => {
    w.addFrame(0, 0, 8, 8, Array(64).fill(1), { transparent: 2, disposal: 3, delay: 20 });
    w.addFrame(0, 0, 8, 8, Array(64).fill(2));
    w.addFrame(7, 7, 1, 1, [3], { delay: 1 });
  });
  expect(tiles(gif)).toEqual([palette[1], palette[2], palette[2]]);
});

it('缺省延时不继承上一帧的长停留，保留本段实际停留较久的画面', () => {
  const gif = animation(8, w => {
    for (let i = 0; i < 30; i++) {
      w.addFrame(0, 0, 8, 8, Array(64).fill(i === 1 ? 1 : i === 2 ? 2 : 0),
        { delay: i === 0 ? 50 : i === 2 ? 10 : 0 });
    }
  });
  expect(tiles(gif)[1]).toBe(palette[2]);
});

it('全帧解码超过预算时仍能跨独立帧取到结尾', () => {
  const gif = animation(512, w => {
    const pixels = Array(512 * 512).fill(1);
    for (let i = 0; i < 130; i++) w.addFrame(0, 0, 512, 512, i === 129 ? pixels.fill(2) : pixels);
  });
  expect(tiles(gif, 240)).toEqual([...Array(40).fill(palette[1]), palette[2]]);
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

it.each([
  [1, [1]], [2, [2]], [3, [3]], [4, [4]], [5, [4]], [6, [6]], [8, [6]],
  [9, [9]], [11, [9]], [12, [12]], [15, [12]], [16, [16]], [59, [16]],
  [60, [16, 4]], [66, [16, 6]], [75, [16, 9]], [84, [16, 12]],
  [96, [16, 16]], [129, [16, 16, 9]], [192, [16, 16, 16, 16]], [2048, [16, 16, 16, 16]],
] as [number, number[]][])('%i 帧按比例分页，降档后跨页帧号和像素逐格一致', (count, sizes) => {
  const gif = animation(8, w => {
    for (let i = 0; i < count; i++) w.addFrame(0, 0, 8, 8, Array(64).fill(i % 4));
  });
  const { pages, frames } = cachedGifPreview(dir, hash, gif)!;
  expect(pages).toHaveLength(sizes.length);
  expect(frames.map(f => f.length)).toEqual(sizes);
  const numbers = frames.flat();
  expect(numbers[0]).toBe(1);
  expect(numbers.at(-1)).toBe(count);
  expect(numbers.every((n, i) => !i || n > numbers[i - 1]!)).toBe(true);
  expect(tiles(gif)).toEqual(numbers.map(n => palette[(n - 1) % 4]));
});

it('宽图末页六格按两列三行排列，丢失中间页后整组离线重建', () => {
  const gif = movingGif();
  const preview = cachedGifPreview(dir, hash, gif)!;
  const last = PNG.sync.read(preview.pages[2]!);
  expect([last.width, last.height]).toEqual([227, 30]);
  const middle = readdirSync(dir).find(name => name.endsWith('.1.gif-preview.png'))!;
  rmSync(join(dir, middle));
  expect(cachedGifPreview(dir, hash, gif)).toEqual(preview);
  expect(readdirSync(dir)).toContain(middle);
});

it('超过帧数上限时保留原有兜底', () => {
  const gif = animation(8, w => {
    for (let i = 0; i < 2049; i++) w.addFrame(0, 0, 1, 1, [1]);
  });
  expect(cachedGifPreview(dir, hash, gif)).toBeUndefined();
});

it.each([
  ['右', 1, 0], ['左', -1, 0], ['上', 0, -1], ['下', 0, 1],
] as const)('格内向%s的轨迹跨页连续，缓存重读不受换行影响', (direction, dx, dy) => {
  const gif = animation(80, w => {
    for (let i = 0; i < 60; i++) {
      const x = 39 + dx * (i - 30), y = 39 + dy * (i - 30);
      const pixels = Array.from({ length: 6400 }, (_, p) =>
        Math.abs(p % 80 - x) < 8 && Math.abs(Math.floor(p / 80) - y) < 8 ? 1 : 0);
      w.addFrame(0, 0, 80, 80, pixels);
    }
  });
  const result = cachedGifPreview(dir, hash, gif)!;
  expect(result.motion).toHaveLength(1);
  const [rgb, first, last, x0, y0, x1, y1] = result.motion[0];
  expect([rgb, first, last, Math.sign(x1 - x0), Math.sign(y1 - y0)]).toEqual([palette[1], 0, 19, dx, dy]);
  const note = pageNote(result);
  expect(note).toContain('向' + direction + '移');
  expect(note).toContain('连续20格');
  expect(note).toContain('红色块');
  expect(note).toContain('单格新增色块为零');
  expect(note).toContain('跨页延续至第2张第2行第2列');
  expect(pageNote(cachedGifPreview(dir, hash, gif)!)).toBe(note);
});

it('给出短暂色块的帧号和行列，静止色块不提示方向', () => {
  const gif = animation(40, w => {
    for (let i = 0; i < 16; i++) {
      const pixels = Array.from({ length: 1600 }, (_, p) =>
        p % 40 < 10 && p < 400 ? 1 : i === 6 && p % 40 >= 30 && p >= 1200 ? 2 : 0);
      w.addFrame(0, 0, 40, 40, pixels);
    }
  });
  const result = cachedGifPreview(dir, hash, gif)!;
  expect(result.motion).toEqual([[palette[2], 6, 6, 88, 88, 88, 88]]);
  expect(pageNote(result)).toContain('采样帧7（第1张第2行第3列）');
  expect(pageNote(result)).not.toContain('单格新增色块为零');
  const manifest = join(dir, readdirSync(dir).find(name => name.endsWith('.json'))!);
  writeFileSync(manifest, JSON.stringify({ ...result, pages: undefined, lengths: result.pages.map(p => p.length),
    motion: [['arbitrary text', 0, 6, 1, 0]] }));
  expect(cachedGifPreview(dir, hash, gif)).toEqual(result);
});

it('折返和同色分散区域不提示单向运动', () => {
  const gif = animation(64, w => {
    for (let i = 0; i < 16; i++) {
      const pixels = Array.from({ length: 4096 }, (_, p) => {
        const x = p % 64, y = Math.floor(p / 64);
        if (Math.abs(x - (i <= 8 ? 8 + 6 * i : 56 - 4 * (i - 8))) < 6 && y < 12) return 1;
        return y > 51 && (x < 7 || x > 56) ? 2 : 0;
      });
      w.addFrame(0, 0, 64, 64, pixels);
    }
  });
  expect(cachedGifPreview(dir, hash, gif)!.motion).toEqual([]);
});
