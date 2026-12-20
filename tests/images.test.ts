/**
 * 取图库(不含 VLM):下载、落盘、sha256 判同、清理。
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageLibrary, type ImageLibraryDeps } from '../src/images.ts';
import { VisionService, VISION_DEFAULTS } from '../src/onebot/vision.ts';
import type { VLMMessage } from '../src/onebot/vlm.ts';
import { QQ2World } from '../src/world.ts';
import { animatedGif, movingGif } from './helpers/gif.ts';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qq-images-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const bytesOf = (n: number): Uint8Array => new Uint8Array(Array.from({ length: n }, (_, i) => (i * 7) % 251));

/** 假 fetch:url 就是键;键名带 'boom' 的抛错,'big' 的声明超大。 */
function fakeFetch(table: Record<string, Uint8Array>): typeof fetch {
  return (async (url: string) => {
    if (String(url).includes('boom')) throw new Error('连接被重置');
    const body = table[String(url)] ?? bytesOf(0);
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': String(body.byteLength) },
    });
  }) as unknown as typeof fetch;
}

function makeLib(over: Partial<ImageLibraryDeps['cfg']> = {}, table: Record<string, Uint8Array> = {}): ImageLibrary {
  return new ImageLibrary({
    dataDir: dir,
    timezone: 'Asia/Shanghai',
    cfg: { maxImageBytes: 1024, ...over },
    fetchImpl: fakeFetch(table),
  });
}

const registry = (): string => join(dir, 'qq-images', 'registry.jsonl');

describe('登记与落盘', () => {
  it('分配 IMG-N;回填消息号后才写登记表', () => {
    const lib = makeLib();
    const a = lib.register('http://x/a.png');
    expect(a).toBe('IMG-1');
    expect(lib.register('http://x/b.png')).toBe('IMG-2');
    expect(existsSync(registry())).toBe(false);
    lib.attachMessage(a, 12345);
    expect(readFileSync(registry(), 'utf8')).toContain('"messageId":"12345"');
  });

  it('重启后编号接着走,旧记录还在', async () => {
    const first = makeLib({}, { 'http://x/a.png': bytesOf(100) });
    const id = first.register('http://x/a.png');
    first.attachMessage(id, 1);
    await first.resolve(id);

    const again = makeLib();
    expect(again.imageCount()).toBe(1);
    expect(again.get('IMG-1')?.hash).toBeTruthy();
    expect(again.register('http://x/c.png')).toBe('IMG-2');
  });
});

describe('同一份文件(sha256)', () => {
  it('两份 GIF 生成同一张预览，仍按原 GIF 的不同字节区分', async () => {
    const lib = makeLib({}, { a: animatedGif(5), b: animatedGif(6) });
    const first = await lib.resolve(lib.register('a'));
    const second = await lib.resolve(lib.register('b'));
    expect(first.preview).toBeDefined();
    expect(second.preview).toEqual(first.preview);
    expect(second.record.dupOf).toBeUndefined();
    expect(second.record.hash).not.toBe(first.record.hash);
  });

  it('解码预算之外的 GIF 仍保留原件', async () => {
    const gif = animatedGif();
    gif.writeUInt16LE(2048, 6);
    gif.writeUInt16LE(2048, 8);
    const lib = makeLib({}, { a: gif });
    const found = await lib.resolve(lib.register('a'));
    expect(found.preview).toBeUndefined();
    expect(found.record.failedReason).toBeUndefined();
    expect((await lib.readBytes(found.record.id))?.bytes).toEqual(new Uint8Array(gif));
  });

  it('字节一样:第二次报 dupOf,盘上只落一份', async () => {
    const same = bytesOf(120);
    const lib = makeLib({}, { 'http://x/a.png': same, 'http://x/b.png': same });
    const a = lib.register('http://x/a.png');
    const b = lib.register('http://x/b.png');
    const ra = await lib.resolve(a);
    const rb = await lib.resolve(b);
    expect(ra.record.hash).toBe(rb.record.hash);
    expect(rb.record.dupOf).toBe(a);
    expect(ra.text).toContain('IMG-1');
    expect(rb.text).toContain(`与 ${a} 是同一份文件`);
    const files = readdirSync(join(dir, 'qq-images')).filter((f) => f !== 'registry.jsonl');
    expect(files).toHaveLength(1);
  });

  it('字节不同:各存各的,不记 dupOf', async () => {
    const lib = makeLib({}, { 'http://x/a.png': new Uint8Array([5, 1, 1]), 'http://x/b.png': new Uint8Array([5, 9, 9, 9]) });
    const a = lib.register('http://x/a.png');
    const b = lib.register('http://x/b.png');
    await lib.resolve(a);
    const rb = await lib.resolve(b);
    expect(rb.record.dupOf).toBeUndefined();
    expect(rb.text).not.toContain('同一份文件');
  });
});

it('辅助视觉也读分帧图，重复 GIF 复用原图哈希的识别结果', async () => {
  const gif = animatedGif();
  const chat = vi.fn(async (_messages: VLMMessage[]) => ({
    text: '测试识图',
    usage: { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 },
  }));
  const vision = new VisionService({
    dataDir: dir,
    timezone: 'Asia/Shanghai',
    cfg: VISION_DEFAULTS,
    fetchImpl: fakeFetch({ a: gif, b: gif }),
    vlm: { chat },
  });
  const first = vision.registerImage('a');
  await new Promise<void>((resolve) => vision.startPassive(first, () => resolve()));
  const [image] = chat.mock.calls[0]![0][0]!.content;
  expect(image).toMatchObject({ type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;/) } });
  expect((await vision.getDisplayImage(first))?.preview?.pages).toHaveLength(1);
  expect(Buffer.from((await vision.getImageBytes(first))!.buffer)).toEqual(gif);
  const second = vision.registerImage('b');
  expect((await vision.precheckDup(second))?.meta.dup_of).toBe(first);
  expect(chat).toHaveBeenCalledTimes(1);
  const world = new QQ2World({ wsUrl: 'ws://127.0.0.1:1', groups: [], privates: [], token: '', dataDir: dir }, { vision });
  const tool = world.tools().find(tool => tool.name === 'qq2_get_image')!;
  const ctx = {} as Parameters<typeof tool.handler>[1];
  const preview = await tool.handler({ image_id: second }, ctx);
  const original = await tool.handler({ image_id: second, original: true }, ctx);
  expect(preview).toMatchObject({
    blobs: [
      { mime: 'image/png' },
      { mime: 'application/octet-stream', name: 'IMG-2.gif' },
    ],
  });
  expect(original).toMatchObject({ blobs: [{ mime: 'image/gif' }] });
});

it('114 帧 GIF 三张图在一次请求中送达，重启追问保留帧号和原件', async () => {
  const gif = movingGif();
  const chat = vi.fn(async (_messages: VLMMessage[]) => ({
    text: '白条移动',
    usage: { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 },
  }));
  const create = () => new VisionService({
    dataDir: dir, timezone: 'Asia/Shanghai', cfg: VISION_DEFAULTS, vlm: { chat },
    fetchImpl: fakeFetch({ a: gif }),
  });
  const vision = create();
  const id = vision.registerImage('a');
  await new Promise<void>(resolve => vision.startPassive(id, () => resolve()));
  expect(chat).toHaveBeenCalledTimes(1);
  await vision.ask(id, '方向？');
  expect(chat.mock.calls[1]![0].slice(1)).toEqual([
    { role: 'assistant', content: '白条移动' },
    { role: 'user', content: '方向？' },
  ]);
  const restored = create();
  await restored.ask(id, '怎么移动的？');
  const world = new QQ2World({ wsUrl: 'ws://127.0.0.1:1', groups: [], privates: [], token: '', dataDir: dir }, { vision: restored });
  const tool = world.tools().find(t => t.name === 'qq2_get_image')!;
  const ctx = {} as Parameters<typeof tool.handler>[1];
  const got = await tool.handler({ image_id: id }, ctx);
  expect(got).toMatchObject({ blobs: [
    { mime: 'image/png' }, { mime: 'image/png' }, { mime: 'image/png' }, { mime: 'application/octet-stream' },
  ] });
  if (typeof got === 'string') throw new Error(got);
  const bytes = got.blobs!.map(b => {
    if (!('bytes' in b)) throw new Error('Expected inline image bytes');
    return Buffer.from(b.bytes);
  });
  expect(bytes[3]).toEqual(gif);
  const urls = bytes.slice(0, 3).map(b => 'data:image/png;base64,' + b.toString('base64'));
  expect(chat).toHaveBeenCalledTimes(3);
  for (const [messages] of chat.mock.calls) {
    expect(messages[0]!.content).toEqual([
      ...urls.map(url => ({ type: 'image_url', image_url: { url } })),
      { type: 'text', text: expect.stringContaining('按图片顺序连续阅读') },
    ]);
  }
  expect(await tool.handler({ image_id: id, original: true }, ctx)).toMatchObject({ blobs: [{ mime: 'image/gif' }] });
});

it('原件丢失后拒绝把旧预览配上不同的 GIF，原地址恢复后可重试', async () => {
  const table = { a: movingGif() };
  const create = () => new VisionService({
    dataDir: dir, timezone: 'Asia/Shanghai', cfg: VISION_DEFAULTS,
    vlm: { chat: async () => {
      throw new Error('模拟识别失败');
    } },
    fetchImpl: fakeFetch(table),
  });
  const first = create();
  const id = first.registerImage('a');
  await new Promise<void>(resolve => first.startPassive(id, () => resolve()));
  const path = join(dir, 'vision', id + '.gif');
  writeFileSync(path, animatedGif());
  await expect(first.getDisplayImage(id)).rejects.toThrow('本地文件与原件不符');
  rmSync(path);
  table.a = animatedGif();
  const restored = create();
  await expect(restored.getDisplayImage(id)).rejects.toThrow('与原件不符');
  expect(existsSync(path)).toBe(false);
  table.a = movingGif();
  expect((await restored.getDisplayImage(id))?.preview?.count).toBe(114);
  expect(readFileSync(path)).toEqual(table.a);
});

it('追问失败不写入会话，裁剪旧问答仍保留首轮三页预览', async () => {
  const chat = vi.fn(async (_messages: VLMMessage[]) => ({
    text: '回答',
    usage: { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 },
  }));
  const vision = new VisionService({
    dataDir: dir, timezone: 'Asia/Shanghai', cfg: { ...VISION_DEFAULTS, sessionMaxMessages: 4 },
    vlm: { chat }, fetchImpl: fakeFetch({ a: movingGif() }),
  });
  const id = vision.registerImage('a');
  await vision.ask(id, '首问');
  chat.mockRejectedValueOnce(new Error('识别超时'));
  await expect(vision.ask(id, '失败')).rejects.toThrow('识别超时');
  await vision.ask(id, '追问');
  await vision.ask(id, '末问');
  const first = chat.mock.calls[0]![0][0]!;
  expect(first.content).toHaveLength(4);
  for (const [index, prompt] of [[2, '追问'], [3, '末问']] as const) {
    expect(chat.mock.calls[index]![0]).toEqual([
      first, { role: 'assistant', content: '回答' }, { role: 'user', content: prompt },
    ]);
  }
});

it('GIF 主动看图、被动识别和重启后追问均说明时间顺序，旧描述不再遮住新预览', async () => {
  const chat = vi.fn(async (_messages: VLMMessage[]) => ({
    text: '旧描述',
    usage: { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 },
  }));
  const create = () => new VisionService({
    dataDir: dir, timezone: 'Asia/Shanghai', cfg: VISION_DEFAULTS, vlm: { chat },
    fetchImpl: fakeFetch({ a: animatedGif() }),
  });
  const first = create();
  const id = first.registerImage('a');
  await new Promise<void>(done => first.startPassive(id, () => done()));
  const restarted = create();
  expect((await restarted.precheckDup(restarted.registerImage('a')))?.meta.dup_of).toBe(id);
  await restarted.ask(id, '然后呢？');
  const registry = join(dir, 'vision', 'registry.jsonl');
  const lines = readFileSync(registry, 'utf8').trim().split('\n').map(line => {
    const rec = JSON.parse(line);
    delete rec.gifPreviewVersion;
    return JSON.stringify(rec);
  });
  writeFileSync(registry, lines.join('\n') + '\n');
  const legacy = create();
  expect(await legacy.precheckDup(legacy.registerImage('a'))).toBeNull();
  await legacy.ask(id, '怎么动的？');
  expect(chat.mock.calls[2]![0]).toHaveLength(1); // 只发本次图文问题
  const active = create();
  await active.ask(active.registerImage('a'), '发生了什么？');
  expect(chat).toHaveBeenCalledTimes(4);
  for (const [messages] of chat.mock.calls) {
    expect(messages[0]!.content[1]).toMatchObject({ type: 'text', text: expect.stringContaining('按时间排列') });
  }
});

describe('取不到的时候', () => {
  it('超过大小上限:声明里就超了,直接不下载,正文写明原因', async () => {
    const lib = makeLib({ maxImageBytes: 10 }, { 'http://x/big.png': bytesOf(50) });
    const id = lib.register('http://x/big.png');
    const got = await lib.resolve(id);
    expect(got.bytes).toBeUndefined();
    expect(got.record.failedReason).toContain('超过上限');
    expect(readdirSync(join(dir, 'qq-images'))).toEqual(['registry.jsonl']);
  });

  it('没声明大小的超限图:下载完才拦住,同样不落盘', async () => {
    const lib = new ImageLibrary({
      dataDir: dir,
      timezone: 'Asia/Shanghai',
      cfg: { maxImageBytes: 10 },
      // 故意不给 content-length:走"下回来再量"那条
      fetchImpl: (async () =>
        new Response(bytesOf(50), { status: 200, headers: { 'content-type': 'image/png' } })) as unknown as typeof fetch,
    });
    const got = await lib.resolve(lib.register('http://x/nolen.png'));
    expect(got.bytes).toBeUndefined();
    expect(got.text).toContain('不下载');
    expect(readdirSync(join(dir, 'qq-images'))).toEqual(['registry.jsonl']);
  });

  it('下载失败:不抛出去,记原因', async () => {
    const lib = makeLib({}, {});
    const id = lib.register('http://x/boom.png');
    const got = await lib.resolve(id);
    expect(got.bytes).toBeUndefined();
    expect(got.text).toContain('取回失败');
    expect(got.record.failedReason).toContain('连接被重置');
  });

  it('没有地址:算失败,不是崩溃', async () => {
    const lib = makeLib();
    const got = await lib.resolve(lib.register(''));
    expect(got.text).toContain('取回失败');
  });
});

describe('时限与幂等', () => {
  it('时限内取回:直接拿到结论与字节', async () => {
    const lib = makeLib({}, { 'http://x/a.png': bytesOf(64) });
    const id = lib.register('http://x/a.png');
    const got = await lib.precheckWithin(id, 2000);
    expect(got?.bytes?.byteLength).toBe(64);
    expect(got?.text).toContain('IMG-1');
  });

  it('时限 0:先给占位符,同一份工作稍后自己走完(不重复下载)', async () => {
    let calls = 0;
    const table = { 'http://x/a.png': bytesOf(30) };
    const lib = new ImageLibrary({
      dataDir: dir,
      timezone: 'Asia/Shanghai',
      cfg: { maxImageBytes: 1024 },
      fetchImpl: (async (url: string) => {
        calls += 1;
        const body = table[String(url) as keyof typeof table] ?? bytesOf(0);
        return new Response(body, { status: 200, headers: { 'content-type': 'image/png' } });
      }) as unknown as typeof fetch,
    });
    const id = lib.register('http://x/a.png');
    expect(await lib.precheckWithin(id, 0)).toBeNull();
    expect(lib.placeholder(id, false)).toContain('正在取回');
    const later = await lib.resolve(id);
    expect(later.bytes?.byteLength).toBe(30);
    expect(calls).toBe(1);
  });
  it('内存字节缓存受容量上限约束，淘汰后仍可从盘读回', async () => {
    const table: Record<string, Uint8Array> = {};
    for (let i = 1; i <= 40; i += 1) {
      table[`http://x/${i}.png`] = new Uint8Array([i, i + 1, i + 2, i + 3]);
    }
    const lib = makeLib({}, table);
    const ids: string[] = [];
    for (let i = 1; i <= 40; i += 1) {
      const id = lib.register(`http://x/${i}.png`);
      ids.push(id);
      await lib.resolve(id);
    }
    const cacheSize = (lib as unknown as { bytesCache: Map<string, unknown> }).bytesCache.size;
    expect(cacheSize).toBeLessThanOrEqual(32);
    // 最早被淘汰的 IMG-1 仍能从磁盘读回原字节
    const first = await lib.readBytes(ids[0]!);
    expect(first?.bytes).toEqual(new Uint8Array([1, 2, 3, 4]));
  });
});

describe('清理', () => {
  it('clear():编号归零、磁盘清空、登记表消失', async () => {
    const lib = makeLib({}, { 'http://x/a.png': bytesOf(10) });
    await lib.resolve(lib.register('http://x/a.png'));
    expect(lib.imageCount()).toBe(1);
    expect(lib.clear()).toBe(1);
    expect(lib.imageCount()).toBe(0);
    expect(existsSync(registry())).toBe(false);
    expect(lib.register('http://x/b.png')).toBe('IMG-1');
  });
});
