/**
 * QQ World(第二份,id `qq2`)核心调度层。
 *
 * 负责连接生命周期、群聊四档投递模式与批次管理、入站事件与唤醒状态机、
 * 动态环境提示词变量；工具声明、媒体辅助、合并转发展开、控制台面板、出站发送与工具处理器
 * 已拆分至同目录 `tool-decls.ts` / `world-media.ts` / `world-forward.ts` / `world-console.ts` /
 * `world-send.ts` / `world-tools.ts`。
 */
import { fileURLToPath } from 'node:url';
import type {
  BlobInput,
  EventEnvelope,
  Logger,
  PushOptions,
  ToolDef,
  World,
  WorldHost,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import { nowIso, nullLogger, shortTime } from 'cortico/core/util.ts';
import { transcribeVoice } from './asr.ts';
import {
  ASR_DEFAULTS,
  COUNT_DEFAULTS,
  validCountValue,
  type QQCountConfig,
  DIGEST_DEFAULTS,
  FILES_DEFAULTS,
  sendSplitDelimiter,
  type QQAsrConfig,
  type QQDigestConfig,
  type QQFilesConfig,
  type QQImagesConfig,
  type QQSendSplitConfig,
  type QQVoiceConfig,
} from './config.ts';
import { CountBatches } from './count-batches.ts';
import { DigestLedger, renderDigest } from './digest.ts';
import { FileLibrary, formatBytes } from './files.ts';
import { ImageLibrary, type PrecheckResult } from './images.ts';
import { LabelStore } from './labels.ts';
import {
  DEFAULT_MODE,
  MENTION_META_KEY,
  MODE_LABEL,
  convOf,
  normalizeQQMode,
  planDelivery,
  type QQMode,
} from './modes.ts';
import {
  parseConversationAddress,
  sameConversation,
  type Conv,
} from './onebot/conversation.ts';
import { OneBotDriver, type OneBotEvent } from './onebot/driver.ts';
import {
  makeImagePolicy,
  parseJsonCard,
  renderIncoming,
  renderJsonCardText,
  renderSegmentsPlain,
  type ImageRenderPolicy,
  type JsonCardRenderPolicy,
  type OneBotGroupMessage,
  type Segment,
} from './onebot/normalize.ts';
import type { VisionService } from './onebot/vision.ts';
import { EVENT_SOURCE, QQ2_HISTORY_TOOL_DECLS, QQ2_TOOL_DECLS } from './tool-decls.ts';
import type { SayResult } from './voice.ts';
import {
  buildWebUiDecl,
  enabledRosterIds,
  type ConsoleContext,
  type QQGatePanelDeps,
} from './world-console.ts';
import { lookupForward, type ForwardFollowUpPush } from './world-forward.ts';
import {
  gifPreviewNote,
  attachOffNote,
  extractImageName,
  extractImageUrl,
  gifOriginalAttachment,
  imageAttachments,
  looksLikeGif,
  withNote,
  withTimeout,
} from './world-media.ts';
import {
  sendFileToTarget,
  sendPartsToTarget,
  type KnownMessageRecord,
  type PendingDraft,
  type SendContext,
  type SendPartsOptions,
  type SendResult,
} from './world-send.ts';
import { buildWorldTools } from './world-tools.ts';

export type { Conv } from './onebot/conversation.ts';
export { EVENT_SOURCE, QQ2_HISTORY_TOOL_DECLS, QQ2_TOOL_DECLS, enabledRosterIds };

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

/** `host.pushEvent` 的入参;包装器只改 opts,不动事件本身。 */
type PushedEvent = Parameters<WorldHost['pushEvent']>[0];
type PushFollowUp = ForwardFollowUpPush;

interface WakeState {
  watchValid: () => boolean;
  mentioned: boolean;
  archiveOnly: boolean;
  digestWindow?: { discarded: boolean };
  countWindow?: { discarded: boolean };
}

/**
 * 包装器在压缩与按条数模式中回调 World，分别管理摘要与原文。
 * 为什么放在包装层的钩子里而不是各推送点:账本要的正是「过了一遍投递策略、确实
 * 被压下来的那些事件」—— 她自己发出去的回录(显式 deliver:false)不该进来。
 */
export interface ModeAwareHooks {
  captureWatch?: (group: number) => () => boolean;
  onCount?: (event: PushedEvent, stored: EventEnvelope, group: number) => void;
  beforeWake?: (group: number) => Promise<void>;
  onAccumulate?: (event: PushedEvent, conv: NonNullable<ReturnType<typeof convOf>>) => void;
}

/**
 * 把 WorldHost 原样透传,只给 pushEvent 加一层模式策略:带会话的事件按当前模式决定
 * 「投递」「仅落库」或「仅落库 + 进批次」。
 *
 * 为什么包在 host 上、而不是在每个推送点各判一次:模式是这个 World 的**投递总策略**,
 * 一个地方说得清;而推送点有十几处(消息、识图、撤回、入退群、表情、戳、转发、引用补取、
 * 监听变化、收文件/转写),漏一处就是一个「睡觉/压缩时还被叫醒」的洞。
 *
 * 为什么是 Proxy 而不是 `{ ...host, pushEvent }`:host 上有个 getter(`cognition` 每次
 * 访问重新检查 Persona 开关),展开会把它的值在包装那一刻冻住。
 */
export function modeAwareHost(real: WorldHost, modeOf: () => QQMode, hooks: ModeAwareHooks = {}): WorldHost {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'pushEvent') {
        return (event: PushedEvent, options?: PushOptions) => {
          // 调用方显式写的 deliver:false(她自己发出去那条 qq.self 回录)优先,模式不改写它。
          if (options?.deliver === false) return target.pushEvent(event, options);
          const conv = convOf(event);
          const mode = modeOf();
          const plan = planDelivery(mode, conv, {
            mention: event.meta?.[MENTION_META_KEY] === true,
          });
          if (mode === 'count' && conv?.kind === 'group') {
            const valid = hooks.captureWatch?.(conv.id) ?? (() => true);
            if (plan.count) {
              return target.pushEvent(event, { deliver: false }).then(stored => {
                if (valid()) hooks.onCount?.(event, stored, conv.id);
                return stored;
              });
            }
            // 同群原文搭车，点名本身只触发一次 flush。
            if (hooks.beforeWake) {
              return hooks.beforeWake(conv.id).then(() =>
                target.pushEvent(event, valid() ? { trigger: 'flush' } : { deliver: false }));
            }
          }
          if (!plan.deliver) {
            // 压缩挡:先记账,再按「仅落库」交给 core —— 原始事件一条不丢,她要细节能翻历史。
            if (plan.accumulate && conv) hooks.onAccumulate?.(event, conv);
            return target.pushEvent(event, { deliver: false });
          }
          // 群里点名时，即使调用方请求 debounce，也要按投递策略立即唤醒。
          if (plan.trigger) return target.pushEvent(event, { trigger: plan.trigger });
          return target.pushEvent(event, options);
        };
      }
      const value: unknown = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}



interface QQWorldConfig {
  wsUrl: string;
  /** 监听的群号集合 */
  groups: number[];
  /** 监听的私聊QQ号集合 */
  privates: number[];
  token: string;
  /** 群聊模式初值;缺省用 DEFAULT_MODE(攒批) */
  mode?: QQMode;
  /** 共享的活跃配置对象(控制台热改 `worlds.qq2.mode` 时原地写入这里) */
  liveConfig?: { mode?: unknown; count?: QQCountConfig };
  count?: QQCountConfig;
  /** 压缩挡的窗口长度;按引用读,控制台改完下一个窗口生效 */
  digest?: QQDigestConfig;
  /** 发送拆句旋钮(按引用传,热生效);缺省用 SPLIT_DEFAULTS */
  split?: QQSendSplitConfig;
  /** 嗓子旋钮(按引用传,热生效);缺省用 VOICE_DEFAULTS */
  voice?: QQVoiceConfig;
  /** 取图库的旋钮(按引用传,热生效);缺省或 enabled=false 时不建库 */
  images?: QQImagesConfig;
  /** 收进来文件的旋钮(按引用传,热生效);缺省用 FILES_DEFAULTS */
  files?: QQFilesConfig;
  /** 收进来语音的旋钮(按引用传,热生效);缺省用 ASR_DEFAULTS */
  asr?: QQAsrConfig;
  /**
   * 每个群的图片自动挂载开关:返回 false 时该群的新图只给文字、不挂字节。
   * 缺省全挂;私聊不走这个开关(始终挂)。
   */
  attachImages?: (groupId: number) => boolean;
  /** 数据目录;取图库要在这里落盘。缺省则不建库(测试与干装载可以不给) */
  dataDir?: string;
  /** Event rendering timezone. */
  timezone?: string;
  /** 重连退避参数透传(测试用短退避) */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  apiTimeoutMs?: number;
  heartbeatIntervalMs?: number;
}

interface QQWorldDeps {
  vision?: VisionService;
  gate?: QQGatePanelDeps;
  voiceCredential?: { configured(): boolean; save(key: string): void };
  /** 模式变更的持久化回调(装配层写回 `worlds.qq2.mode`);缺省只改运行态。 */
  setMode?: (mode: QQMode, count?: QQCountConfig) => void;
  /** 压缩周期的持久化回调(装配层写回 `worlds.qq2.digest.minutes`);缺省只改运行态。 */
  setDigestMinutes?: (minutes: number) => void;
  /**
   * 嗓子:文字 → 音频。装配层用 `ctx.secret` + `dataDir` 建一个真的;测试注入替身,
   * 于是「不发一个字节、不花一分钱」也能把 qq2_say 整条路走完。
   */
  say?: (text: string) => Promise<SayResult>;
}

export class QQ2World implements World {
  readonly id = 'qq2';

  private readonly cfg: QQWorldConfig;
  private readonly timezone: string;
  private host?: WorldHost;
  private driver?: OneBotDriver;
  private log: Logger = nullLogger();

  /** 群聊模式(运行态副本;初值来自配置,她切换或控制台修改时同步) */
  private mode: QQMode;
  private readonly liveConfig?: QQWorldConfig['liveConfig'];
  private readonly setModeSink?: QQWorldDeps['setMode'];
  private countBatches?: CountBatches;

  /** 压缩挡的账本与计时器:只在 digest 挡里攒东西,到点结一次账。 */
  private readonly digest = new DigestLedger();
  // 补发保留所属窗口的标记。待查引用还没入账，定时结算不能提前释放它们。
  private digestWindow = { discarded: false };
  private pendingDigest = { discarded: false };
  private digestTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly setDigestMinutesSink?: (minutes: number) => void;

  /** 外挂视觉(注入=auxVLM生效);null=无,一切保持[图片]占位现状 */
  private readonly vision?: VisionService;

  /** 图片标签库(按内容哈希);没有 dataDir 时不建 */
  private readonly labels?: LabelStore;

  /** 每个群的图片自动挂载开关;缺省全挂 */
  private readonly attachImages?: (groupId: number) => boolean;

  /** 嗓子(注入);undefined=没接,qq2_say 会告诉她是哪一步缺的 */
  private readonly say?: (text: string) => Promise<SayResult>;

  /**
   * 取图库(无 VLM 的那半截:下载/落盘/sha256/查重)。
   * **与视觉互斥**:视觉在时它退场,免得同一张图下两次、写两份缓存。
   */
  private readonly images?: ImageLibrary;

  /**
   * 收进来的**文件**(下载/落盘/判文本/按段读)。与取图库不同,它**不挂附件** ——
   * 附件字节每轮重发,文件只把文字递进正文;大文件给编号,她自己按段取。
   */
  private readonly files?: FileLibrary;

  /** 监听集合(可web端热改) */
  private watchedGroups: Set<number>;
  // 同一群移除再加回也属于新监听。旧请求不能借用新监听的投递权限。
  private readonly groupWatches = new Map<number, symbol>();
  private watchedPrivates: Set<number>;

  /**
   * 已记录的 QQ 消息:平台 message_id → 所在会话、时间与实际作者 QQ 号(内存索引,启动时从store重建)。
   * QQ 消息身份即平台自身的 message_id,不使用 core 事件游标。
   */
  private knownMessages = new Map<string, KnownMessageRecord>();
  /** 本次连接在拿到已确认账号前发出的消息号（message_id -> connectionSeq），确认账号后回填作者，跨连接自动失效 */
  private pendingSelfSentIds = new Map<string, number>();
  /** 近期已撤回的消息集合（`${conv.kind}:${conv.id}:${mid}`），避免慢 get_msg 返回后把已撤回的问题再拿去唤醒 */
  private recalledMessages = new Set<string>();
  /** QQ号 → 最近见到的显示名(撤回/入退群/私聊寻址渲染用;同样从store重建) */
  private nameByUserId = new Map<string, string>();

  /** 单槽草稿(起草-确认门) */
  private pendingDraft: PendingDraft | null = null;
  private sendingDraft = false;
  private lastSendReceipt: string | null = null;


  /** 最近一次成功组装的动态账号/会话事实(断线期间沿用；不缓存可编辑固定文本) */
  private cachedDynamicContext?: string;

  /**
   * 按会话隔离的消息串行链:同一会话内的消息严格保序，不同群聊/私聊互不阻塞。
   */
  private convChains = new Map<string, Promise<void>>();

  constructor(cfg: QQWorldConfig, deps?: QQWorldDeps) {
    this.cfg = cfg;
    this.timezone = cfg.timezone ?? 'Asia/Shanghai';
    this.vision = deps?.vision;
    this.gate = deps?.gate;
    this.voiceCredential = deps?.voiceCredential;
    this.say = deps?.say;
    this.setModeSink = deps?.setMode;
    this.setDigestMinutesSink = deps?.setDigestMinutes;
    this.liveConfig = cfg.liveConfig;
    this.mode = normalizeQQMode(cfg.mode ?? cfg.liveConfig?.mode) ?? DEFAULT_MODE;
    this.watchedGroups = new Set(cfg.groups);
    this.watchedPrivates = new Set(cfg.privates);
    this.attachImages = cfg.attachImages;
    // 标签库只住 dataDir 根上,与取图库的 qq-images/ 分开:清空取图库不能把标签一起抹掉。
    if (cfg.dataDir) this.labels = new LabelStore(cfg.dataDir);
    // 取图库要有落盘的地方才建;开了视觉就不建(视觉那条路已经在下载并挂附件)。
    const imagesCfg = cfg.images;
    if (!deps?.vision && imagesCfg?.enabled && cfg.dataDir) {
      this.images = new ImageLibrary({
        dataDir: cfg.dataDir,
        timezone: this.timezone,
        cfg: imagesCfg,
        labelFor: (hash) => this.labels?.formatForMessage(hash) ?? null,
        log: this.log.child('images'),
      });
    }
    // 文件库需要数据目录。库本身总是建(关掉只是不处理段,可以热开关);
    // 「去协议端要下载地址」那一步由 World 提供 —— 私聊走 get_private_file_url、
    // 群走 get_group_file_url,而那时 driver 才有(所以留成闭包,而不是构造时取)。
    if (cfg.dataDir) {
      this.files = new FileLibrary({
        dataDir: cfg.dataDir,
        cfg: cfg.files ?? FILES_DEFAULTS,
        log: this.log.child('files'),
        resolveUrl: (ref) => this.fetchFileUrl(ref),
      });
    }
  }

  /**
   * 按凭据去协议端要下载地址。**这是本 World 唯一认识协议的地方**,文件库那边只当一个黑盒。
   *
   * 两个动作都是**扩展动作**(非 OneBot v11 标准),所以走 `callExtension` —— 它不抛,
   * 失败回 `{ok:false}`,我们据此说一句实话,而不是让整条消息崩掉。
   */
  private async fetchFileUrl(ref: unknown): Promise<string | null> {
    const driver = this.driver;
    if (!driver) return null;
    const r = (ref ?? {}) as { fileId?: string; busid?: number; groupId?: number; isPrivate?: boolean };
    if (!r.fileId) return null;
    const action = r.isPrivate ? 'get_private_file_url' : r.groupId ? 'get_group_file_url' : 'get_private_file_url';
    const params: Record<string, unknown> = r.isPrivate || !r.groupId
      ? { file_id: r.fileId }
      : { group_id: r.groupId, file_id: r.fileId, busid: r.busid ?? 102 };
    const got = await driver.callExtension(action, params);
    if (!got.ok) {
      this.log.warn('取文件地址被拒', { action, err: got.error });
      return null;
    }
    const url = (got.data as { url?: unknown })?.url;
    return typeof url === 'string' && url ? url : null;
  }

  private readonly gate?: QQGatePanelDeps;
  private readonly voiceCredential?: QQWorldDeps['voiceCredential'];

  /** 当前群聊模式(支持控制台原地热改 worlds.qq2.mode)。 */
  currentMode(): QQMode {
    const live = normalizeQQMode(this.liveConfig?.mode);
    if (live && live !== this.mode) {
      const before = this.mode;
      this.mode = live;
      this.onModeLeft(before, live);
      this.log.info('群聊模式已由配置热更新', { from: before, to: live });
    }
    return this.mode;
  }

  /**
   * 切模式。写回配置(装配层给的回调),并落一条日志——这是环境层面的状态变更,
   * 但**不推事件**:推事件本身就要过投递策略,刚切进睡眠那一刻推一条「我睡了」会
   * 走模式判断,而她的回执已经把这件事说给他听了。
   *
   * 离开压缩挡时,已经攒下的那一窗要有个去处:
   * - 切到攒批 → 当场结一次账(这些消息本来就该到她手上只是晚了一点);
   * - 切到睡眠 → 直接丢掉账本,不叫醒她(睡就是不听;原始事件仍在事件库里)。
   */
  setMode(mode: QQMode, count?: QQCountConfig): QQMode {
    const before = this.currentMode();
    this.mode = mode;
    if (this.liveConfig) this.liveConfig.mode = mode;
    if (count) {
      const target = this.liveConfig ?? this.cfg;
      Object.assign(target.count ??= { ...COUNT_DEFAULTS }, count);
    }
    this.setModeSink?.(mode, count);
    if (mode === 'count') this.countBatches?.refresh();
    this.onModeLeft(before, mode);
    this.log.info('群聊模式已切换', { from: before, to: mode });
    return mode;
  }

  private countLabel(): string {
    const { count, seconds } = this.currentCount();
    return `按条数(count, 每群 ${count} 条，首条起最多 ${seconds} 秒)`;
  }

  currentCount(): QQCountConfig {
    const cfg = this.liveConfig?.count ?? this.cfg.count;
    return {
      count: validCountValue(cfg?.count, 'count') ? cfg.count : COUNT_DEFAULTS.count,
      seconds: validCountValue(cfg?.seconds, 'seconds') ? cfg.seconds : COUNT_DEFAULTS.seconds,
    };
  }

  private onModeLeft(before: QQMode, next: QQMode): void {
    if (before === 'count' && next !== 'count') this.countBatches?.close(next === 'sleep');
    if (before === 'digest' && next !== 'digest') {
      this.clearDigestTimer();
      if (next === 'sleep') this.discardDigest();
      else void this.settleDigest('debounce');
    }
  }

  private discardDigest(): void {
    this.digestWindow.discarded = true;
    this.pendingDigest.discarded = true;
    this.digestWindow = { discarded: false };
    this.pendingDigest = { discarded: false };
    this.digest.reset();
  }

  /** 当前压缩窗口的分钟数:读配置(控制台与她自己的工具改的是同一处),缺省 10。 */
  currentDigestMinutes(): number {
    const raw = this.cfg.digest?.minutes ?? DIGEST_DEFAULTS.minutes;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : DIGEST_DEFAULTS.minutes;
  }

  /**
   * 改压缩周期(保留一位小数),写回配置。
   * **原地改写活对象 `cfg.digest.minutes`**（不替换对象引用）:控制台之后再改仍然热生效。
   */
  setDigestMinutes(minutes: number): number {
    const value = Math.round(Math.min(1440, Math.max(0.1, Number(minutes))) * 10) / 10;
    if (this.cfg.digest) {
      this.cfg.digest.minutes = value;
    } else {
      this.cfg.digest = { ...DIGEST_DEFAULTS, minutes: value };
    }
    this.setDigestMinutesSink?.(value);
    // 窗口已经在跑时就按新长度重排;没在跑就什么也不做(等第一条群事件再开窗)。
    this.armDigestTimer();
    this.log.info('压缩周期已调整', { minutes: value });
    return value;
  }

  /**
   * 压缩挡:把过完投递策略的群事件并进账本,并按当前周期排一次结账。
   * 已经开着的窗口不会因为后续消息而延长到「最后一条 + N 分钟」——它从**第一条**
   * 算起,满 N 分钟就结;这样热闹的群也不会一直结不了账。
   */
  private accumulateDigest(event: PushedEvent, conv: Conv): void {
    if (this.currentMode() !== 'digest') return;
    this.digest.push(event, conv);
    this.armDigestTimer();
  }

  /** 窗口到点(或已过期)就排一个零延迟的结账;没有攒东西就不排。 */
  private armDigestTimer(): void {
    if (this.currentMode() !== 'digest' || this.digest.empty) return;
    const due = this.digest.startedAtMs + Math.max(1, Math.round(this.currentDigestMinutes() * 60_000));
    if (this.digestTimer) clearTimeout(this.digestTimer);
    this.digestTimer = setTimeout(() => {
      this.digestTimer = null;
      void this.settleDigest();
    }, Math.max(0, due - Date.now()));
  }

  private clearDigestTimer(): void {
    if (this.digestTimer) {
      clearTimeout(this.digestTimer);
      this.digestTimer = null;
    }
  }

  /**
   * 结账:把这一窗折成一份摘要推给她。空账本返回(群里有动静才有摘要)。
   *
   * 摘要事件**不带 meta.conv**:它不是任何一个会话里的一条消息,于是投递策略把它
   * 当普通事件放行;带 conv 的话它会被自己的模式重新压回账本,永远投不出去。
   */
  private async settleDigest(trigger: 'flush' | 'debounce' = 'flush'): Promise<void> {
    this.clearDigestTimer();
    if (this.currentMode() === 'sleep') {
      this.discardDigest();
      return;
    }
    const snapshot = this.digest.take();
    if (!snapshot.entries.length) return;
    this.digestWindow = { discarded: false };
    const host = this.host;
    if (!host) return;
    const text = renderDigest(snapshot.entries, {
      labelOf: (conv) => this.groupName(conv.id),
      timeOf: (ts) => shortTime(this.timezone, new Date(ts)),
      clock: (ms) => shortTime(this.timezone, new Date(ms)),
      fromMs: snapshot.fromMs,
      toMs: snapshot.toMs,
      droppedOldest: snapshot.droppedOldest,
    });
    try {
      await host.pushEvent(
        {
          type: 'qq.digest',
          ts: nowIso(this.timezone),
          source: EVENT_SOURCE,
          text,
          meta: {
            digest: {
              count: snapshot.entries.length + snapshot.droppedOldest,
              groups: [...new Set(snapshot.entries.map((e) => e.conv.id))],
              minutes: this.currentDigestMinutes(),
            },
          },
        },
        { trigger },
      );
    } catch (e) {
      this.log.warn('压缩摘要投递失败', { err: String(e) });
    }
  }

  /** 被动识图在视觉服务可用时启用；识图描述写入事件库作为可检索记忆。 */
  private passiveEnabled(): boolean {
    return !!this.vision;
  }

  /**
   * 去重预判在消息渲染前就有结果时,直接内联进这条消息(不走占位+异步事件)。
   * meta 来自 VisionService.precheckDup：dup_of 表示命中去重，ok=false 表示下载失败。
   */
  private inlineVisionText(
    id: string,
    gifMark: string,
    meta: Record<string, unknown>,
    label = '图片',
  ): string {
    if (meta.dup_of) {
      const dup = String(meta.dup_of);
      const name = this.visionDuplicateName(id);
      return `[${label} ${id}${gifMark}，与 ${dup} 是同一张图，已识别过;${name};要看用 qq2_get_image("${id}")]`;
    }
    return `[${label} ${id}${gifMark} 识别失败]`;
  }

  /** 异步识图事件里的重复图:英文那句后面补上她自己的标签与取回入口。 */
  private visionDuplicateText(text: string, meta: Record<string, unknown>): string {
    const id = typeof meta.image_id === 'string' ? meta.image_id : '';
    return `${text}\n(${this.visionDuplicateName(id)};要看用 qq2_get_image("${id}"))`;
  }

  private visionDuplicateName(id: string): string {
    const tag = this.labels?.formatForMessage(this.vision?.imageHash(id));
    const name = this.vision?.filename(id);
    return tag ?? (name ? `文件名:${name}` : '还没贴标签');
  }

  /** 这个会话要不要自动把新图挂进上下文。私聊始终挂;群聊看每群开关,缺省挂。 */
  private shouldAttachImages(conv: Conv): boolean {
    if (conv.kind !== 'group') return true;
    return this.attachImages ? this.attachImages(conv.id) : true;
  }


  /** 当前监听集合(web面板读取用) */
  getWatched(): { groups: number[]; privates: number[] } {
    return { groups: [...this.watchedGroups], privates: [...this.watchedPrivates] };
  }

  /**
   * 连接与身份快照(web「QQ 接入」控制台的连接状态卡数据源)。
   * 断线期间 connected=false,但 selfId/群名沿用上次身份;私聊名字随消息填充。
   */
  getConnection(): {
    connected: boolean;
    selfId: number | null;
    nickname: string;
    groups: Array<{ id: number; name: string; card: string }>;
    privates: Array<{ id: number; name: string }>;
  } {
    const idn = this.driver?.identity;
    return {
      connected: this.driver?.connected ?? false,
      selfId: idn?.selfId ?? null,
      nickname: idn?.nickname ?? '',
      groups: [...this.watchedGroups].map((id) => {
        const g = idn?.groups.get(id);
        return { id, name: g?.groupName ?? String(id), card: g?.card ?? '' };
      }),
      privates: [...this.watchedPrivates].map((id) => ({
        id,
        name: this.nameByUserId.get(String(id)) ?? '',
      })),
    };
  }

  /**
   * 热改监听集合(roster 里 enabled 的子集)。新群的身份在下次重连(或已连接时
   * 的后台刷新)时补齐;私聊名字随后续消息自然填充。进入/离开监听的每个 id
   * 各推一条 qq.watch 事件——监听名单变化属于环境事件,不静默修改。
   */
  setWatched(groups: number[], privates: number[]): void {
    const oldGroups = this.watchedGroups;
    const oldPrivates = this.watchedPrivates;
    const newGroups = new Set(groups.filter((g) => Number.isFinite(g)));
    const newPrivates = new Set(privates.filter((p) => Number.isFinite(p)));

    for (const id of oldGroups) {
      if (newGroups.has(id)) continue;
      this.groupWatches.delete(id);
      this.countBatches?.discard(id);
    }
    for (const id of newGroups) if (!oldGroups.has(id)) this.groupWatches.set(id, Symbol());
    this.watchedGroups = newGroups;
    this.watchedPrivates = newPrivates;
    this.cachedDynamicContext = undefined;
    this.driver?.setGroups([...newGroups]);
    this.log.info('监听配置已更新', {
      groups: [...newGroups],
      privates: [...newPrivates],
    });

    this.announceWatchDiff('group', oldGroups, newGroups);
    this.announceWatchDiff('private', oldPrivates, newPrivates);
  }

  /** 推送监听集合的差集通知:每个进入/离开监听的id各一条qq.watch事件 */
  private announceWatchDiff(kind: 'group' | 'private', before: Set<number>, after: Set<number>): void {
    if (!this.host) return;
    for (const id of after) if (!before.has(id)) this.pushWatchEvent(kind, id, true);
    for (const id of before) if (!after.has(id)) this.pushWatchEvent(kind, id, false);
  }

  private pushWatchEvent(kind: 'group' | 'private', id: number, joined: boolean): void {
    const host = this.host!;
    const label = kind === 'group' ? `群(群号${id})` : `私聊(QQ号${id})`;
    host.pushEvent({
      type: 'qq.watch',
      ts: nowIso(this.timezone),
      source: EVENT_SOURCE,
      text: `[系统] ${label} ${joined ? '已加入监听' : '已从监听移除'}`,
      senderKey: String(id),
      meta: { conv: { kind, id } },
    }).catch((e) => host.log.warn('事件投递失败', { err: String(e) }));
  }


  /**
   * 会话清单、自身账号、当前群聊模式(含压缩窗口)几个洞。措辞(含"下面是你正在参与的会话:"那句和
   * 两条降级文案)全在 ENV_PROMPT.md 里,这里只算值。
   *
   * 三态,中间那态是有意的:**掉线时沿用断线前的群名快照**。若把群名换成"未知",
   * 整段前缀内容就变了,前缀缓存全部失效、下一次调用要重新 prefill 一整份 system。
   * 为省这个钱才留着旧快照——别当成可以顺手简化掉的分支。
   *
   * 模式也在这一段里:她得能从环境提示词里看见自己现在在哪一档(否则切了也说不清)。
   * 代价是切模式会让前缀重建一次——模式切换很稀,值得。
   */
  envPromptVars(): Record<string, string> {
    const idn = this.driver?.identity;
    const minutes = this.currentDigestMinutes();
    const curMode = this.currentMode();
    const mode = curMode === 'digest'
      ? `${MODE_LABEL.digest}(digest, 每 ${minutes} 分钟一份摘要)`
      : curMode === 'count'
        ? this.countLabel()
        : `${MODE_LABEL[curMode]}(${curMode})`;
    const delimiter = sendSplitDelimiter(this.cfg.split);
    const split = this.cfg.split?.enabled === false
      ? '自动拆句已关闭，草稿会整段发出。'
      : delimiter === undefined
        ? '草稿会在换行和句末标点处自动拆分。自然地写出完整草稿即可。'
        : delimiter === '\n'
          ? '用真正的换行划分 QQ 消息。其余标点保留在原段。'
          : '用分隔符 ' + JSON.stringify(delimiter) + ' 划分 QQ 消息。其余标点保留在原段。'
            + '裸链接后留一个空格，再写正文或分隔符。例如 '
            + JSON.stringify('https://example.com/docs 先看说明' + delimiter + '再聊') + '，或 '
            + JSON.stringify('https://example.com/docs ' + delimiter + '再聊') + '。'
            + '链接紧贴正文或分隔符时，用尖括号包住网址。例如 '
            + JSON.stringify('<https://example.com/docs>先看说明' + delimiter + '再聊') + '。';
    const vars = { 'qq.mode': mode, 'qq.digest': String(minutes), 'qq.split': split };
    if (!idn && this.cachedDynamicContext !== undefined) {
      return {
        ...vars,
        'qq.conversations': this.cachedDynamicContext,
        'qq.identity': '',
      };
    }
    const lines: string[] = [];
    for (const gid of this.watchedGroups) {
      const g = idn?.groups.get(gid);
      lines.push(
        g
          ? `- 群「${g.groupName}」(群号${gid});你在这个群的昵称是「${g.card}」`
          : `- 群(群号${gid});群信息尚未就绪`,
      );
    }
    if (this.watchedPrivates.size > 0) {
      const names = [...this.watchedPrivates].map((uid) => {
        const n = this.nameByUserId.get(String(uid));
        return n ? `${n}(${uid})` : String(uid);
      });
      lines.push(`- 私聊:${names.join('、')}`);
    }
    const conversations = lines.join('\n');
    if (idn) this.cachedDynamicContext = conversations;
    return {
      ...vars,
      'qq.conversations': conversations,
      'qq.identity': idn ? `你的QQ号是${idn.selfId}。` : '',
    };
  }

  /** 控制台声明与面板 RPC 统一委托给 `world-console.ts`。 */
  private consoleContext(): ConsoleContext {
    return {
      envPromptFile: ENV_PROMPT_FILE,
      getVoiceCfg: () => this.cfg.voice,
      gate: this.gate,
      voiceCredential: this.voiceCredential,
      vision: this.vision,
      images: this.images,
      files: this.files,
      host: () => this.host,
      log: () => this.log,
      getConnection: () => this.getConnection(),
      currentMode: () => this.currentMode(),
      countLabel: () => this.countLabel(),
      currentDigestMinutes: () => this.currentDigestMinutes(),
    };
  }

  webUi(): WorldWebUiDecl {
    return buildWebUiDecl(this.consoleContext());
  }


  async start(host: WorldHost): Promise<void> {
    // 一切推送都从这层走:群事件按当前模式决定投递还是仅落库(见 modeAwareHost)。
    // 其余 host 成员(store / log / modelFacts / drainPendingEvents…)也经包装透传。
    const batches = new CountBatches(host, this.timezone, () => this.currentCount(), () => this.currentMode() === 'count');
    this.countBatches = batches;
    for (const id of this.watchedGroups) this.groupWatches.set(id, Symbol());
    this.host = modeAwareHost(host, () => this.currentMode(), {
      captureWatch: group => this.captureWatch(group),
      onCount: (event, stored, group) => {
        if (this.countBatches !== batches || this.mode === 'sleep' || !this.watchedGroups.has(group)) return;
        if (event.type === 'qq.message' && this.isRecalled({ kind: 'group', id: group }, String(event.meta?.message_id))) return;
        batches.add(group, event, stored);
        if (this.mode !== 'count') void batches.flush(group);
      },
      beforeWake: group => batches.flush(group, 'piggyback'),
      onAccumulate: (event, conv) => this.accumulateDigest(event, conv),
    });
    this.log = host.log;
    this.images?.setLogger(this.log.child('images'));
    this.files?.setLogger(this.log.child('files'));
    // 外挂视觉的用量自愿上报进 core 的成本账(不报就在成本页看不到)
    this.vision?.setUsageSink((usage, model) =>
      host.reportUsage(usage, { model, label: 'QQ2World·辅助视觉' }),
    );
    this.rebuildMaps();

    const driver = new OneBotDriver({
      wsUrl: this.cfg.wsUrl,
      groups: [...this.watchedGroups],
      token: this.cfg.token,
      log: this.log.child('driver'),
      reconnectBaseMs: this.cfg.reconnectBaseMs,
      reconnectMaxMs: this.cfg.reconnectMaxMs,
      apiTimeoutMs: this.cfg.apiTimeoutMs,
      heartbeatIntervalMs: this.cfg.heartbeatIntervalMs,
    });
    this.driver = driver;
    driver.onEvent((ev) => this.handleEvent(ev));
    driver.onReady(() => {
      const confirmed = driver.confirmedSelfId;
      if (confirmed !== undefined) this.backfillPendingSelfSentIds(confirmed);
      this.envPromptVars(); // 为副作用调用:趁 identity 在,把群名快照存进缓存
      this.log.info('身份就绪', { context: this.cachedDynamicContext });
    });
    await driver.start();
  }

  /** 动态查询当前端点识图能力（换模型端点时热生效，不再在启动期冻死）。 */
  private currentImagePolicy(): ImageRenderPolicy {
    return makeImagePolicy(!!this.vision || (this.host?.modelFacts.accepts('image/png') ?? false));
  }

  /** 判定当前事件所属账号：优先使用事件自带的 self_id，缺失时再回落到当前连接已确认的账号（绝不复用旧连接缓存）。 */
  private resolveSelfId(ev?: { self_id?: unknown } | Record<string, unknown>): number {
    const raw = ev && 'self_id' in ev ? ev.self_id : undefined;
    const fromEvent = Number(raw);
    if (Number.isFinite(fromEvent) && fromEvent > 0) return fromEvent;
    const confirmed = this.driver?.confirmedSelfId;
    if (typeof confirmed === 'number' && Number.isFinite(confirmed) && confirmed > 0) {
      return confirmed;
    }
    return -1;
  }

  /** 将本次连接尚未拿到账号时发出的消息回填实际作者，同时清理旧连接残留项。 */
  private backfillPendingSelfSentIds(selfId: number): void {
    const driver = this.driver;
    if (!driver || !Number.isFinite(selfId) || selfId <= 0) return;
    const seq = driver.connectionSeq;
    for (const [mid, sentSeq] of this.pendingSelfSentIds) {
      if (sentSeq === seq) {
        const known = this.knownMessages.get(mid);
        if (known && !known.senderId) known.senderId = String(selfId);
      }
      this.pendingSelfSentIds.delete(mid);
    }
  }

  private recallKey(conv: Conv, messageId: number | string): string {
    return `${conv.kind}:${conv.id}:${String(messageId)}`;
  }

  private markRecalled(conv: Conv, messageId: number | string): void {
    const key = this.recallKey(conv, messageId);
    this.recalledMessages.add(key);
    if (this.recalledMessages.size > 500) {
      const oldest = this.recalledMessages.values().next().value;
      if (oldest !== undefined) this.recalledMessages.delete(oldest);
    }
  }

  private isRecalled(conv: Conv, messageId: number | string): boolean {
    return this.recalledMessages.has(this.recallKey(conv, messageId));
  }

  async stop(): Promise<void> {
    // 停之前把压缩窗口的计时器撤掉:进程退出时欠着的一个 setTimeout 会把结账推迟到
    // 下一次启动之后,而那时账本已经空了 —— 留着只会是噪音。
    this.clearDigestTimer();
    this.discardDigest();
    this.groupWatches.clear();
    this.countBatches?.close(true);
    this.countBatches = undefined;
    await this.driver?.stop();
  }

  /** 测试/联调辅助:等驱动连接并完成身份初始化 */
  waitReady(timeoutMs = 10000): Promise<void> {
    if (!this.driver) return Promise.reject(new Error('World 未启动'));
    return this.driver.waitReady(timeoutMs);
  }

  /** 每轮起点调用:上一轮未确认的草稿作废(起草-确认门的"默认擦除") */
  /** 一轮自然收束:未确认的草稿只在本轮内有效。draft 屏障后紧接的 user 事件仍属同一轮,不在这里作废。 */
  onTurnEnded(): void {
    this.discardPendingDraft();
  }

  discardPendingDraft(): void {
    if (this.pendingDraft) {
      this.log.debug('未确认的草稿已作废');
      this.pendingDraft = null;
    }
  }


  private handleEvent(ev: OneBotEvent): void {
    const host = this.host;
    if (!host) return;

    if (ev.post_type === 'message') {
      if (ev.message_type === 'group' && ev.group_id !== undefined) {
        if (this.watchedGroups.has(Number(ev.group_id))) {
          this.enqueueMessage(ev as unknown as OneBotGroupMessage, {
            kind: 'group',
            id: Number(ev.group_id),
          });
        }
        return;
      }
      if (ev.message_type === 'private' && ev.user_id !== undefined) {
        if (this.watchedPrivates.has(Number(ev.user_id))) {
          this.enqueueMessage(ev as unknown as OneBotGroupMessage, {
            kind: 'private',
            id: Number(ev.user_id),
          });
        }
        return;
      }
      return; // 其他消息类型丢弃
    }

    if (ev.post_type === 'notice') {
      if (ev.group_id === undefined) {
        // 私聊戳一戳：监听名单内的私聊对象戳过来也收
        if (ev.notice_type === 'notify' && ev.sub_type === 'poke' && ev.user_id !== undefined) {
          const uid = Number(ev.user_id);
          if (this.watchedPrivates.has(uid)) void this.handlePoke(ev, { kind: 'private', id: uid });
        }
        return;
      }
      if (!this.watchedGroups.has(Number(ev.group_id))) return;
      const gid = Number(ev.group_id);
      switch (ev.notice_type) {
        case 'group_recall':
          this.handleRecall(ev, gid);
          return;
        case 'group_increase':
          this.handleMemberChange(ev, gid, 'join');
          return;
        case 'group_decrease':
          this.handleMemberChange(ev, gid, 'leave');
          return;
        case 'group_msg_emoji_like':
          this.handleEmojiLike(ev, gid);
          return;
        case 'notify':
          if (ev.sub_type !== 'poke') return;
          if (this.currentMode() === 'count') {
            const conv = { kind: 'group', id: gid } as const;
            const valid = this.captureWatch(gid);
            this.enqueueConversation(conv, async () => {
              if (valid()) await this.handlePoke(ev, conv);
            });
          } else {
            void this.handlePoke(ev, { kind: 'group', id: gid });
          }
          return;
        default:
          return;
      }
    }
    // request(好友/加群请求)/meta_event(心跳)全部丢弃
  }

  /**
   * 按会话入队消息:同一会话内保序，不同群聊与私聊并行处理，互不排队。
   * 单条消息内部出错不冲垮后续消息——记录日志,链继续往下走。
   */
  private enqueueMessage(msg: OneBotGroupMessage, conv: Conv): void {
    // 睡眠时收到的普通群消息不能因排队或下载期间切换模式而补投。
    const receivedAtMs = Date.now();
    const arrivedAsleep = conv.kind === 'group' && this.currentMode() === 'sleep';
    const watchValid = conv.kind === 'group' ? this.captureWatch(conv.id) : () => true;
    this.enqueueConversation(conv, () => this.handleMessage(msg, conv, arrivedAsleep, receivedAtMs, watchValid));
  }

  private captureWatch(group: number): () => boolean {
    const watch = this.groupWatches.get(group);
    return () => watch !== undefined && watch === this.groupWatches.get(group);
  }

  private enqueueConversation(conv: Conv, work: () => Promise<void>): void {
    const key = `${conv.kind}:${conv.id}`;
    const prev = this.convChains.get(key) ?? Promise.resolve();
    const next = prev
      .then(work)
      .catch((e) => {
        this.log.error('消息处理异常', { err: String(e), conv });
      });
    this.convChains.set(key, next);
    void next.finally(() => {
      if (this.convChains.get(key) === next) this.convChains.delete(key);
    });
  }

  private async handleMessage(
    msg: OneBotGroupMessage, conv: Conv, arrivedAsleep: boolean, receivedAtMs: number, watchValid: () => boolean,
  ): Promise<void> {
    const host = this.host!;
    const idn = this.driver?.identity;
    const selfId = this.resolveSelfId(msg);
    if (selfId > 0) this.backfillPendingSelfSentIds(selfId);

    // 自己账号的回声消息丢弃(自己说的话由 confirm(send) 回录 qq.self)
    if (selfId > 0 && Number(msg.user_id) === selfId) return;

    const senderKey = String(msg.user_id);
    const displayName = msg.sender?.card || msg.sender?.nickname || senderKey;
    this.nameByUserId.set(senderKey, displayName);

    /** 这个会话要不要把新图的字节挂进上下文;重复图无论如何都不挂。 */
    const attachAllowed = this.shouldAttachImages(conv);
    // 按条数时先交正文和占位，慢媒体走已有补发路径，避免阻塞本群的首条计时和点名。
    const deferMedia = conv.kind === 'group' && this.currentMode() === 'count';

    // 图片渲染策略(外挂视觉,群/私聊同处理)。被动开启时,每张图先做一次限时的
    // 内容去重预判(下载+算hash+查重复,不跑VLM);时限内出结果(命中或下载失败)
    // 则直接内联进消息,跳过占位与异步qq.vision事件,否则显示占位符。
    const collected: Array<{ id: string; url: string }> = [];
    const earlyResolved: Array<{ text: string; meta: Record<string, unknown> } | null> = [];
    /** 取图库那条路的结果(与 earlyResolved 对应同一次 renderImage 调用;两者只会用一个) */
    const imageResults: Array<PrecheckResult | null> = [];
    let renderImage: ImageRenderPolicy;
    let renderJsonCard: JsonCardRenderPolicy;
    if (this.vision) {
      const vision = this.vision;
      const passive = this.passiveEnabled();
      const items = (msg.message ?? [])
        .filter((seg) => seg.type === 'image')
        .map((seg) => {
          const data = seg.data ?? {};
          const url = extractImageUrl(data);
          const gif = looksLikeGif(data);
          return { url, gif, id: vision.registerImage(url, { gif, name: extractImageName(data) }) };
        });
      const precheck =
        !deferMedia && passive && items.length
          ? await Promise.all(items.map((it) => vision.precheckDup(it.id)))
          : items.map(() => null);

      let idx = 0;
      renderImage = () => {
        const it = items[idx];
        const early = precheck[idx];
        idx++;
        collected.push({ id: it.id, url: it.url });
        earlyResolved.push(early);
        const gifMark = it.gif ? '(GIF)' : '';
        if (early) {
          const text = this.inlineVisionText(it.id, gifMark, early.meta);
          const newAndOk = !early.meta.dup_of && early.meta.ok !== false;
          return !attachAllowed && newAndOk ? withNote(text, attachOffNote(it.id)) : text;
        }
        return passive
          ? `[图片 ${it.id}${gifMark} 正在载入VLM理解中...]`
          : `[图片 ${it.id}${gifMark}]`;
      };

      // JSON 卡片封面复用图片的去重预判与被动识图路径；下载失败由识别失败分支呈现。
      const cardItems = (msg.message ?? [])
        .filter((seg) => seg.type === 'json')
        .map((seg) => {
          const info = parseJsonCard(seg.data ?? {});
          return {
            ...info,
            id: info.previewUrl ? vision.registerImage(info.previewUrl, { gif: false }) : undefined,
          };
        });
      const cardPrecheck =
        !deferMedia && passive && cardItems.some((it) => it.id)
          ? await Promise.all(cardItems.map((it) => (it.id ? vision.precheckDup(it.id) : null)))
          : cardItems.map(() => null);

      let cIdx = 0;
      renderJsonCard = () => {
        const it = cardItems[cIdx];
        const early = cardPrecheck[cIdx];
        cIdx++;
        const cardText = renderJsonCardText(it);
        if (!it.id) return cardText;
        collected.push({ id: it.id, url: it.previewUrl! });
        earlyResolved.push(early);
        if (early) return `${cardText} ${this.inlineVisionText(it.id, '', early.meta, '封面')}`;
        return passive
          ? `${cardText} [封面 ${it.id} 正在载入VLM理解中...]`
          : `${cardText} [封面 ${it.id}]`;
      };
    } else if (this.images) {
      // 取图库那条路(不开辅助视觉:下载、落盘、按原图 SHA-256 查重)。
      const images = this.images;
      const items = (msg.message ?? [])
        .filter((seg) => seg.type === 'image')
        .map((seg) => {
          const data = seg.data ?? {};
          const url = extractImageUrl(data);
          const gif = looksLikeGif(data);
          return { url, gif, id: images.register(url, { gif, name: extractImageName(data) }) };
        });
      // 有时限的取回:时限内做完就把结论内联进这条消息(字节同时作为附件挂上去),
      // 没做完先给占位符,结果作为单独的 qq.image 事件随后到(见下面的收尾块)。
      const early = !deferMedia && items.length
        ? await Promise.all(items.map((it) => images.precheckWithin(it.id, this.cfg.images?.waitMs ?? 2500)))
        : [];
      let idx = 0;
      renderImage = () => {
        const it = items[idx];
        const done = early[idx];
        idx++;
        collected.push({ id: it.id, url: it.url });
        imageResults.push(done);
        if (!done) return images.placeholder(it.id, it.gif);
        const newAndOk = !done.record.dupOf && !done.record.failedReason;
        if (attachAllowed && done.preview) return withNote(done.text, gifPreviewNote(done.preview.motion));
        return !attachAllowed && newAndOk ? withNote(done.text, attachOffNote(it.id)) : done.text;
      };
      // 分享卡片的封面**不取**:那是链接预览图,但保留卡片里的来源/标题/链接。
      renderJsonCard = (info) => renderJsonCardText(info);
    } else {
      const policy = this.currentImagePolicy();
      renderImage = policy;
      renderJsonCard = (info) => {
        const cardText = renderJsonCardText(info);
        return info.previewUrl ? `${cardText} ${policy({ url: info.previewUrl })}` : cardText;
      };
    }

    const activeIdn = idn && idn.selfId === selfId ? idn : undefined;
    const selfName =
      conv.kind === 'group'
        ? activeIdn?.groups.get(conv.id)?.card || activeIdn?.nickname || '你'
        : activeIdn?.nickname || '你';

    const replySeg = (msg.message ?? []).find((s) => s.type === 'reply');
    const uncapturedReplyId = replySeg ? String(replySeg.data?.id ?? '').trim() : '';
    const knownReply = uncapturedReplyId ? this.knownMessages.get(uncapturedReplyId) : undefined;
    const knownReplyInConv = !!knownReply && sameConversation(knownReply.conv, conv);
    const isUncapturedReply = !!uncapturedReplyId && !knownReply;
    // 若消息已在记录里但缺少作者 QQ 号（如登录后尚未拿到 selfId 时发出并经重启加载），仍通过 get_msg 补判作者。
    const needAuthorFallback = knownReplyInConv && !knownReply.senderId;
    const needReplyLookup = isUncapturedReply || needAuthorFallback;
    const driver = this.driver;
    const replyLookup = needReplyLookup && driver
      ? this.fetchUncapturedReply(driver, uncapturedReplyId, selfId)
      : undefined;

    const inbound = await this.prepareInboundFiles(msg, conv, deferMedia);
    const asr = this.cfg.asr ?? ASR_DEFAULTS;
    const recordCount = msg.message?.filter((seg) => seg.type === 'record').length ?? 0;
    const voice = asr.enabled && driver && recordCount > 0
      ? transcribeVoice(driver, msg.message_id, asr.timeoutMs)
      : undefined;
    // OneBot 只按消息号返回一份文字。多段语音的结果随整条消息补发，避免认错语音段。
    const inlineVoice = !deferMedia && voice && recordCount === 1;
    const transcript = inlineVoice ? await withTimeout(voice, (this.cfg.files ?? FILES_DEFAULTS).waitMs) : null;

    const rendered = renderIncoming(inbound.patched, {
      selfId,
      selfName,
      timezone: this.timezone,
      convLabel: this.convLabel(conv),
      knowsMessage: (mid) => this.knownMessages.has(String(mid)),
      isSelfMessage: (mid) => {
        if (selfId <= 0) return false;
        const known = this.knownMessages.get(String(mid));
        return !!known && sameConversation(known.conv, conv) && known.senderId === String(selfId);
      },
      nameOf: (qq) => this.nameByUserId.get(qq),
      renderImage,
      renderJsonCard,
      recordText: inlineVoice ? (transcript ?? '[语音 · 正在转写…]') : undefined,
    });
    const { text, heading, mentionedSelf } = rendered;

    const when =
      typeof msg.time === 'number' ? new Date(msg.time * 1000) : new Date();
    // 去重预判阶段已经拿到字节的图随这条消息落库(她因此有句柄可以存、可以转发);
    // 还在下载/识别中的图随稍后的 qq.vision 事件落库。
    const blobs: BlobInput[] = [];
    if (this.vision) {
      for (let i = 0; i < collected.length; i++) {
        if (!earlyResolved[i]) continue;
        // 重复图与「本群只看文字」都不交字节;编号还在,要看再 qq2_get_image。
        if (!attachAllowed || earlyResolved[i]!.meta.dup_of) continue;
        const got = await this.vision.getDisplayImage(collected[i].id).catch(() => null);
        if (got) {
          blobs.push(...imageAttachments(collected[i].id, got.buffer, got.mime, got.preview, got.motion));
          if (got.preview) {
            const orig = await this.vision.getImageBytes(collected[i].id).catch(() => null);
            if (orig) blobs.push(gifOriginalAttachment(collected[i].id, orig.buffer, this.vision.filename(collected[i].id)));
          }
        }
      }
    } else if (this.images) {
      // 取图库里赶在时限内拿到的字节随这条消息一起落库:她因此有句柄,能存进自己的 blobs/。
      // GIF 会同时附分帧图（给模型看）和原 GIF 二进制句柄（供 save_blob 保存或转发）。
      // 同一份文件已经见过、或这个群关掉了自动看图,就不挂字节。
      for (let i = 0; i < collected.length; i += 1) {
        const done = imageResults[i];
        if (!done?.bytes) continue;
        if (!attachAllowed || done.record.dupOf) continue;
        blobs.push(...imageAttachments(collected[i].id, done.preview?.overview ?? done.bytes,
          done.preview ? 'image/png' : (done.mime ?? 'image/jpeg'), !!done.preview, done.preview?.motion));
        if (done.preview) {
          blobs.push(gifOriginalAttachment(collected[i].id, done.bytes, this.images.filename(collected[i].id)));
        }
      }
    }
    // 仅群聊可能被压下。待判定的引用暂不进摘要，确认引用自己时再连同正文唤醒。
    const mode = arrivedAsleep ? 'sleep' : this.currentMode();
    const plan = planDelivery(mode, conv, { mention: mentionedSelf });
    // 按条数时先计入正文。若异步查明引用了自己，点名会带上仍在等待的整批。
    const deferredMode = !plan.deliver && !plan.count && replyLookup ? mode : undefined;
    const recalled = this.isRecalled(conv, msg.message_id);
    const wakeState: WakeState = {
      watchValid,
      mentioned: conv.kind === 'group' && mentionedSelf && !recalled,
      archiveOnly: !watchValid() || recalled || (!plan.deliver && mode === 'sleep'),
      digestWindow: plan.accumulate ? (deferredMode ? this.pendingDigest : this.digestWindow) : undefined,
    };
    // 私聊照常合批;群里被@或引用回复她时立即投递
    const trigger = wakeState.mentioned ? 'flush' as const : 'debounce' as const;
    const messageRef = {
      conv,
      message_id: msg.message_id,
      ...(wakeState.mentioned ? { [MENTION_META_KEY]: true } : {}),
    };
    const msgEvent: PushedEvent = {
      type: 'qq.message',
      ts: nowIso(this.timezone, when),
      source: EVENT_SOURCE,
      text,
      senderKey,
      meta: {
        ...messageRef,
        ...(plan.count ? { receivedAtMs } : {}),
        user_id: msg.user_id,
        sender_name: displayName,
      },
      ...(blobs.length ? { blobs } : {}),
    };
    const env = await host.pushEvent(
      msgEvent,
      wakeState.archiveOnly || deferredMode ? { deliver: false } : { trigger },
    );
    if (plan.count) wakeState.countWindow = this.countBatches?.pending(conv.id);
    this.knownMessages.set(String(msg.message_id), { conv, ts: env.ts, senderId: String(msg.user_id) });

    // 引用回复指向的消息不在索引里或作者未知:不阻塞当前消息链，异步查询原文与原作者。
    // 若原消息当前被睡眠/压缩压下，返回 replyGate 让已完成的慢补发暂存到归属确定后再投递。
    const replyGate: Promise<void> = replyLookup
      ? this.emitUncapturedReply(replyLookup, {
          rid: uncapturedReplyId,
          conv,
          ofMessageId: msg.message_id,
          triggeringText: text,
          triggeringBlobs: blobs,
          deferredMsgEvent: msgEvent,
          deferredMode,
          isUncaptured: isUncapturedReply,
          knownReply: knownReplyInConv ? knownReply : undefined,
          wakeState,
        })
      : Promise.resolve();
    // 所有补发共用同一判定。撤回可能在原消息投递后、补发完成前到达，优先于点名。
    const pushFollowUp: PushFollowUp = async (event) => {
      // 正文按攒批送出后也可能切入睡眠或压缩，此时补发仍要等引用归属明确。
      const current = this.currentMode();
      if (deferredMode || (replyLookup && conv.kind === 'group' && !wakeState.mentioned && current !== 'batch')) {
        await replyGate;
      }
      const archiveOnly = !watchValid() || wakeState.archiveOnly || wakeState.digestWindow?.discarded
        || wakeState.countWindow?.discarded || this.isRecalled(conv, msg.message_id);
      const mention = !archiveOnly && wakeState.mentioned;
      return host.pushEvent({
        ...event,
        ts: nowIso(this.timezone),
        source: EVENT_SOURCE,
        meta: { ...event.meta, conv, ofMessageId: msg.message_id, ...(mention ? { [MENTION_META_KEY]: true } : {}) },
      }, archiveOnly ? { deliver: false } : mention ? { trigger: 'flush' } : undefined);
    };

    // 图片:回填所属消息号,被动识图(理解闭合后作为qq.vision事件延迟到达)。
    // 已经被上面的去重预判内联进消息本身的图,不用再走这条异步路径。
    if (this.vision && collected.length) {
      collected.forEach((img, i) => {
        this.vision!.attachMessage(img.id, msg.message_id);
        if (this.passiveEnabled() && !earlyResolved[i]) {
          this.vision!.startPassive(img.id, (visionText, visionMeta) => {
            const isDup = !!visionMeta.dup_of;
            const attach = attachAllowed && !isDup;
            const text = isDup
              ? this.visionDuplicateText(visionText, visionMeta)
              : attachAllowed || visionMeta.ok === false
                ? visionText
                : withNote(visionText, attachOffNote(img.id));
            const display = attach ? this.vision!.getDisplayImage(img.id).catch(() => null) : Promise.resolve(null);
            void display.then(async (got) => {
              const eventBlobs: BlobInput[] = [];
              if (got) {
                eventBlobs.push(...imageAttachments(img.id, got.buffer, got.mime, got.preview, got.motion));
                if (got.preview) {
                  const orig = await this.vision!.getImageBytes(img.id).catch(() => null);
                  if (orig) eventBlobs.push(gifOriginalAttachment(img.id, orig.buffer, this.vision!.filename(img.id)));
                }
              }
              return pushFollowUp({
                type: 'qq.vision',
                text: got?.preview ? withNote(text, gifPreviewNote(got.motion)) : text,
                meta: visionMeta,
                ...(eventBlobs.length ? { blobs: eventBlobs } : {}),
              });
            }).catch((e) => host.log.warn('事件投递失败', { err: String(e) }));
          });
        }
      });
    }

    // 取图库:没赶在时限内取回的图,结果作为单独的 qq.image 事件到达。
    // 与视觉那条的 qq.vision 是同一个路子:先让消息本身出去,别让下载拖住投递。
    if (this.images && collected.length) {
      collected.forEach((img, i) => {
        this.images!.attachMessage(img.id, msg.message_id);
        if (imageResults[i]) return;
        void this.images!.resolve(img.id).then((got) => {
          const isDup = !!got.record.dupOf;
          const newAndOk = !isDup && !got.record.failedReason;
          const attach = attachAllowed && !isDup ? (got.preview?.overview ?? got.bytes) : undefined;
          const text = attach && got.preview
            ? withNote(got.text, gifPreviewNote(got.preview.motion))
            : attachAllowed || !newAndOk ? got.text : withNote(got.text, attachOffNote(img.id));
          const eventBlobs: BlobInput[] = [];
          if (attach) {
            eventBlobs.push(...imageAttachments(img.id, attach, got.preview ? 'image/png' : (got.mime ?? 'image/jpeg'), !!got.preview, got.preview?.motion));
            if (got.preview && got.bytes) {
              eventBlobs.push(gifOriginalAttachment(img.id, got.bytes, this.images!.filename(img.id)));
            }
          }
          return pushFollowUp({
            type: 'qq.image',
            text,
            meta: { message_id: msg.message_id, image_id: img.id },
            ...(eventBlobs.length ? { blobs: eventBlobs } : {}),
          });
        }).catch((e) => host.log.warn('事件投递失败', { err: String(e) }));
      });
    }

    // 转发的聊天记录:异步展开内容,不阻塞当前投递(同一套延迟到达风格)
    const forwardSeg = msg.message.find((s) => s.type === 'forward');
    if (forwardSeg) {
      const resId = String(forwardSeg.data?.id ?? '');
      if (resId && driver) {
        lookupForward(
          { host, driver, images: this.images, vision: this.vision },
          resId,
          msg.message_id,
          pushFollowUp,
        );
      }
    }

    // 文件/语音**没赶上时限**的:先让消息本身出去,内容稍后作为单独事件到达
    // (与 qq.image / qq.vision 同一个路子;语音那条的措辞里始终带「转写·可能有错」)。
    for (const id of inbound.deferredFiles) {
      const files = this.files;
      if (!files) break;
      void files
        .resolve(id)
        .then((got) => pushFollowUp({
          type: 'qq.file',
          text: got.rendered,
          meta: { message_id: msg.message_id, file_id: id },
        }))
        .catch((e) => host.log.warn('事件投递失败', { err: String(e) }));
    }
    if (voice && transcript === null) {
      void voice
        .then((got) => {
          const result = recordCount > 1 ? `[本条消息含多段语音，转写对应的语音段未知] ${got}` : got;
          return pushFollowUp({
            type: 'qq.transcript',
            text: `${heading} ${result}`,
            meta: { message_id: msg.message_id },
          });
        })
        .catch((e) => host.log.warn('事件投递失败', { err: String(e) }));
    }
  }

  /** 将文件段换成预览或占位（多个文件并发预取，避免串行卡住消息队列）。 */
  private async prepareInboundFiles(
    msg: OneBotGroupMessage,
    conv: Conv,
    deferMedia: boolean,
  ): Promise<{ patched: OneBotGroupMessage; deferredFiles: string[] }> {
    const files = this.files;
    const config = this.cfg.files ?? FILES_DEFAULTS;
    const deferredFiles: string[] = [];
    const segments = msg.message ?? [];
    if (!files || !config.enabled || !segments.some((s) => s.type === 'file')) {
      return { patched: msg, deferredFiles };
    }

    const patched = await Promise.all(
      segments.map(async (seg): Promise<Segment> => {
        if (seg.type !== 'file') return seg;
        const text = await this.inlineFile(files, conv, seg, deferredFiles, deferMedia ? 0 : config.waitMs);
        return { type: 'text', data: { text } };
      }),
    );
    return { patched: { ...msg, message: patched }, deferredFiles };
  }

  /** 一条文件的正文那一行;没赶上时限就先占位并把编号记下。 */
  private async inlineFile(
    files: FileLibrary,
    conv: Conv,
    seg: Segment,
    deferred: string[],
    waitMs: number,
  ): Promise<string> {
    const d = (seg.data ?? {}) as Record<string, unknown>;
    const name = String(d.file ?? d.name ?? '').trim();
    const sizeNum = Number(d.file_size);
    const fileId = String(d.file_id ?? '').trim();
    const url = typeof d.url === 'string' && d.url ? d.url : null;
    // 私聊 file 段**段里没有地址**(实测),所以 url 多半是 null,真正取址在 resolve 里做;
    // 群文件有时带 url,那就省一次往返。
    const id = files.register({
      name,
      size: Number.isFinite(sizeNum) && sizeNum >= 0 ? sizeNum : undefined,
      url,
      ref: {
        fileId,
        busid: Number(d.busid) || undefined,
        groupId: conv.kind === 'group' ? conv.id : undefined,
        isPrivate: conv.kind !== 'group',
      },
    });
    const got = waitMs > 0 ? await withTimeout(files.resolve(id), waitMs) : null;
    if (got) return got.rendered;
    deferred.push(id);
    const size = Number.isFinite(sizeNum) && sizeNum >= 0 ? formatBytes(sizeNum) : '大小未知';
    return `[文件 ${name || id} · ${size} · ${id} 正在取…]`;
  }

  /**
   * 引用回复的原消息不在 knownMessages 里(可能发生在开始关注这个会话
   * 之前,或跨重启丢失):尽力用标准动作 get_msg 取回原文。取到与否都追加一条
   * 系统事件说明情况;不在当前消息处理里同步等待,避免打乱事件的到达顺序
   * (与被动识图的延迟到达是同一套非阻塞风格)。
   */
  private async fetchUncapturedReply(
    driver: OneBotDriver,
    rid: string,
    selfId: number,
  ): Promise<
    | { ok: true; uid?: number; name: string; body: string; isSelf: boolean }
    | { ok: false; error: string }
  > {
    const midNum = Number(rid);
    try {
      const data = await driver.callApi('get_msg', { message_id: Number.isFinite(midNum) ? midNum : rid });
      const d = data as {
        sender?: { nickname?: string; card?: string; user_id?: number };
        message?: Segment[] | string;
      };
      const uid = d?.sender?.user_id;
      const isSelf = selfId > 0 && uid !== undefined && Number(uid) === selfId;
      const name = d?.sender?.card || d?.sender?.nickname || (uid !== undefined ? String(uid) : rid);
      const body = typeof d?.message === 'string' ? d.message : renderSegmentsPlain(d?.message ?? []);
      return { ok: true, uid, name, body, isSelf };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private emitUncapturedReply(
    lookup: Promise<
      | { ok: true; uid?: number; name: string; body: string; isSelf: boolean }
      | { ok: false; error: string }
    >,
    ctx: {
      rid: string;
      conv: Conv;
      ofMessageId: number | string;
      triggeringText: string;
      triggeringBlobs: BlobInput[];
      deferredMsgEvent: PushedEvent;
      deferredMode?: QQMode;
      isUncaptured: boolean;
      knownReply?: { conv: Conv; ts: string; senderId?: string };
      wakeState: WakeState;
    },
  ): Promise<void> {
    const host = this.host;
    if (!host) return Promise.resolve();
    return lookup.then(async (res) => {
      if (res.ok && res.uid !== undefined && ctx.knownReply && !ctx.knownReply.senderId) {
        ctx.knownReply.senderId = String(res.uid);
      }
      const recalled = this.isRecalled(ctx.conv, ctx.ofMessageId);
      const isSelfReply = res.ok && res.isSelf;
      const valid = ctx.wakeState.watchValid();
      const wake = valid && !recalled && (ctx.wakeState.mentioned || (isSelfReply && ctx.conv.kind === 'group'));
      if (wake) {
        ctx.wakeState.mentioned = true;
        ctx.wakeState.archiveOnly = false;
        ctx.wakeState.digestWindow = undefined;
        // 补查可能先于下一次热配置检查返回。先结算或丢弃旧批次，再判断是否需要补带新问题。
        if (ctx.wakeState.countWindow) this.currentMode();
        const includeTriggering = ctx.deferredMode !== undefined || !!ctx.wakeState.countWindow?.discarded;
        ctx.wakeState.countWindow = undefined;
        const baseText = ctx.isUncaptured
          ? res.ok
            ? `[系统] #${ctx.ofMessageId} 引用的消息不在你的记录里(未被捕获);查到的原文是 ${res.name}${res.uid !== undefined ? `(${res.uid})` : ''}: ${res.body}`
            : `[系统] #${ctx.ofMessageId} 引用的消息不在你的记录里(未被捕获),原文也没能取到:${res.error}`
          : `[系统] #${ctx.ofMessageId} 引用了你的消息 #${ctx.rid}`;
        const fullText = includeTriggering ? `${baseText}\n${ctx.triggeringText}` : baseText;
        try {
          await host.pushEvent({
            type: 'qq.reply.uncaptured',
            ts: nowIso(this.timezone),
            source: EVENT_SOURCE,
            text: fullText,
            meta: { conv: ctx.conv, message_id: ctx.rid, [MENTION_META_KEY]: true },
            ...(includeTriggering && ctx.triggeringBlobs.length ? { blobs: ctx.triggeringBlobs } : {}),
          }, { trigger: 'flush' });
        } catch (e) {
          host.log.warn('事件投递失败', { err: String(e) });
        }
        return;
      }

      // 未命中唤醒（引用他人 / 查询失败 / 原消息在查询期间已被撤回）：
      // 1) 若原消息已撤回或源自睡眠模式，锁定本条及迟到补发仅落库，不因期间切到攒批而漏投；
      // 2) 若原消息源自压缩模式且未撤回，按当前模式补进摘要或随已切出的攒批结算，绝不误删撤回通知。
      if (!valid || recalled || ctx.wakeState.countWindow?.discarded) {
        ctx.wakeState.archiveOnly = true;
      } else if (ctx.deferredMode === 'digest') {
        const nowMode = this.currentMode();
        if (nowMode === 'sleep' || ctx.wakeState.digestWindow?.discarded) {
          ctx.wakeState.archiveOnly = true;
        } else if (nowMode === 'digest') {
          ctx.wakeState.digestWindow = this.digestWindow;
          this.accumulateDigest(ctx.deferredMsgEvent, ctx.conv);
        } else {
          ctx.wakeState.digestWindow = undefined;
          // 查询期间由压缩切到攒批：将这条未唤醒的普通消息补结算出去，避免无声丢失。
          this.digest.push(ctx.deferredMsgEvent, ctx.conv);
          await this.settleDigest('debounce');
        }
      }

      if (!ctx.isUncaptured) return;
      const baseText = res.ok
        ? `[系统] #${ctx.ofMessageId} 引用的消息不在你的记录里(未被捕获);查到的原文是 ${res.name}${res.uid !== undefined ? `(${res.uid})` : ''}: ${res.body}`
        : `[系统] #${ctx.ofMessageId} 引用的消息不在你的记录里(未被捕获),原文也没能取到:${res.error}`;
      try {
        await host.pushEvent({
          type: 'qq.reply.uncaptured',
          ts: nowIso(this.timezone),
          source: EVENT_SOURCE,
          text: baseText,
          meta: { conv: ctx.conv, message_id: ctx.rid, ofMessageId: ctx.ofMessageId },
        }, ctx.wakeState.archiveOnly ? { deliver: false } : undefined);
      } catch (e) {
        host.log.warn('事件投递失败', { err: String(e) });
      }
    });
  }

  private handleRecall(ev: OneBotEvent, gid: number): void {
    const host = this.host!;
    const conv: Conv = { kind: 'group', id: gid };
    const userId = String(ev.user_id ?? '');
    const name = this.nameByUserId.get(userId) ?? userId;
    const mid = String(ev.message_id ?? '');
    if (mid) {
      this.markRecalled(conv, mid);
      this.countBatches?.recall(gid, mid);
    }
    const t = shortTime(this.timezone);
    const tail = this.knownMessages.has(mid) ? `一条消息(#${mid})` : '一条消息';
    host.pushEvent({
      type: 'qq.recall',
      ts: nowIso(this.timezone),
      source: EVENT_SOURCE,
      text: `[${this.convLabel(conv)} ${t}] ${name}(${userId}) 撤回了${tail}`,
      senderKey: userId,
      meta: { message_id: ev.message_id, conv },
    }).catch((e) => host.log.warn('事件投递失败', { err: String(e) }));
  }

  private handleMemberChange(ev: OneBotEvent, gid: number, kind: 'join' | 'leave'): void {
    const host = this.host!;
    const conv: Conv = { kind: 'group', id: gid };
    const userId = String(ev.user_id ?? '');
    const name = this.nameByUserId.get(userId) ?? userId;
    const verb = kind === 'join' ? '加入了群' : '退出了群';
    host.pushEvent({
      type: 'qq.member',
      ts: nowIso(this.timezone),
      source: EVENT_SOURCE,
      text: `[${this.convLabel(conv)} 系统] ${name}(${userId})${verb}`,
      senderKey: userId,
      meta: { user_id: ev.user_id, conv },
    }).catch((e) => host.log.warn('事件投递失败', { err: String(e) }));
  }

  private handleEmojiLike(ev: OneBotEvent, gid: number): void {
    const host = this.host!;
    const conv: Conv = { kind: 'group', id: gid };
    const userId = String(ev.user_id ?? '');
    const name = this.nameByUserId.get(userId) ?? userId;
    const mid = String(ev.message_id ?? '');
    const t = shortTime(this.timezone);
    const tail = this.knownMessages.has(mid) ? `给#${mid}贴了个表情` : '给一条消息贴了个表情';
    host.pushEvent({
      type: 'qq.emoji',
      ts: nowIso(this.timezone),
      source: EVENT_SOURCE,
      text: `[${this.convLabel(conv)} ${t}] ${name}(${userId}) ${tail}`,
      senderKey: userId,
      meta: { message_id: ev.message_id, conv },
    }).catch((e) => host.log.warn('事件投递失败', { err: String(e) }));
  }

  /**
   * 尽力从NapCat戳一戳notify的raw_info里拼出动作文案(如"戳了戳"/"拍了拍");
   * 不同协议端/版本这个字段形状不保证,取不到就退回通用"戳了戳"(防御性解析)。
   */
  private extractPokeAction(rawInfo: unknown): string {
    if (Array.isArray(rawInfo)) {
      const texts = rawInfo
        .map((seg) => (seg && typeof seg === 'object' ? (seg as Record<string, unknown>).txt : undefined))
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
      if (texts.length > 0) return texts.join('').trim();
    }
    return '戳了戳';
  }

  private async handlePoke(ev: OneBotEvent, conv: Conv): Promise<void> {
    const host = this.host!;
    const idn = this.driver?.identity;
    const selfId = this.resolveSelfId(ev);
    // 私聊戳一戳里部分协议端（如 SnowLuma）把会话对端放 user_id、把实际发起人放 sender_id
    const actorRaw = ev.sender_id ?? ev.user_id;
    const actorId = String(actorRaw ?? '').trim();
    const targetId = String(ev.target_id ?? '').trim();
    // 过滤 bot 自己发起的戳一戳回声，不误记成对方发起，更不误唤醒
    if (selfId > 0 && Number(actorId) === selfId) return;
    const pokedSelf = selfId > 0 && Number(targetId) === selfId;
    const name = this.nameByUserId.get(actorId) ?? actorId;
    const selfLabel = idn && idn.selfId === selfId && idn.nickname ? `${idn.nickname}(你)` : '你';
    const targetLabel =
      selfId > 0 && Number(targetId) === selfId
        ? selfLabel
        : `${this.nameByUserId.get(targetId) ?? targetId}(${targetId})`;
    const action = this.extractPokeAction(ev.raw_info);
    const t = shortTime(this.timezone);
    await host.pushEvent({
      type: 'qq.poke',
      ts: nowIso(this.timezone),
      source: EVENT_SOURCE,
      text: `[${this.convLabel(conv)} ${t}] ${name}(${actorId}) ${action} ${targetLabel}`,
      senderKey: actorId,
      meta: {
        user_id: actorRaw,
        target_id: ev.target_id,
        conv,
        ...(pokedSelf ? { [MENTION_META_KEY]: true } : {}),
      },
    }, pokedSelf ? { trigger: 'flush' } : undefined).catch((e) => host.log.warn('事件投递失败', { err: String(e) }));
  }

  /** 启动时从事件库meta重建 已记录消息索引 与 QQ号→称呼 映射 */
  private rebuildMaps(): void {
    const host = this.host!;
    const events = host.store.range({ source: EVENT_SOURCE });
    for (const e of events) {
      const mid = e.meta?.message_id;
      const conv = e.meta?.conv as Conv | undefined;
      // 只让原始消息事件（qq.self / qq.message）决定消息作者和时间，
      // 保留实际作者 QQ 号，既防止贴表情覆盖作者，也防止换号后引用旧号误唤醒新号。
      if (
        (e.type === 'qq.self' || e.type === 'qq.message') &&
        mid !== undefined &&
        conv &&
        (conv.kind === 'group' || conv.kind === 'private')
      ) {
        const rawAuthor = e.meta?.user_id ?? e.senderKey;
        const senderId =
          rawAuthor !== undefined && rawAuthor !== null && /^\d+$/.test(String(rawAuthor))
            ? String(rawAuthor)
            : undefined;
        this.knownMessages.set(String(mid), {
          conv: { kind: conv.kind, id: Number(conv.id) },
          ts: e.ts,
          ...(senderId ? { senderId } : {}),
        });
      }
      const uid = e.meta?.user_id;
      const name = e.meta?.sender_name;
      if (uid !== undefined && typeof name === 'string') {
        this.nameByUserId.set(String(uid), name);
      }
    }
    this.log.debug('映射重建完成', {
      messages: this.knownMessages.size,
      names: this.nameByUserId.size,
    });
  }


  private groupName(gid: number): string {
    return this.driver?.identity?.groups.get(gid)?.groupName ?? String(gid);
  }

  private convLabel(conv: Conv): string {
    return conv.kind === 'group' ? `群「${this.groupName(conv.id)}」` : '私聊';
  }

  private targetDesc(t: Conv): string {
    if (t.kind === 'group') return `群「${this.groupName(t.id)}」`;
    const n = this.nameByUserId.get(String(t.id));
    return n ? `私聊 ${n}` : `私聊 ${t.id}`;
  }

  /**
   * 解析发送目标:显式 to("group:群号"/"private:QQ号",数字寻址,不支持按群名/好友
   * 名匹配——昵称/群名可被随意改,QQ号才是稳定标识),或 to 省略时从 reply_to 引用
   * 的消息推断其所在会话(查 World 自己的消息索引,不经事件库)。
   */
  private resolveTarget(
    toArg: string | undefined,
    replyToMessageId: string | undefined,
  ): Conv | { error: string } {
    if (!toArg && replyToMessageId !== undefined) {
      const known = this.knownMessages.get(replyToMessageId);
      if (known) {
        const t = known.conv;
        // 会话可能已被移出监听名单,不能再往里发
        const watched =
          t.kind === 'group' ? this.watchedGroups.has(t.id) : this.watchedPrivates.has(t.id);
        if (!watched) {
          return { error: `the conversation of #${replyToMessageId} is no longer on the watch list` };
        }
        return t;
      }
      return { error: `no conversation found for #${replyToMessageId}; specify a recipient with to` };
    }
    if (!toArg) {
      return { error: 'specify a recipient: to="group:<id>" or "private:<id>", or use reply_to' };
    }
    const s = toArg.trim();
    const target = parseConversationAddress(s);
    if (target?.kind === 'group') {
      if (!this.watchedGroups.has(target.id)) {
        return { error: `group ${target.id} is not on the watch list` };
      }
      return target;
    }
    if (target?.kind === 'private') {
      if (!this.watchedPrivates.has(target.id)) {
        return { error: `QQ ${target.id} is not on the private watch list` };
      }
      return target;
    }
    return { error: `"${s}" is not a valid target; use to="group:<id>" or "private:<id>" (numeric QQ group/user id, not a name)` };
  }

  /**
   * 校验 reply_to 的平台 message_id 已被记录;是则原样用于引用回复。
   * 消息行首的 `#<message_id>` 直接表示该平台标识。
   */
  private resolveReplyMessageId(replyTo: unknown): { mid?: string } | { error: string } {
    if (replyTo === undefined || replyTo === null || replyTo === '') return {};
    const mid = String(replyTo).trim().replace(/^#/, '');
    if (!this.knownMessages.has(mid)) {
      return { error: `no recorded QQ message with id #${mid}; cannot quote-reply` };
    }
    return { mid };
  }

  /** 出站发送上下文，供 `world-send.ts` 与 `world-tools.ts` 共享。 */
  private sendContext(): SendContext {
    return {
      host: this.host!,
      driver: this.driver!,
      timezone: this.timezone,
      splitCfg: this.cfg.split,
      files: this.files,
      log: this.log,
      knownMessages: this.knownMessages,
      pendingSelfSentIds: this.pendingSelfSentIds,
      convLabel: (conv) => this.convLabel(conv),
      targetDesc: (target) => this.targetDesc(target),
      resolveTarget: (to, replyToId) => this.resolveTarget(to, replyToId),
    };
  }

  private async sendToTarget(target: Conv, opts: SendPartsOptions): Promise<string> {
    return (await this.sendParts(target, opts)).receipt;
  }

  private sendParts(target: Conv, opts: SendPartsOptions): Promise<SendResult> {
    return sendPartsToTarget(this.sendContext(), target, opts);
  }

  /**
   * 工具名一律 `qq2_` 起头；处理器实现拆分在 `world-tools.ts`，
   * 静态声明与顺序统一取自 `tool-decls.ts` (`QQ2_TOOL_DECLS`)。
   */
  tools(): ToolDef[] {
    return buildWorldTools({
      timezone: this.timezone,
      getVoiceCfg: () => this.cfg.voice,
      vision: this.vision,
      images: this.images,
      files: this.files,
      labels: this.labels,
      say: this.say,
      knownMessages: this.knownMessages,
      host: () => this.host,
      driver: () => this.driver,
      log: () => this.log,
      getPendingDraft: () => this.pendingDraft,
      setPendingDraft: (draft) => { this.pendingDraft = draft; },
      getSendingDraft: () => this.sendingDraft,
      setSendingDraft: (sending) => { this.sendingDraft = sending; },
      getLastSendReceipt: () => this.lastSendReceipt,
      setLastSendReceipt: (receipt) => { this.lastSendReceipt = receipt; },
      setMode: (mode, count) => this.setMode(mode, count),
      currentCount: () => this.currentCount(),
      currentDigestMinutes: () => this.currentDigestMinutes(),
      setDigestMinutes: (minutes) => this.setDigestMinutes(minutes),
      targetDesc: (target) => this.targetDesc(target),
      resolveTarget: (to, replyToId) => this.resolveTarget(to, replyToId),
      resolveReplyMessageId: (replyTo) => this.resolveReplyMessageId(replyTo),
      sendParts: (target, opts) => this.sendParts(target, opts),
      sendFile: (target, file) => sendFileToTarget(this.sendContext(), target, file),
    });
  }
}
