/**
 * 发送拆句的真回路:一条草稿 → 几条 QQ 消息。
 *
 * 用 MockNapCat(真 WS 服务端)把 `qq2_draft` → `qq2_confirm` 整条路走一遍,
 * 断言的是**协议端真的收到了几条、正文分别是什么**,以及「发到一半失败」不会
 * 变成「整条重发」(那会把已经说出口的再说一遍)。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventEnvelope, PushOptions, WorldHost } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { MockNapCat } from './helpers/mock-napcat.ts';
import { QQ2World } from '../src/world.ts';
import { SPLIT_DEFAULTS } from '../src/config.ts';
import type { FileLibrary } from '../src/files.ts';
import { OneBotNotConnectedError, type OneBotDriver } from '../src/onebot/driver.ts';

const GROUP = 10001;
const FRIEND = 6001;
const SELF = 5000;

/** 他给的那段真实草稿:空行分段,段落里还有第二个句子 —— 应拆成 4 条。 */
const HIS_EXAMPLE = [
  '落了。',
  '',
  '09:00 那条节律改成了：切专注 + 当场挂一条 40 分钟后的提醒。到点我看一眼，热就续、静就切回攒批。',
  '',
  '今天这条已经补上了，10:12 响。',
].join('\n');

const EXPECTED = [
  '落了。',
  '09:00 那条节律改成了：切专注 + 当场挂一条 40 分钟后的提醒。',
  '到点我看一眼，热就续、静就切回攒批。',
  '今天这条已经补上了，10:12 响。',
];

interface Recorded {
  event: EventEnvelope;
  opts: PushOptions | undefined;
}

/** 只记 pushEvent、并给得出 blob 的假 host(发图那条路要用)。 */
class SendHost {
  readonly pushed: Recorded[] = [];
  readonly blobs = new Map<string, { bytes: Uint8Array; mime: string }>();

  readonly host: WorldHost;

  constructor() {
    const self = this;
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
      store: { range: () => [], grep: () => [] },
      drainPendingEvents: async () => [],
      modelFacts: { model: () => 'test', accepts: () => false, contextWindow: () => undefined },
      blob: (handle: string) => self.blobs.get(handle) ?? null,
      reportUsage: () => {},
      log: nullLogger(),
    } as unknown as WorldHost;
  }

  selfEvents(): Recorded[] {
    return this.pushed.filter((p) => p.event.type === 'qq.self');
  }
}

let mock: MockNapCat;
let mod: QQ2World;
let host: SendHost;
let dataDir: string;
let splitConfig: typeof SPLIT_DEFAULTS;

async function boot(split: Partial<typeof SPLIT_DEFAULTS> = {}): Promise<void> {
  mock = new MockNapCat({ port: 0, groupId: GROUP, selfId: SELF, selfNickname: 'bot', groupName: '深夜食堂' });
  const port = await mock.start();
  host = new SendHost();
  dataDir = mkdtempSync(join(tmpdir(), 'qq2-send-'));
  // 间隔设 0，让测试只覆盖拆句与发送。
  splitConfig = { ...SPLIT_DEFAULTS, intervalMs: 0, ...split };
  mod = new QQ2World({
    wsUrl: `ws://127.0.0.1:${port}`,
    groups: [GROUP],
    privates: [FRIEND],
    token: '',
    dataDir,
    split: splitConfig,
  });
  await mod.start(host.host);
  await mod.waitReady();
}

function tool(name: string) {
  const found = mod.tools().find((t) => t.name === name);
  if (!found) throw new Error(`没有工具 ${name}`);
  return found;
}

/** 工具 handler 的第二个参数(本轮不经主循环,给个空壳)。 */
const bareCtx = {} as Parameters<ReturnType<typeof tool>['handler']>[1];

/** 一条 send_*_msg 的正文(把 text 段接起来)。 */
function textOf(entry: { params: Record<string, unknown> }): string {
  const segs = entry.params.message as Array<{ type: string; data?: { text?: string; file?: string } }>;
  return segs
    .filter((s) => s.type === 'text')
    .map((s) => s.data?.text ?? '')
    .join('');
}

type CallApi = (action: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;

/**
 * 只换掉真 driver 的 callApi,用来造「发到一半失败」这种协议端不好演的情形。
 * 换掉整个 driver 对象不行 —— 它身上还有 identity(群名)与 stop(),stop 那半截会被 afterEach 用到。
 */
function stubDriver(impl: CallApi): void {
  (mod as unknown as { driver: { callApi: CallApi } }).driver.callApi = impl;
}

/** 真的 callApi(绑好 this),假货要放行时用它转发。 */
let realCallApi: CallApi;

beforeEach(async () => {
  await boot();
  const driver = (mod as unknown as { driver: { callApi: CallApi } }).driver;
  realCallApi = driver.callApi.bind(driver) as CallApi;
});

afterEach(async () => {
  (mod as unknown as { driver: { callApi: CallApi } }).driver.callApi = realCallApi;
  await mod.stop();
  await mock.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('普通文件草稿', () => {
  const filename = '报告.zip';
  const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 255]);

  it.each([
    ['NapCat', `group:${GROUP}`, 'upload_group_file', { group_id: GROUP }, 'log:archive'],
    ['NapCat', `private:${FRIEND}`, 'upload_private_file', { user_id: FRIEND }, 'log:archive'],
    ['SnowLuma', `group:${GROUP}`, 'upload_group_file', { group_id: GROUP }, 'mem:output/report.zip'],
    ['SnowLuma', `private:${FRIEND}`, 'upload_private_file', { user_id: FRIEND }, 'mem:output/report.zip'],
  ] as const)('%s %s 的上传参数、确认与本地回录', async (_, to, action, target, handle) => {
    mock.fileUploadReply = { status: 'ok', retcode: 0, data: { file_id: 'qq-file-id' } };
    host.blobs.set(handle, { bytes: Buffer.from(bytes), mime: 'application/zip' });
    const draft = await tool('qq2_draft').handler({ to, file: handle, filename }, bareCtx);
    expect(draft).toContain(filename);
    expect(draft).toContain('6 B');
    expect(mock.outbox).toHaveLength(0);
    host.blobs.get(handle)!.bytes.fill(0); // 确认发送的是起草时核对过的内容。

    const receipt = await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);
    expect(receipt).toContain('[桥确认');
    expect(receipt).toContain('桥已返回文件 ID');
    expect(receipt).toContain('文件是否可见，以 QQ 聊天记录或群文件为准');
    expect(mock.outbox).toEqual([{
      action,
      params: { ...target, file: `base64://${bytes.toString('base64')}`, name: filename },
    }]);
    expect(host.selfEvents()).toHaveLength(1);
    expect(host.selfEvents()[0].event.text).toContain(`[桥已返回文件 ID] 「${filename}」`);
    expect(host.selfEvents()[0].event.meta).toMatchObject({ file_id: 'qq-file-id' });
    expect(host.selfEvents()[0].event.meta).not.toHaveProperty('message_id');
    expect(host.selfEvents()[0].opts?.deliver).toBe(false);
    expect(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx)).toContain('no draft');
    expect(mock.outbox).toHaveLength(1);
  });

  it.each(['cancel', 'turn end'])('%s 丢弃草稿', async (discard) => {
    host.blobs.set('log:archive', { bytes, mime: 'application/zip' });
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, file: 'log:archive', filename }, bareCtx);
    if (discard === 'cancel') await tool('qq2_confirm').handler({ decision: 'cancel' }, bareCtx);
    else mod.onTurnEnded();
    expect(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx)).toContain('no draft');
    expect(mock.outbox).toHaveLength(0);
  });

  it('拒绝路径、空文件、超限文件、混合发送及监听名单外的目标', async () => {
    const args = { to: `group:${GROUP}`, file: 'log:archive', filename };
    host.blobs.set(args.file, { bytes, mime: 'application/zip' });
    for (const invalid of [
      { to: 'private:1234' }, { to: undefined }, { text: '附言' }, { image: 'IMG-1' },
      { reply_to: '123' }, { filename: '../other.zip' }, { filename: undefined }, { filename: null },
      { file: 'C:\\local.zip' }, { file: 'https://example.com/file.zip' },
    ]) {
      expect(await tool('qq2_draft').handler({ ...args, ...invalid }, bareCtx)).toMatch(/\[(bad input|send failed)\]/);
    }
    for (const size of [0, 10 * 1024 * 1024 + 1]) {
      host.blobs.set(args.file, { bytes: Buffer.alloc(size), mime: 'application/zip' });
      expect(await tool('qq2_draft').handler(args, bareCtx)).toContain('不能超过 10 MiB');
    }
    expect(mock.outbox).toHaveLength(0);
  });

  it('10 MiB 的文件通过模拟 WebSocket 后保持全部字节', async () => {
    mock.fileUploadReply = { status: 'ok', retcode: 0, data: { file_id: 'large-file' } };
    const large = Buffer.alloc(10 * 1024 * 1024, 0xa5);
    host.blobs.set('log:large', { bytes: large, mime: 'application/zip' });
    const draft = await tool('qq2_draft').handler({ to: `group:${GROUP}`, file: 'log:large', filename }, bareCtx);
    expect(draft).toContain(filename);
    expect(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx)).toContain('[桥确认');
    expect(mock.outbox).toHaveLength(1);
    const file = String(mock.outbox[0].params.file);
    expect(file.startsWith('base64://')).toBe(true);
    expect(Buffer.from(file.slice('base64://'.length), 'base64').equals(large)).toBe(true);
  });

  it('读取来件期间上一份草稿开始发送时，文件草稿给出同一条在途提示', async () => {
    type Original = Awaited<ReturnType<FileLibrary['readOriginal']>>;
    let finishRead!: (value: Original) => void;
    const original = new Promise<Original>((resolve) => { finishRead = resolve; });
    const { files } = mod as unknown as { files: FileLibrary };
    const read = vi.spyOn(files, 'readOriginal').mockReturnValueOnce(original);
    mock.holdSendReplies = true;
    const to = `group:${GROUP}`;
    const draft = tool('qq2_draft').handler;
    const confirm = tool('qq2_confirm').handler;
    const previous = await draft({ to, text: '上一份草稿。', file: null, filename: null }, bareCtx);
    expect(previous).toContain('上一份草稿。');
    const reading = draft({ to, file: 'FILE-1' }, bareCtx);
    const sending = confirm({ decision: 'send' }, bareCtx);
    try {
      expect(read).toHaveBeenCalledWith('FILE-1');
      await vi.waitFor(() => expect(mock.outbox).toHaveLength(1));
      const busy = await draft({ to, file: 'FILE-2' }, bareCtx);
      expect(busy).toContain('[已入队]');
      expect(read).toHaveBeenCalledOnce();
      finishRead({ name: filename, bytes, mime: 'application/zip' });
      expect(await reading).toBe(busy);
    } finally {
      finishRead({ name: filename, bytes, mime: 'application/zip' });
      mock.releaseSendReplies();
    }
    expect(await sending).toContain('[桥确认');
    expect(await confirm({ decision: 'send' }, bareCtx)).toContain('no draft');
    expect(mock.outbox).toHaveLength(1);
  });

  it.each([
    [`group:${GROUP}`, { status: 'ok', retcode: 0, data: { file_id: null } }, '[已入队 →'],
    [`group:${GROUP}`, { status: 'async', retcode: 1, data: null }, '[已入队 →'],
    [`group:${GROUP}`, { status: 'failed', retcode: 1404, message: '不支持的api' }, '当前 OneBot 桥不支持'],
    [`group:${GROUP}`, { status: 'failed', retcode: 1200, wording: '群文件已上传，发布失败' }, '群文件已上传，发布失败'],
    [`private:${FRIEND}`, { status: 'failed', retcode: 100, wording: '私聊文件已上传，发布失败' }, '私聊文件已上传，发布失败'],
  ] as const)('%s 的桥回执 %j 只提交一次', async (to, reply, expected) => {
    mock.fileUploadReply = reply;
    host.blobs.set('log:archive', { bytes, mime: 'application/zip' });
    await tool('qq2_draft').handler({ to, file: 'log:archive', filename }, bareCtx);
    expect(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx)).toContain(expected);
    expect(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx)).toContain('no draft');
    expect(mock.outbox).toHaveLength(1);
    expect(host.selfEvents()).toHaveLength(0);
  });

  it.each([`group:${GROUP}`, `private:${FRIEND}`])('%s 提交前未连接，重连后可确认同一份草稿', async (to) => {
    mock.fileUploadReply = { status: 'ok', retcode: 0, data: { file_id: 'reconnected' } };
    host.blobs.set('log:archive', { bytes, mime: 'application/zip' });
    await tool('qq2_draft').handler({ to, file: 'log:archive', filename }, bareCtx);
    const { driver } = mod as unknown as { driver: OneBotDriver };
    await driver.stop();
    const confirm = tool('qq2_confirm').handler;
    const failed = await confirm({ decision: 'send' }, bareCtx);
    expect(failed).toContain('WS未连接');
    expect(failed).toContain('draft kept');
    expect(mock.outbox).toHaveLength(0);
    await driver.start();
    await driver.waitReady();
    expect(await confirm({ decision: 'send' }, bareCtx)).toContain('[桥确认');
    expect(mock.outbox).toHaveLength(1);
  });

  it.each([
    [`group:${GROUP}`, [], [FRIEND]],
    [`private:${FRIEND}`, [GROUP], []],
  ] as const)('%s 移出监听名单后作废旧文件草稿', async (to, groups, privates) => {
    host.blobs.set('log:archive', { bytes, mime: 'application/zip' });
    const draft = await tool('qq2_draft').handler({ to, file: 'log:archive', filename }, bareCtx);
    expect(draft).toContain(filename);

    mod.setWatched([...groups], [...privates]);
    const confirm = tool('qq2_confirm').handler;
    const receipt = await confirm({ decision: 'send' }, bareCtx);
    expect(receipt).toContain('目标已不在监听名单，文件草稿已作废');
    expect(receipt).toContain('重新起草');
    expect(mock.outbox).toHaveLength(0);

    mod.setWatched([GROUP], [FRIEND]);
    expect(await confirm({ decision: 'send' }, bareCtx)).toContain('no draft');
    expect(mock.outbox).toHaveLength(0);
  });

  it('超时后不重发，也不会在回执里泄露 Base64 文件内容', async () => {
    host.blobs.set('log:archive', { bytes, mime: 'application/zip' });
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, file: 'log:archive', filename }, bareCtx);
    const call = vi.fn(async () => { throw new Error(`超时 base64://${bytes.toString('base64')}`); });
    stubDriver(call);
    const receipt = await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);
    expect(receipt).toContain('[未知');
    expect(receipt).not.toContain(bytes.toString('base64'));
    expect(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx)).toContain('no draft');
    expect(call).toHaveBeenCalledOnce();
  });

  it('上传在途时重复确认不会提交第二次', async () => {
    mock.holdSendReplies = true;
    mock.fileUploadReply = { status: 'ok', retcode: 0, data: { file_id: 'file-once' } };
    host.blobs.set('log:archive', { bytes, mime: 'application/zip' });
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, file: 'log:archive', filename }, bareCtx);
    const sending = tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);
    try {
      await vi.waitFor(() => expect(mock.outbox).toHaveLength(1));
      expect(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx)).toContain('[已入队');
      expect(mock.outbox).toHaveLength(1);
    } finally {
      mock.releaseSendReplies();
    }
    expect(await sending).toContain('[桥确认');
  });
});

describe('一条草稿拆成几条发(真回路)', () => {
  it.each([
    ['群聊', 'group:' + GROUP, 'send_group_msg', undefined, '收到！我去看看。/n晚点回你。'],
    ['私聊', 'private:' + FRIEND, 'send_private_msg', '|||', '收到！我去看看。|||晚点回你。'],
    ['真实换行', 'private:' + FRIEND, 'send_private_msg', '\\n', '收到！我去看看。\r\n晚点回你。'],
  ])('热切换拆句方式后发送：%s', async (_name, to, action, delimiter, text) => {
    splitConfig.mode = '按分隔符';
    splitConfig.delimiter = delimiter;
    const expectedHint = delimiter === '\\n' ? '真正的换行' : (delimiter ?? '/n');
    const hint = mod.envPromptVars()['qq.split'];
    expect(hint).toContain(expectedHint);
    if (delimiter !== '\\n') {
      expect(hint).toContain('裸链接后留一个空格，再写正文或分隔符');
      expect(hint).toContain('https://example.com/docs ' + expectedHint + '再聊');
      expect(hint).toContain('https://example.com/docs 先看说明' + expectedHint + '再聊');
      expect(hint).toContain('<https://example.com/docs>先看说明' + expectedHint + '再聊');
    }

    await tool('qq2_draft').handler({ to, text }, bareCtx);
    const receipt = String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx));
    expect(mock.outbox.map((entry) => entry.action)).toEqual([action, action]);
    expect(mock.outbox.map(textOf)).toEqual(['收到！我去看看。', '晚点回你。']);
    expect(receipt).toContain('拆 2 条');
    for (const entry of mock.outbox) expect(receipt).toContain('#' + entry.message_id);
  });

  it('分隔符模式关闭自动拆句后整段发出', async () => {
    Object.assign(splitConfig, { enabled: false, mode: '按分隔符' });
    const text = '一。/n二。';
    await tool('qq2_draft').handler({ to: 'private:' + FRIEND, text }, bareCtx);
    await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);
    expect(mock.outbox.map(textOf)).toEqual([text]);
  });

  it.each([
    { label: '路径内的撇号', first: "看 https://example.com/wiki/O'Reilly/news", gap: ' ' },
    { label: '紧贴网址的表情', first: '看 https://example.com[表情:微笑]', gap: '' },
    { label: '中文网址路径的全角冒号', first: '看 https://example.com/wiki/问答：指南/news', gap: ' ' },
    { label: '网址后的句号', first: '看 https://example.com/wiki/指南。', gap: '' },
    { label: '网址后直接接中文正文', first: '资料在 https://example.com/docs，先看说明', gap: '', next: '明天再核对' },
    { label: '网址路径的句号与 /news', first: '看 https://example.com/wiki/指南。/news', gap: ' ' },
    { label: '网址后留空格再接正文', first: '资料在 https://example.com/docs 先看说明', gap: '' },
    { label: '复杂裸链接后留空格再接正文', first: 'https://example.com/wiki/指南。/n章节 先看说明', gap: '' },
    { label: '尖括号包裹复杂链接再接正文', first: '<https://example.com/wiki/指南。/n章节>先看说明', gap: '' },
  ])('默认分隔符保留$label', async ({ first, gap, next = '再聊' }) => {
    splitConfig.mode = '按分隔符';
    await tool('qq2_draft').handler({ to: 'group:' + GROUP, text: first + gap + '/n' + next }, bareCtx);
    const receipt = await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);
    expect(mock.outbox.map(textOf)).toEqual([first, next]);
    expect(receipt).toContain('拆 2 条');
  });

  it('只有分隔符的草稿不向桥提交空消息', async () => {
    splitConfig.mode = '按分隔符';
    await tool('qq2_draft').handler({ to: 'private:' + FRIEND, text: '/n /n' }, bareCtx);
    const receipt = await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);
    expect(receipt).toContain('拆分后没有可发送的正文');
    expect(mock.outbox).toHaveLength(0);
  });

  it('他给的那段:四条,顺序与正文都对得上,回执写明拆了几条与各消息号', async () => {
    const draft = await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: HIS_EXAMPLE }, bareCtx);
    expect(String(draft)).toContain('群「深夜食堂」');

    const receipt = String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx));

    expect(mock.outbox).toHaveLength(4);
    expect(mock.outbox.map(textOf)).toEqual(EXPECTED);
    expect(mock.outbox.every((o) => o.action === 'send_group_msg')).toBe(true);
    expect(mock.outbox.every((o) => o.params.group_id === GROUP)).toBe(true);
    // 回执把四个消息号都报出来(她能引用其中任意一条),并说明是拆出来的
    expect(receipt).toContain('拆 4 条');
    for (const o of mock.outbox) expect(receipt).toContain(`#${o.message_id}`);
    // 草稿已生效(再确认一次不会重复发)
    expect(String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx))).toContain('no draft');
    expect(mock.outbox).toHaveLength(4);
  });

  it('回录按每条一条 qq.self(各带自己的消息号),且不投递(不会把她自己叫醒)', async () => {
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: HIS_EXAMPLE }, bareCtx);
    await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);

    const selfs = host.selfEvents();
    expect(selfs).toHaveLength(4);
    expect(selfs.map((s) => s.event.text)).toEqual(
      mock.outbox.map((o) => expect.stringContaining(`#${o.message_id}`) as unknown as string),
    );
    expect(selfs.map((s) => s.event.text)).toEqual(
      EXPECTED.map((t) => expect.stringContaining(`你: ${t}`) as unknown as string),
    );
    expect(selfs.every((s) => s.opts?.deliver === false)).toBe(true);
  });

  it('关掉拆句:整段一次发出,正文一字不改', async () => {
    await mod.stop();
    await mock.close();
    await boot({ enabled: false });

    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: HIS_EXAMPLE }, bareCtx);
    const receipt = String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx));

    expect(mock.outbox).toHaveLength(1);
    expect(textOf(mock.outbox[0]!)).toBe(HIS_EXAMPLE);
    expect(receipt).not.toContain('拆 ');
  });

  it('单句草稿:一条,回执不写「拆 N 条」(与今天的行为一样)', async () => {
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: '落了,补上了。' }, bareCtx);
    const receipt = String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx));

    expect(mock.outbox).toHaveLength(1);
    expect(textOf(mock.outbox[0]!)).toBe('落了,补上了。');
    expect(receipt).not.toContain('拆 ');
  });

  it('上限 2 条:前一条照发,剩下的并成最后一条(不刷屏)', async () => {
    await mod.stop();
    await mock.close();
    await boot({ maxChunks: 2 });

    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: HIS_EXAMPLE }, bareCtx);
    await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);

    expect(mock.outbox.map(textOf)).toEqual([
      '落了。',
      [
        '09:00 那条节律改成了：切专注 + 当场挂一条 40 分钟后的提醒。',
        '到点我看一眼，热就续、静就切回攒批。',
        '今天这条已经补上了，10:12 响。',
      ].join('\n'),
    ]);
  });

  it('首条就失败:抛出去让草稿留着,连着发两次不会丢内容', async () => {
    let broken = true;
    stubDriver(async (action, params) => {
      if (broken) throw new OneBotNotConnectedError('连接尚未就绪');
      return realCallApi(action, params);
    });

    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: HIS_EXAMPLE }, bareCtx);
    const failed = String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx));
    expect(failed).toContain('[send failed]');
    expect(failed).toContain('draft kept');
    expect(mock.outbox).toHaveLength(0);

    // 链路恢复后重试同一份草稿:四条照样发出去(这是「首条失败不吞草稿」的意义)
    broken = false;
    await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);
    expect(mock.outbox).toHaveLength(4);
    expect(mock.outbox.map(textOf)).toEqual(EXPECTED);
  });
});

describe('等回执的时限', () => {
  it('发送按 30 秒等,别的调用不带时限参数(沿用 driver 默认)', async () => {
    const seen: Array<{ action: string; timeoutMs?: number }> = [];
    stubDriver(async (action, params, timeoutMs) => {
      seen.push({ action, timeoutMs });
      return realCallApi(action, params);
    });

    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: '落了,补上了。' }, bareCtx);
    await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);

    const sends = seen.filter((s) => s.action === 'send_group_msg');
    expect(sends.length).toBe(1);
    expect(sends[0]!.timeoutMs).toBe(30_000);
  });
});

describe('发到一半失败', () => {
  it('停了手、如实回执「哪几条出去了」,并提醒别整条重发', async () => {
    let n = 0;
    stubDriver(async () => {
      n += 1;
      if (n === 3) throw Object.assign(new Error('第三条被桥拒绝'), { retcode: 100 });
      return { message_id: 100 + n };
    });

    const receipt = await (
      mod as unknown as {
        sendToTarget: (t: { kind: 'group'; id: number }, o: { text: string }) => Promise<string>;
      }
    ).sendToTarget({ kind: 'group', id: GROUP }, { text: HIS_EXAMPLE });

    expect(n).toBe(3); // 第三条炸了就停手,不试第四条
    expect(receipt).toContain('#101');
    expect(receipt).toContain('#102');
    expect(receipt).toContain('第 3/4 条被拒绝或未提交');
    expect(receipt).toContain('别重发');
  });
});

describe('引用与图片只挂首条', () => {
  it('图片跟着第一条走,后面几条是纯文本', async () => {
    host.blobs.set('log:abc123', { bytes: new Uint8Array([1, 2, 3]), mime: 'image/png' });
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: HIS_EXAMPLE, image: 'log:abc123' }, bareCtx);
    await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);

    const segTypes = mock.outbox.map(
      (o) => (o.params.message as Array<{ type: string }>).map((s) => s.type).join('+'),
    );
    expect(segTypes).toEqual(['image+text', 'text', 'text', 'text']);
    // 回录里图片标记也只落在首条
    expect(host.selfEvents()[0]?.event.text).toContain('[图片: log:abc123]');
    expect(host.selfEvents()[1]?.event.text).not.toContain('[图片');
  });

  it('只发图没有正文:一条,不因为拆句变成零条', async () => {
    host.blobs.set('log:def456', { bytes: new Uint8Array([4, 5, 6]), mime: 'image/png' });
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, image: 'log:def456' }, bareCtx);
    const receipt = String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx));

    expect(mock.outbox).toHaveLength(1);
    expect(receipt).not.toContain('拆 ');
  });
});

describe('三态回执与防止误重发', () => {
  it('真实 WS 回执迟于 driver 超时，迟到 echo 不触发重发或伪造成功', async () => {
    mock.holdSendReplies = true;
    // 仅缩短测试等待；30 秒生产参数由另一条测试单独验证。
    stubDriver((action, params) => realCallApi(action, params, 100));
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: '只说一次。' }, bareCtx);
    const pending = tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);
    await vi.waitFor(() => expect(mock.outbox).toHaveLength(1));
    const receipt = String(await pending);
    expect(receipt).toContain('[未知');
    expect(receipt).toContain('调用超时(100ms)');
    mock.releaseSendReplies();
    // get_login_info 的响应在迟到 echo 之后处理，确保已走过 driver 丢弃迟到回执的分支。
    await realCallApi('get_login_info');
    expect(String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx))).toContain('[未知');
    expect(mock.outbox).toHaveLength(1);
    expect(host.selfEvents()).toHaveLength(0);
  });

  it.each(['send_group_msg: 调用超时(30000ms)', 'send_group_msg: WS连接已断开', '未知传输异常'])(
    '已经送达但回执丢失: %s，不重试也不发后续条', async (error) => {
      stubDriver(async (action, params) => {
        await realCallApi(action, params);
        throw new Error(error);
      });
      await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: HIS_EXAMPLE }, bareCtx);
      const result = String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx));
      expect(result).toContain('[未知');
      expect(result).toContain(error);
      expect(result).toContain('后续 3 条未提交');
      expect(result).not.toContain('draft kept');
      expect(host.selfEvents()).toHaveLength(0);
      expect(mock.outbox).toHaveLength(1);
      const again = String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx));
      expect(again).toContain('上次回执，未重复提交');
      expect(again).toContain('[未知');
      expect(mock.outbox).toHaveLength(1);
    },
  );

  it('第三条超时:保留前两条桥确认号，后续不提交', async () => {
    let count = 0;
    stubDriver(async (action, params) => {
      const result = await realCallApi(action, params);
      if (++count === 3) throw new Error('调用超时(30000ms)');
      return result;
    });
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: HIS_EXAMPLE }, bareCtx);
    const receipt = String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx));
    expect(receipt).toContain('第 3/4 条结果未知');
    expect(receipt).toContain('桥确认: #1001 #1002');
    expect(receipt).toContain('后续 1 条未提交');
    expect(mock.outbox).toHaveLength(3);
    expect(host.selfEvents()).toHaveLength(2);
  });

  it.each([undefined, {}, { message_id: null }, { message_id: 'invalid' }])('桥受理但没有有效消息号: %j，不伪造 qq.self', async (result) => {
    let calls = 0;
    stubDriver(async () => { calls++; return result; });
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: HIS_EXAMPLE }, bareCtx);
    const receipt = String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx));
    expect(receipt).toContain('[已入队');
    expect(receipt).toContain('后续 3 条未提交');
    expect(host.selfEvents()).toHaveLength(0);
    await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);
    expect(calls).toBe(1);
  });

  it('发送中再次确认/取消/起草不会重复提交或覆盖在途草稿', async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    stubDriver(async (action, params) => {
      calls++;
      await waiting;
      return realCallApi(action, params);
    });
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: '只说一次。' }, bareCtx);
    const sending = tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);
    try {
      const busy = await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: '替换。' }, bareCtx);
      expect(busy).toContain('[已入队]');
      for (const decision of ['send', 'cancel']) {
        expect(await tool('qq2_confirm').handler({ decision }, bareCtx)).toBe(busy);
      }
      expect(calls).toBe(1);
    } finally {
      release();
    }
    expect(String(await sending)).toContain('[桥确认 #1001');
    expect(mock.outbox).toHaveLength(1);
  });

  it('桥确认后本地落库失败，不把草稿留给重发', async () => {
    host.host.pushEvent = async () => { throw new Error('磁盘故障'); };
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: '只说一次。' }, bareCtx);
    const receipt = String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx));
    expect(receipt).toContain('[桥确认 #1001');
    expect(receipt).toContain('本地回录失败: 磁盘故障');
    await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);
    expect(mock.outbox).toHaveLength(1);
  });

  it('桥明确拒绝首条仍能安全重试', async () => {
    stubDriver(async () => { throw Object.assign(new Error('send_group_msg: retcode=100 拒绝'), { retcode: 100 }); });
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, text: '只说一次。' }, bareCtx);
    expect(String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx))).toContain('draft kept');
    stubDriver(realCallApi);
    expect(String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx))).toContain('[桥确认');
    expect(mock.outbox).toHaveLength(1);
  });

  it('仅图片发送丢回执，同样返回未知且不重复发图', async () => {
    host.blobs.set('log:pic', { bytes: new Uint8Array([1, 2, 3]), mime: 'image/png' });
    stubDriver(async (action, params) => {
      await realCallApi(action, params);
      throw new Error('Timeout');
    });
    await tool('qq2_draft').handler({ to: `group:${GROUP}`, image: 'log:pic' }, bareCtx);
    expect(String(await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx))).toContain('[未知');
    await tool('qq2_confirm').handler({ decision: 'send' }, bareCtx);
    expect(mock.outbox).toHaveLength(1);
  });
});
