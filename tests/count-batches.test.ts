import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import { CountBatches } from '../src/count-batches.ts';
import { QQ2World } from '../src/world.ts';

afterEach(() => { vi.useRealTimers(); });

function setup() {
  vi.useFakeTimers();
  const pushEvent = vi.fn(async () => ({}));
  const settings = { count: 5, seconds: 30 };
  const queue = new CountBatches({ pushEvent } as unknown as WorldHost, 'Asia/Shanghai', () => settings, () => true);
  function add(text: string, type = 'qq.message', stored = {} as EventEnvelope) {
    queue.add(123, { type, ts: new Date().toISOString(), source: 'qq', text }, stored);
  }
  return { queue, settings, add, pushEvent };
}

describe('按条数计时', () => {
  it('从首条起恰好 30 秒，后续消息与转写不续时，空窗不投', () => {
    const { add, pushEvent } = setup();
    add('一');
    vi.advanceTimersByTime(29000);
    add('二');
    add('转写', 'qq.transcript');
    vi.advanceTimersByTime(999);
    expect(pushEvent).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(pushEvent).toHaveBeenCalledWith(expect.objectContaining({
      text: '一\n二\n转写', meta: { group: 123, count: 2 },
    }), { trigger: 'flush' });
    vi.advanceTimersByTime(60000);
    expect(pushEvent).toHaveBeenCalledTimes(1);
  });

  it('改短等待时间按原首条时间结算，改长也不重置起点', () => {
    const { add, settings, queue, pushEvent } = setup();
    add('一');
    vi.advanceTimersByTime(10000);
    settings.seconds = 5;
    queue.refresh();
    expect(pushEvent).toHaveBeenCalledTimes(1);
    add('二');
    vi.advanceTimersByTime(2000);
    settings.seconds = 8;
    queue.refresh();
    vi.advanceTimersByTime(5999);
    expect(pushEvent).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(pushEvent).toHaveBeenCalledTimes(2);
    add('三');
    queue.close(true);
    vi.advanceTimersByTime(30000);
    expect(pushEvent).toHaveBeenCalledTimes(2);
  });

  it('工具延长后控制台立即改回，静默群也按首条时间结算并清除检查器', () => {
    const { add, settings, queue, pushEvent } = setup();
    settings.seconds = 1;
    add('一');
    settings.seconds = 30;
    queue.refresh();
    settings.seconds = 1;
    vi.advanceTimersByTime(1000);
    expect(pushEvent).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    add('二');
    queue.close(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('复用已入库的附件句柄，图片补发不占名额，投递后取消旧计时器', () => {
    const { add, settings, pushEvent } = setup();
    settings.count = 2;
    const ref = { handle: 'log:test', fallbackText: '图片' };
    add('一');
    add('图片补发', 'qq.image', { blobs: [{ ...ref, mime: 'image/png' }] } as EventEnvelope);
    expect(pushEvent).not.toHaveBeenCalled();
    add('二');
    expect(pushEvent).toHaveBeenCalledWith(expect.objectContaining({ blobs: [ref] }), { trigger: 'flush' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('Coo 可分别调整并写回，非法值不修改任何设置，重启与控制台共享配置', async () => {
  const liveConfig = { mode: 'batch', count: { count: 5, seconds: 30 } };
  const cfg = { wsUrl: '', groups: [], privates: [], token: '', liveConfig };
  const setMode = vi.fn();
  const world = new QQ2World(cfg, { setMode });
  const tool = world.tools().find(t => t.name === 'qq2_mode')!;
  const call = (args: Record<string, unknown>) => tool.handler(args, {} as Parameters<typeof tool.handler>[1]);
  for (const args of [
    { count: 0 }, { count: 101 }, { count: 2.5 }, { seconds: 0 }, { seconds: 3601 },
    { seconds: '30' }, { count: 3, seconds: 2.5 }, { minutes: 1 }, { mode: 'sleep', seconds: 2 },
  ]) expect(await call({ mode: 'count', ...args })).toContain('[bad input]');
  expect(setMode).not.toHaveBeenCalled();
  expect(world.currentMode()).toBe('batch');
  expect(await call({ mode: 'count', seconds: 20 })).toContain('5 条');
  expect(await call({ mode: 'count', count: 3 })).toContain('20 秒');
  expect(setMode).toHaveBeenLastCalledWith('count', { count: 3, seconds: 20 });
  expect(liveConfig.count).toEqual({ count: 3, seconds: 20 });
  expect(new QQ2World(cfg).envPromptVars()['qq.mode']).toContain('3 条');
  liveConfig.count = { count: 7, seconds: 50 };
  expect(world.envPromptVars()['qq.mode']).toContain('50 秒');
  expect(await call({ mode: 'count' })).toContain('7 条');
});
