/** 格内取样。只跟踪简单背景上紧凑、颜色稳定的色块，不做物体身份推断。 */
interface Spot { rgb: number; x: number; y: number; area: number }
export interface MotionTile { data: Buffer; stride: number; left: number; top: number; width: number; height: number }

function spots(tile: MotionTile): Spot[] {
  const { data, stride, left, top, width, height } = tile;
  if (Math.min(width, height) < 16) return [];
  const cols = Math.min(width, 48);
  const rows = Math.min(height, 48);
  const colors = new Map<number, { n: number; x: number; y: number; l: number; r: number; t: number; b: number }>();
  for (let y = 0; y < rows; y++) {
    const row = (top + Math.floor((y + 0.5) * height / rows)) * stride;
    for (let x = 0; x < cols; x++) {
      const p = (row + left + Math.floor((x + 0.5) * width / cols)) * 4;
      const rgb = data.readUIntBE(p, 3);
      const c = colors.get(rgb);
      if (!c) {
        if (colors.size >= 32) return [];
        colors.set(rgb, { n: 1, x, y, l: x, r: x, t: y, b: y });
      } else {
        c.n++; c.x += x; c.y += y;
        c.l = Math.min(c.l, x); c.r = Math.max(c.r, x); c.b = y;
      }
    }
  }
  const size = cols * rows;
  if (![...colors.values()].some(c => c.n > size / 2)) return [];
  const result: Spot[] = [];
  for (const [rgb, c] of colors) {
    const area = c.n / size;
    if (area < 0.012 || area > 0.35 || c.n < 0.4 * (c.r - c.l + 1) * (c.b - c.t + 1)) continue;
    result.push({ rgb, x: (c.x / c.n + 0.5) / cols, y: (c.y / c.n + 0.5) / rows, area });
  }
  return result;
}

/** 起止位置是整个预览的格子下标。只缓存数值，不把磁盘上的任意文字拼进提示。 */
export type Motion = [rgb: number, first: number, last: number, x0: number, y0: number, x1: number, y1: number];
const MAX_HINTS = 6;

// 用近似色名让模型将测量值和画面对应。低饱和度不强行归到某个色相。
export function colorLabel(rgb: number): string {
  const r = rgb >> 16, g = (rgb >> 8) & 255, b = rgb & 255;
  const max = Math.max(r, g, b), delta = max - Math.min(r, g, b);
  if (delta < 30) return max < 55 ? '黑' : max > 215 ? '白' : '灰';
  const hue = max === r ? (g - b) / delta : max === g ? 2 + (b - r) / delta : 4 + (r - g) / delta;
  return ['红', '橙', '黄', '黄绿', '绿', '青绿', '青', '天蓝', '蓝', '紫', '紫红', '玫红'][(Math.round(hue * 2) + 12) % 12];
}

export function motionHints(tiles: MotionTile[]): Motion[] {
  const samples = tiles.map(spots);
  const tracks = new Map<number, (Spot & { i: number })[]>();
  samples.forEach((frame, i) => {
    for (const point of frame) {
      const track = tracks.get(point.rgb) ?? [];
      track.push({ ...point, i });
      tracks.set(point.rgb, track);
    }
  });
  const hints: Motion[] = [];
  for (const [rgb, track] of tracks) {
    const a = track[0], b = track[track.length - 1];
    const measurement: Motion = [rgb, a.i, b.i, Math.round(a.x * 100), Math.round(a.y * 100),
      Math.round(b.x * 100), Math.round(b.y * 100)];
    if (track.length === 1) {
      // 前后都能看到同一块主色时才提示额外的瞬变，忽略切镜和断页。
      const continued = samples[a.i - 1]?.some(p => samples[a.i + 1]?.some(q =>
        q.rgb === p.rgb && samples[a.i].some(r => r.rgb === p.rgb)));
      if (continued && a.area >= 0.025) hints.push(measurement);
      continue;
    }
    if (track.length < 4 || b.i - a.i + 1 !== track.length) continue;
    const dx = b.x - a.x, dy = b.y - a.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 0.15) continue;
    let path = 0;
    for (let i = 1; i < track.length; i++) {
      const p = track[i], prev = track[i - 1];
      path += Math.hypot(p.x - prev.x, p.y - prev.y);
    }
    // 面积变化大、跳切、折返时，首尾位移不能可靠表示运动方向。
    if (path > distance * 1.35 || track.some((p, i) => p.area < a.area * 0.65 || p.area > a.area * 1.5
      || (i && Math.hypot(p.x - track[i - 1].x, p.y - track[i - 1].y) > distance * 0.55))) continue;
    hints.push(measurement);
  }
  // 不截断过于复杂的场景，以免遗漏短暂出现的色块后误报没有瞬变。
  return hints.length > MAX_HINTS ? [] : hints.sort((a, b) => a[1] - b[1]);
}

export function validHints(value: unknown, length: number): value is Motion[] {
  return Array.isArray(value) && value.length <= MAX_HINTS && value.every(h =>
    Array.isArray(h) && h.length === 7 && h.every(Number.isInteger) && h[0] >= 0 && h[0] <= 0xffffff
    && h[1] >= 0 && h[1] <= h[2] && h[2] < length && h.slice(3).every(n => n >= 0 && n <= 100));
}
