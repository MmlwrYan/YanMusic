import test from 'node:test';
import assert from 'node:assert/strict';

import { createPlaybackHistoryGate } from '../src/renderer/stores/player/historyGate.ts';

/**
 * v2.0.1 · AE-P0-1：历史/听歌档案写入闸门。
 *
 * 旧实现：`playTrack` 在 `engine.play()` resolve 后**立刻**记录历史 —— 淡入路径下
 * `play-with-fade` 在文件真正加载前就返回，加载/解码失败的曲目也会被记录。
 *
 * 新约定：只有真实播放进度到达（markStarted）才记录，且每次播放尝试至多一次；
 * 一旦进入失败态（markFailed），之后迟到的进度/续写一律不记录。
 */

const song = (id: string) => ({ id, name: `Song ${id}` });

const setup = () => {
  const recorded: unknown[] = [];
  const gate = createPlaybackHistoryGate<{ id: string; name: string }>({
    record: (item) => recorded.push(item),
  });
  return { gate, recorded };
};

test('AE-P0-1：从未开始播放（无进度）时不写历史/听歌档案', () => {
  const { gate, recorded } = setup();
  gate.begin({ requestSeq: 1, trackId: 'a', song: song('a') });

  assert.equal(recorded.length, 0, '仅 playTrack 开始还不足以写历史');
  assert.equal(gate.isRecorded(), false);
});

test('AE-P0-1：失败曲目即使之后到达进度也不写历史/听歌档案', () => {
  const { gate, recorded } = setup();
  gate.begin({ requestSeq: 1, trackId: 'a', song: song('a') });
  gate.markFailed('a');

  assert.equal(gate.isFailed(), true);
  assert.equal(gate.markStarted('a'), false, '失败尝试的 markStarted 必须被拒绝');
  assert.equal(recorded.length, 0, '加载/解码失败的曲目不得写历史或听歌档案');
});

test('AE-P0-1：成功播放只在首个进度到达时记录一次；重复进度不重复写', () => {
  const { gate, recorded } = setup();
  gate.begin({ requestSeq: 1, trackId: 'a', song: song('a') });

  assert.equal(gate.markStarted('a'), true, '首个有效进度应触发记录');
  assert.equal(gate.markStarted('a'), false, '后续进度不得重复记录');
  assert.equal(gate.markStarted('a'), false);

  assert.equal(recorded.length, 1, '每首歌每次播放恰好记录一次');
  assert.deepEqual(recorded[0], song('a'));
  assert.equal(gate.isRecorded(), true);
});

test('AE-P0-1：切歌后旧曲目的迟到进度不得记到新曲目/旧曲目上', () => {
  const { gate, recorded } = setup();
  gate.begin({ requestSeq: 1, trackId: 'a', song: song('a') });
  gate.begin({ requestSeq: 2, trackId: 'b', song: song('b') });

  assert.equal(gate.markStarted('a'), false, '旧曲目进度不属于当前尝试');
  assert.equal(recorded.length, 0);
  assert.equal(gate.markStarted('b'), true);
  assert.deepEqual(recorded, [song('b')]);
});

test('AE-P0-1：旧曲目的失败不会污染新曲目的尝试', () => {
  const { gate, recorded } = setup();
  gate.begin({ requestSeq: 1, trackId: 'a', song: song('a') });
  gate.begin({ requestSeq: 2, trackId: 'b', song: song('b') });
  gate.markFailed('a');

  assert.equal(gate.isFailed(), false, '失败标记必须按曲目匹配，不能误伤当前曲目');
  assert.equal(gate.markStarted('b'), true);
  assert.deepEqual(recorded, [song('b')]);
});

test('AE-P0-1：同一首歌再次播放（新的尝试）仍可再记一次；失败后重播可恢复记录', () => {
  const { gate, recorded } = setup();

  gate.begin({ requestSeq: 1, trackId: 'a', song: song('a') });
  gate.markStarted('a');
  assert.equal(recorded.length, 1);

  // 用户失败后重新点同一首：新的尝试应清除失败/已记录标记
  gate.begin({ requestSeq: 2, trackId: 'a', song: song('a') });
  gate.markFailed('a');
  gate.begin({ requestSeq: 3, trackId: 'a', song: song('a') });
  gate.markStarted('a');

  assert.equal(recorded.length, 2, '新的播放尝试可以再记录一次');
});

test('AE-P0-1：stop/clear 后的迟到进度不得记录', () => {
  const { gate, recorded } = setup();
  gate.begin({ requestSeq: 1, trackId: 'a', song: song('a') });
  gate.clear();

  assert.equal(gate.markStarted('a'), false);
  assert.equal(recorded.length, 0);
});

test('AE-P0-1：空/不匹配的曲目 id 不会触发记录', () => {
  const { gate, recorded } = setup();
  gate.begin({ requestSeq: 1, trackId: 'a', song: song('a') });

  assert.equal(gate.markStarted(null), false);
  assert.equal(gate.markStarted(undefined), false);
  assert.equal(gate.markStarted('a'), true, '数字/字符串 id 归一化后应能匹配');
  assert.equal(gate.markStarted(42), false, '不匹配的数字 id 不记录');
  assert.equal(recorded.length, 1);
});

test('AE-P0-1：数字 id 归一化匹配（currentTrackId 可能来自持久化的 number）', () => {
  const recorded: unknown[] = [];
  const gate = createPlaybackHistoryGate<{ id: string }>({
    record: (item) => recorded.push(item),
  });
  gate.begin({ requestSeq: 1, trackId: '42', song: { id: '42' } });

  assert.equal(gate.markStarted(42), true);
  assert.equal(recorded.length, 1);
});
