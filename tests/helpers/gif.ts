import { GifWriter } from 'omggif';

export const GIF_WIDTH = 8;
export const GIF_HEIGHT = 6;
export const GIF_COLORS = Array.from({ length: 16 }, (_, i) => (i * 16) << 16 | 0x5030);

export function animatedGif(delay = 5): Buffer {
  const target = Buffer.alloc(4096);
  const writer = new GifWriter(target, GIF_WIDTH, GIF_HEIGHT, { palette: GIF_COLORS });
  for (let i = 0; i < 11; i++) {
    writer.addFrame(0, 0, GIF_WIDTH, GIF_HEIGHT, Array<number>(GIF_WIDTH * GIF_HEIGHT).fill(i), { delay });
  }
  return target.subarray(0, writer.end());
}

/** White stripe moving across a dark background, with optional low contrast. */
export function movingGif(contrast = 255): Buffer {
  const target = Buffer.alloc(32768);
  const writer = new GifWriter(target, 112, 8, { palette: [0, contrast * 0x010101] });
  for (let frame = 0; frame < 114; frame++) {
    const pixels = Array.from({ length: 112 * 8 }, (_, p) => (p + 112 - frame % 112) % 112 < 16 ? 1 : 0);
    writer.addFrame(0, 0, 112, 8, pixels, { delay: 3 });
  }
  return target.subarray(0, writer.end());
}
