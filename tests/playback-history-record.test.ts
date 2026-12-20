import test from 'node:test';
import assert from 'node:assert/strict';

import { createPlayerStoreHarness } from './helpers/playerStoreHarness.ts';

/**
 * v2.0.1 · AE-P0-1：失败曲目不写历史/听歌档案，成功播放恰好记一次（真实 store 编排回归）。
 *
 * 通过 `tests/helpers/playerStoreHarness.ts` 的模块 stub 加载**真实的**
 * `stores/player.ts`、`stores/player/playback.ts` 与 `stores/player/historyGate.ts`，
 * 用 fake `window.electron` 与 fake engine 驱动：
 *
 *   1. 成功：`playTrack` → `engine.play()` resolve 后 **不再**立刻写历史；
 *      file-loaded 之后首个有效 `timeUpdate`（>0）到达才恰好记一次（历史 + 听歌档案）。
 *   2. 失败：`END_FILE(error)` 经 PlayerEngine 事件桥 → `getPlaybackErrorDetail` →
 *      `tryNextAudioCandidate` → 失败态；lastError 置位、awaitingTrackLoad 清零、
 *      isPlaying=false，且历史/听歌档案均为 0；失败后迟到的进度也不补记。
 *   3. 迟到续写：非淡入路径下 `engine.play()` 等 file-ready 可达 15s；失败事件先到、
 *      play 后 resolve 时，续写不得把失败曲目改回「正在播放」（也不记历史）。
 *   4. 候选回退成功：不提前记录；回退文件真正产生进度后记一次。
 *   5. `engine.play()` 直接 reject 的 catch 路径同样不记录。
 *   6. 无 detail 的合成 `new Event('error')` 仍被守卫忽略，不影响正常播放。
 */

const harness = await createPlayerStoreHarness();
const { store, engine, testCtx, createPlaybackErrorEvent, flush, resetRecords } = harness;

const defaultPlay = engine.play.bind(engine);

const makeSong = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: `Song ${id}`,
  title: `Song ${id}`,
  artist: 'tester',
  hash: `hash-${id}`,
  mixSongId: id,
  duration: 180,
  coverUrl: '',
  audioUrl: '',
  ...overrides,
});

const successResolved = (track: any) => ({
  url: `https://cdn.example/${track.id}.mp3`,
  urls: [`https://cdn.example/${track.id}.mp3`],
  quality: 'high',
  effect: 'none',
  loudness: null,
});

const prepare = () => {
  store.stop();
  engine.play = defaultPlay;
  testCtx.resolveAudioUrl = successResolved;
  engine.calls.length = 0;
  resetRecords();
};

test('AE-P0-1：成功播放——play() resolve 后不立刻写历史，首个有效进度才恰好记一次', async () => {
  prepare();
  const songA = makeSong('a');
  const songB = makeSong('b');

  await store.playTrack('a', [songA, songB]);

  assert.equal(
    testCtx.records.history.length,
    0,
    'engine.play() resolve 后不得立刻写历史（旧实现缺陷：淡入路径此时文件尚未加载）',
  );
  assert.equal(testCtx.records.journal.length, 0);
  assert.equal(store.currentTrackId, 'a');
  assert.equal(store.isPlaying, true);
  assert.equal(store.awaitingTrackLoad, true);
  assert.equal(
    engine.calls.some((call: any[]) => call[0] === 'setSource'),
    true,
    '应已把解析到的音频地址交给引擎',
  );

  // file-loaded 只代表文件加载完成，还不等于「已开始播放」
  engine.events.fileLoaded();
  assert.equal(store.awaitingTrackLoad, false);
  assert.equal(store.isPlaying, true);
  assert.equal(testCtx.records.history.length, 0);

  engine.events.timeUpdate(0);
  assert.equal(testCtx.records.history.length, 0, '0 进度不算真实播放开始');

  engine.events.timeUpdate(1.5);
  assert.equal(testCtx.records.history.length, 1, '首个有效进度到达后恰好记录一次');
  assert.equal(testCtx.records.journal.length, 1, '听歌档案与本地历史同一时机记录');
  assert.equal(String(testCtx.records.history[0].id), 'a');
  assert.equal(store.historyLocalRecorded, true);
  assert.equal(store.currentTime, 1.5);

  engine.events.timeUpdate(10);
  engine.events.timeUpdate(20);
  assert.equal(testCtx.records.history.length, 1, '同一首每次播放恰好记一次');
  assert.equal(testCtx.records.journal.length, 1);
});

test('AE-P0-1：END_FILE(error) 到达失败处理，不写历史/听歌档案，状态归位', async () => {
  prepare();
  const songC = makeSong('c');
  const songD = makeSong('d');

  await store.playTrack('c', [songC, songD]);
  engine.events.fileLoaded();
  assert.equal(store.awaitingTrackLoad, false);
  assert.equal(store.isPlaying, true);

  engine.events.error(createPlaybackErrorEvent({ type: 'mpv-load-error', reason: 'error' }));
  await flush();

  assert.equal(store.lastError, 'mpv-load-error', 'mpv END_FILE(error) 必须置位 lastError');
  assert.equal(store.playbackDisplayState, 'error');
  assert.equal(store.isPlaying, false);
  assert.equal(store.isLoading, false);
  assert.equal(store.awaitingTrackLoad, false);
  assert.equal(store.currentTime, 0);
  assert.equal(store.duration, 0);
  assert.equal(store.playbackNotice?.code, 'playback-failed');
  assert.equal(store.historyLocalRecorded, false);
  assert.equal(testCtx.records.history.length, 0, '失败曲目不得写本地历史');
  assert.equal(testCtx.records.journal.length, 0, '失败曲目不得写听歌档案');

  // 失败后迟到的进度（mpv 收尾/竞态事件）也不得补记历史
  engine.events.timeUpdate(3);
  assert.equal(testCtx.records.history.length, 0);
  assert.equal(testCtx.records.journal.length, 0);
});

test('AE-P0-1：失败后 file-ready 超时返回的 playTrack 续写不得把失败曲目改回正在播放', async () => {
  prepare();
  let resolvePlay: (() => void) | undefined;
  const pendingPlay = new Promise<void>((resolve) => {
    resolvePlay = resolve;
  });
  engine.play = () => {
    engine.calls.push(['play', 'pending']);
    return pendingPlay;
  };

  const playPromise = store.playTrack('e', [makeSong('e'), makeSong('f')]);
  await flush();
  assert.equal(store.currentTrackId, 'e');
  assert.equal(store.isLoading, true, '非淡入路径下 play() 仍在等 file-ready');

  // 失败事件先到（END_FILE(error) 不会 resolve file-ready，play() 会卡到 15s 超时）
  engine.events.error(createPlaybackErrorEvent({ type: 'mpv-load-error', reason: 'error' }));
  await flush(3);
  assert.equal(store.lastError, 'mpv-load-error');
  assert.equal(store.isPlaying, false);
  assert.equal(store.isLoading, false);

  resolvePlay?.();
  await playPromise;

  assert.equal(
    store.isPlaying,
    false,
    '迟到的 playTrack 续写不得把失败曲目改回「正在播放」（旧实现会把 isPlaying 置 true）',
  );
  assert.equal(store.isLoading, false);
  assert.equal(store.awaitingTrackLoad, false);
  assert.equal(store.lastError, 'mpv-load-error');
  assert.equal(testCtx.records.history.length, 0);
  assert.equal(testCtx.records.journal.length, 0);

  engine.play = defaultPlay;
});

test('AE-P0-1：候选回退成功时，仍只在真实进度到达后记一次历史', async () => {
  prepare();
  testCtx.resolveAudioUrl = async () => ({
    url: 'https://cdn.example/bad.mp3',
    urls: ['https://cdn.example/bad.mp3', 'https://cdn.example/good.mp3'],
    quality: 'high',
    effect: 'none',
    loudness: null,
  });

  await store.playTrack('h', [makeSong('h')]);
  assert.equal(store.currentAudioUrl, 'https://cdn.example/bad.mp3');
  assert.equal(testCtx.records.history.length, 0);

  engine.events.error(createPlaybackErrorEvent({ type: 'mpv-load-error', reason: 'error' }));
  await flush(3);

  assert.equal(store.currentAudioUrl, 'https://cdn.example/good.mp3', '失败后应回退到下一候选地址');
  assert.equal(
    engine.calls.some(
      (call: any[]) => call[0] === 'reloadSource' && call[1] === 'https://cdn.example/good.mp3',
    ),
    true,
    '应把下一候选地址交给引擎重载',
  );
  assert.equal(store.lastError, null, '回退成功不应留下失败态');
  assert.equal(testCtx.records.history.length, 0, '回退文件尚未产生进度，不得提前记录');

  engine.events.fileLoaded();
  engine.events.timeUpdate(1.2);
  assert.equal(testCtx.records.history.length, 1, '回退成功后首个有效进度记一次');
  assert.equal(testCtx.records.journal.length, 1);
  assert.equal(String(testCtx.records.history[0].id), 'h');
});

test('AE-P0-1：旧曲目回退失败不得污染新曲目的历史写入（切歌竞态）', async () => {
  prepare();
  let playCall = 0;
  let rejectFallback: ((error: Error) => void) | undefined;
  const fallbackPlay = new Promise<void>((_resolve, reject) => {
    rejectFallback = reject;
  });
  engine.play = () => {
    playCall += 1;
    engine.calls.push(['play', playCall]);
    if (playCall === 1) return Promise.reject(new Error('initial play failed'));
    if (playCall === 2) return fallbackPlay;
    return Promise.resolve();
  };
  testCtx.resolveAudioUrl = async (track: any) =>
    track.id === 'x'
      ? {
          url: 'https://cdn.example/x-bad1.mp3',
          urls: ['https://cdn.example/x-bad1.mp3', 'https://cdn.example/x-bad2.mp3'],
          quality: 'high',
          effect: 'none',
          loudness: null,
        }
      : successResolved(track);

  // x 首个地址直接 play 失败 → 进入候选回退，第二个候选的 play 挂起
  const oldPlay = store.playTrack('x', [makeSong('x')]);
  await flush(3);
  assert.equal(store.currentAudioUrl, 'https://cdn.example/x-bad2.mp3', 'x 正在尝试第二个候选');
  assert.equal(store.currentTrackId, 'x');

  // 回退尚未结束时用户切到 y，并成功起播
  const newSong = makeSong('y');
  await store.playTrack('y', [newSong]);
  await flush();
  assert.equal(store.currentTrackId, 'y');
  assert.equal(store.isPlaying, true);
  assert.equal(store.lastError, null);

  // 旧曲目 x 的候选回退此刻才失败返回 → 不得把 y 判为失败/禁止写历史
  rejectFallback?.(new Error('fallback failed'));
  await oldPlay;
  await flush(2);

  assert.equal(store.currentTrackId, 'y');
  assert.equal(store.lastError, null, '旧曲目回退失败不得覆盖新曲目的状态');
  assert.equal(store.isPlaying, true);

  engine.events.fileLoaded();
  engine.events.timeUpdate(1.5);
  assert.equal(testCtx.records.history.length, 1, '新曲目 y 正常播放后仍应记录一次历史');
  assert.equal(String(testCtx.records.history[0].id), 'y');

  engine.play = defaultPlay;
});

test('AE-P0-1：engine.play() 直接失败（catch 路径）同样不写历史/听歌档案', async () => {
  prepare();
  engine.play = () => Promise.reject(new Error('play ipc failed'));

  await store.playTrack('i', [makeSong('i')]);

  assert.equal(store.lastError, 'playback-failed');
  assert.equal(store.isPlaying, false);
  assert.equal(store.isLoading, false);
  assert.equal(store.awaitingTrackLoad, false);
  assert.equal(store.historyLocalRecorded, false);
  assert.equal(testCtx.records.history.length, 0);
  assert.equal(testCtx.records.journal.length, 0);

  engine.events.timeUpdate(2);
  assert.equal(testCtx.records.history.length, 0);

  engine.play = defaultPlay;
});

test('AE-P0-1：无 detail 的合成 error 事件仍被 store 守卫忽略，不影响正常播放', async () => {
  prepare();
  await store.playTrack('g', [makeSong('g')]);
  assert.equal(store.isPlaying, true);

  engine.events.error(new Event('error'));
  await flush();

  assert.equal(store.lastError, null, '无 detail 的合成事件不得触发失败处理');
  assert.equal(store.isPlaying, true);
  assert.equal(store.historyLocalRecorded, false);
  assert.equal(testCtx.records.history.length, 0);
});
