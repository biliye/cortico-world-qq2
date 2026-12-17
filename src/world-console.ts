/**
 * QQ2 World 的 WebUI 控制台声明、四个面板 RPC（gate / voice / roster / events）与可清除存储上报。
 */
import type { Logger, StoragePart, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import {
  QQ_CONFIG_GROUP,
  QQ_INBOUND_CONFIG_GROUP,
  QQ_MODE_CONFIG_GROUP,
  QQ_SEND_CONFIG_GROUP,
  QQ_VOICE_CONFIG_GROUP,
  type QQRosterEntry,
  type QQVoiceConfig,
} from './config.ts';
import type { FileLibrary } from './files.ts';
import type { ImageLibrary } from './images.ts';
import { MODE_LABEL, type QQMode } from './modes.ts';
import type { VisionService } from './onebot/vision.ts';
import { EVENT_SOURCE } from './tool-decls.ts';

export function enabledRosterIds(entries: QQRosterEntry[]): number[] {
  return entries.filter((e) => e.enabled).map((e) => e.id);
}

/**
 * 「QQ 接入」面板的装配数据面。装配层管理 roster、enabled、持久化与重启；
 * World 管理面板语义和校验。缺少该依赖时 gate/roster 面板不可用。
 */
export interface QQGatePanelDeps {
  /** config.worlds.qq2.enabled(当前进程装配态;改它要重启才生效) */
  enabled(): boolean;
  wsUrl(): string;
  /** 是否已配置 access token(只报有无,不回明文) */
  tokenSet(): boolean;
  /** 完整监听名单,包含未进入 World 监听集合的 disabled 条目。 */
  roster(): { groups: QQRosterEntry[]; privates: QQRosterEntry[] };
  /** 整体替换名单并写回 config.json;返回一句结果描述 */
  setRoster(groups: QQRosterEntry[], privates: QQRosterEntry[]): string;
  /** 持久化 worlds.qq2.enabled;本身不重启,重启由调用方另行触发 */
  setEnabled(enabled: boolean): void;
  /** 持久化协议端连接(wsUrl + token);token 空串=保持原值不动 */
  setConnection(wsUrl: string, token: string): void;
  /** 落重启标志并让进程退出(启动器重新拉起,回来是暂停态) */
  restart(): void;
}

export interface ConnectionSnapshot {
  connected: boolean;
  selfId: number | null;
  nickname: string;
  groups: Array<{ id: number; name: string; card: string }>;
  privates: Array<{ id: number; name: string }>;
}

export interface ConsoleContext {
  envPromptFile: string;
  getVoiceCfg: () => QQVoiceConfig | undefined;
  gate?: QQGatePanelDeps;
  voiceCredential?: { configured(): boolean; save(key: string): void };
  vision?: VisionService;
  images?: ImageLibrary;
  files?: FileLibrary;
  host: () => WorldHost | undefined;
  log: () => Logger;
  getConnection: () => ConnectionSnapshot;
  currentMode: () => QQMode;
  countLabel: () => string;
  currentDigestMinutes: () => number;
}

/**
 * 控制台里露出什么:连接状态徽标 + 本 World 的专用面板 + 配置旋钮 + 可清除存储。
 * 控制台不认识 'qq2' 这个 id,它只照这份声明渲染。
 */
export function buildWebUiDecl(ctx: ConsoleContext): WorldWebUiDecl {
  const conn = ctx.getConnection();
  const curMode = ctx.currentMode();
  const voiceCfg = ctx.getVoiceCfg();
  return {
    // 两条链路各一颗:协议端连着没有、监听名单空不空。
    //
    // 接入门关着 = 灰(拨下来的);开着却连不上协议端 = 红:这个渠道存在的全部意义
    // 就是连着那个协议端,连不上就是她在 QQ 上失联了。名单空着不算故障,但那时候
    // 连着也收不到任何消息——所以它值一颗自己的灯。
    lamps: [
      {
        label: '协议端',
        ...(ctx.gate?.enabled() === false
          ? { state: 'offline' as const, hint: '接入门关闭' }
          : conn.connected
            ? { state: 'online' as const, hint: conn.nickname || String(conn.selfId ?? '') }
            : { state: 'error' as const, hint: '未连接' }),
      },
      {
        label: '监听',
        ...(conn.groups.length + conn.privates.length > 0
          ? {
              state: 'online' as const,
              hint: `群 ${conn.groups.length} · 私聊 ${conn.privates.length}`,
            }
          : { state: 'offline' as const, hint: '名单为空' }),
      },
    ],
    badges: [
      {
        label: '协议端',
        value: conn.connected ? `已连接 ${conn.nickname || conn.selfId || ''}`.trim() : '未连接',
        tone: conn.connected ? 'on' : 'off',
      },
      { label: '监听', value: `群 ${conn.groups.length} · 私聊 ${conn.privates.length}` },
      {
        label: '群聊模式',
        value: curMode === 'digest'
          ? `${MODE_LABEL.digest}(digest, ${ctx.currentDigestMinutes()} 分钟)`
          : curMode === 'count' ? ctx.countLabel() : `${MODE_LABEL[curMode]}(${curMode})`,
        // 睡眠时这颗灯按灰画:不是故障,是它此刻本来就不该看群。
        ...(curMode === 'sleep' ? { tone: 'off' as const } : {}),
      },
      ...(ctx.images ? [{ label: '取图', value: `${ctx.images.imageCount()} 张` }] : []),
      {
        // 语音条:私聊一直可用,群聊那道闸在他手上——徽标把这两句一起说清。
        label: '语音',
        value:
          voiceCfg?.enabled === false
            ? '关'
            : voiceCfg?.groupEnabled === true
              ? '私聊·群聊'
              : '仅私聊',
        ...(voiceCfg?.enabled === false || voiceCfg?.groupEnabled !== true
          ? { tone: 'off' as const }
          : {}),
      },
    ],
    // 局部 id 与 src/webui/client.ts 的面板注册对应。
    panels: [
      { id: 'gate', title: '接入门', description: '接入开关、连接状态与协议端地址。' },
      { id: 'voice', title: '语音', getMethods: ['state'] },
      { id: 'roster', title: '监听名单', description: '监听哪些群、哪些私聊;改动热生效。' },
      { id: 'events', title: '事件', description: '事件库里 source=qq 的历史,按会话翻。' },
    ],
    invoke: (panel, method, args) => invokeWorldPanel(ctx, panel, method, args),
    promptDocs: [
      {
        key: 'worlds.qq2.envPrompt',
        title: 'QQ · 环境提示词',
        description: 'QQ 渠道的常驻事实(消息形态、起草确认门、图片、群聊模式)。',
        path: ctx.envPromptFile,
        role: 'envPrompt',
        vars: [
          {
            name: 'qq.conversations',
            description: '当前监听的群与私聊清单,每行一条:群名、群号、你在该群的昵称。',
            multiline: true,
          },
          {
            name: 'qq.identity',
            description: '你自己的 QQ 号;未连接协议端时为空(此时用缺省文案)。',
          },
          {
            name: 'qq.mode',
            description: '当前群聊模式,形如「攒批(batch)」;用 qq2_mode 或控制台切换。',
          },
          {
            name: 'qq.digest',
            description: '压缩挡的窗口长度(分钟)。只在压缩档生效。',
          },
          {
            name: 'qq.split',
            description: '当前文字分条发送的拆句规则说明。',
          },
        ],
      },
    ],
    config: [QQ_CONFIG_GROUP, QQ_MODE_CONFIG_GROUP, QQ_SEND_CONFIG_GROUP, QQ_VOICE_CONFIG_GROUP, QQ_INBOUND_CONFIG_GROUP],
    // 视觉与取图库互斥,所以那里最多一项;文件库是独立的一项(与图片无关)。
    ...(ctx.vision || ctx.images || ctx.files
      ? {
          storage: [
            ...(ctx.vision
              ? [visionStorage(ctx.vision)]
              : ctx.images
                ? [imageStorage(ctx.images)]
                : []),
            ...(ctx.files ? [fileStorage(ctx.files)] : []),
          ],
        }
      : {}),
  };
}

/** 文件库的落盘(文件字节 + 登记表)作为可清除存储上报。 */
function fileStorage(files: FileLibrary): StoragePart {
  return {
    key: 'files',
    label: 'QQ 收到的文件(字节 + 登记表)',
    kind: 'disk',
    location: 'qq-files/',
    note: '文件字节与登记表全部抹除,FILE 编号归零;历史消息里的旧 FILE-N 此后查不到',
    stat: () => `${files.fileCount()}个文件`,
    clear: () => `已清除${files.clear()}个文件的缓存`,
  };
}

/** 取图库的落盘(图片字节 + 登记表)作为可清除存储上报。 */
function imageStorage(images: ImageLibrary): StoragePart {
  return {
    key: 'images',
    label: 'QQ 取图缓存(图片字节 + 哈希登记表)',
    kind: 'disk',
    location: 'qq-images/',
    note: '图片字节与登记表全部抹除,IMG 编号归零;历史消息里的旧 IMG-N 此后查不到',
    stat: () => `${images.imageCount()}张图`,
    clear: () => `已清除${images.clear()}张图的取图缓存`,
  };
}

/** 辅助视觉的缓存(图片字节 + 被动描述 + 追问 session)作为可清除存储上报。 */
function visionStorage(vision: VisionService): StoragePart {
  return {
    key: 'vision',
    label: '外挂视觉缓存(图片+描述+追问session)',
    kind: 'disk',
    location: 'data/vision/',
    note: '图片字节/被动描述/追问轮次全部抹除,IMG计数器归零;历史消息里旧IMG-N此后查不到',
    stat: () => `${vision.imageCount()}张图`,
    clear: () => `已清除${vision.clear()}张图的视觉缓存`,
  };
}

/** 面板调用按 (panel, method, args) 透传；panel 为 webUi() 声明中的局部 id。 */
export async function invokeWorldPanel(
  ctx: ConsoleContext,
  panel: string,
  method: string,
  args: unknown[],
): Promise<unknown> {
  if (panel === 'gate') return invokeGate(ctx, method, args);
  if (panel === 'voice') return invokeVoice(ctx, method, args);
  if (panel === 'roster') return invokeRoster(ctx, method, args);
  if (panel === 'events') return invokeEvents(ctx, method, args);
  throw new Error(`未知面板: ${panel}`);
}

function invokeVoice(
  ctx: ConsoleContext,
  method: string,
  args: unknown[],
): { keyConfigured: boolean } {
  const credential = ctx.voiceCredential;
  if (!credential) throw new Error('MiniMax 密钥设置不可用。');
  if (method === 'setApiKey') {
    const key = typeof args[0] === 'string' ? args[0].trim() : '';
    // '$' 会被宿主替换现有 .env 行时当成替换指令。
    if (!key || /[^!-~]|\$/.test(key)) throw new Error('请输入有效的 MiniMax API Key。');
    credential.save(key);
  } else if (method !== 'state') {
    throw new Error(`未知面板方法: voice.${method}`);
  }
  return { keyConfigured: credential.configured() };
}

/**
 * 会话名字快照(群名/我的群昵称/私聊称呼)。roster 与 events 两个面板都要拿它
 * 把号码渲染成人看得懂的名字,而 `ctx.invoke` 只能打到**本面板**——所以两边
 * 各开一个 `names`,而不是让它们去借 gate 的 `state`。
 */
function convNames(ctx: ConsoleContext): {
  groups: Array<{ id: number; name: string; card: string }>;
  privates: Array<{ id: number; name: string }>;
} {
  const conn = ctx.getConnection();
  return { groups: conn.groups, privates: conn.privates };
}

async function invokeGate(
  ctx: ConsoleContext,
  method: string,
  args: unknown[],
): Promise<unknown> {
  const gate = ctx.gate;
  if (!gate) throw new Error('QQ 接入控制不可用(装配层没提供 gate 数据面)');
  if (method === 'state') {
    const conn = ctx.getConnection();
    const roster = gate.roster();
    return {
      enabled: gate.enabled(),
      wsUrl: gate.wsUrl(),
      tokenSet: gate.tokenSet(),
      connected: conn.connected,
      selfId: conn.selfId,
      nickname: conn.nickname,
      groups: conn.connected || conn.groups.length > 0
        ? conn.groups
        : enabledRosterIds(roster.groups).map((id) => ({ id, name: String(id), card: '' })),
      privates: conn.connected || conn.privates.length > 0
        ? conn.privates
        : enabledRosterIds(roster.privates).map((id) => ({ id, name: '' })),
    };
  }
  if (method === 'setEnabled') {
    const enabled = args[0];
    if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔');
    gate.setEnabled(enabled);
    ctx.log().warn('QQ 接入开关已改,即将重启', { enabled });
    scheduleGateRestart(ctx, gate);
    return { ok: true, restarting: true, enabled };
  }
  if (method === 'setConnection') {
    const wsUrl = typeof args[0] === 'string' ? args[0].trim() : '';
    const token = typeof args[1] === 'string' ? args[1] : '';
    if (!/^wss?:\/\/.+/i.test(wsUrl)) throw new Error('wsUrl 必须是 ws:// 或 wss:// 地址');
    gate.setConnection(wsUrl, token);
    ctx.log().warn('NapCat 连接配置已改,即将重启', { wsUrl, tokenChanged: token !== '' });
    scheduleGateRestart(ctx, gate);
    return { ok: true, restarting: true };
  }
  throw new Error(`未知面板方法: gate.${method}`);
}

/** HTTP 响应冲刷后再写重启标志并退出进程。 */
function scheduleGateRestart(ctx: ConsoleContext, gate: QQGatePanelDeps): void {
  setTimeout(() => {
    try { gate.restart(); } catch (err) { ctx.log().error('触发重启失败', { error: String(err) }); }
  }, 300);
}

async function invokeRoster(
  ctx: ConsoleContext,
  method: string,
  args: unknown[],
): Promise<unknown> {
  // 名字快照不依赖装配层的 gate 数据面:名单读不出来的时候,至少还能显示名字
  if (method === 'names') return convNames(ctx);
  const gate = ctx.gate;
  if (!gate) throw new Error('QQ 监听配置不可用(装配层没提供 gate 数据面)');
  if (method === 'get') return gate.roster();
  if (method === 'set') {
    const coerce = (raw: unknown, field: string): QQRosterEntry[] => {
      if (raw === undefined || raw === null) return [];
      if (!Array.isArray(raw)) throw new Error(`${field}必须是数组`);
      const out: QQRosterEntry[] = [];
      const seen = new Set<number>();
      for (const item of raw) {
        if (!item || typeof item !== 'object') throw new Error(`${field}的每一项必须是{id,enabled}对象`);
        const rec = item as Record<string, unknown>;
        const id = Number(rec.id);
        if (!Number.isInteger(id) || id <= 0) {
          throw new Error(`${field}的每一项id必须是>0的整数,收到: ${String(rec.id)}`);
        }
        if (seen.has(id)) throw new Error(`${field}里号码${id}重复`);
        seen.add(id);
        // 群卡上的「看图」勾选框;私聊不认这一格。缺省(旧客户端/旧配置)不写,保持 true。
        const attach = typeof rec.attachImages === 'boolean' ? rec.attachImages : undefined;
        out.push({
          id,
          enabled: rec.enabled !== false,
          ...(field === 'groups' && attach !== undefined ? { attachImages: attach } : {}),
        });
      }
      return out;
    };
    const groups = coerce(args[0], 'groups');
    const privates = coerce(args[1], 'privates');
    const result = gate.setRoster(groups, privates);
    ctx.log().warn('QQ监听配置已修改', { groups, privates });
    return { ok: true, result, config: gate.roster() };
  }
  throw new Error(`未知面板方法: roster.${method}`);
}

/** 事件历史按会话分组(读事件库 source=qq;World 未启动时不可用) */
async function invokeEvents(
  ctx: ConsoleContext,
  method: string,
  args: unknown[],
): Promise<unknown> {
  if (method === 'names') return convNames(ctx);
  if (method !== 'list') throw new Error(`未知面板方法: events.${method}`);
  const store = ctx.host()?.store;
  if (!store) throw new Error('QQ World 未启动,事件历史不可用');
  const opts = (args[0] ?? {}) as { conv?: unknown; limit?: unknown };
  const all = store.range({ source: EVENT_SOURCE });
  const convMap = new Map<string, { kind: string; id: number; count: number; lastTs: string }>();
  for (const e of all) {
    const c = e.meta?.conv as { kind?: string; id?: number } | undefined;
    if (!c || (c.kind !== 'group' && c.kind !== 'private') || c.id === undefined) continue;
    const key = `${c.kind}:${Number(c.id)}`;
    const cur = convMap.get(key);
    if (cur) { cur.count++; cur.lastTs = e.ts; }
    else convMap.set(key, { kind: c.kind, id: Number(c.id), count: 1, lastTs: e.ts });
  }
  const conversations = [...convMap.values()].sort((a, b) => (a.lastTs < b.lastTs ? 1 : -1));

  const convRaw = typeof opts.conv === 'string' ? opts.conv.trim() : '';
  let events = all;
  const m = convRaw ? /^(group|private):(\d+)$/i.exec(convRaw) : null;
  if (convRaw && !m) {
    events = [];
  } else if (m) {
    const kind = m[1].toLowerCase();
    const id = Number(m[2]);
    events = all.filter((e) => {
      const c = e.meta?.conv as { kind?: string; id?: number } | undefined;
      return !!c && c.kind === kind && Number(c.id) === id;
    });
  }
  const limit = Math.max(1, Math.min(2000, Number(opts.limit) || 300));
  if (events.length > limit) events = events.slice(events.length - limit);
  const lean = events.map((e) => ({
    cursor: e.cursor,
    type: e.type,
    ts: e.ts,
    text: e.text,
    senderKey: e.senderKey,
    senderName: (e.meta?.sender_name as string | undefined) ?? '',
    conv: e.meta?.conv ?? null,
  }));
  return { conversations, events: lean, total: all.length };
}
