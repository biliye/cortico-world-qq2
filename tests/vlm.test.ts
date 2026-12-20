import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VISION_DEFAULTS, VisionService } from '../src/onebot/vision.ts';
import { buildVLMRequestBody, OpenRouterVLMClient } from '../src/onebot/vlm.ts';
import { animatedGif } from './helpers/gif.ts';

const baseUrl = 'https://opencode.ai/inference/go/openai/v1';
const model = 'deepseek-v4.1-flash';
const cfg = { ...VISION_DEFAULTS, baseUrl, model };
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'qq2-vlm-')); });
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

it.each([
  [baseUrl, model, true],
  ['https://opencode.ai/zen/go/v1/', 'hy4-flash', true],
  ['https://opencode.ai/inference/openai/v1', model, true],
  [baseUrl, 'hy4', false],
  ['https://openrouter.ai/api/v1', model, false],
  ['https://opencode.ai.example.org', 'hy4-flash', false],
  ['http://localhost:1234/v1', model, false],
] as const)('按端点和模型关闭思考 %s %s', (url, id, extra) => {
  expect(buildVLMRequestBody(id, 1024, [], url)).toEqual({
    model: id, messages: [], max_tokens: 1024, reasoning: { enabled: false },
    ...(extra ? { thinking: { type: 'disabled' } } : {}),
  });
});

function create() {
  return new VisionService({
    dataDir: dir, timezone: 'Asia/Shanghai', cfg,
    vlm: new OpenRouterVLMClient('test', cfg),
    fetchImpl: async () => new Response(new Uint8Array(animatedGif())),
  });
}

function response(content: unknown, finish = 'stop') {
  return Response.json({
    choices: [{ message: { content }, finish_reason: finish }],
    usage: { prompt_tokens: 100, completion_tokens: 1024 },
  });
}

it.each(['', ' \n ', null, [], undefined])('拒绝无效正文 %j，计量且不重试、不去重、不污染会话', async content => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response(content, 'length'))
    .mockResolvedValueOnce(response('  '))
    .mockResolvedValueOnce(response('有图'));
  vi.stubGlobal('fetch', request);
  const vision = create();
  const usage = vi.fn();
  vision.setUsageSink(usage);
  const id = vision.registerImage('a');
  const meta = await new Promise(resolve => vision.startPassive(id, (_, m) => resolve(m)));
  expect(meta).toMatchObject({ ok: false });
  expect(request).toHaveBeenCalledTimes(1);
  expect(usage).toHaveBeenCalledTimes(1);
  expect(usage).toHaveBeenCalledWith(expect.objectContaining({ completionTokens: 1024 }), model);
  const rec = JSON.parse(readFileSync(join(dir, 'vision', 'registry.jsonl'), 'utf8').trim().split('\n').at(-1)!);
  expect(rec.failedReason).toContain('输出上限');
  expect(rec.desc).toBeUndefined();
  expect(vision.descriptionByHash(rec.hash)).toBeUndefined();
  expect(await vision.precheckDup(vision.registerImage('b'))).toBeNull();
  await expect(vision.ask(id, '失败问题')).rejects.toThrow('空正文');
  await expect(vision.ask(id, '重试问题')).resolves.toBe('有图');
  const calls = request.mock.calls.map(([, init]) => init!);
  expect(calls).toHaveLength(3);
  const retry = JSON.parse(String(calls[2].body));
  expect(retry.messages).toHaveLength(1);
  expect(retry.messages[0].content.at(-1).text).toContain('重试问题');
  expect(retry.thinking).toEqual({ type: 'disabled' });
  const ids = calls.map(c => new Headers(c.headers).get('x-opencode-session'));
  expect(ids[0]).toBeTruthy();
  expect(new Set(ids).size).toBe(1);
  expect(usage).toHaveBeenCalledTimes(3);
});

it('重启后忽略旧的全空白描述', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response('有效')).mockResolvedValueOnce(response('重看'));
  vi.stubGlobal('fetch', request);
  const first = create();
  const id = first.registerImage('a');
  await new Promise<void>(done => first.startPassive(id, () => done()));
  const path = join(dir, 'vision', 'registry.jsonl');
  const rec = JSON.parse(readFileSync(path, 'utf8').trim().split('\n').at(-1)!);
  writeFileSync(path, JSON.stringify({ ...rec, desc: '  ' }) + '\n');
  const second = create();
  expect(await second.precheckDup(second.registerImage('a'))).toBeNull();
  await second.ask(id, '再看');
  expect(JSON.parse(String(request.mock.calls[1][1]!.body)).messages).toHaveLength(1);
});
