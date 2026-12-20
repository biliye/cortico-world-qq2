/**
 * 完整回路测试:MockNapCat(真 WS 服务端)⇄ QQ2World ⇄ 记录型 host。
 *
 * 为什么要有这一层:单测只验了策略函数与包装器,验不到「一条群消息真的走到推送点、
 * 经过包装、变成哪种投递」。上一轮的教训就在这——只数个数看不出错位,要验一条路,
 * 就用那条路自己灌一次已知输入(见设计记录「按住说话」那一节的根因)。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PNG } from 'pngjs';
import { LogBlobStore, withBlobLines } from 'cortico/core/blobs.ts';
import { Core } from 'cortico/core/core.ts';
import { JsonlEventStore } from 'cortico/core/event-store.ts';
import { nullLogger } from 'cortico/core/util.ts';
import type { EventEnvelope, Logger, PushOptions, WorldHost } from 'cortico/core/types.ts';
import { functionCall, functionResult } from 'cortico/protocol/open-responses/context.ts';
import { responsesInput } from 'cortico/providers/transport/responses-input.ts';
import { listenForFetch } from './helpers/http-server.ts';
import { MockNapCat } from './helpers/mock-napcat.ts';
import { animatedGif, GIF_COLORS, GIF_HEIGHT, GIF_WIDTH, movingGif } from './helpers/gif.ts';
import { QQ2World } from '../src/world.ts';
import type { QQMode } from '../src/modes.ts';

const GROUP = 424242;
const PEER = 200002;
const SELF = 5000;

interface Recorded {
  event: EventEnvelope;
  opts: PushOptions | undefined;
}

/** 记录每一次推送,并给出 World 启动时要用到的那几件(store / log / modelFacts)。 */
class RecordingHost {
  readonly pushed: Recorded[] = [];

  readonly host: WorldHost;
  private blobStore?: LogBlobStore;

  constructor(dataDir?: string) {
    const log: Logger = nullLogger();
    const self = this;
    this.blobStore = dataDir ? new LogBlobStore(dataDir) : undefined;
    this.host = {
      pushEvent: async (
        event: Parameters<WorldHost['pushEvent']>[0],
        opts?: PushOptions,
      ): Promise<EventEnvelope> => {
        const stored = {
          cursor: self.pushed.length + 1,
          origin: 'external',
          contextDelivery: 'immediate',
          ...event,
        } as unknown as EventEnvelope;
        self.pushed.push({ event: stored, opts });
        return stored;
      },
      store: {
        range: () => [],
        grep: () => [],
      },
      drainPendingEvents: async () => [],
      modelFacts: { model: () => 'test', accepts: () => false, contextWindow: () => undefined },
      blob: (handle: string) => self.blobStore?.read(handle) ?? null,
      reportUsage: () => {},
      log,
    } as unknown as WorldHost;
  }

  internBlobs(blobs: Array<{ bytes?: Uint8Array; mime?: string }> | undefined): string[] {
    if (!this.blobStore || !blobs) return [];
    return blobs
      .filter((b): b is { bytes: Uint8Array; mime: string } => !!b.bytes && !!b.mime)
      .map((b) => this.blobStore!.put(b.bytes, b.mime));
  }

  /** 最近一次 qq.message 推送的投递选项。 */
  lastMessageOpts(): PushOptions | undefined {
    for (let i = this.pushed.length - 1; i >= 0; i -= 1) {
      const p = this.pushed[i]!;
      if (p.event.type === 'qq.message') return p.opts;
    }
    return undefined;
  }

  messageCount(): number {
    return this.pushed.filter((p) => p.event.type === 'qq.message').length;
  }
}

let mock: MockNapCat;
let mod: QQ2World;
let host: RecordingHost;
let liveConfig: { mode?: QQMode; count: { count: number; seconds: number } };
/** 取图要用到的落盘目录(每个用例一个) */
let dataDir: string;
/** 假图床:给图片段一个真能下到的地址 */
let imageServer: { url: (name: string) => string; close: () => Promise<void> };

// 1×1, 24-bit BMP with one padded pixel row.
const bmp = Buffer.from(
  '424d3a0000000000000036000000' +
  '28000000010000000100000001001800000000000400000000000000000000000000000000000000' +
  '0000ff00',
  'hex',
);
// 1×1, uncompressed 8-bit grayscale TIFF.
const tiff = Buffer.from(
  '49492a00080000000900' +
  '000104000100000001000000' + // ImageWidth
  '010104000100000001000000' + // ImageLength
  '020103000100000008000000' + // BitsPerSample
  '030103000100000001000000' + // Compression
  '060103000100000001000000' + // PhotometricInterpretation
  '11010400010000007a000000' + // StripOffsets
  '150103000100000001000000' + // SamplesPerPixel
  '160104000100000001000000' + // RowsPerStrip
  '170104000100000001000000' + // StripByteCounts
  '000000007f', // No next image, then one pixel.
  'hex',
);
const mislabeledText = Buffer.from('这是普通文本');

/** 本地 HTTP 服务，提供图片和误标文件样例。 */
async function serveImage(png: Uint8Array): Promise<typeof imageServer> {
  const { createServer } = await import('node:http');
  const gif = animatedGif();
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/gif')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(req.url === '/gif-motion' ? movingGif() : gif);
      return;
    }
    if (req.url === '/a.png' || req.url === '/generic-image') {
      const mime = req.url === '/a.png' ? 'image/png' : 'application/octet-stream';
      res.writeHead(200, { 'content-type': mime, 'content-length': String(png.byteLength) });
      res.end(Buffer.from(png));
      return;
    }
    if (req.url === '/scan.bmp') {
      res.writeHead(200, { 'content-type': 'image/bmp' }).end(bmp);
      return;
    }
    if (req.url === '/scan.tiff' || req.url === '/generic-tiff') {
      const mime = req.url === '/scan.tiff' ? 'image/tiff' : 'application/octet-stream';
      res.writeHead(200, { 'content-type': mime }).end(tiff);
      return;
    }
    if (req.url === '/wrong.png') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(mislabeledText);
      return;
    }
    res.writeHead(404).end();
  });
  const port = await listenForFetch(server);
  return {
    url: (name: string) => `http://127.0.0.1:${port}/${name}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function pngBytes(): Uint8Array {
  const png = new PNG({ width: 8, height: 8 });
  png.data.fill(255);
  return PNG.sync.write(png);
}

async function waitUntil(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('等待超时');
}

async function boot(
  mode?: QQMode,
  attachImages?: (groupId: number) => boolean,
  waitMs = 4000,
  digestMinutes?: number,
): Promise<void> {
  mock = new MockNapCat({
    port: 0,
    groupId: GROUP,
    selfId: SELF,
    selfNickname: 'bot',
    selfCard: 'botcard',
    groupName: '深夜食堂',
  });
  const port = await mock.start();
  dataDir = mkdtempSync(join(tmpdir(), 'qq2-live-'));
  host = new RecordingHost(dataDir);
  liveConfig = { mode, count: { count: 5, seconds: 30 } };
  mod = new QQ2World({
    liveConfig,
    wsUrl: `ws://127.0.0.1:${port}`,
    groups: [GROUP],
    privates: [PEER],
    token: '',
    dataDir,
    images: { enabled: true, maxImageBytes: 8 * 1024 * 1024, waitMs },
    ...(attachImages ? { attachImages } : {}),
    ...(mode ? { mode } : {}),
    ...(digestMinutes !== undefined ? { digest: { minutes: digestMinutes } } : {}),
  });
  await mod.start(host.host);
  await mod.waitReady();
}

/** 重开一遍(换模式要新实例:库与模式都是构造期读的配置)。 */
async function reboot(
  mode?: QQMode,
  attachImages?: (groupId: number) => boolean,
  waitMs = 4000,
  digestMinutes?: number,
): Promise<void> {
  await mod.stop();
  await mock.close();
  await boot(mode, attachImages, waitMs, digestMinutes);
}

beforeEach(async () => {
  imageServer = await serveImage(pngBytes());
  await boot();
});

afterEach(async () => {
  await mod.stop();
  await mock.close();
  await imageServer.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('按条数投递', () => {
  const batches = () => host.pushed.filter(p => p.event.type === 'qq.count');
  const say = (text: string, group_id = GROUP) => mock.emitGroupMessage({ user_id: 111, text, group_id });

  it.each(['移除', '移除再加回', '停止', '切睡眠'])('%s后补查引用和语音只对仍有效的监听唤醒', async action => {
    mod.setMode('count');
    mock.setMockMsg(995, { sender: { user_id: SELF }, message: '原话' });
    mock.holdGetMsg = true;
    mock.transcribeVoice = () => '语音补充';
    try {
      mock.emitGroupMessage({ user_id: 111, segments: [
        { type: 'reply', data: { id: '995' } },
        { type: 'text', data: { text: '原问题' } },
        { type: 'record', data: { file: 'a.amr' } },
      ] });
      await waitUntil(() => host.messageCount() === 1);
      if (action === '切睡眠') mod.setMode('sleep');
      else if (action === '停止') await mod.stop();
      else {
        mod.setWatched([], [PEER]);
        if (action === '移除再加回') mod.setWatched([GROUP], [PEER]);
      }
      mock.releaseGetMsg();
      await waitUntil(() => host.pushed.some(p => p.event.type === 'qq.transcript'));
      mod.setMode('batch');
      const reply = host.pushed.find(p => p.event.type === 'qq.reply.uncaptured')!;
      const transcript = host.pushed.find(p => p.event.type === 'qq.transcript')!;
      if (action === '切睡眠') {
        expect(reply.opts).toEqual({ trigger: 'flush' });
        expect(reply.event.text).toContain('原问题');
        expect(transcript.opts).toEqual({ trigger: 'flush' });
      } else {
        expect(reply.opts).toEqual({ deliver: false });
        expect(transcript.opts).toEqual({ deliver: false });
        expect(host.pushed.filter(p => p.opts?.deliver !== false && /原问题|语音补充/.test(p.event.text))).toEqual([]);
      }
    } finally {
      mock.releaseGetMsg();
    }
  });

  it('控制台切睡眠后引用补查先于定时检查返回，只投一次新问题，不带普通前文', async () => {
    // 只暂停周期检查，保留 WebSocket 和超时，稳定覆盖两次检查之间的回包。
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      mod.setMode('count');
      mock.setMockMsg(995, { sender: { user_id: SELF }, message: '旧回答' });
      mock.holdGetMsg = true;
      say('普通前文');
      mock.emitGroupMessage({ user_id: 111, segments: [
        { type: 'reply', data: { id: '995' } },
        { type: 'text', data: { text: '刚发的新问题' } },
      ] });
      await waitUntil(() => host.messageCount() === 2);
      liveConfig.mode = 'sleep';
      mock.releaseGetMsg();
      await waitUntil(() => host.pushed.some(p => p.event.type === 'qq.reply.uncaptured'));
      mod.setMode('batch');
      const delivered = host.pushed.filter(p => p.opts?.deliver !== false);
      expect(delivered).toHaveLength(1);
      expect(delivered[0].event.type).toBe('qq.reply.uncaptured');
      expect(delivered[0].opts).toEqual({ trigger: 'flush' });
      expect(delivered[0].event.text.match(/刚发的新问题/g) ?? []).toHaveLength(1);
      expect(delivered[0].event.text).not.toContain('普通前文');
    } finally {
      mock.releaseGetMsg();
      vi.useRealTimers();
    }
  });

  function holdMessage(): () => void {
    const push = host.host.pushEvent;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    host.host.pushEvent = async (event, opts) => {
      const stored = await push(event, opts);
      if (event.type === 'qq.message') await held;
      return stored;
    };
    return release;
  }

  it('连续正文与戳一戳在同群按序投递，不阻塞其他群', async () => {
    mod.setWatched([GROUP, GROUP + 1], [PEER]);
    mod.setMode('count');
    const release = holdMessage();
    try {
      say('连续前文');
      mock.emitPoke({ user_id: 111, sender_id: 111, target_id: SELF });
      mock.emitPoke({ group_id: GROUP + 1, user_id: 222, target_id: SELF });
      await waitUntil(() => host.pushed.some(p => p.event.type === 'qq.poke' && p.event.meta?.user_id === 222));
      expect(host.pushed.filter(p => p.event.type === 'qq.poke')).toHaveLength(1);
    } finally {
      release();
    }
    await waitUntil(() => host.pushed.filter(p => p.event.type === 'qq.poke').length === 2);
    expect(host.pushed.slice(-2).map(p => [p.event.type, p.opts?.trigger])).toEqual([
      ['qq.count', 'piggyback'], ['qq.poke', 'flush'],
    ]);
    mod.setMode('batch');
    expect(batches().map(p => p.event.text)).toEqual([expect.stringContaining('连续前文')]);
  });

  it('移除后加回不接收旧监听尚未完成入库的正文与戳一戳', async () => {
    mod.setMode('count');
    const release = holdMessage();
    say('旧监听');
    mock.emitPoke({ user_id: 111, target_id: SELF });
    mock.emitMemberJoin(777);
    await waitUntil(() => host.messageCount() === 1 && host.pushed.some(p => p.event.type === 'qq.member'));
    mod.setWatched([], [PEER]);
    mod.setWatched([GROUP], [PEER]);
    release();
    say('新监听');
    await waitUntil(() => host.messageCount() === 2);
    mod.setMode('batch');
    expect(host.pushed.some(p => p.event.type === 'qq.poke' && p.opts?.trigger === 'flush')).toBe(false);
    expect(batches().map(p => p.event.text).join('')).not.toContain('旧监听');
    expect(batches().map(p => p.event.text).join('')).toContain('新监听');
  });

  it.each(['条数', '秒数'])('静默群控制台调低%s，当前批次按原首条时间结算', async key => {
    mod.setMode('count');
    const start = Date.now();
    say('静默中');
    await waitUntil(() => host.messageCount() === 1);
    if (key === '条数') liveConfig.count.count = 1;
    else {
      await new Promise(resolve => setTimeout(resolve, 500));
      liveConfig.count = { count: 5, seconds: 1 };
    }
    await waitUntil(() => batches().length === 1, key === '条数' ? 600 : 850);
    if (key === '秒数') expect(Date.now() - start).toBeGreaterThanOrEqual(1000);
    expect(batches()[0].event.text).toContain('静默中');
    expect(batches()[0].opts).toEqual({ trigger: 'flush' });
  });

  it('默认第 5 条才投全文，群通知不计数，各群互不影响，私聊照常', async () => {
    mod.setWatched([GROUP, GROUP + 1], [PEER]);
    await callTool('qq2_mode', { mode: 'count' });
    const text = '开头' + '很长'.repeat(200) + '完整结尾';
    say(text);
    say('另一个群', GROUP + 1);
    mock.emitMemberJoin(555);
    for (let i = 2; i <= 4; i++) say('本群' + i);
    await waitUntil(() => host.messageCount() === 5);
    mock.emitPrivateMessage({ user_id: PEER, text: '私聊' });
    await waitUntil(() => host.messageCount() === 6);
    expect(host.lastMessageOpts()).toEqual({ trigger: 'debounce' });
    expect(batches()).toHaveLength(0);
    say('本群5');
    await waitUntil(() => batches().length === 1);
    expect(batches()[0].opts).toEqual({ trigger: 'flush' });
    expect(batches()[0].event.meta).toMatchObject({ group: GROUP, count: 5 });
    expect(batches()[0].event.text).toContain(text);
    expect(batches()[0].event.text).toMatch(/本群2.*本群3.*本群4.*本群5/s);
    expect(batches()[0].event.text).not.toContain('另一个群');
    expect(host.lastMessageOpts()).toEqual({ deliver: false });
    mod.setMode('batch');
    expect(batches()).toHaveLength(2);
    expect(batches()[1].event.text).toContain('另一个群');
  });

  it('点名带走同群已攒的消息，下一批重新计数，调低阈值立即结算', async () => {
    mod.setMode('count');
    say('前文');
    mock.emitGroupMessage({ user_id: 222, segments: [{ type: 'at', data: { qq: String(SELF) } }] });
    await waitUntil(() => host.messageCount() === 2);
    expect(batches()[0].event.text).toContain('前文');
    expect(batches()[0].opts).toEqual({ trigger: 'piggyback' });
    expect(host.lastMessageOpts()).toEqual({ trigger: 'flush' });
    say('新一批');
    await waitUntil(() => host.messageCount() === 3);
    await callTool('qq2_mode', { mode: 'count', count: 2 });
    expect(batches()).toHaveLength(1);
    await callTool('qq2_mode', { mode: 'count', count: 1 });
    expect(batches()).toHaveLength(2);
    expect(batches()[1].event.text).not.toContain('前文');
    expect(batches()[1].event.text).toContain('新一批');
  });

  it('未完成的语音转写不挡同群 @，转写和 SnowLuma 形状的戳一戳不占条数', async () => {
    await callTool('qq2_mode', { mode: 'count', count: 2 });
    let finish!: (text: string) => void;
    mock.transcribeVoice = () => new Promise<string>(resolve => { finish = resolve; });
    mock.emitGroupMessage({ user_id: 111, segments: [{ type: 'record', data: { file: 'a.amr' } }] });
    mock.emitGroupMessage({ user_id: 222, segments: [{ type: 'at', data: { qq: SELF } }] });
    await waitUntil(() => !!finish && host.messageCount() === 2, 1000);
    expect(host.lastMessageOpts()).toEqual({ trigger: 'flush' });
    finish('转写完成');
    await waitUntil(() => host.pushed.some(p => p.event.type === 'qq.transcript'));
    say('新一条');
    await waitUntil(() => host.messageCount() === 3);
    expect(batches()).toHaveLength(1);
    mock.emitPoke({ user_id: 111, sender_id: 111, target_id: SELF });
    await waitUntil(() => host.pushed.some(p => p.event.type === 'qq.poke'));
    expect(host.pushed.at(-1)?.opts).toEqual({ trigger: 'flush' });
    expect(batches()[1].event.text).toContain('转写完成');
    expect(batches()[1].event.meta?.count).toBe(1);
  });

  it('单条消息通过实际计时器按 Coo 设置的秒数投递', async () => {
    await callTool('qq2_mode', { mode: 'count', seconds: 1 });
    const start = Date.now();
    say('一条也投');
    await waitUntil(() => batches().length === 1, 3000);
    expect(Date.now() - start).toBeGreaterThanOrEqual(1000);
    expect(batches()[0].opts).toEqual({ trigger: 'flush' });
    expect(batches()[0].event.text).toContain('一条也投');
  });

  it('撤回从批次移除，切睡眠后不再投积压', async () => {
    await callTool('qq2_mode', { mode: 'count', count: 2 });
    const mid = say('发错了');
    await waitUntil(() => host.messageCount() === 1);
    mock.emitRecall(mid, { user_id: 111 });
    await waitUntil(() => host.pushed.some(p => p.event.type === 'qq.recall'));
    say('更正');
    await waitUntil(() => host.messageCount() === 2);
    expect(batches()).toHaveLength(0);
    say('确认');
    await waitUntil(() => batches().length === 1);
    expect(batches()[0].event.text).not.toContain('发错了');
    expect(batches()[0].event.text).toContain('撤回');
    say('积压');
    await waitUntil(() => host.messageCount() === 4);
    mod.setMode('sleep');
    mod.setMode('batch');
    expect(batches()).toHaveLength(1);
  });

  it('异步补查确认引用自己时立即带上原问题且正文只出现一次', async () => {
    mod.setMode('count');
    mock.setMockMsg(995, { sender: { user_id: SELF }, message: '原话' });
    mock.holdGetMsg = true;
    try {
      mock.emitGroupMessage({ user_id: 111, segments: [
        { type: 'reply', data: { id: '995' } },
        { type: 'text', data: { text: '补查问题' } },
      ] });
      await waitUntil(() => host.messageCount() === 1);
      expect(batches()).toHaveLength(0);
      mock.releaseGetMsg();
      await waitUntil(() => host.pushed.some(p => p.event.type === 'qq.reply.uncaptured'));
      expect(host.pushed.at(-1)?.opts).toEqual({ trigger: 'flush' });
      expect(host.pushed.filter(p => p.opts?.deliver !== false && p.event.text.includes('补查问题'))).toHaveLength(1);
      mod.setMode('batch');
      expect(batches()).toHaveLength(1);
    } finally {
      mock.releaseGetMsg();
    }
  });
});

describe('群消息按模式投递(真回路)', () => {
  it('攒批:群消息走 debounce(不动内置的合批行为)', async () => {
    mock.emitGroupMessage({ user_id: 111, text: '在吗' });
    await waitUntil(() => host.messageCount() === 1);
    expect(host.lastMessageOpts()).toEqual({ trigger: 'debounce' });
  });

  it('攒批下被@ 仍然立即投递(这条是内置今天的行为,保留)', async () => {
    mock.emitGroupMessage({
      user_id: 111,
      segments: [
        { type: 'at', data: { qq: String(SELF) } },
        { type: 'text', data: { text: '看看这个' } },
      ],
    });
    await waitUntil(() => host.messageCount() === 1);
    expect(host.lastMessageOpts()).toEqual({ trigger: 'flush' });
  });

  it('旧配置 focus 平滑兼容为攒批（普通消息 debounce，被@ flush）', async () => {
    await reboot('focus' as unknown as QQMode);
    expect(mod.currentMode()).toBe('batch');
    mock.emitGroupMessage({ user_id: 111, text: '在吗' });
    await waitUntil(() => host.messageCount() === 1);
    expect(host.lastMessageOpts()).toEqual({ trigger: 'debounce' });
  });

  it('引用回复 bot 自己的消息（即使不带 @）在四档下都会立刻唤醒', async () => {
    // 先让 bot 发一条消息进 knownMessages（isSelf=true）
    await callTool('qq2_draft', { to: `group:${GROUP}`, text: '我先说一句' });
    await callTool('qq2_confirm', { decision: 'send' });
    const selfMid = mock.outbox.at(-1)!.message_id!;
    // 再收一条别人的消息（isSelf=false）
    const otherMid = mock.emitGroupMessage({ user_id: 111, text: '别人说的话' });
    await waitUntil(() => host.messageCount() === 1);

    for (const mode of ['batch', 'count', 'digest', 'sleep'] as const) {
      mod.setMode(mode);
      const before = host.messageCount();
      mock.emitGroupMessage({
        user_id: 222,
        segments: [
          { type: 'reply', data: { id: String(selfMid) } },
          { type: 'text', data: { text: '回你刚才那句' } },
        ],
      });
      await waitUntil(() => host.messageCount() === before + 1);
      expect(host.lastMessageOpts(), `reply self in ${mode}`).toEqual({ trigger: 'flush' });

      // 引用回复别人的消息不算唤醒
      mock.emitGroupMessage({
        user_id: 222,
        segments: [
          { type: 'reply', data: { id: String(otherMid) } },
          { type: 'text', data: { text: '回别人的' } },
        ],
      });
      await waitUntil(() => host.messageCount() === before + 2);
      expect(host.lastMessageOpts(), `reply other in ${mode}`).toEqual(
        mode === 'batch' ? { trigger: 'debounce' } : { deliver: false },
      );
    }
  });

  it('戳一戳 bot 自己在四档下都会立刻唤醒；戳别人按普通群事件处理', async () => {
    for (const mode of ['batch', 'count', 'digest', 'sleep'] as const) {
      mod.setMode(mode);
      const before = host.pushed.filter((p) => p.event.type === 'qq.poke').length;
      mock.emitPoke({ user_id: 111, target_id: SELF });
      await waitUntil(() => host.pushed.filter((p) => p.event.type === 'qq.poke').length === before + 1);
      const selfPoke = host.pushed.filter((p) => p.event.type === 'qq.poke').at(-1);
      expect(selfPoke?.opts, `poke self in ${mode}`).toEqual({ trigger: 'flush' });
      expect(selfPoke?.event.meta?.mention).toBe(true);

      mock.emitPoke({ user_id: 111, target_id: 222 });
      await waitUntil(() => host.pushed.filter((p) => p.event.type === 'qq.poke').length === before + 2);
      const otherPoke = host.pushed.filter((p) => p.event.type === 'qq.poke').at(-1);
      expect(otherPoke?.opts, `poke other in ${mode}`).toEqual(
        mode === 'batch' ? undefined : { deliver: false },
      );
    }
  });

  it('私聊戳一戳按 sender_id 区分发起人：过滤自己回声，正常接收对方戳来', async () => {
    // 1. SnowLuma 形状：bot 自己在私聊里戳自己 -> 回声过滤，不推送、不唤醒
    mock.emitPoke({ user_id: PEER, sender_id: SELF, target_id: SELF, group_id: null });
    // 2. bot 自己在私聊里戳对方 -> 回声过滤，不推送
    mock.emitPoke({ user_id: PEER, sender_id: SELF, target_id: PEER, group_id: null });
    // 3. 对方正常戳 bot -> 记为对方发起并 flush
    mock.emitPoke({ user_id: PEER, sender_id: PEER, target_id: SELF, group_id: null });
    await waitUntil(() => host.pushed.some((p) => p.event.type === 'qq.poke'));
    await new Promise((r) => setTimeout(r, 80));
    const pokes = host.pushed.filter((p) => p.event.type === 'qq.poke');
    expect(pokes).toHaveLength(1);
    expect(pokes[0]?.opts).toEqual({ trigger: 'flush' });
    expect(pokes[0]?.event.senderKey).toBe(String(PEER));
    expect(pokes[0]?.event.meta?.conv).toEqual({ kind: 'private', id: PEER });
    expect(pokes[0]?.event.text).toContain(`${PEER}(${PEER})`);
    expect(pokes[0]?.event.text).toContain('bot(你)');
  });

  it.each(['sleep', 'digest'] as const)('%s 下不带 @ 引用未入库的 bot 旧消息：立即投递新问题、发言人与慢附件，且不进摘要', async (mode) => {
    await reboot(mode, undefined, 0, 0.005);
    mock.setMockMsg(999, {
      sender: { user_id: SELF, nickname: 'bot' },
      message: [{ type: 'text', data: { text: '明天见' } }],
    });
    mock.emitGroupMessage({
      user_id: 111,
      nickname: '张三',
      segments: [
        { type: 'reply', data: { id: '999' } },
        { type: 'text', data: { text: '明天几点出发？' } },
        { type: 'image', data: { url: imageServer.url('a.png') } },
      ],
    });
    await waitUntil(() =>
      host.pushed.some((p) => p.event.type === 'qq.message') &&
      host.pushed.some((p) => p.event.type === 'qq.reply.uncaptured') &&
      host.pushed.some((p) => p.event.type === 'qq.image'),
    );
    const msgEv = host.pushed.find((p) => p.event.type === 'qq.message');
    const replyEv = host.pushed.find((p) => p.event.type === 'qq.reply.uncaptured');
    const imgEv = host.pushed.find((p) => p.event.type === 'qq.image');
    // 原消息不因 get_msg 阻塞主链路，先按模式落库；异步确认引用 bot 后由 qq.reply.uncaptured 一并 flush 带出新问题与发言人
    expect(msgEv?.opts).toEqual({ deliver: false });
    expect(replyEv?.opts).toEqual({ trigger: 'flush' });
    expect(replyEv?.event.text).toContain('明天见');
    expect(replyEv?.event.text).toContain('张三(111)');
    expect(replyEv?.event.text).toContain('明天几点出发？');
    expect(imgEv?.opts).toEqual({ trigger: 'flush' });

    // digest 模式下窗口到点也不应重复发一份摘要
    if (mode === 'digest') {
      await new Promise((r) => setTimeout(r, 450));
      expect(digests()).toHaveLength(0);
    }
  });

  it('bot 消息被贴表情后重启 World，不带 @ 引用它仍能正常唤醒', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'qq2-store-'));
    try {
      const store = new JsonlEventStore({ dataDir: storeDir, run: 'test-run', timezone: 'Asia/Shanghai' });
      const makeStoreHost = () => {
        const pushed: Recorded[] = [];
        const h = {
          pushEvent: async (event: Parameters<WorldHost['pushEvent']>[0], opts?: PushOptions) => {
            const { blobs: _blobs, ...rest } = event;
            const env = store.append({
              ...rest,
              origin: event.origin ?? 'external',
              contextDelivery: opts?.deliver === false ? 'archive-only' : 'deliver',
            });
            pushed.push({ event: env, opts });
            return env;
          },
          store,
          drainPendingEvents: async () => [],
          modelFacts: { model: () => 'test', accepts: () => false, contextWindow: () => undefined },
          blob: () => null,
          reportUsage: () => {},
          log: nullLogger(),
        } as unknown as WorldHost;
        return { pushed, host: h };
      };

      const firstHost = makeStoreHost();
      const firstWorld = new QQ2World({
        wsUrl: `ws://127.0.0.1:${mock.port}`,
        groups: [GROUP],
        privates: [PEER],
        token: '',
        mode: 'sleep',
      });
      await firstWorld.start(firstHost.host);
      await firstWorld.waitReady();
      const draftTool = firstWorld.tools().find((t) => t.name === 'qq2_draft')!;
      const confirmTool = firstWorld.tools().find((t) => t.name === 'qq2_confirm')!;
      await draftTool.handler({ to: `group:${GROUP}`, text: '早安' }, {} as never);
      await confirmTool.handler({ decision: 'send' }, {} as never);
      const selfMid = mock.outbox.at(-1)!.message_id!;
      // 同一条消息随后被贴表情
      mock.emitEmojiLike({ message_id: selfMid, user_id: 111, emoji_id: '128077' });
      await waitUntil(() => firstHost.pushed.some((p) => p.event.type === 'qq.emoji'));
      await firstWorld.stop();

      // 重启重建 World（从同一个 JsonlEventStore 恢复 knownMessages）
      const secondHost = makeStoreHost();
      const secondWorld = new QQ2World({
        wsUrl: `ws://127.0.0.1:${mock.port}`,
        groups: [GROUP],
        privates: [PEER],
        token: '',
        mode: 'sleep',
      });
      await secondWorld.start(secondHost.host);
      await secondWorld.waitReady();
      mock.emitGroupMessage({
        user_id: 222,
        segments: [
          { type: 'reply', data: { id: String(selfMid) } },
          { type: 'text', data: { text: '重启后回你' } },
        ],
      });
      await waitUntil(() => secondHost.pushed.some((p) => p.event.type === 'qq.message'));
      const hit = secondHost.pushed.find((p) => p.event.type === 'qq.message');
      expect(hit?.opts).toEqual({ trigger: 'flush' });
      expect(hit?.event.text).toContain('重启后回你');
      await secondWorld.stop();
    } finally {
      rmSync(storeDir, { recursive: true, force: true });
    }
  });

  it('换号重连且 get_login_info 尚未返回时，按新事件的 self_id 识别 @ 并过滤新号回声', async () => {
    const switchMock = new MockNapCat({ port: 0, groupId: GROUP, selfId: 5000, selfNickname: 'oldbot' });
    const port = await switchMock.start();
    const switchHost = new RecordingHost();
    const switchWorld = new QQ2World({
      wsUrl: `ws://127.0.0.1:${port}`,
      groups: [GROUP],
      privates: [PEER],
      token: '',
      mode: 'sleep',
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
    });
    try {
      await switchWorld.start(switchHost.host);
      await switchWorld.waitReady();

      // 切到新账号 6000，暂缓 get_login_info，然后踢断旧连接触发重连
      (switchMock.opts as { selfId: number }).selfId = 6000;
      switchMock.holdLoginInfo = true;
      switchMock.dropClients();
      await waitUntil(() => switchMock.connected);

      // 6000 自己发出的 @5000 回声：必须按 self_id=6000 过滤，绝不误触发 flush
      switchMock.emitGroupMessage({
        user_id: 6000,
        segments: [
          { type: 'at', data: { qq: '5000' } },
          { type: 'text', data: { text: '这是新号自己的回声' } },
        ],
      });
      // 群友 @6000：在睡眠下必须按 self_id=6000 命中并 flush
      switchMock.emitGroupMessage({
        user_id: 111,
        segments: [
          { type: 'at', data: { qq: '6000' } },
          { type: 'text', data: { text: '找新号说话' } },
        ],
      });
      await waitUntil(() => switchHost.messageCount() === 1);
      await new Promise((r) => setTimeout(r, 80));
      expect(switchHost.messageCount()).toBe(1);
      expect(switchHost.lastMessageOpts()).toEqual({ trigger: 'flush' });
      expect(switchHost.pushed[0]?.event.text).toContain('找新号说话');
      expect(switchHost.pushed[0]?.event.text).toContain('(你)');
    } finally {
      switchMock.releaseLoginInfo();
      await switchWorld.stop();
      await switchMock.close();
    }
  });

  it.each(['sleep', 'digest'] as const)('%s 下慢 get_msg 晚于异步转写返回时：转写随引用确认一起 flush，引用他人则保持不投递', async (mode) => {
    await reboot(mode, undefined, 0, 0.05);
    mock.setMockMsg(999, {
      sender: { user_id: SELF, nickname: 'bot' },
      message: [{ type: 'text', data: { text: 'bot 旧消息' } }],
    });
    mock.setMockMsg(998, {
      sender: { user_id: 333, nickname: '路人' },
      message: [{ type: 'text', data: { text: '别人旧消息' } }],
    });
    mock.transcribeVoice = () => '语音里的补充细节';
    mock.holdGetMsg = true;
    try {
      // 1. 引用 bot 旧消息 + 多段语音（fetch_ptt_text 快于 get_msg 完成）
      mock.emitGroupMessage({
        user_id: 111,
        nickname: '张三',
        segments: [
          { type: 'reply', data: { id: '999' } },
          { type: 'text', data: { text: '听下这段语音' } },
          { type: 'record', data: { file: 'a.amr' } },
          { type: 'record', data: { file: 'b.amr' } },
        ],
      });
      await waitUntil(() => mock.transcriptionRequests.length >= 1);
      await new Promise((r) => setTimeout(r, 80));
      // get_msg 尚未返回时，异步转写应等待判定，不能抢先按 deliver:false 丢掉
      expect(host.pushed.some((p) => p.event.type === 'qq.transcript')).toBe(false);

      mock.releaseGetMsg();
      await waitUntil(() =>
        host.pushed.some((p) => p.event.type === 'qq.reply.uncaptured') &&
        host.pushed.some((p) => p.event.type === 'qq.transcript'),
      );
      const replyEv = host.pushed.find((p) => p.event.type === 'qq.reply.uncaptured');
      const transcriptEv = host.pushed.find((p) => p.event.type === 'qq.transcript');
      expect(replyEv?.opts).toEqual({ trigger: 'flush' });
      expect(replyEv?.event.text).toContain('bot 旧消息');
      expect(replyEv?.event.text).toContain('听下这段语音');
      expect(transcriptEv?.opts).toEqual({ trigger: 'flush' });
      expect(transcriptEv?.event.text).toContain('语音里的补充细节');

      if (mode === 'digest') {
        mod.setMode('batch');
        await new Promise((r) => setTimeout(r, 50));
        expect(digests()).toHaveLength(0);
        mod.setMode('digest');
      }

      // 2. 反例：引用他人旧消息 + 多段语音 -> get_msg 返回非 bot 后，转写保持 deliver:false
      const beforeTranscripts = host.pushed.filter((p) => p.event.type === 'qq.transcript').length;
      const beforeReqCount = mock.transcriptionRequests.length;
      mock.emitGroupMessage({
        user_id: 222,
        nickname: '李四',
        segments: [
          { type: 'reply', data: { id: '998' } },
          { type: 'record', data: { file: 'c.amr' } },
          { type: 'record', data: { file: 'd.amr' } },
        ],
      });
      await waitUntil(() => mock.transcriptionRequests.length > beforeReqCount);
      await new Promise((r) => setTimeout(r, 60));
      mock.releaseGetMsg();
      await waitUntil(() => host.pushed.filter((p) => p.event.type === 'qq.transcript').length === beforeTranscripts + 1);
      const otherTranscript = host.pushed.filter((p) => p.event.type === 'qq.transcript').at(-1);
      expect(otherTranscript?.opts).toEqual({ deliver: false });
    } finally {
      mock.holdGetMsg = false;
      mock.releaseGetMsg();
      mock.transcribeVoice = undefined;
    }
  });

  it('私聊与攒批模式下引用未入库 bot 消息，不在 qq.reply.uncaptured 里重复新问题正文', async () => {
    mod.setMode('batch');
    mock.setMockMsg(997, {
      sender: { user_id: SELF, nickname: 'bot' },
      message: [{ type: 'text', data: { text: '历史原文' } }],
    });
    mock.holdGetMsg = true;
    try {
      // 1. 群攒批模式下引用未入库 bot 消息
      mock.emitGroupMessage({
        user_id: 111,
        nickname: '张三',
        segments: [
          { type: 'reply', data: { id: '997' } },
          { type: 'text', data: { text: '只出现一次的群问题' } },
        ],
      });
      await waitUntil(() => host.pushed.some((p) => p.event.type === 'qq.message' && p.event.text.includes('只出现一次的群问题')));
      mock.releaseGetMsg();
      await waitUntil(() => host.pushed.some((p) => p.event.type === 'qq.reply.uncaptured'));
      const groupMsg = host.pushed.find((p) => p.event.type === 'qq.message' && p.event.text.includes('只出现一次的群问题'));
      const groupReply = host.pushed.find((p) => p.event.type === 'qq.reply.uncaptured');
      expect(groupMsg?.opts).toEqual({ trigger: 'debounce' });
      expect(groupReply?.opts).toEqual({ trigger: 'flush' });
      expect(groupReply?.event.text).toContain('历史原文');
      expect(groupReply?.event.text).not.toContain('只出现一次的群问题');

      // 2. 私聊引用未入库 bot 消息
      const beforeReplies = host.pushed.filter((p) => p.event.type === 'qq.reply.uncaptured').length;
      mock.emitPrivateMessage({
        user_id: PEER,
        nickname: '好友',
        segments: [
          { type: 'reply', data: { id: '997' } },
          { type: 'text', data: { text: '只出现一次的私聊问题' } },
        ],
      });
      await waitUntil(() => host.pushed.some((p) => p.event.type === 'qq.message' && p.event.text.includes('只出现一次的私聊问题')));
      mock.releaseGetMsg();
      await waitUntil(() => host.pushed.filter((p) => p.event.type === 'qq.reply.uncaptured').length === beforeReplies + 1);
      const privMsg = host.pushed.find((p) => p.event.type === 'qq.message' && p.event.text.includes('只出现一次的私聊问题'));
      const privReply = host.pushed.filter((p) => p.event.type === 'qq.reply.uncaptured').at(-1);
      expect(privMsg?.opts).toEqual({ trigger: 'debounce' });
      expect(privReply?.event.text).toContain('历史原文');
      expect(privReply?.event.text).not.toContain('只出现一次的私聊问题');
    } finally {
      mock.holdGetMsg = false;
      mock.releaseGetMsg();
    }
  });

  it('慢 get_msg 不阻塞其他会话的私聊，也不阻塞同群里的直接 @', async () => {
    mod.setMode('sleep');
    mock.holdGetMsg = true;
    try {
      // 两条慢 get_msg 的群引用回复同时在途
      mock.emitGroupMessage({
        user_id: 111,
        segments: [
          { type: 'reply', data: { id: '991' } },
          { type: 'text', data: { text: '慢引用1' } },
        ],
      });
      mock.emitGroupMessage({
        user_id: 112,
        segments: [
          { type: 'reply', data: { id: '992' } },
          { type: 'text', data: { text: '慢引用2' } },
        ],
      });
      // 紧接着发一条私聊和一条同群直接 @，都不应被上面的 get_msg 卡住
      const t0 = Date.now();
      mock.emitPrivateMessage({ user_id: PEER, nickname: '好友', text: '私聊急事' });
      mock.emitGroupMessage({
        user_id: 113,
        segments: [
          { type: 'at', data: { qq: String(SELF) } },
          { type: 'text', data: { text: '同群急事' } },
        ],
      });
      await waitUntil(
        () =>
          host.pushed.some((p) => p.event.type === 'qq.message' && p.event.text.includes('私聊急事')) &&
          host.pushed.some((p) => p.event.type === 'qq.message' && p.event.text.includes('同群急事')),
        1000,
      );
      expect(Date.now() - t0).toBeLessThan(500);
      const privEv = host.pushed.find((p) => p.event.type === 'qq.message' && p.event.text.includes('私聊急事'));
      const atEv = host.pushed.find((p) => p.event.type === 'qq.message' && p.event.text.includes('同群急事'));
      expect(privEv?.opts).toEqual({ trigger: 'debounce' });
      expect(atEv?.opts).toEqual({ trigger: 'flush' });
    } finally {
      mock.holdGetMsg = false;
      mock.releaseGetMsg();
    }
  });

  it('换号重连后，引用旧号发过的已入库消息不会误唤醒新号；引用新号消息正常唤醒', async () => {
    const switchMock = new MockNapCat({ port: 0, groupId: GROUP, selfId: 5000, selfNickname: 'oldbot' });
    const port = await switchMock.start();
    const switchHost = new RecordingHost();
    const switchWorld = new QQ2World({
      wsUrl: `ws://127.0.0.1:${port}`,
      groups: [GROUP],
      privates: [PEER],
      token: '',
      mode: 'sleep',
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
    });
    try {
      await switchWorld.start(switchHost.host);
      await switchWorld.waitReady();
      const draftTool = switchWorld.tools().find((t) => t.name === 'qq2_draft')!;
      const confirmTool = switchWorld.tools().find((t) => t.name === 'qq2_confirm')!;

      // 旧号 5000 发一条群消息
      await draftTool.handler({ to: `group:${GROUP}`, text: '旧号说的话' }, {} as never);
      await confirmTool.handler({ decision: 'send' }, {} as never);
      const oldMid = switchMock.outbox.at(-1)!.message_id!;

      // 切到新号 6000 并重连完成身份初始化
      (switchMock.opts as { selfId: number }).selfId = 6000;
      (switchMock.opts as { selfNickname: string }).selfNickname = 'newbot';
      switchMock.dropClients();
      await waitUntil(() => switchMock.connected);
      await switchWorld.waitReady();

      // 群友引用旧号 5000 的消息（不带 @）：不应误唤醒新号 6000
      switchMock.emitGroupMessage({
        user_id: 111,
        segments: [
          { type: 'reply', data: { id: String(oldMid) } },
          { type: 'text', data: { text: '回旧号' } },
        ],
      });
      await waitUntil(() => switchHost.pushed.some((p) => p.event.text.includes('回旧号')));
      const replyOld = switchHost.pushed.find((p) => p.event.text.includes('回旧号'));
      expect(replyOld?.opts).toEqual({ deliver: false });

      // 新号 6000 发一条群消息，群友引用它（不带 @）：应正常 flush 唤醒
      await draftTool.handler({ to: `group:${GROUP}`, text: '新号说的话' }, {} as never);
      await confirmTool.handler({ decision: 'send' }, {} as never);
      const newMid = switchMock.outbox.at(-1)!.message_id!;
      switchMock.emitGroupMessage({
        user_id: 111,
        segments: [
          { type: 'reply', data: { id: String(newMid) } },
          { type: 'text', data: { text: '回新号' } },
        ],
      });
      await waitUntil(() => switchHost.pushed.some((p) => p.event.text.includes('回新号')));
      const replyNew = switchHost.pushed.find((p) => p.event.text.includes('回新号'));
      expect(replyNew?.opts).toEqual({ trigger: 'flush' });
    } finally {
      await switchWorld.stop();
      await switchMock.close();
    }
  });

  it('换号重连且 get_login_info 未返回时发送的消息按当前连接确认账号记作者，后续引用正常唤醒', async () => {
    const switchMock = new MockNapCat({ port: 0, groupId: GROUP, selfId: 5000, selfNickname: 'oldbot' });
    const port = await switchMock.start();
    const switchHost = new RecordingHost();
    const switchWorld = new QQ2World({
      wsUrl: `ws://127.0.0.1:${port}`,
      groups: [GROUP],
      privates: [PEER],
      token: '',
      mode: 'sleep',
      reconnectBaseMs: 30,
      reconnectMaxMs: 60,
    });
    try {
      await switchWorld.start(switchHost.host);
      await switchWorld.waitReady();

      // 切到 6000 重连并暂缓 get_login_info
      (switchMock.opts as { selfId: number }).selfId = 6000;
      (switchMock.opts as { selfNickname: string }).selfNickname = 'newbot';
      switchMock.holdLoginInfo = true;
      switchMock.dropClients();
      await waitUntil(() => switchMock.connected);

      // 群友 @6000 唤醒后，bot 趁 get_login_info 尚未返回发出消息
      switchMock.emitGroupMessage({
        user_id: 111,
        segments: [
          { type: 'at', data: { qq: '6000' } },
          { type: 'text', data: { text: '在吗新号' } },
        ],
      });
      await waitUntil(() => switchHost.pushed.some((p) => p.event.text.includes('在吗新号')));

      const draftTool = switchWorld.tools().find((t) => t.name === 'qq2_draft')!;
      const confirmTool = switchWorld.tools().find((t) => t.name === 'qq2_confirm')!;
      await draftTool.handler({ to: `group:${GROUP}`, text: '在的，刚切号' }, {} as never);
      await confirmTool.handler({ decision: 'send' }, {} as never);
      const sentMid = switchMock.outbox.at(-1)!.message_id!;
      const selfEv = switchHost.pushed.find((p) => p.event.type === 'qq.self');
      expect(selfEv?.event.senderKey).toBe('6000');
      expect(selfEv?.event.meta?.user_id).toBe(6000);

      // 放行 get_login_info 后，群友不带 @ 引用该消息 -> 必须 flush 唤醒
      switchMock.holdLoginInfo = false;
      switchMock.releaseLoginInfo();
      await switchWorld.waitReady();

      switchMock.emitGroupMessage({
        user_id: 222,
        segments: [
          { type: 'reply', data: { id: String(sentMid) } },
          { type: 'text', data: { text: '回刚切号那条' } },
        ],
      });
      await waitUntil(() => switchHost.pushed.some((p) => p.event.text.includes('回刚切号那条')));
      const hit = switchHost.pushed.find((p) => p.event.text.includes('回刚切号那条'));
      expect(hit?.opts).toEqual({ trigger: 'flush' });
    } finally {
      switchMock.holdLoginInfo = false;
      switchMock.releaseLoginInfo();
      await switchWorld.stop();
      await switchMock.close();
    }
  });

  it('首次连接 get_login_info 未返回前发出的消息，回包后直接引用与重启后靠 get_msg 补判都能唤醒', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'qq2-first-send-'));
    const slowMock = new MockNapCat({ port: 0, groupId: GROUP, selfId: 6000, selfNickname: 'bot' });
    slowMock.holdLoginInfo = true;
    const port = await slowMock.start();
    const store = new JsonlEventStore({ dataDir: storeDir, run: 'test-run', timezone: 'Asia/Shanghai' });
    const makeStoreHost = () => {
      const pushed: Recorded[] = [];
      const h = {
        pushEvent: async (event: Parameters<WorldHost['pushEvent']>[0], opts?: PushOptions) => {
          const { blobs: _blobs, ...rest } = event;
          const env = store.append({
            ...rest,
            origin: event.origin ?? 'external',
            contextDelivery: opts?.deliver === false ? 'archive-only' : 'deliver',
          });
          pushed.push({ event: env, opts });
          return env;
        },
        store,
        drainPendingEvents: async () => [],
        modelFacts: { model: () => 'test', accepts: () => false, contextWindow: () => undefined },
        blob: () => null,
        reportUsage: () => {},
        log: nullLogger(),
      } as unknown as WorldHost;
      return { pushed, host: h };
    };

    const firstHost = makeStoreHost();
    const firstWorld = new QQ2World({
      wsUrl: `ws://127.0.0.1:${port}`,
      groups: [GROUP],
      privates: [PEER],
      token: '',
      mode: 'sleep',
    });
    const startPromise = firstWorld.start(firstHost.host);
    try {
      await waitUntil(() => slowMock.connected);
      const draftTool = firstWorld.tools().find((t) => t.name === 'qq2_draft')!;
      const confirmTool = firstWorld.tools().find((t) => t.name === 'qq2_confirm')!;
      // 首次连接、尚未收到任何事件也尚未拿到 get_login_info 时发消息
      await draftTool.handler({ to: `group:${GROUP}`, text: '抢先问好' }, {} as never);
      await confirmTool.handler({ decision: 'send' }, {} as never);
      const sentMid = slowMock.outbox.at(-1)!.message_id!;
      const selfEv = firstHost.pushed.find((p) => p.event.type === 'qq.self');
      expect(selfEv?.event.senderKey).toBe('self');
      expect(selfEv?.event.meta?.user_id).toBeUndefined();

      // 放行登录回包后，同连接内引用应直接命中并 flush
      slowMock.holdLoginInfo = false;
      slowMock.releaseLoginInfo();
      await startPromise;
      await firstWorld.waitReady();

      slowMock.emitGroupMessage({
        user_id: 111,
        segments: [
          { type: 'reply', data: { id: String(sentMid) } },
          { type: 'text', data: { text: '回首次发的消息' } },
        ],
      });
      await waitUntil(() => firstHost.pushed.some((p) => p.event.text.includes('回首次发的消息')));
      expect(firstHost.pushed.find((p) => p.event.text.includes('回首次发的消息'))?.opts).toEqual({ trigger: 'flush' });
      await firstWorld.stop();

      // 重启后从 store 恢复（qq.self 当初没有数字 user_id），靠 get_msg 补判作者仍能唤醒
      slowMock.setMockMsg(sentMid, {
        sender: { user_id: 6000, nickname: 'bot' },
        message: [{ type: 'text', data: { text: '抢先问好' } }],
      });
      const secondHost = makeStoreHost();
      const secondWorld = new QQ2World({
        wsUrl: `ws://127.0.0.1:${port}`,
        groups: [GROUP],
        privates: [PEER],
        token: '',
        mode: 'sleep',
      });
      await secondWorld.start(secondHost.host);
      await secondWorld.waitReady();
      slowMock.emitGroupMessage({
        user_id: 222,
        nickname: '小红',
        segments: [
          { type: 'reply', data: { id: String(sentMid) } },
          { type: 'text', data: { text: '重启后补判引用' } },
        ],
      });
      await waitUntil(() => secondHost.pushed.some((p) => p.event.type === 'qq.reply.uncaptured'));
      const wakeEv = secondHost.pushed.find((p) => p.event.type === 'qq.reply.uncaptured');
      expect(wakeEv?.opts).toEqual({ trigger: 'flush' });
      expect(wakeEv?.event.text).toContain('重启后补判引用');
      await secondWorld.stop();
    } finally {
      slowMock.holdLoginInfo = false;
      slowMock.releaseLoginInfo();
      await startPromise.catch(() => {});
      await slowMock.close();
      rmSync(storeDir, { recursive: true, force: true });
    }
  });

  it('压缩窗口先结算或切回攒批时，待判定的引用不进摘要，确认引用 bot 后只投递一次', async () => {
    await reboot('digest', undefined, 0, 0.005);
    mock.setMockMsg(996, {
      sender: { user_id: SELF, nickname: 'bot' },
      message: [{ type: 'text', data: { text: 'bot 旧消息' } }],
    });
    mock.holdGetMsg = true;
    try {
      // 1. 窗口到期先结算：普通消息正常出摘要，待判定引用不重复出现在摘要里
      mock.emitGroupMessage({ user_id: 111, nickname: '甲', text: '先开窗的普通消息' });
      mock.emitGroupMessage({
        user_id: 222,
        nickname: '乙',
        segments: [
          { type: 'reply', data: { id: '996' } },
          { type: 'text', data: { text: '窗口结算后才确认的问题' } },
        ],
      });
      await waitUntil(() => digests().length === 1, 2000);
      expect(digests()[0]?.event.text).toContain('先开窗的普通消息');
      expect(digests()[0]?.event.text).not.toContain('窗口结算后才确认的问题');

      mock.releaseGetMsg();
      await waitUntil(() => host.pushed.some((p) => p.event.type === 'qq.reply.uncaptured'));
      const deliveredContaining = host.pushed.filter(
        (p) => p.opts?.deliver !== false && p.event.text.includes('窗口结算后才确认的问题'),
      );
      expect(deliveredContaining).toHaveLength(1);
      expect(deliveredContaining[0]?.opts).toEqual({ trigger: 'flush' });

      // 2. 查询期间从 digest 切到 batch：同样只在确认引用 bot 时投递一次
      const beforeDigests = digests().length;
      mock.emitGroupMessage({ user_id: 111, nickname: '甲', text: '另一条普通消息' });
      mock.emitGroupMessage({
        user_id: 222,
        nickname: '乙',
        segments: [
          { type: 'reply', data: { id: '996' } },
          { type: 'text', data: { text: '切攒批后才确认的问题' } },
        ],
      });
      await waitUntil(() => host.pushed.some((p) => p.event.text.includes('切攒批后才确认的问题')));
      mod.setMode('batch');
      await waitUntil(() => digests().length === beforeDigests + 1);
      expect(digests().at(-1)?.event.text).toContain('另一条普通消息');
      expect(digests().at(-1)?.event.text).not.toContain('切攒批后才确认的问题');

      mock.releaseGetMsg();
      await waitUntil(() =>
        host.pushed.some((p) => p.event.type === 'qq.reply.uncaptured' && p.event.text.includes('切攒批后才确认的问题')),
      );
      const delivered2 = host.pushed.filter(
        (p) => p.opts?.deliver !== false && p.event.text.includes('切攒批后才确认的问题'),
      );
      expect(delivered2).toHaveLength(1);
      expect(delivered2[0]?.opts).toEqual({ trigger: 'flush' });
    } finally {
      mock.holdGetMsg = false;
      mock.releaseGetMsg();
    }
  });

  it('压缩模式下引用未入库 bot 消息后立即撤回：不唤醒回答被撤回内容，且撤回通知留在摘要里', async () => {
    await reboot('digest', undefined, 0, 0.05);
    mock.setMockMsg(995, {
      sender: { user_id: SELF, nickname: 'bot' },
      message: [{ type: 'text', data: { text: 'bot 原话' } }],
    });
    mock.holdGetMsg = true;
    try {
      const recalledMid = mock.emitGroupMessage({
        user_id: 111,
        nickname: '张三',
        segments: [
          { type: 'reply', data: { id: '995' } },
          { type: 'text', data: { text: '发错了马上撤回' } },
        ],
      });
      await waitUntil(() => host.pushed.some((p) => p.event.text.includes('发错了马上撤回')));
      // 群友立刻撤回这条消息，随后 get_msg 才返回
      mock.emitRecall(recalledMid, { user_id: 111 });
      await waitUntil(() => host.pushed.some((p) => p.event.type === 'qq.recall'));

      mock.releaseGetMsg();
      await waitUntil(() => host.pushed.some((p) => p.event.type === 'qq.reply.uncaptured'));
      await new Promise((r) => setTimeout(r, 80));

      // 不应把已撤回的新问题当作待回答请求 flush 唤醒
      const flushWithRecalled = host.pushed.filter(
        (p) => p.opts?.trigger === 'flush' && p.event.text.includes('发错了马上撤回'),
      );
      expect(flushWithRecalled).toHaveLength(0);

      // 切到攒批结算摘要：撤回通知必须完好保留在摘要中
      mod.setMode('batch');
      await waitUntil(() => digests().length === 1);
      expect(digests()[0]?.event.text).toContain('[撤回]');
      expect(digests()[0]?.event.text).toContain(`#${recalledMid}`);
      expect(digests()[0]?.event.text).not.toContain('发错了马上撤回');
    } finally {
      mock.holdGetMsg = false;
      mock.releaseGetMsg();
    }
  });

  it('睡眠下等待 get_msg 期间切回攒批：引用他人的转写与引用补查仍只落库，引用自己的仍能唤醒', async () => {
    await reboot('sleep', undefined, 0, 0.05);
    mock.setMockMsg(994, {
      sender: { user_id: 333, nickname: '路人' },
      message: [{ type: 'text', data: { text: '别人的旧消息' } }],
    });
    mock.setMockMsg(993, {
      sender: { user_id: SELF, nickname: 'bot' },
      message: [{ type: 'text', data: { text: 'bot 的旧消息' } }],
    });
    mock.holdGetMsg = true;
    try {
      // 1. 反例：睡眠下引用他人旧消息 + 多段语音，转写完成后切回 batch，再放行 get_msg -> 全部仅落库
      mock.transcribeVoice = () => '睡眠期间的普通语音';
      mock.emitGroupMessage({
        user_id: 111,
        nickname: '张三',
        segments: [
          { type: 'reply', data: { id: '994' } },
          { type: 'record', data: { file: 's1.amr' } },
          { type: 'record', data: { file: 's2.amr' } },
        ],
      });
      await waitUntil(() => mock.transcriptionRequests.length >= 1);
      await new Promise((r) => setTimeout(r, 60));
      mod.setMode('batch');
      mock.releaseGetMsg();
      await waitUntil(() =>
        host.pushed.some((p) => p.event.type === 'qq.reply.uncaptured' && p.event.text.includes('别人的旧消息')) &&
        host.pushed.some((p) => p.event.type === 'qq.transcript' && p.event.text.includes('睡眠期间的普通语音')),
      );
      const otherReply = host.pushed.find((p) => p.event.type === 'qq.reply.uncaptured' && p.event.text.includes('别人的旧消息'));
      const otherTranscript = host.pushed.find((p) => p.event.type === 'qq.transcript' && p.event.text.includes('睡眠期间的普通语音'));
      expect(otherReply?.opts).toEqual({ deliver: false });
      expect(otherTranscript?.opts).toEqual({ deliver: false });

      // 2. 正例：睡眠下引用 bot 旧消息 + 多段语音，转写完成后切回 batch，再放行 get_msg -> 照常 flush 唤醒
      mod.setMode('sleep');
      const beforeReq = mock.transcriptionRequests.length;
      mock.transcribeVoice = () => '睡眠期间找你的语音';
      mock.emitGroupMessage({
        user_id: 222,
        nickname: '李四',
        segments: [
          { type: 'reply', data: { id: '993' } },
          { type: 'text', data: { text: '醒醒帮我看下' } },
          { type: 'record', data: { file: 's3.amr' } },
          { type: 'record', data: { file: 's4.amr' } },
        ],
      });
      await waitUntil(() => mock.transcriptionRequests.length > beforeReq);
      await new Promise((r) => setTimeout(r, 60));
      mod.setMode('batch');
      mock.releaseGetMsg();
      await waitUntil(() =>
        host.pushed.some((p) => p.event.type === 'qq.reply.uncaptured' && p.event.text.includes('bot 的旧消息')) &&
        host.pushed.some((p) => p.event.type === 'qq.transcript' && p.event.text.includes('睡眠期间找你的语音')),
      );
      const selfReply = host.pushed.find((p) => p.event.type === 'qq.reply.uncaptured' && p.event.text.includes('bot 的旧消息'));
      const selfTranscript = host.pushed.find((p) => p.event.type === 'qq.transcript' && p.event.text.includes('睡眠期间找你的语音'));
      expect(selfReply?.opts).toEqual({ trigger: 'flush' });
      expect(selfReply?.event.text).toContain('醒醒帮我看下');
      expect(selfTranscript?.opts).toEqual({ trigger: 'flush' });
    } finally {
      mock.holdGetMsg = false;
      mock.releaseGetMsg();
      mock.transcribeVoice = undefined;
    }
  });

  it('身份初始化未完成前收到 @ 仍能借 OneBot self_id 识别并立即唤醒，且丢弃自己回声', async () => {
    const slowMock = new MockNapCat({ port: 0, groupId: GROUP, selfId: SELF, selfNickname: 'bot' });
    slowMock.holdLoginInfo = true;
    const port = await slowMock.start();
    const slowHost = new RecordingHost();
    const slowDir = mkdtempSync(join(tmpdir(), 'qq2-slow-'));
    const slowMod = new QQ2World({
      wsUrl: `ws://127.0.0.1:${port}`,
      groups: [GROUP],
      privates: [PEER],
      token: '',
      dataDir: slowDir,
      mode: 'sleep',
    });
    const startPromise = slowMod.start(slowHost.host);
    try {
      await waitUntil(() => slowMock.connected);
      // 自己回声（尚未拿到 get_login_info 也应靠 self_id 过滤）
      slowMock.emitGroupMessage({ user_id: SELF, text: '自己的回声' });
      // 别人 @ 她（应靠 self_id 命中并立即 flush）
      slowMock.emitGroupMessage({
        user_id: 111,
        segments: [
          { type: 'at', data: { qq: ` ${SELF} ` } },
          { type: 'text', data: { text: '快醒醒' } },
        ],
      });
      await waitUntil(() => slowHost.messageCount() === 1);
      expect(slowHost.lastMessageOpts()).toEqual({ trigger: 'flush' });
      expect(slowHost.pushed[0]?.event.text).toContain('(你)');
      expect(slowHost.pushed[0]?.event.text).toContain('快醒醒');
    } finally {
      slowMock.releaseLoginInfo();
      await startPromise;
      await slowMod.stop();
      await slowMock.close();
      rmSync(slowDir, { recursive: true, force: true });
    }
  });

  it('睡眠下被 @ 带慢图片与转发时，延迟补发的 qq.image / qq.forward 也继承唤醒不被吞掉', async () => {
    await reboot('sleep', undefined, 0);
    mock.setMockForward('fwd-1', [
      { sender: { user_id: 111, nickname: '甲' }, content: [{ type: 'text', data: { text: '转发正文' } }] },
    ]);
    mock.emitGroupMessage({
      user_id: 111,
      segments: [
        { type: 'at', data: { qq: String(SELF) } },
        { type: 'image', data: { url: imageServer.url('a.png') } },
        { type: 'forward', data: { id: 'fwd-1' } },
      ],
    });
    await waitUntil(() =>
      host.pushed.some((p) => p.event.type === 'qq.image') &&
      host.pushed.some((p) => p.event.type === 'qq.forward'),
    );
    const imgEv = host.pushed.find((p) => p.event.type === 'qq.image');
    const fwdEv = host.pushed.find((p) => p.event.type === 'qq.forward');
    expect(imgEv?.opts).toEqual({ trigger: 'flush' });
    expect(fwdEv?.opts).toEqual({ trigger: 'flush' });
  });

  it('JSON 分享卡片保留来源、标题与链接，不再只剩 prompt', async () => {
    const cardJson = JSON.stringify({
      prompt: '[分享]示例文章',
      meta: {
        news: {
          tag: '哔哩哔哩',
          title: '测试视频标题',
          jumpUrl: 'https://www.bilibili.com/video/BV1test',
          preview: 'https://example.com/cover.jpg',
        },
      },
    });
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'json', data: { data: cardJson } }],
    });
    await waitUntil(() => host.messageCount() === 1);
    const text = String(lastMessage().text);
    expect(text).toContain('来源:哔哩哔哩');
    expect(text).toContain('标题:测试视频标题');
    expect(text).toContain('链接:https://www.bilibili.com/video/BV1test');
  });

  it('睡眠:群消息仍然交给 core 落库,但只落库不投递', async () => {
    await reboot('sleep');
    mock.emitGroupMessage({ user_id: 111, text: '在吗' });
    await waitUntil(() => host.messageCount() === 1);
    // 「不投递」= 交给 core 时写 deliver:false;事件本身照样进库,所以她以后查得到。
    expect(host.lastMessageOpts()).toEqual({ deliver: false });
    expect(host.pushed[host.pushed.length - 1]?.event.text).toContain('在吗');
  });

  it.each([
    { name: '直接 @', target: String(SELF), options: { trigger: 'flush' } },
    { name: '@全体', target: 'all', options: { deliver: false } },
    { name: '没有 @', target: undefined, options: { deliver: false } },
  ])('睡眠时$name 的多段语音与补发转写采用同一投递规则', async ({ target, options }) => {
    await reboot('sleep');
    mock.transcribeVoice = () => '新语音的转写';
    const messageId = mock.emitGroupMessage({
      user_id: 111,
      segments: [
        ...(target ? [{ type: 'at', data: { qq: target } }] : []),
        { type: 'record', data: { file: 'first.amr' } },
        { type: 'record', data: { file: 'second.amr' } },
      ],
    });

    await waitUntil(() => host.pushed.some(({ event }) => event.type === 'qq.transcript'));
    const original = host.pushed.find(({ event }) => event.type === 'qq.message');
    const transcript = host.pushed.find(({ event }) => event.type === 'qq.transcript');
    for (const entry of [original, transcript]) {
      expect(entry?.event.meta?.message_id).toBe(messageId);
      expect(entry?.opts).toEqual(options);
    }
    expect(transcript?.event.text).toContain('新语音的转写');
  });

  it('睡眠只作用于群:私聊照旧合批', async () => {
    await reboot('sleep');
    mock.emitPrivateMessage({ user_id: PEER, text: '在忙吗' });
    await waitUntil(() => host.messageCount() === 1);
    expect(host.lastMessageOpts()).toEqual({ trigger: 'debounce' });
  });

  it.each(['sleep', 'digest', 'batch', 'count'] as const)('%s 下私聊的语音、引用和合并转发补发照常投递', async (mode) => {
    mod.setMode(mode);
    mock.transcribeVoice = () => '私聊语音正文';
    mock.setMockMsg(99, { sender: { user_id: SELF }, message: '私聊引用原文' });
    mock.setMockForward('fwd', [
      { sender: { user_id: 111 }, content: [{ type: 'text', data: { text: '转发正文' } }] },
    ]);
    mock.emitPrivateMessage({ user_id: PEER, segments: [
      { type: 'record', data: { file: 'a.amr' } },
      { type: 'record', data: { file: 'b.amr' } },
    ] });
    mock.emitPrivateMessage({ user_id: PEER, segments: [{ type: 'reply', data: { id: '99' } }] });
    mock.emitPrivateMessage({ user_id: PEER, segments: [{ type: 'forward', data: { id: 'fwd' } }] });

    for (const [type, text] of [
      ['qq.transcript', '私聊语音正文'],
      ['qq.reply.uncaptured', '私聊引用原文'],
      ['qq.forward', '转发正文'],
    ]) {
      await waitUntil(() => host.pushed.some(p => p.event.type === type));
      const entry = host.pushed.find(p => p.event.type === type)!;
      expect(entry.event.text).toContain(text);
      expect(entry.event.meta?.conv).toEqual({ kind: 'private', id: PEER });
      expect(entry.opts?.deliver).not.toBe(false);
    }
  });

  it('睡眠时收到的群语音和排队消息在切回攒批后仍仅落库，点名照常唤醒', async () => {
    mod.setMode('sleep');
    let finish!: (text: string) => void;
    mock.transcribeVoice = () => new Promise<string>(resolve => { finish = resolve; });
    mock.emitGroupMessage({ user_id: 111, segments: [{ type: 'record', data: { file: 'a.amr' } }] });
    mock.emitGroupMessage({ user_id: 111, text: '已排队' });
    mock.emitGroupMessage({ user_id: 111, segments: [{ type: 'at', data: { qq: SELF } }] });
    // 同一条 WS 上随后收到的通知不经过消息队列，确认前三条均已入队。
    mock.emitPoke({ user_id: 111, target_id: 222 });
    await waitUntil(() => !!finish && host.pushed.some(p => p.event.type === 'qq.poke'));
    mod.setMode('batch');
    finish('普通群语音');
    await waitUntil(() => host.messageCount() === 3);
    const msgs = host.pushed.filter(p => p.event.type === 'qq.message');
    expect(msgs[0]!.event.text).toContain('普通群语音');
    expect(msgs.map(p => p.opts)).toEqual([{ deliver: false }, { deliver: false }, { trigger: 'flush' }]);
  });

  it.each([1, 2])('直接 @ 后撤回，%i 段语音转写完成时不再唤醒', async (count) => {
    mod.setMode('sleep');
    let finish!: (text: string) => void;
    mock.transcribeVoice = () => new Promise<string>(resolve => { finish = resolve; });
    const id = mock.emitGroupMessage({ user_id: 111, segments: [
      { type: 'at', data: { qq: SELF } },
      ...Array.from({ length: count }, (_, i) => ({ type: 'record', data: { file: i + '.amr' } })),
    ] });
    // 单段等待内联，多段先发占位再补转写。
    await waitUntil(() => !!finish && (count === 1 || host.messageCount() === 1));
    if (count === 2) expect(host.lastMessageOpts()).toEqual({ trigger: 'flush' });
    mock.emitRecall(id, { user_id: 111 });
    await waitUntil(() => host.pushed.some(p => p.event.type === 'qq.recall'));
    finish('已撤回的内容');
    const type = count === 1 ? 'qq.message' : 'qq.transcript';
    await waitUntil(() => host.pushed.some(p => p.event.type === type));
    const entry = host.pushed.find(p => p.event.type === type)!;
    expect(entry.event.text).toContain('已撤回的内容');
    expect(entry.event.meta?.mention).toBeUndefined();
    expect(entry.opts).toEqual({ deliver: false });
  });

  it('登录号无效时已在等待的 waitReady 不会提前成功', async () => {
    await mod.stop();
    mock.opts.selfId = 0;
    const start = mod.start(host.host);
    const waiting = expect(mod.waitReady(500)).rejects.toThrow('等待WS就绪超时');
    await Promise.all([start, waiting]);
  });

  it('登录号可用于点名，但 waitReady 要等群资料完成，旧连接不能覆盖新身份', async () => {
    await mod.stop();
    mock.holdGroupInfo = true;
    const start = mod.start(host.host);
    await waitUntil(() => mock.pendingGroupInfo === 1);
    mock.emitGroupMessage({ user_id: 111, segments: [{ type: 'at', data: { qq: SELF } }] });
    await waitUntil(() => host.messageCount() === 1);
    expect(host.lastMessageOpts()).toEqual({ trigger: 'flush' });
    await expect(mod.waitReady(100)).rejects.toThrow('等待WS就绪超时');
    mock.opts.selfId = 6000;
    mock.opts.selfCard = '新名片';
    mock.dropClients();
    await start;
    await waitUntil(() => mock.pendingGroupInfo === 2);
    const ready = mod.waitReady();
    mock.releaseGroupInfo();
    await ready;
    expect(mod.getConnection()).toMatchObject({ selfId: 6000, groups: [{ id: GROUP, card: '新名片' }] });
  });

  it('换号登录回包前，文件回录与合并转发只认新连接观察到的账号', async () => {
    mock.opts.selfId = 6000;
    mock.holdLoginInfo = true;
    mock.dropClients();
    await waitUntil(() => mock.connected && mod.getConnection().connected);
    const [file] = host.internBlobs([{ bytes: Buffer.from('hello'), mime: 'text/plain' }]);
    mock.fileUploadReply = { status: 'ok', retcode: 0, data: { file_id: 'unknown-account' } };
    await callTool('qq2_draft', { to: `group:${GROUP}`, file, filename: 'unknown.txt' });
    expect(await callTool('qq2_confirm', { decision: 'send' })).toContain('桥确认');
    const unknown = host.pushed.find(p => p.event.type === 'qq.self')!.event;
    expect(unknown.senderKey).toBe('self');
    expect(unknown.meta?.user_id).toBeUndefined();
    expect(unknown.meta?.sender_name).toBeUndefined();

    mock.setMockForward('switch', [
      { sender: { user_id: SELF, nickname: '旧号' }, content: '之前' },
      { sender: { user_id: 6000, nickname: '新号' }, content: '现在' },
    ]);
    mock.emitGroupMessage({ user_id: 111, segments: [{ type: 'forward', data: { id: 'switch' } }] });
    await waitUntil(() => host.pushed.some(p => p.event.type === 'qq.forward'));
    const text = host.pushed.find(p => p.event.type === 'qq.forward')!.event.text;
    mock.fileUploadReply = { status: 'ok', retcode: 0, data: { file_id: 'new-account' } };
    await callTool('qq2_draft', { to: `group:${GROUP}`, file, filename: 'test.txt' });
    expect(await callTool('qq2_confirm', { decision: 'send' })).toContain('桥确认');
    const sent = host.pushed.find(p => p.event.meta?.file_id === 'new-account')!.event;
    expect(sent.senderKey).toBe('6000');
    expect(sent.meta?.user_id).toBe(6000);
    expect(sent.meta?.sender_name).toBeUndefined();
    expect(text).toContain('旧号(5000): 之前');
    expect(text).toContain('你(6000): 现在');
    expect(mod.getConnection()).toMatchObject({ selfId: 6000, nickname: '' });
    expect(mod.envPromptVars()['qq.identity']).toContain('6000');

    const queries: unknown[] = [];
    host.host.store.range = query => {
      queries.push(query);
      return [];
    };
    mock.setMockForward('recover', [{
      sender: { user_id: PEER }, content: '对方原文', message_type: 'private', time: 1700000000,
    }]);
    mock.emitGroupMessage({ user_id: 111, segments: [{ type: 'forward', data: { id: 'recover' } }] });
    await waitUntil(() => host.pushed.filter(p => p.event.type === 'qq.forward').length === 2);
    expect(queries).toContainEqual(expect.objectContaining({ senderKey: '6000' }));
  });

  it.each(['sleep', 'digest', 'batch', 'count'] as const)('攒批下引用 bot，转写完成时模式已变为 %s', async mode => {
    mock.holdGetMsg = true;
    mock.setMockMsg(99, { sender: { user_id: SELF }, message: '旧消息' });
    let finish!: (text: string) => void;
    mock.transcribeVoice = () => new Promise<string>(resolve => { finish = resolve; });
    mock.emitGroupMessage({ user_id: 111, segments: [
      { type: 'reply', data: { id: '99' } },
      { type: 'record', data: { file: 'a.amr' } },
      { type: 'record', data: { file: 'b.amr' } },
    ] });
    await waitUntil(() => !!finish && host.messageCount() === 1);
    mod.setMode(mode);
    finish('语音补充');
    const transcript = () => host.pushed.find(p => p.event.type === 'qq.transcript');
    if (mode === 'batch') await waitUntil(() => !!transcript());
    else {
      // 让转写回包先发出，用同一 WS 上的下一条私聊确认客户端已处理该回包。
      await new Promise<void>(resolve => setImmediate(resolve));
      mock.emitPrivateMessage({ user_id: PEER, segments: [{ type: 'text', data: { text: '同步' } }] });
      await waitUntil(() => host.messageCount() === 2);
      expect(transcript()).toBeUndefined();
    }
    mock.releaseGetMsg();
    await waitUntil(() => !!transcript() && host.pushed.some(p => p.event.type === 'qq.reply.uncaptured'));
    if (mode === 'batch') expect(transcript()!.opts?.deliver).not.toBe(false);
    else expect(transcript()!.opts).toEqual({ trigger: 'flush' });
  });

  it.each(['丢弃', '结算'] as const)('压缩窗口%s后切回攒批，转写跟随原消息', async action => {
    mod.setMode('digest');
    let finish!: (text: string) => void;
    mock.transcribeVoice = () => new Promise<string>(resolve => { finish = resolve; });
    mock.emitGroupMessage({ user_id: 111, segments: [
      { type: 'record', data: { file: 'a.amr' } },
      { type: 'record', data: { file: 'b.amr' } },
    ] });
    await waitUntil(() => !!finish && host.messageCount() === 1);
    if (action === '结算') mod.setMode('batch');
    mod.setMode('sleep');
    mod.setMode('batch');
    finish('迟到的转写');
    await waitUntil(() => host.pushed.some(p => p.event.type === 'qq.transcript'));
    const transcript = host.pushed.find(p => p.event.type === 'qq.transcript')!;
    expect(transcript.opts?.deliver === false).toBe(action === '丢弃');
    expect(digests()).toHaveLength(action === '丢弃' ? 0 : 1);
  });

  it.each([SELF, PEER])('丢弃压缩窗口后查到引用作者 %s，仅引用 bot 可唤醒', async author => {
    mod.setMode('digest');
    mock.holdGetMsg = true;
    mock.setMockMsg(99, { sender: { user_id: author }, message: '旧消息' });
    mock.emitGroupMessage({ user_id: 111, segments: [
      { type: 'reply', data: { id: '99' } },
      { type: 'text', data: { text: '稍后才能判定' } },
    ] });
    await waitUntil(() => host.messageCount() === 1);
    mod.setMode('sleep');
    mod.setMode('batch');
    mock.holdGetMsg = false;
    mock.releaseGetMsg();
    await waitUntil(() => host.pushed.some(p => p.event.type === 'qq.reply.uncaptured'));
    const reply = host.pushed.find(p => p.event.type === 'qq.reply.uncaptured')!;
    expect(reply.opts).toEqual(author === SELF ? { trigger: 'flush' } : { deliver: false });
    expect(digests()).toHaveLength(0);
  });

  it('私聊引用已知 bot 消息不对转写强制 flush', async () => {
    await callTool('qq2_draft', { to: `private:${PEER}`, text: '私聊原文' });
    await callTool('qq2_confirm', { decision: 'send' });
    mock.transcribeVoice = () => '私聊补充';
    mock.emitPrivateMessage({ user_id: PEER, segments: [
      { type: 'reply', data: { id: String(mock.outbox.at(-1)!.message_id) } },
      { type: 'record', data: { file: 'a.amr' } },
      { type: 'record', data: { file: 'b.amr' } },
    ] });
    await waitUntil(() => host.pushed.some(p => p.event.type === 'qq.transcript'));
    for (const p of host.pushed.filter(p => p.event.type !== 'qq.self')) {
      expect(p.opts?.deliver).not.toBe(false);
      expect(p.opts?.trigger).not.toBe('flush');
      expect(p.event.meta?.mention).toBeUndefined();
    }
  });

  it('睡眠也管住群里的其他普通事件(别人互戳同样是只落库)', async () => {
    await reboot('sleep');
    mock.emitPoke({ user_id: 111, target_id: 222 });
    await waitUntil(() => host.pushed.some((p) => p.event.type === 'qq.poke'));
    const poke = host.pushed.find((p) => p.event.type === 'qq.poke');
    expect(poke?.opts).toEqual({ deliver: false });
  });

  it('她在运行中切模式,下一条消息当场按新模式走', async () => {
    mock.emitGroupMessage({ user_id: 111, text: '第一条' });
    await waitUntil(() => host.messageCount() === 1);
    expect(host.lastMessageOpts()).toEqual({ trigger: 'debounce' });

    const tool = mod.tools().find((t) => t.name === 'qq2_mode')!;
    await tool.handler({ mode: 'sleep' }, {} as Parameters<typeof tool.handler>[1]);

    mock.emitGroupMessage({ user_id: 111, text: '第二条' });
    await waitUntil(() => host.messageCount() === 2);
    expect(host.lastMessageOpts()).toEqual({ deliver: false });
  });

  it('压缩:群消息只落库,窗口到点才折成一份摘要给她', async () => {
    await reboot('digest', undefined, 4000, 0.02); // 1.2 秒一窗(第一条消息本身要几百毫秒,别用更短的)
    mock.emitGroupMessage({ user_id: 111, text: '在吗' });
    await waitUntil(() => host.messageCount() === 1);
    expect(host.lastMessageOpts()).toEqual({ deliver: false });
    expect(digests()).toHaveLength(0);

    await waitUntil(() => digests().length === 1);
    const digest = digests()[0]!;
    expect(digest.opts).toEqual({ trigger: 'flush' });
    expect(digest.event.text).toContain('在吗');
    expect(digest.event.text).toContain('深夜食堂');
  });

  it('压缩:被@ 仍然立刻叫醒,而且不进摘要(不重复说两遍)', async () => {
    await reboot('digest', undefined, 4000, 0.004);
    mock.emitGroupMessage({
      user_id: 111,
      segments: [
        { type: 'at', data: { qq: String(SELF) } },
        { type: 'text', data: { text: '看看这个' } },
      ],
    });
    await waitUntil(() => host.messageCount() === 1);
    expect(host.lastMessageOpts()).toEqual({ trigger: 'flush' });

    // 那条没有被攒下,所以这一窗没有摘要可结。
    await new Promise((r) => setTimeout(r, 500));
    expect(digests()).toHaveLength(0);
  });

  it('压缩只管群:私聊照旧合批', async () => {
    await reboot('digest', undefined, 4000, 0.004);
    mock.emitPrivateMessage({ user_id: PEER, text: '在忙吗' });
    await waitUntil(() => host.messageCount() === 1);
    expect(host.lastMessageOpts()).toEqual({ trigger: 'debounce' });
    await new Promise((r) => setTimeout(r, 500));
    expect(digests()).toHaveLength(0);
  });

  it('压缩:结过一次账以后,下一条消息开新窗,摘要不重复上一窗', async () => {
    await reboot('digest', undefined, 4000, 0.02);
    mock.emitGroupMessage({ user_id: 111, text: '第一条' });
    await waitUntil(() => digests().length === 1);
    expect(digests()[0]!.event.text).toContain('第一条');

    mock.emitGroupMessage({ user_id: 111, text: '第二条' });
    await waitUntil(() => digests().length === 2);
    expect(digests()[1]!.event.text).toContain('第二条');
    expect(digests()[1]!.event.text).not.toContain('第一条');
  });

  it('压缩里切到攒批:已经攒下的那一窗当场结账', async () => {
    await reboot('digest', undefined, 4000, 0.1); // 6 秒,测试里不会自己到点
    mock.emitGroupMessage({ user_id: 111, text: '攒着的一句' });
    await waitUntil(() => host.messageCount() === 1);
    expect(digests()).toHaveLength(0);

    const tool = mod.tools().find((t) => t.name === 'qq2_mode')!;
    await tool.handler({ mode: 'batch' }, {} as Parameters<typeof tool.handler>[1]);
    await waitUntil(() => digests().length === 1);
    expect(digests()[0]!.event.text).toContain('攒着的一句');
    expect(digests()[0]!.opts).toEqual({ trigger: 'debounce' });
  });

  it('压缩里切到睡眠:攒下的那一窗直接丢掉,不叫醒她', async () => {
    await reboot('digest', undefined, 4000, 0.1);
    mock.emitGroupMessage({ user_id: 111, text: '睡着以前的一句' });
    await waitUntil(() => host.messageCount() === 1);

    const tool = mod.tools().find((t) => t.name === 'qq2_mode')!;
    await tool.handler({ mode: 'sleep' }, {} as Parameters<typeof tool.handler>[1]);
    await new Promise((r) => setTimeout(r, 300));
    expect(digests()).toHaveLength(0);
  });
});

/** 所有 qq.digest 推送(压缩挡的结账)。 */
function digests(): Recorded[] {
  return host.pushed.filter((p) => p.event.type === 'qq.digest');
}

describe('连接与提示词(真回路)', () => {
  it('连上以后环境提示词里有群名、QQ 号与当前模式', async () => {
    const vars = mod.envPromptVars();
    expect(vars['qq.conversations']).toContain('深夜食堂');
    expect(vars['qq.conversations']).toContain(String(GROUP));
    expect(vars['qq.identity']).toContain(String(SELF));
    expect(vars['qq.mode']).toBe('攒批(batch)');
  });

  it('切模式后提示词里的模式跟着变', () => {
    mod.setMode('sleep');
    expect(mod.envPromptVars()['qq.mode']).toBe('睡眠(sleep)');
  });
});

/** 最近一条 qq.message 事件(取图那两条 describe 共用)。 */
const lastMessage = (): Record<string, unknown> => {
  const hit = [...host.pushed].reverse().find((p) => p.event.type === 'qq.message');
  if (!hit) throw new Error('还没有 qq.message');
  return hit.event as unknown as Record<string, unknown>;
};

const blobsOf = (event: Record<string, unknown>): Array<{ bytes?: Uint8Array; name?: string; mime?: string }> =>
  (event.blobs as Array<{ bytes?: Uint8Array; name?: string; mime?: string }> | undefined) ?? [];

/** 直接调本实例上的一个工具(测试不走模型)。 */
async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const tool = mod.tools().find((t) => t.name === name);
  if (!tool) throw new Error(`没有工具 ${name}`);
  return tool.handler(args, {} as Parameters<typeof tool.handler>[1]);
}

async function expectBinaryHandoff(world: QQ2World, id: string, filename: string, bytes: Uint8Array): Promise<void> {
  const tool = world.tools().find((t) => t.name === 'qq2_get_attachment')!;
  const args = { attachment_id: id };
  const attachment = await tool.handler(args, {} as never);
  if (typeof attachment === 'string') throw new Error(attachment);
  if (!attachment.blobs?.length) throw new Error(attachment.text);
  const logBlobs = new LogBlobStore(dataDir);
  const refs = Core.prototype.internBlobs.call({ logBlobs }, attachment.blobs)!;
  expect(refs).toEqual([expect.objectContaining({ handle: expect.stringMatching(/^log:.*\.bin$/), name: filename })]);
  const handle = refs[0]!.handle;
  const text = withBlobLines(attachment.text, refs);
  const context = [
    functionCall('get_attachment', tool.name, JSON.stringify(args)),
    functionResult('get_attachment', text, { blobs: refs }),
  ];
  const { input } = responsesInput({ model: 'test', input: [] }, { context }, {
    media: { enabled: () => true, read: (ref) => logBlobs.read(ref)?.bytes ?? null },
  });
  expect(input.find((item) => item.type === 'function_call_output')?.output).toBe(text);
  expect(text).toContain(`[blob ${handle} application/octet-stream ${filename}]`);
  expect(logBlobs.read(handle)?.bytes).toEqual(Buffer.from(bytes));
}

describe('取图(真回路:真 HTTP 图床)', () => {
  it.each([4000, 0])('三张 GIF 拼图顺序投递，原件仅一份（等待 %d ms）', async waitMs => {
    if (!waitMs) await reboot(undefined, undefined, waitMs);
    const events = () => host.pushed.filter(p => p.event.type === (waitMs ? 'qq.message' : 'qq.image'));
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'image', data: { url: imageServer.url('gif-motion') } }],
    });
    await waitUntil(() => events().length === 1);
    const ev = events()[0]!.event as unknown as Record<string, unknown>;
    expect(String(ev.text)).toContain('按图片顺序连续阅读');
    expect(blobsOf(ev).map(b => b.mime)).toEqual(['image/png', 'image/png', 'image/png', 'application/octet-stream']);
    expect(Buffer.from(blobsOf(ev)[3]!.bytes!)).toEqual(movingGif());
    const retrieved = await callTool('qq2_get_image', { image_id: 'IMG-1' }) as Record<string, unknown>;
    expect(blobsOf(retrieved)).toEqual(blobsOf(ev));
  });

  it.each([4000, 0])('GIF 预览投递、保存原件与重复跳过（等待 %d ms）', async (waitMs) => {
    if (!waitMs) await reboot(undefined, undefined, waitMs);
    const events = () => host.pushed.filter((p) => p.event.type === (waitMs ? 'qq.message' : 'qq.image'));
    const emit = (token: number) => mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'image', data: { url: imageServer.url(`gif?token=${token}`) } }],
    });
    emit(1);
    await waitUntil(() => events().length === 1);
    const ev = events()[0]!.event as unknown as Record<string, unknown>;
    const [blob, origBlob] = blobsOf(ev);
    expect(blob?.mime).toBe('image/png');
    expect(origBlob?.mime).toBe('application/octet-stream');
    expect(origBlob?.name).toBe('IMG-1.gif');
    expect(Buffer.from(origBlob!.bytes!)).toEqual(animatedGif());
    expect(String(ev.text)).toContain('GIF 分帧图');
    const png = PNG.sync.read(Buffer.from(blob!.bytes!));
    const gap = 3;
    expect([png.width, png.height]).toEqual([GIF_WIDTH * 3 + gap * 2, GIF_HEIGHT * 3 + gap * 2]);
    for (let slot = 0; slot < 9; slot++) {
      const offset = 4 * (Math.floor(slot / 3) * (GIF_HEIGHT + gap) * png.width + (slot % 3) * (GIF_WIDTH + gap));
      expect(png.data.readUIntBE(offset, 3)).toBe(GIF_COLORS[Math.round(slot * 10 / 8)]);
    }

    // 原 GIF 的二进制 log: 句柄可以直接交给 qq2_draft 发真动图（不再因 octet-stream 被拒）
    const handles = host.internBlobs(blobsOf(ev));
    const origHandle = handles[1]!;
    expect(origHandle).toMatch(/^log:.*\.bin$/);
    const stagedGif = String(await callTool('qq2_draft', { to: `group:${GROUP}`, image: origHandle }));
    expect(stagedGif).toContain(`will send image: ${origHandle}`);
    const sentGif = String(await callTool('qq2_confirm', { decision: 'send' }));
    expect(sentGif).toContain('[桥确认');
    const sentImgSeg = (mock.outbox.at(-1)?.params.message as Array<{ type: string; data?: { file?: string } }>)
      .find((s) => s.type === 'image');
    expect(sentImgSeg?.data?.file).toBe(`base64://${animatedGif().toString('base64')}`);

    emit(2);
    await waitUntil(() => events().length === 2);
    const dup = events()[1]!.event as unknown as Record<string, unknown>;
    expect(String(dup.text)).toContain('与 IMG-1 是同一份文件');
    expect(blobsOf(dup)).toHaveLength(0);
    const store = join(dataDir, 'qq-images');
    const files = readdirSync(store);
    const originals = files.filter(file => file.endsWith('.gif'));
    expect(originals).toHaveLength(1);
    expect(readFileSync(join(store, originals[0]!))).toEqual(animatedGif());
    const previews = files.filter(file => file.endsWith('.gif-preview.png'));
    expect(previews).toHaveLength(1);
    expect(readFileSync(join(store, previews[0]!))).toEqual(Buffer.from(blob!.bytes!));
    const retrieved = await callTool('qq2_get_image', { image_id: 'IMG-2' }) as Record<string, unknown>;
    expect(blobsOf(retrieved)).toHaveLength(2);
    expect(blobsOf(retrieved)[0]?.mime).toBe('image/png');
    expect(Buffer.from(blobsOf(retrieved)[0]!.bytes!)).toEqual(Buffer.from(blob!.bytes!));
    expect(blobsOf(retrieved)[1]?.mime).toBe('application/octet-stream');
    expect(Buffer.from(blobsOf(retrieved)[1]!.bytes!)).toEqual(animatedGif());
    const original = await callTool('qq2_get_image', { image_id: 'IMG-2', original: true }) as Record<string, unknown>;
    expect(blobsOf(original)).toHaveLength(1);
    expect(blobsOf(original)[0]?.mime).toBe('image/gif');
    expect(Buffer.from(blobsOf(original)[0]!.bytes!)).toEqual(animatedGif());

    await expectBinaryHandoff(revivedWorld(), 'IMG-2', 'IMG-2.gif', animatedGif());
  });

  it('群里的一张图:取回、落盘、挂成附件,正文里有 IMG-N 与大小', async () => {
    mock.emitGroupMessage({
      user_id: 111,
      segments: [
        { type: 'text', data: { text: '看这个' } },
        { type: 'image', data: { url: imageServer.url('a.png') } },
      ],
    });
    await waitUntil(() => host.messageCount() === 1);
    const ev = lastMessage();
    const blobs = blobsOf(ev);
    expect(blobs).toHaveLength(1);
    expect(blobs[0]?.name).toBe('IMG-1');
    expect(blobs[0]?.bytes?.byteLength).toBeGreaterThan(0);
    expect(String(ev.text)).toContain('[图片 IMG-1');
    expect(String(ev.text)).toContain('看这个');
  });

  it.each(['photo.png', 'photo.jpg'])('通用下载 MIME 的 PNG 按实际格式交接，QQ 文件名为 %s', async (name) => {
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'image', data: { url: imageServer.url('generic-image'), file: name } }],
    });
    await waitUntil(() => host.messageCount() === 1);
    expect(blobsOf(lastMessage())[0]?.mime).toBe('image/png');
    await expectBinaryHandoff(mod, 'IMG-1', 'photo.png', pngBytes());
  });

  it.each([
    { route: 'scan.tiff', originalName: 'scan.tiff', exportedName: 'scan.tiff' },
    { route: 'generic-tiff', originalName: 'scan.tiff', exportedName: 'scan.tiff' },
    { route: 'generic-tiff', originalName: undefined, exportedName: 'IMG-1.img' },
  ])('签名未识别时交接文件名为 $exportedName（$route）', async ({ route, originalName, exportedName }) => {
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'image', data: { url: imageServer.url(route), file: originalName } }],
    });
    await waitUntil(() => host.messageCount() === 1);
    await expectBinaryHandoff(mod, 'IMG-1', exportedName, tiff);
  });

  it.each([
    { segment: 'image', id: 'IMG-1', name: 'scan.bmp', bytes: bmp },
    { segment: 'file', id: 'FILE-1', name: 'wrong.png', bytes: mislabeledText },
  ])('交接 $name 时模型只收到句柄文字', async ({ segment, id, name, bytes }) => {
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: segment, data: { url: imageServer.url(name), file: name } }],
    });
    await waitUntil(() => host.messageCount() === 1);
    await expectBinaryHandoff(mod, id, name, bytes);
  });

  it('同一张图再发一次:只给文字,不带字节;要看用 qq2_get_image', async () => {
    const segments = [
      { type: 'image', data: { url: imageServer.url('a.png') } },
    ];
    mock.emitGroupMessage({ user_id: 111, segments });
    await waitUntil(() => host.messageCount() === 1);
    mock.emitGroupMessage({ user_id: 111, segments });
    await waitUntil(() => host.messageCount() === 2);
    const ev = lastMessage();
    expect(String(ev.text)).toContain('IMG-2');
    expect(String(ev.text)).toContain('与 IMG-1 是同一份文件');
    expect(String(ev.text)).toContain('还没贴标签');
    expect(String(ev.text)).toContain('qq2_get_image');
    expect(blobsOf(ev)).toHaveLength(0);
  });

  it('没贴标签的重复图复用 QQ 文件名，按需取回时保留文件名', async () => {
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'image', data: { url: imageServer.url('a.png'), file: '海边合照.png' } }],
    });
    await waitUntil(() => host.messageCount() === 1);
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'image', data: { url: imageServer.url('a.png'), file: '77e8cb28ac1cb62a80d1834fdf895672.png' } }],
    });
    await waitUntil(() => host.messageCount() === 2);
    const duplicate = lastMessage();
    expect(String(duplicate.text)).toContain('与 IMG-1 是同一份文件');
    expect(String(duplicate.text)).toContain('文件名:海边合照.png');
    expect(blobsOf(duplicate)).toHaveLength(0);

    const original = await callTool('qq2_get_attachment', { attachment_id: 'IMG-2' }) as Record<string, unknown>;
    expect(blobsOf(original)[0]).toMatchObject({ name: '海边合照.png', mime: 'application/octet-stream' });
    expect(blobsOf(original)[0]?.bytes).toEqual(blobsOf(host.pushed[0]!.event as unknown as Record<string, unknown>)[0]?.bytes);
  });

  it('贴过标签的重复图:正文带标签与类别,仍不带字节', async () => {
    const segments = [{ type: 'image', data: { url: imageServer.url('a.png') } }];
    mock.emitGroupMessage({ user_id: 111, segments });
    await waitUntil(() => host.messageCount() === 1);

    const tagged = String(await callTool('qq2_image_tag', {
      image_id: 'IMG-1',
      label: '无语猫',
      kind: 'sticker',
      saved: 'mem:external/qq/images/表情-无语猫.png',
    }));
    expect(tagged).toContain('[tagged]');
    expect(tagged).toContain('无语猫');

    mock.emitGroupMessage({ user_id: 111, segments });
    await waitUntil(() => host.messageCount() === 2);
    const ev = lastMessage();
    expect(String(ev.text)).toContain('标签:无语猫');
    expect(String(ev.text)).toContain('类别:表情包');
    expect(blobsOf(ev)).toHaveLength(0);

    const listed = String(await callTool('qq2_images', { query: '无语' }));
    expect(listed).toContain('无语猫');
    const md = String(await callTool('qq2_images', { format: 'md' }));
    expect(md).toContain('# 表情包');
    expect(md).toContain('| 表情包 | IMG-1 | mem:external/qq/images/表情-无语猫.png');
  });

  it('没赶上时限的重复图:补投的 qq.image 也不带字节', async () => {
    await reboot(undefined, undefined, 0);
    const segments = [{ type: 'image', data: { url: imageServer.url('a.png') } }];
    const imageEvents = () => host.pushed.filter((p) => p.event.type === 'qq.image');
    mock.emitGroupMessage({ user_id: 111, segments });
    await waitUntil(() => imageEvents().length >= 1);
    mock.emitGroupMessage({ user_id: 111, segments });
    await waitUntil(() => imageEvents().length >= 2);

    const duplicate = imageEvents()[1]!.event as unknown as Record<string, unknown>;
    expect(String(duplicate.text)).toContain('与 IMG-1 是同一份文件');
    expect(blobsOf(duplicate)).toHaveLength(0);
  });

  it('群图开关关掉:新图不挂字节、正文告诉她去取;图仍然取得回来', async () => {
    await reboot(undefined, () => false);
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'image', data: { url: imageServer.url('a.png') } }],
    });
    await waitUntil(() => host.messageCount() === 1);
    const ev = lastMessage();
    expect(blobsOf(ev)).toHaveLength(0);
    expect(String(ev.text)).toContain('本群自动看图已关');
    expect(String(ev.text)).toContain('qq2_get_image');

    const got = (await callTool('qq2_get_image', { image_id: 'IMG-1' })) as { blobs?: unknown[] };
    expect(got.blobs).toHaveLength(1);
  });

  it('草稿的 image 可以直接填 IMG-N,确认后按那份字节发出去', async () => {
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'image', data: { url: imageServer.url('a.png') } }],
    });
    await waitUntil(() => host.messageCount() === 1);

    const staged = String(await callTool('qq2_draft', {
      to: `group:${GROUP}`,
      text: '看这个',
      image: 'IMG-1',
    }));
    expect(staged).toContain('will send image: IMG-1');

    const receipt = String(await callTool('qq2_confirm', { decision: 'send' }));
    expect(receipt).toContain('[桥确认');
    const sent = mock.outbox.at(-1);
    expect(sent?.action).toBe('send_group_msg');
    const segs = sent?.params.message as Array<{ type: string; data?: { file?: string } }> | undefined;
    expect(segs?.some((s) => s.type === 'image' && String(s.data?.file).startsWith('base64://'))).toBe(true);

    // 回录里按字节挂上自己发的那张图,正文标的是 IMG-N
    const self = [...host.pushed].reverse().find((p) => p.event.type === 'qq.self');
    expect(String(self?.event.text)).toContain('[图片: IMG-1]');
    expect(blobsOf(self!.event as unknown as Record<string, unknown>)).toHaveLength(1);
  });

  it('图取不到:正文写明原因,而且不带附件(不是崩掉,也不是无声无息)', async () => {
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'image', data: { url: imageServer.url('missing.png') } }],
    });
    await waitUntil(() => host.messageCount() === 1);
    const ev = lastMessage();
    expect(String(ev.text)).toContain('取回失败');
    expect(blobsOf(ev)).toHaveLength(0);
  });
});

/** 同一个 dataDir 上的第二个实例:等于重启——登记表从盘上重读,内存缓存是空的。 */
function revivedWorld(): QQ2World {
  return new QQ2World({
    wsUrl: 'ws://127.0.0.1:1',
    groups: [GROUP],
    privates: [PEER],
    token: '',
    dataDir,
    images: { enabled: true, maxImageBytes: 8 * 1024 * 1024, waitMs: 4000 },
  });
}

describe('按编号取回旧图(真回路:真的从盘上读那份字节)', () => {
  const getImage = (world: QQ2World) => {
    const tool = world.tools().find((t) => t.name === 'qq2_get_image');
    expect(tool, '开了取图库就该有这个工具').toBeTruthy();
    return tool!;
  };
  const call = (world: QQ2World, imageId: unknown) =>
    getImage(world).handler({ image_id: imageId }, {} as Parameters<ReturnType<typeof getImage>['handler']>[1]);

  it('旧 GIF 只有原件，重启后离线补建分帧图', async () => {
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'image', data: { url: imageServer.url('gif') } }],
    });
    await waitUntil(() => host.messageCount() === 1);
    const store = join(dataDir, 'qq-images');
    const preview = readdirSync(store).find(file => file.endsWith('.gif-preview.png'));
    expect(preview).toBeTruthy();
    rmSync(join(store, preview!));
    await imageServer.close();

    const outcome = await call(revivedWorld(), 'IMG-1');
    const rebuilt = readFileSync(join(store, preview!));
    expect(outcome).toMatchObject({
      text: expect.stringContaining('original=true'),
      blobs: [
        { mime: 'image/png', bytes: rebuilt },
        { mime: 'application/octet-stream', name: 'IMG-1.gif', bytes: new Uint8Array(animatedGif()) },
      ],
    });
    expect(rebuilt).toEqual(Buffer.from(blobsOf(lastMessage())[0]!.bytes!));
  });

  it('换一个实例(重启)之后,仍能按编号把前几天那些图取回来', async () => {
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'image', data: { url: imageServer.url('a.png') } }],
    });
    await waitUntil(() => host.messageCount() === 1);
    const firstBytes = blobsOf(lastMessage())[0]?.bytes?.byteLength ?? 0;
    expect(firstBytes).toBeGreaterThan(0);

    // 新实例没 start,所以它手上既没有 WS 也没有内存里的字节——只能靠登记表 + 盘上那份文件。
    const out = await call(revivedWorld(), 'IMG-1');
    expect(typeof out).toBe('object');
    const outcome = out as { text: string; blobs?: Array<{ bytes?: Uint8Array; name?: string }> };
    expect(outcome.blobs).toHaveLength(1);
    expect(outcome.blobs?.[0]?.name).toBe('IMG-1');
    // 同一份字节,不是又下一遍、也不是空壳子
    expect(outcome.blobs?.[0]?.bytes?.byteLength).toBe(firstBytes);
    expect(outcome.text).toContain('IMG-1');
    expect(outcome.text).toContain('save_blob');
  });

  it('「img1」「1」这种写法也认得(归一化成 IMG-1)', async () => {
    mock.emitGroupMessage({
      user_id: 111,
      segments: [{ type: 'image', data: { url: imageServer.url('a.png') } }],
    });
    await waitUntil(() => host.messageCount() === 1);
    for (const spelling of ['img1', '1']) {
      const out = (await call(mod, spelling)) as { blobs?: unknown[] };
      expect(out.blobs, spelling).toHaveLength(1);
    }
  });

  it('编号不认识、写坏:各回一句能读懂的话,不是静默也不是崩', async () => {
    const missing = String(await call(mod, 'IMG-404'));
    expect(missing).toContain('[not found]');
    // 认不出的编号给她一条找编号的路,而不是干瞪眼
    expect(missing).toContain('qq2_grep_history');
    expect(String(await call(mod, '那张农夫猫'))).toContain('[bad input]');
    expect(String(await call(mod, ''))).toContain('[bad input]');
  });
});
