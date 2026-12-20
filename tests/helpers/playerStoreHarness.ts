import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * 播放器 store 的 node 测试脚手架（AE-P0-1 回归用）。
 *
 * 真实 `stores/player.ts` + `stores/player/playback.ts` + `stores/player/historyGate.ts`
 * 依赖 Vue/Pinia 与大量 Electron/浏览器模块，无法在 `node --test` 里直接加载。
 * 这里用 `module.registerHooks`：
 *   - 把 `@/` 别名按 tsconfig 的 `@/* -> src/renderer/*` 解析；
 *   - 给打包器风格的无扩展名相对导入补 `.ts`；
 *   - 把 Vue/Pinia、Electron/API 相关模块替换成最小 stub，**只保留播放编排的真实逻辑**。
 * 另外用 fake `window.electron` 提供 `init()` 需要的 mpv/appControl 接口。
 *
 * 不改生产源码的导入写法，也不引入新依赖。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const rendererRoot = path.join(repoRoot, 'src', 'renderer');

const playlistStub = `
  export const PERSONAL_FM_QUEUE_ID = '__personal_fm__';
  export const usePlaylistStore = () => globalThis.__test.playlistStore;
`;

const playerUtilsStub = `
  export const clampNumber = (value, min, max) => Math.min(max, Math.max(min, value));
  export const buildMediaMeta = () => null;
  export const buildMediaState = (state) => ({
    isPlaying: state.isPlaying,
    duration: state.duration,
    currentTime: state.currentTime,
    playbackRate: state.playbackRate,
  });
  export const buildStoppedPlaybackState = (state) => ({
    isPlaying: false,
    duration: 0,
    currentTime: 0,
    playbackRate: state.playbackRate,
  });
  export const findPlayableIndex = (songs, startIndex) => {
    if (!songs || songs.length === 0) return -1;
    return startIndex >= 0 ? startIndex % songs.length : 0;
  };
  export const findTrackById = (id, list, playlistStore) => {
    if (!id) return undefined;
    const target = String(id);
    const pools = [
      list ?? [],
      playlistStore?.activeQueue?.songs ?? [],
      playlistStore?.defaultList ?? [],
      playlistStore?.favorites ?? [],
    ];
    for (const pool of pools) {
      const hit = (pool || []).find((song) => String(song.id) === target);
      if (hit) return hit;
    }
    return undefined;
  };
  export const resolvePlaybackNotice = (params) => ({
    code: params.code,
    title: '播放失败',
    reason: 'stub',
    detail: 'stub',
    trackId: params.track ? String(params.track.id) : null,
  });
`;

const realPlayerUrl = pathToFileURL(path.join(rendererRoot, 'utils/player.ts')).href;

// 失败事件判定/构造复用**真实** utils/player.ts（而不是在 stub 里重写一份守卫逻辑），
// 只把 PlayerEngine 换成可观测的 fake；这样 store 集成测试与 bridge 测试用的是同一份契约。
const playerEngineStub = `
  import { getPlaybackErrorDetail, createPlaybackErrorEvent } from ${JSON.stringify(realPlayerUrl)};
  export { getPlaybackErrorDetail, createPlaybackErrorEvent };
  export class PlayerEngine {
    constructor() {
      this.events = {};
      this.calls = [];
      this.metadata = null;
      this.mediaState = null;
      this.sourceUrl = '';
      this.durationValue = 0;
      this.volumeValue = 0.5;
      this.playbackRateValue = 1;
      this.normalizationEnabled = false;
      this.listeners = [];
      globalThis.__test.engines.push(this);
    }
    setEvents(events) { this.events = events; }
    setMediaSessionHandlers() {}
    setPlaybackRate(rate) { this.calls.push(['setPlaybackRate', rate]); return rate; }
    setEqualizer(gains) { this.calls.push(['setEqualizer', gains]); }
    setImpulseResponse(filePath, mix) { this.calls.push(['setImpulseResponse', filePath, mix]); }
    getAudioFilter() { return Promise.resolve(''); }
    setVolume(value) { this.calls.push(['setVolume', value]); this.volumeValue = value; return value; }
    fadeTo(value, durationMs) {
      this.calls.push(['fadeTo', value, durationMs]);
      this.volumeValue = value;
      return Promise.resolve();
    }
    setVolumeNormalization(enabled) { this.calls.push(['setVolumeNormalization', enabled]); }
    applyTrackLoudness(loudness) { this.calls.push(['applyTrackLoudness', loudness]); }
    setReferenceLufs(lufs) { this.calls.push(['setReferenceLufs', lufs]); }
    setLoopFile(loop) { this.calls.push(['setLoopFile', loop]); }
    setStallTimeout(seconds) { this.calls.push(['setStallTimeout', seconds]); }
    setSource(url, options) {
      this.calls.push(['setSource', url, options]);
      this.sourceUrl = url;
    }
    reloadSource(url) {
      this.calls.push(['reloadSource', url]);
      this.sourceUrl = url;
    }
    async play(options) { this.calls.push(['play', options]); }
    async pause(options) { this.calls.push(['pause', options]); }
    seek(time) { this.calls.push(['seek', time]); }
    reset() { this.calls.push(['reset']); this.sourceUrl = ''; }
    async setOutputDevice() { return true; }
    updateMediaMetadata(meta) { this.metadata = meta; }
    updateMediaPlaybackState(state) { this.mediaState = state; }
    get source() { return this.sourceUrl; }
    get duration() { return this.durationValue; }
    get currentTime() { return 0; }
    get volume() { return this.volumeValue; }
    get playbackRate() { return this.playbackRateValue; }
    get volumeNormalizationEnabled() { return this.normalizationEnabled; }
  }
`;

const stubSources: Record<string, string> = {
  pinia: `
    export const defineStore = (id, setup) => () => {
      const raw = setup();
      // 真实 Pinia 会把 setup 返回的 ref 解包到 store 上；这里用 Proxy 做同样的事。
      const isRef = (value) => value !== null && typeof value === 'object' && 'value' in value;
      return new Proxy(raw, {
        get(target, prop) {
          const value = target[prop];
          return isRef(value) ? value.value : value;
        },
      });
    };
  `,
  vue: `
    export const reactive = (value) => value;
    export const computed = (fn) => ({ get value() { return fn(); } });
    export const watch = () => () => {};
    export const toRefs = (obj) => {
      const out = {};
      for (const key of Object.keys(obj)) {
        Object.defineProperty(out, key, {
          enumerable: true,
          get() {
            return {
              get value() { return obj[key]; },
              set value(next) { obj[key] = next; },
            };
          },
        });
      }
      return out;
    };
  `,
  './playlist': playlistStub,
  '../playlist': playlistStub,
  './lyric': `export const useLyricStore = () => globalThis.__test.lyricStore;`,
  './setting': `export const useSettingStore = () => globalThis.__test.settingStore;`,
  './toast': `export const useToastStore = () => globalThis.__test.toastStore;`,
  './user': `export const useUserStore = () => globalThis.__test.userStore;`,
  '@/utils/logger': `
    const logger = { info() {}, warn() {}, error() {}, debug() {}, verbose() {}, log() {} };
    export default logger;
  `,
  '@/utils/song': `
    export const isPlayableSong = (song) => Boolean(song && (song.hash || song.audioUrl || song.id));
  `,
  '@/utils/player': playerEngineStub,
  './player/utils': playerUtilsStub,
  './utils': playerUtilsStub,
  './playlist/helpers': `
    export const toRawSong = (song) => song;
    export const toRawSongList = (list) => list;
  `,
  '../playlist/helpers': `
    export const toRawSong = (song) => song;
    export const toRawSongList = (list) => list;
  `,
  '../historyStore': `export const useHistoryStore = () => globalThis.__test.historyStore;`,
  '../musicJournal': `export const useMusicJournalStore = () => globalThis.__test.musicJournal;`,
  './player/audio': `
    export const createAudioManager = () => ({
      setVolume() {},
      adjustVolume() {},
      toggleMute() {},
      setPlaybackRate() {},
      setPlayMode() {},
      setVolumeNormalization() {},
      setReferenceLufs() {},
      setEq() {},
      setImpulseResponse() {},
      setAudioEffect() {},
      fadeVolume: async () => {},
      setCurrentAudioQualityOverride() {},
    });
  `,
  './player/resolver': `
    export const createResolver = () => ({
      resolveAudioUrl: async (track, options) =>
        globalThis.__test.resolveAudioUrl(track, options),
      fetchClimaxMarks: async () => {},
      ensureTrackRelateGoods: async () => {},
      getEffectiveAudioQuality: () => null,
      getResolvedAudioQuality: () => null,
    });
  `,
  './player/history': `
    export const createHistoryManager = () => ({
      resetHistoryUploadState() {},
      commitListeningHistory: async () => {},
    });
  `,
  './player/listeningTime': `
    export const createListeningTimeManager = () => ({
      tick: async () => {},
      flush: async () => {},
      resetPosition() {},
    });
  `,
  './player/device': `
    export const createDeviceManager = () => ({
      refreshOutputDevices: async () => {},
      applyOutputDevice: async () => {},
    });
  `,
};

let hooksRegistered = false;

const registerHarnessHooks = () => {
  if (hooksRegistered) return;
  hooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (Object.prototype.hasOwnProperty.call(stubSources, specifier)) {
        return { url: `stub:${encodeURIComponent(specifier)}`, shortCircuit: true };
      }
      if (specifier.startsWith('@/')) {
        const relative = specifier.slice(2);
        const file = path.join(
          rendererRoot,
          relative.endsWith('.ts') ? relative : `${relative}.ts`,
        );
        return nextResolve(pathToFileURL(file).href, context);
      }
      if (
        context.parentURL?.startsWith('file:') &&
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !path.extname(specifier)
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const candidate = path.resolve(parentDir, `${specifier}.ts`);
        if (existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith('stub:')) {
        const key = decodeURIComponent(url.slice('stub:'.length));
        return { format: 'module', source: stubSources[key], shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
};

export const createPlayerStoreHarness = async () => {
  registerHarnessHooks();

  const testCtx: any = {
    engines: [],
    records: { history: [] as any[], journal: [] as any[] },
    historyStore: { recordPlay: (song: any) => testCtx.records.history.push(song) },
    musicJournal: { recordPlay: (song: any) => testCtx.records.journal.push(song) },
    playlistStore: {
      activeQueue: null,
      activeQueueId: null,
      defaultList: [] as any[],
      favorites: [] as any[],
      lastNonFmQueueId: null,
      playbackQueueList: [] as any[],
      updateQueueCurrentTrack() {},
      consumeQueuedNextTrackId() {},
      syncQueuedNextTrackIds() {},
      ensurePersonalFmQueue: async () => {},
      getQueueById: () => undefined,
      setActiveQueue() {},
      removeFromQueue() {},
      ensurePlaybackQueueSongsLoaded: async () => {},
      peekQueuedNextTrackId: () => null,
      consumeNextPersonalFmTrack: async () => null,
    },
    lyricStore: {
      lyricSyncWarning: false,
      setLyric() {},
      clear() {},
      fetchLyrics: async () => {},
    },
    toastStore: { warning() {} },
    userStore: { isLoggedIn: false, info: null },
    settingStore: {
      defaultAudioQuality: 'high',
      compatibilityMode: false,
      volumeFade: false,
      volumeFadeTime: 1000,
      outputDevice: 'default',
      exclusiveAudioDevice: false,
      impulseResponseEnabled: false,
      selectedImpulseResponseId: null,
      impulseResponseMix: 0.4,
      impulseResponseFiles: [] as any[],
      playbackStallTimeout: 8,
      playbackStallMaxAttempts: 3,
      autoNext: false,
      autoNextDelaySeconds: 0,
      autoNextMaxAttempts: 0,
      volumeNormalization: false,
      volumeNormalizationLufs: -14,
      playResumeTimeout: 5,
      impulseResponseSafetyMigrationDone: true,
      $subscribe: () => () => {},
      getSelectedImpulseResponse: () => null,
      reconcileImpulseResponseFiles: async () => {},
      syncPreventSleep() {},
    },
    resolveAudioUrl: async (track: any) => ({
      url: `https://cdn.example/${track.id}.mp3`,
      urls: [`https://cdn.example/${track.id}.mp3`],
      quality: 'high',
      effect: 'none',
      loudness: null,
    }),
  };
  (globalThis as any).__test = testCtx;

  (globalThis as any).window = {
    electron: {
      mpv: {
        onImpulseResponseDisabled: () => () => {},
        onAudioDeviceListChanged: () => () => {},
        getState: async () => null,
      },
      appControl: { syncThumbarPlayState() {} },
    },
    setTimeout: (...args: any[]) => (globalThis as any).setTimeout(...args),
    clearTimeout: (...args: any[]) => (globalThis as any).clearTimeout(...args),
  };

  const { usePlayerStore } = await import(
    pathToFileURL(path.join(rendererRoot, 'stores/player.ts')).href
  );
  const { createPlaybackErrorEvent } = await import(
    pathToFileURL(path.join(rendererRoot, 'utils/player.ts')).href
  );
  const { createPlaybackHistoryGate } = await import(
    pathToFileURL(path.join(rendererRoot, 'stores/player/historyGate.ts')).href
  );

  const store = usePlayerStore();
  store.init();
  const engine = testCtx.engines[0];

  const flush = async (rounds = 2) => {
    for (let i = 0; i < rounds; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };

  return {
    store,
    engine,
    testCtx,
    createPlaybackErrorEvent,
    createPlaybackHistoryGate,
    flush,
    resetRecords: () => {
      testCtx.records.history.length = 0;
      testCtx.records.journal.length = 0;
    },
  };
};
