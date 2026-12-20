import logger from './logger';
import type { ImpulseResponsePlaybackOptions } from '../../shared/audio';
import { DEFAULT_PLAYER_VOLUME } from '../../shared/playback';

/**
 * 播放失败事件载荷（AE-P0-1）。
 *
 * 旧实现用 `new Event('error')` 派发失败，既没有 detail 也不是受信任事件，
 * 被 store 的 `!event.isTrusted && !event.detail` 守卫直接吞掉。现在统一用
 * `CustomEvent('error', { detail })` 携带可识别的失败信息，store 侧通过
 * `getPlaybackErrorDetail()` 读取。
 *
 * 目前 native 只在 END_FILE(reason=error) 时给出原因，不携带错误文案/错误码；
 * 后续若 native 回传更多信息，可在 detail 上扩展字段而不改事件桥。
 */
export interface PlaybackErrorDetail {
  /** 错误码，写入 store.lastError（如 'mpv-load-error'） */
  type: string;
  /** 失败阶段/原因（如 mpv END_FILE 的 reason） */
  reason?: string;
  /** 底层错误文本（可选） */
  message?: string;
}

export type PlaybackErrorEvent = CustomEvent<PlaybackErrorDetail>;

/** 构造带 detail 的播放失败事件（仅由本应用调用方派发，不是外部不可信事件源） */
export const createPlaybackErrorEvent = (detail: PlaybackErrorDetail): PlaybackErrorEvent =>
  new CustomEvent<PlaybackErrorDetail>('error', { detail });

/**
 * 从 error 事件中提取失败信息；无法识别时返回 null。
 *
 * 识别规则：
 * - 带合法 `detail.type` 的合成事件（`createPlaybackErrorEvent` 的产物）→ 接受；
 * - 受信任的原生 error 事件（无 detail）→ 保持旧守卫的兼容语义，按 `event.type` 归类；
 * - 其它无 detail 的合成事件 → 拒绝（防止「伪造 Event」绕过失败处理）。
 */
export const getPlaybackErrorDetail = (
  event: Event | null | undefined,
): PlaybackErrorDetail | null => {
  if (!event) return null;
  const candidate = (event as CustomEvent<Partial<PlaybackErrorDetail> | undefined>).detail;
  if (candidate && typeof candidate === 'object') {
    const type = typeof candidate.type === 'string' ? candidate.type.trim() : '';
    if (type) {
      return {
        type,
        reason: typeof candidate.reason === 'string' ? candidate.reason : undefined,
        message: typeof candidate.message === 'string' ? candidate.message : undefined,
      };
    }
  }
  if (event.isTrusted) {
    return { type: event.type || 'playback-error' };
  }
  return null;
};

export interface PlayerEngineEvents {
  timeUpdate?: (currentTime: number) => void;
  durationChange?: (duration: number) => void;
  /** 新文件加载完成（mpv file-loaded），用于切歌后放行进度回报 */
  fileLoaded?: () => void;
  ended?: () => void;
  play?: () => void;
  pause?: () => void;
  error?: (event: PlaybackErrorEvent) => void;
  /** 主进程看门狗检测到播放卡死，携带卡死时的播放位置（秒） */
  stalled?: (position: number) => void;
}

export interface MediaSessionMeta {
  title: string;
  artist: string;
  album?: string;
  artwork?: Array<{ src: string; sizes: string; type: string }>;
  /** 歌曲时长，单位毫秒（用于原生媒体控制） */
  durationMs?: number;
}

export interface MediaSessionState {
  isPlaying: boolean;
  duration: number;
  currentTime: number;
  playbackRate: number;
}

export interface TrackLoudness {
  /** 曲目集成响度（LUFS） */
  lufs: number;
  /** 服务端建议的增益补偿（dB） */
  gain: number;
  /** 采样峰值（0 ~ 1） */
  peak: number;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const DEFAULT_REFERENCE_LUFS = -14.0;

// mpv preload API（类型来自 electron.d.ts）
// 用 typeof window 兜底：让纯函数（事件判定等）可在 node 测试环境直接 import。
const mpv = typeof window !== 'undefined' ? window.electron?.mpv : undefined;

// 原生媒体控制 preload API
const mediaControls = typeof window !== 'undefined' ? window.electron?.mediaControls : undefined;

export class PlayerEngine {
  private events: PlayerEngineEvents = {};
  private sourceUrl = '';
  private volumeValue = DEFAULT_PLAYER_VOLUME;
  private playbackRateValue = 1;
  private durationValue = 0;
  private lastTimeValue = -1;
  private normalizationEnabled = false;
  private normalizationGain = 1.0;
  private referenceLufs = DEFAULT_REFERENCE_LUFS;
  private lastTrackLoudness: TrackLoudness | null = null;
  private cleanupFns: Array<() => void> = [];
  // 原生媒体控制始终尝试调用，IPC handler 在主进程侧做降级
  private lastMediaStateStatus = '';
  private lastTimelineSyncMs = 0;
  // 时间更新节流
  private lastTimeUpdateMs = 0;
  private readonly TIME_UPDATE_THROTTLE_MS = 250;

  constructor() {
    if (mpv) {
      this.bindMpvEvents(mpv);
    } else {
      logger.error('PlayerEngine', 'mpv API not available');
    }
  }

  // ── mpv 事件监听 ──

  private bindMpvEvents(mpvApi: NonNullable<typeof mpv>): void {
    const offTime = mpvApi.onTimeUpdate((time: number) => {
      if (time === this.lastTimeValue) return;
      this.lastTimeValue = time;
      // 节流：限制时间更新频率
      const now = Date.now();
      if (now - this.lastTimeUpdateMs < this.TIME_UPDATE_THROTTLE_MS) return;
      this.lastTimeUpdateMs = now;
      this.events.timeUpdate?.(time);
    });
    this.cleanupFns.push(offTime);

    const offDuration = mpvApi.onDurationChange((duration: number) => {
      if (duration === this.durationValue) return;
      this.durationValue = duration;
      this.events.durationChange?.(duration);
    });
    this.cleanupFns.push(offDuration);

    const offFileLoaded = mpvApi.onFileLoaded?.(() => {
      this.events.fileLoaded?.();
    });
    if (offFileLoaded) this.cleanupFns.push(offFileLoaded);

    const offState = mpvApi.onStateChange((state: { playing?: boolean; paused?: boolean }) => {
      if (state.playing) {
        this.events.play?.();
      } else if (state.paused) {
        this.events.pause?.();
      }
    });
    this.cleanupFns.push(offState);

    const offEnd = mpvApi.onPlaybackEnd((reason: string) => {
      if (reason === 'eof') {
        this.events.ended?.();
      } else if (reason === 'error') {
        // mpv 以 END_FILE(error) 结束时必须携带 detail：旧实现派发的 new Event('error')
        // 无 detail 且 isTrusted=false，会被 store 的 error 守卫吞掉（AE-P0-1）。
        this.events.error?.(createPlaybackErrorEvent({ type: 'mpv-load-error', reason: 'error' }));
      }
    });
    this.cleanupFns.push(offEnd);

    const offError = mpvApi.onError((message: string) => {
      // 评估结论（AE-P0-1）：暂不把 mpv:error 并入播放失败处理。
      // 主进程 mpv:error 目前只来自 controller 的 'error' 事件（controller.ts:461-463），
      // 而 native 侧 PlayerEvent::error 从未构造（types.rs:131），即该通道没有生产方，
      // 也没有证据表明它只对应「播放失败」；贸然并入会把非播放错误误报成失败曲目。
      // 真正的加载/解码失败由 END_FILE(error) → playback-end('error') 覆盖。
      // 若后续 native 把 END_FILE 的错误码/文案接到 PlayerEvent::error，再在此转发，
      // 并携带 detail.type 使其进入同一失败处理。
      logger.error('PlayerEngine', 'mpv error', { message });
    });
    this.cleanupFns.push(offError);

    const offStall = mpvApi.onStall?.((position: number) => {
      this.events.stalled?.(position);
    });
    if (offStall) this.cleanupFns.push(offStall);
  }

  // ── 公开 API ──

  setEvents(events: PlayerEngineEvents): void {
    this.events = events;
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs?: number, label = 'operation'): Promise<T> {
    if (!timeoutMs || timeoutMs <= 0) return promise;
    let timer: number | null = null;
    const timeout = new Promise<T>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer !== null) window.clearTimeout(timer);
    });
  }

  setSource(url: string, options?: { force?: boolean }): void {
    if (!url || (this.sourceUrl === url && !options?.force)) return;
    this.sourceUrl = url;
    this.durationValue = 0;
    this.lastTimeValue = -1;
    this.events.durationChange?.(0);

    // 解析 MKV 音轨标记：mpv-mkv://track=N&url=...
    if (url.startsWith('mpv-mkv://')) {
      const params = new URLSearchParams(url.slice('mpv-mkv://'.length));
      const trackId = parseInt(params.get('track') || '1', 10);
      const mkvUrl = params.get('url') || '';
      mpv?.loadMkvTrack(mkvUrl, trackId);
    } else {
      mpv?.load(url);
    }
  }

  /** 加载 MKV 并选择指定音轨 */
  setMkvSource(url: string, audioTrackId: number): void {
    this.sourceUrl = url;
    this.durationValue = 0;
    this.lastTimeValue = -1;
    this.events.durationChange?.(0);
    mpv?.loadMkvTrack(url, audioTrackId);
  }

  /**
   * 卡死恢复专用重载：换用新地址重新加载，但不重置 UI 的 duration/lastTime，
   * 避免进度条在 reload 期间闪回 0。归零/回跳的过滤由 store 的 stallRecovering 护栏处理。
   */
  reloadSource(url: string): void {
    if (!url) return;
    this.sourceUrl = url;
    if (url.startsWith('mpv-mkv://')) {
      const params = new URLSearchParams(url.slice('mpv-mkv://'.length));
      const trackId = parseInt(params.get('track') || '1', 10);
      const mkvUrl = params.get('url') || '';
      mpv?.loadMkvTrack(mkvUrl, trackId);
    } else {
      mpv?.load(url);
    }
  }

  /** 下发播放卡死检测阈值（秒，0=禁用）到主进程看门狗 */
  setStallTimeout(seconds: number): void {
    mpv?.setStallTimeout?.(Math.max(0, Number(seconds) || 0));
  }

  async play(options?: {
    fadeIn?: boolean;
    fadeDurationMs?: number;
    timeoutMs?: number;
  }): Promise<void> {
    const durationMs = options?.fadeIn ? (options.fadeDurationMs ?? 500) : 0;
    if (durationMs > 0) {
      logger.info('PlayerEngine', 'Fade in started', {
        targetVolume: this.volumeValue,
        durationMs,
      });
      // 复合命令：主进程内完成 setVolume(0) → play → fade，fade 不阻塞
      await this.withTimeout(
        mpv?.playWithFade(this.volumeValue, durationMs) ?? Promise.resolve(),
        options?.timeoutMs,
        'mpv play',
      );
    } else {
      await this.withTimeout(mpv?.play() ?? Promise.resolve(), options?.timeoutMs, 'mpv play');
    }
  }

  async pause(options?: { fadeOut?: boolean; fadeDurationMs?: number }): Promise<void> {
    const durationMs = options?.fadeOut ? (options.fadeDurationMs ?? 500) : 0;
    if (durationMs > 0) {
      // 非阻塞调用：淡出在 Rust 后台线程执行，不阻塞 UI
      await mpv?.pauseWithFade(this.volumeValue, durationMs);
    } else {
      await mpv?.pause();
    }
  }

  seek(time: number): void {
    mpv?.seek(time).catch((err: unknown) => {
      logger.warn('PlayerEngine', 'seek failed', { time, error: String(err) });
    });
    this.lastTimeValue = time;
    this.events.timeUpdate?.(time);
  }

  setEqualizer(gains: number[]): void {
    mpv?.setEqualizer(gains.map((gain) => Number(gain) || 0));
  }

  setImpulseResponse(filePath: string | null, mix = 0.4): void {
    const payload: ImpulseResponsePlaybackOptions = {
      filePath: filePath || '',
      mix: clamp(Number(mix) || 0.4, 0.1, 1),
    };
    mpv?.setImpulseResponse(payload);
  }

  async getAudioFilter(): Promise<string> {
    return (await mpv?.getAudioFilter()) || '';
  }

  setVolume(value: number): number {
    const next = clamp(value, 0, 1);
    this.volumeValue = next;
    mpv?.setVolume(next);
    return next;
  }

  fadeTo(value: number, durationMs = 0): Promise<void> {
    const to = clamp(value, 0, 1);
    const from = this.volumeValue;
    this.volumeValue = to;
    if (durationMs <= 0) {
      mpv?.setVolume(to);
      return Promise.resolve();
    }
    // fade 完成或被取消后，同步最终音量到 mpv，防止音量卡在中间值
    return (mpv?.fade(from, to, durationMs) ?? Promise.resolve()).then(() => {
      mpv?.setVolume(this.volumeValue);
    });
  }

  setPlaybackRate(rate: number): number {
    const next = clamp(rate, 0.1, 5);
    this.playbackRateValue = next;
    mpv?.setSpeed(next);
    return next;
  }

  async setOutputDevice(deviceId: string): Promise<boolean> {
    try {
      // default 映射为 mpv 的 auto
      const mpvDevice = !deviceId || deviceId === 'default' ? 'auto' : deviceId;
      await mpv?.setAudioDevice(mpvDevice);
      return true;
    } catch {
      return false;
    }
  }

  reset(): void {
    mpv?.stop();
    this.sourceUrl = '';
    this.durationValue = 0;
    this.lastTimeValue = -1;
    this.events.durationChange?.(0);
    this.events.timeUpdate?.(0);
  }

  /** 设置 mpv 文件循环模式（单曲循环用） */
  setLoopFile(loop: boolean): void {
    mpv?.setLoopFile(loop);
  }

  // ── 音量均衡 ──

  setVolumeNormalization(enabled: boolean): void {
    this.normalizationEnabled = enabled;
    if (!enabled) {
      mpv?.setNormalizationGain(0);
      this.normalizationGain = 1.0;
    } else if (this.lastTrackLoudness) {
      // 开启时用已有的响度数据重新应用增益
      this.applyTrackLoudness(this.lastTrackLoudness);
    }
    logger.info('PlayerEngine', 'Volume normalization toggled', { enabled });
  }

  applyTrackLoudness(loudness: TrackLoudness | null): void {
    this.lastTrackLoudness = loudness;
    if (!loudness || !this.normalizationEnabled) {
      this.normalizationGain = 1.0;
      mpv?.setNormalizationGain(0);
      return;
    }
    const { lufs } = loudness;
    if (!Number.isFinite(lufs)) {
      this.normalizationGain = 1.0;
      mpv?.setNormalizationGain(0);
      return;
    }
    const gainLinear = this.computeNormalizationGain(loudness);
    const gainDb = 20 * Math.log10(gainLinear);
    this.normalizationGain = gainLinear;
    mpv?.setNormalizationGain(gainDb);
    logger.info('PlayerEngine', 'Track loudness applied', {
      lufs,
      gainDb: gainDb.toFixed(2) + ' dB',
    });
  }

  setReferenceLufs(lufs: number): void {
    this.referenceLufs = clamp(lufs, -20, -8);
    if (this.normalizationEnabled && this.lastTrackLoudness) {
      this.applyTrackLoudness(this.lastTrackLoudness);
    }
  }

  private computeNormalizationGain(loudness: TrackLoudness): number {
    const { lufs, gain: suggestedGain, peak } = loudness;
    let gain = Math.pow(10, (this.referenceLufs - lufs) / 20);
    if (suggestedGain !== 0) {
      gain *= Math.pow(10, suggestedGain / 20);
    }
    if (peak > 0 && peak * gain > 0.95) {
      gain = 0.95 / peak;
    }
    return clamp(gain, 0.1, 3.0);
  }

  // ── 系统媒体控制（通过主进程 native addon） ──

  /** 更新系统媒体控制的歌曲元数据 */
  updateMediaMetadata(meta: MediaSessionMeta): void {
    const coverUrl = meta.artwork?.[meta.artwork.length - 1]?.src;

    // 调试日志：打印发送给主进程的封面 URL
    logger.debug('MediaSession', 'updateMediaMetadata:', {
      title: meta.title,
      artist: meta.artist,
      coverUrl,
      artworkCount: meta.artwork?.length,
    });

    mediaControls?.updateMetadata({
      title: meta.title,
      artist: meta.artist,
      album: meta.album ?? '',
      coverUrl,
      durationMs: meta.durationMs || 0,
    });
  }

  /** 更新系统媒体控制的播放状态和进度 */
  updateMediaPlaybackState(state: MediaSessionState): void {
    // 播放状态变化时才发送，避免重复 IPC
    const newStatus = state.isPlaying ? 'Playing' : 'Paused';
    if (newStatus !== this.lastMediaStateStatus) {
      this.lastMediaStateStatus = newStatus;
      mediaControls?.updateState({ status: newStatus });
    }
    // 进度节流：每 2 秒同步一次
    if (state.duration > 0) {
      const now = Date.now();
      if (now - this.lastTimelineSyncMs >= 2000) {
        this.lastTimelineSyncMs = now;
        mediaControls?.updateTimeline({
          currentTimeMs: (state.currentTime || 0) * 1000,
          totalTimeMs: (state.duration || 0) * 1000,
        });
      }
    }
  }

  /** 注册系统媒体控制事件处理（通过主进程 IPC 转发） */
  setMediaSessionHandlers(handlers: {
    play?: () => void;
    pause?: () => void;
    previoustrack?: () => void;
    nexttrack?: () => void;
    seekto?: (time: number) => void;
    seekbackward?: (offset: number) => void;
    seekforward?: (offset: number) => void;
  }): void {
    // 监听主进程转发的原生媒体控制事件
    const offEvent = mediaControls?.onEvent?.((event: { type: string; positionMs?: number }) => {
      switch (event.type) {
        case 'Play':
          handlers.play?.();
          break;
        case 'Pause':
          handlers.pause?.();
          break;
        case 'NextSong':
          handlers.nexttrack?.();
          break;
        case 'PreviousSong':
          handlers.previoustrack?.();
          break;
        case 'Seek':
          if (event.positionMs !== undefined) {
            handlers.seekto?.(event.positionMs / 1000);
          }
          break;
      }
    });
    if (offEvent) this.cleanupFns.push(offEvent);
  }

  // ── getter ──

  get volumeNormalizationEnabled(): boolean {
    return this.normalizationEnabled;
  }
  get source(): string {
    return this.sourceUrl;
  }
  get currentTime(): number {
    return this.lastTimeValue >= 0 ? this.lastTimeValue : 0;
  }
  get duration(): number {
    return this.durationValue;
  }
  get volume(): number {
    return this.volumeValue;
  }
  get playbackRate(): number {
    return this.playbackRateValue;
  }
}
