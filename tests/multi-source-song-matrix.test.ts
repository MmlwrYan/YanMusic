import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  isPlayableSong,
  isSameSong,
  shouldFilterInvalidSong,
  splitValidSongs,
} from '../src/renderer/utils/song.ts';
import type { Song } from '../src/renderer/models/song.ts';

/**
 * v2.0.1 · 多音源身份 / 可播性 / 队列过滤矩阵回归（MS-P0-1、MS-P0-2、MS-P0-3）。
 *
 * 2.0.0 的「多音源」在渲染层跑不通，三处根因互相叠加：
 *
 * - **MS-P0-1** `isSameSong` 把空 `mixSongId` 当有效键：网易云/酷我/JOOX 的
 *   `mixSongId` 都是 `''`，`'' !== '0' && '' === ''` → 任意两首第三方曲目都算同一首。
 *   队列去重折叠、收藏/歌单误报「已存在」、删除连坐、下一首播放插不进去。
 * - **MS-P0-2** `isPlayableSong` 只特判了 `netease`：酷我/JOOX（同样 `hash` 恒空、
 *   `audioUrl` 懒解析）被判不可播，行内点击被静默拒绝、列表整行置灰。
 * - **MS-P0-3** `shouldFilterInvalidSong` / `splitValidSongs` 仍只看酷狗 `hash`：
 *   第三方结果「播放全部」得到的队列为空；而 `tests/netease-song-playable.test.ts`
 *   曾误以为 `isPlayableSong` 是队列过滤的唯一判据（假绿）。
 *
 * 本文件只 import `src/renderer/utils/song.ts`（纯函数、无运行时别名依赖），
 * 直接 `node --test tests/multi-source-song-matrix.test.ts` 即可运行。
 * 曲目形状按真实 mapper 复刻：
 * - 网易云：`src/main/netease/map.ts`（`id`/`songId`，`hash:''`，`mixSongId:''`，`source:'netease'`）
 * - 酷我：`src/main/kuwo/api.ts`（`id:'kuwo:<rid>'`、`kuwoRid`，`source:'kuwo'`）
 * - JOOX：`src/main/joox/api.ts`（`id:'joox:<mid>'`、`jooxMid`，`source:'joox'`）
 * - 汽水：渲染层尚未接线（MS-P1-1），`Song` 形状以 `id` 为取链依据，`source:'soda'`
 * - 酷狗：`src/renderer/utils/mappers/song.ts`（`hash` 必有、`source` 缺省）
 */

const baseSong = (overrides: Partial<Song> = {}): Song =>
  ({
    id: '',
    songId: '',
    title: '测试歌曲',
    name: '测试歌曲',
    artist: '测试歌手',
    artists: [{ id: '', name: '测试歌手' }],
    duration: 200,
    coverUrl: '',
    cover: '',
    audioUrl: '',
    hash: '',
    mixSongId: '',
    ...overrides,
  }) as Song;

/** 真实酷狗形状：`hash` 在进入列表时就有；`source` 缺省（按酷狗处理）。 */
const kugouSong = (overrides: Partial<Song> = {}): Song =>
  baseSong({
    id: '900001',
    songId: '900001',
    title: '酷狗歌曲',
    name: '酷狗歌曲',
    artist: '酷狗歌手',
    hash: 'KUGOUHASH900001',
    mixSongId: 900001,
    ...overrides,
  });

/** 真实网易云形状：`hash`/`audioUrl`/`mixSongId` 全为空。 */
const neteaseSong = (id: string, overrides: Partial<Song> = {}): Song =>
  baseSong({
    id,
    songId: id,
    title: `网易云 ${id}`,
    name: `网易云 ${id}`,
    artist: '网易云歌手',
    source: 'netease',
    fee: 0,
    ...overrides,
  });

/** 真实酷我形状：`id = kuwo:<rid>`，另有 `kuwoRid`。 */
const kuwoSong = (rid: string, overrides: Partial<Song> = {}): Song =>
  baseSong({
    id: `kuwo:${rid}`,
    songId: rid,
    title: `酷我 ${rid}`,
    name: `酷我 ${rid}`,
    artist: '酷我歌手',
    source: 'kuwo',
    kuwoRid: rid,
    ...overrides,
  });

/** 真实 JOOX 形状：`id = joox:<mid>`，另有 `jooxMid`。 */
const jooxSong = (mid: string, overrides: Partial<Song> = {}): Song =>
  baseSong({
    id: `joox:${mid}`,
    songId: mid,
    title: `JOOX ${mid}`,
    name: `JOOX ${mid}`,
    artist: 'JOOX 歌手',
    source: 'joox',
    jooxMid: mid,
    ...overrides,
  });

/** 汽水形状（渲染层未接线，按约定用 `id` 作为取链依据）。 */
const sodaSong = (trackId: string, overrides: Partial<Song> = {}): Song =>
  baseSong({
    id: `soda:${trackId}`,
    songId: trackId,
    title: `汽水 ${trackId}`,
    name: `汽水 ${trackId}`,
    artist: '汽水歌手',
    source: 'soda',
    ...overrides,
  });

/* ------------------------------------------------------------------ *
 * MS-P0-1 · isSameSong
 * ------------------------------------------------------------------ */

test('2.0.1 · MS-P0-1：第三方曲目 mixSongId 为空时不得被误判为同一首', () => {
  const neteaseA = neteaseSong('2684510360');
  const neteaseB = neteaseSong('2684510361');
  const kuwoA = kuwoSong('MUSIC_228908');
  const kuwoB = kuwoSong('MUSIC_228909');
  const jooxA = jooxSong('mid-a');
  const jooxB = jooxSong('mid-b');
  const sodaA = sodaSong('700001');
  const sodaB = sodaSong('700002');

  // 复现前提：第三方 mapper 给的是空串，而旧实现把 '' 当成了有效键。
  for (const song of [neteaseA, kuwoA, jooxA, sodaA]) {
    assert.equal(song.mixSongId, '', '前提：第三方曲目 mixSongId 是空串（不是 undefined / 0）');
    assert.equal(song.hash, '', '前提：第三方曲目没有酷狗 hash');
  }

  assert.equal(isSameSong(neteaseA, neteaseB), false, '两首不同的网易云曲目不得判为同一首');
  assert.equal(isSameSong(kuwoA, kuwoB), false, '两首不同的酷我曲目不得判为同一首');
  assert.equal(isSameSong(jooxA, jooxB), false, '两首不同的 JOOX 曲目不得判为同一首');
  assert.equal(isSameSong(sodaA, sodaB), false, '两首不同的汽水曲目不得判为同一首');

  assert.equal(isSameSong(kuwoA, jooxA), false, '酷我 vs JOOX 不得判为同一首');
  assert.equal(isSameSong(neteaseA, kuwoA), false, '网易云 vs 酷我不得判为同一首');
  assert.equal(isSameSong(neteaseA, jooxA), false, '网易云 vs JOOX 不得判为同一首');
  assert.equal(isSameSong(kuwoA, sodaA), false, '酷我 vs 汽水不得判为同一首');
});

test('2.0.1 · MS-P0-1：同 source 且同 id 判同曲（source 缺省按酷狗处理）', () => {
  const id = '123456';

  assert.equal(
    isSameSong(baseSong({ id, source: 'netease' }), baseSong({ id, source: 'netease' })),
    true,
    '网易云同 id 应判同一首',
  );
  assert.equal(
    isSameSong(baseSong({ id, source: 'kuwo' }), baseSong({ id, source: 'kuwo' })),
    true,
    '酷我同 id 应判同一首',
  );
  assert.equal(
    isSameSong(baseSong({ id, source: 'joox' }), baseSong({ id, source: 'joox' })),
    true,
    'JOOX 同 id 应判同一首',
  );
  assert.equal(
    isSameSong(baseSong({ id, source: 'soda' }), baseSong({ id, source: 'soda' })),
    true,
    '汽水同 id 应判同一首',
  );

  // 酷狗 mapper 不写 source：缺省与显式 'kugou' 视为同一来源。
  assert.equal(
    isSameSong(baseSong({ id }), baseSong({ id, source: 'kugou' })),
    true,
    'source 缺省按酷狗处理：与显式 kugou 同 id 应判同一首',
  );
  assert.equal(
    isSameSong(
      baseSong({ id, source: 'kugou' }),
      baseSong({ id, source: 'kugou', title: '同曲但元数据稍异' }),
    ),
    true,
    '同源同 id 即使标题/封面不同也应判同一首（同一首曲目的不同快照）',
  );

  // id 为空 / 占位 0 时不得靠 id 判同曲。
  assert.equal(
    isSameSong(baseSong({ id: '', source: 'netease' }), baseSong({ id: '', source: 'netease' })),
    false,
    '两边 id 都为空时不得判同一首',
  );
  assert.equal(
    isSameSong(baseSong({ id: '0' }), baseSong({ id: '0' })),
    false,
    "占位 id '0' 视同无 id，不得把两首无标识曲目判为同一首",
  );
});

test('2.0.1 · MS-P0-1：跨源同 id 不相等', () => {
  const id = '123456';
  const sourceOf = (source?: string) => baseSong({ id, source });

  assert.equal(
    isSameSong(sourceOf('netease'), sourceOf('kuwo')),
    false,
    '网易云 vs 酷我同 id 不相等',
  );
  assert.equal(isSameSong(sourceOf('kuwo'), sourceOf('joox')), false, '酷我 vs JOOX 同 id 不相等');
  assert.equal(
    isSameSong(sourceOf('netease'), sourceOf('soda')),
    false,
    '网易云 vs 汽水同 id 不相等',
  );
  assert.equal(isSameSong(sourceOf('kugou'), sourceOf('joox')), false, '酷狗 vs JOOX 同 id 不相等');
  assert.equal(
    isSameSong(sourceOf(), sourceOf('netease')),
    false,
    '缺省 source（按酷狗）与网易云同 id 不相等',
  );
  assert.equal(
    isSameSong(sourceOf('kugou'), sourceOf('netease')),
    false,
    '显式酷狗与网易云同 id 不相等',
  );
});

test('2.0.1 · MS-P0-1：空 / 0 / 空白 mixSongId 不参与匹配；有效 mixSongId 保持匹配', () => {
  // 空串（第三方 mapper 的真实形状）与 '0' 都不参与。
  assert.equal(
    isSameSong(baseSong({ id: 'a', mixSongId: '' }), baseSong({ id: 'b', mixSongId: '' })),
    false,
    '空 mixSongId 之间不得匹配',
  );
  assert.equal(
    isSameSong(baseSong({ id: 'a', mixSongId: '0' }), baseSong({ id: 'b', mixSongId: '0' })),
    false,
    "'0' mixSongId 之间不得匹配",
  );
  assert.equal(
    isSameSong(baseSong({ id: 'a', mixSongId: 0 }), baseSong({ id: 'b', mixSongId: '0' })),
    false,
    '数字 0 与字符串 0 都视同缺失，不得匹配',
  );
  assert.equal(
    isSameSong(baseSong({ id: 'a', mixSongId: ' 0 ' }), baseSong({ id: 'b', mixSongId: ' 0 ' })),
    false,
    '带空白的 0 mixSongId 也不得匹配',
  );
  assert.equal(
    isSameSong(baseSong({ id: 'a', mixSongId: '' }), baseSong({ id: 'b', mixSongId: '0' })),
    false,
    '空与 0 混合也不得匹配',
  );

  // 有效 mixSongId 保持既有匹配（数字/字符串等价，且不因来源不同而失效）。
  assert.equal(
    isSameSong(
      baseSong({ id: 'a', source: 'netease', mixSongId: 12345 }),
      baseSong({ id: 'b', source: 'kuwo', mixSongId: '12345' }),
    ),
    true,
    '相同且有效的 mixSongId 仍应判同一首（保持既有行为）',
  );
  assert.equal(
    isSameSong(
      baseSong({ id: 'a', mixSongId: '12345' }),
      baseSong({ id: 'b', mixSongId: ' 12345 ' }),
    ),
    true,
    '有效 mixSongId 忽略首尾空白',
  );
  // 一边有效、一边缺失时不得匹配。
  assert.equal(
    isSameSong(baseSong({ id: 'a', mixSongId: '12345' }), baseSong({ id: 'b', mixSongId: '' })),
    false,
    '一边 mixSongId 有效、另一边缺失时不得匹配',
  );
  assert.equal(
    isSameSong(baseSong({ id: 'a', mixSongId: '12345' }), baseSong({ id: 'b', mixSongId: '0' })),
    false,
    '一边 mixSongId 有效、另一边为 0 时不得匹配',
  );
});

test('2.0.1 · MS-P0-1：hash 匹配保持（忽略大小写/空白），空 hash 不参与', () => {
  const left = kugouSong({ id: 'k1', hash: 'AbCdEf', mixSongId: 0 });
  const right = kugouSong({ id: 'k2', hash: ' abcdef ', mixSongId: 0 });
  assert.equal(isSameSong(left, right), true, 'hash 相同（忽略大小写与空白）仍判同一首');

  assert.equal(
    isSameSong(baseSong({ id: 'a', hash: '' }), baseSong({ id: 'b', hash: '' })),
    false,
    '空 hash 之间不得匹配',
  );
  assert.equal(
    isSameSong(baseSong({ id: 'a', hash: '   ' }), baseSong({ id: 'b', hash: '   ' })),
    false,
    '纯空白 hash 之间不得匹配',
  );
  assert.equal(
    isSameSong(baseSong({ id: 'a', hash: 'ABC' }), baseSong({ id: 'b', hash: '' })),
    false,
    '一边有 hash、一边为空时不得匹配',
  );

  // 保持既有语义：hash 是音频内容标识，跨源同 hash 仍判同一首。
  assert.equal(
    isSameSong(
      baseSong({ id: 'a', source: 'netease', hash: 'SameHash' }),
      baseSong({ id: 'b', source: 'kuwo', hash: 'samehash' }),
    ),
    true,
    'hash 匹配保持（不因来源不同而失效）',
  );
});

/* ------------------------------------------------------------------ *
 * MS-P0-2 · isPlayableSong
 * ------------------------------------------------------------------ */

test('2.0.1 · MS-P0-2：懒解析源（网易云/酷我/JOOX/汽水）有标识即判可播', () => {
  const netease = neteaseSong('2684510360');
  const kuwo = kuwoSong('MUSIC_228908');
  const joox = jooxSong('mid-a');
  const soda = sodaSong('700001');

  for (const song of [netease, kuwo, joox, soda]) {
    assert.equal(song.hash, '', `前提：${song.source} 曲目 hash 为空`);
    assert.equal(song.audioUrl, '', `前提：${song.source} 曲目 audioUrl 懒解析，播放前为空`);
    assert.equal(
      isPlayableSong(song),
      true,
      `${song.source} 曲目必须判为可播 —— 否则行内播放被拒绝，队列过滤还会把它清空`,
    );
  }
});

test('2.0.1 · MS-P0-2：懒解析源缺少可用标识时不得放行', () => {
  const noId = (source: string) => baseSong({ id: '', songId: '', source, hash: '', audioUrl: '' });

  assert.equal(isPlayableSong(noId('netease')), false, '网易云无 id 不得放行');
  assert.equal(isPlayableSong(noId('kuwo')), false, '酷我无 id 不得放行');
  assert.equal(isPlayableSong(noId('joox')), false, 'JOOX 无 id 不得放行');
  assert.equal(isPlayableSong(noId('soda')), false, '汽水无 id 不得放行');

  // 占位 id '0' 视同无标识。
  assert.equal(
    isPlayableSong(baseSong({ id: '0', songId: '0', source: 'kuwo', hash: '', audioUrl: '' })),
    false,
    "占位 id '0' 不是可用标识，不得放行",
  );
});

test('2.0.1 · MS-P0-2：源专属 id 字段可作为取链依据，但只认该源自己的字段', () => {
  // 缺 id/songId，仅有源专属字段。
  assert.equal(
    isPlayableSong(baseSong({ id: '', songId: '', source: 'kuwo', kuwoRid: 'MUSIC_228908' })),
    true,
    '酷我仅有 kuwoRid 也可播（取链用 kuwoRid 校验身份）',
  );
  assert.equal(
    isPlayableSong(baseSong({ id: '', songId: '', source: 'joox', jooxMid: 'mid-a' })),
    true,
    'JOOX 仅有 jooxMid 也可播（取链的唯一依据）',
  );
  assert.equal(
    isPlayableSong(baseSong({ id: '', songId: '2684510360', source: 'netease' })),
    true,
    '网易云仅有 songId 也可播',
  );

  // 跨源字段不能互相顶替。
  assert.equal(
    isPlayableSong(baseSong({ id: '', songId: '', source: 'joox', kuwoRid: 'MUSIC_228908' })),
    false,
    'JOOX 曲目带酷我 kuwoRid 不能作为取链依据',
  );
  assert.equal(
    isPlayableSong(baseSong({ id: '', songId: '', source: 'kuwo', jooxMid: 'mid-a' })),
    false,
    '酷我曲目带 JOOX jooxMid 不能作为取链依据',
  );
});

test('2.0.1 · MS-P0-2：酷狗 / 无 source 曲目保持 hash || audioUrl 判据，不得放宽', () => {
  assert.equal(isPlayableSong(kugouSong()), true, '带 hash 的酷狗曲目仍可播');
  assert.equal(
    isPlayableSong(kugouSong({ hash: '', audioUrl: 'https://example.test/a.mp3' })),
    true,
    '带 audioUrl 的酷狗曲目仍可播',
  );

  // 只有 id（无 hash / audioUrl）的酷狗形状曲目不得被放宽为可播。
  assert.equal(
    isPlayableSong(kugouSong({ id: '123', hash: '', audioUrl: '', mixSongId: 0 })),
    false,
    '酷狗形状曲目仅有 id 不可播（酷狗取链靠 hash，不是 id）',
  );
  assert.equal(
    isPlayableSong(baseSong({ id: '999', hash: '', audioUrl: '' })),
    false,
    '无 source 的曲目按酷狗处理：仅有 id 不可播',
  );
  assert.equal(
    isPlayableSong(baseSong({ id: '', hash: '', audioUrl: '' })),
    false,
    '无 source / 无 id / 无 hash / 无 audioUrl 的空壳仍不可播',
  );
});

test('2.0.1 · MS-P0-2：canPlaySong 的版权 / 不可用约束对懒解析源同样生效', () => {
  // 无版权（privilege=5）：oldCpy=0 不可播；oldCpy=1 可播（既有语义）。
  assert.equal(
    isPlayableSong(kuwoSong('MUSIC_1', { privilege: 5, oldCpy: 0 })),
    false,
    '无版权酷我曲目不可播（即便有 rid）',
  );
  assert.equal(
    isPlayableSong(kuwoSong('MUSIC_1', { privilege: 5, oldCpy: 1 })),
    true,
    'oldCpy=1 的无版权曲目仍可播（既有语义）',
  );
  assert.equal(
    isPlayableSong(neteaseSong('2684510360', { privilege: 5, oldCpy: 0 })),
    false,
    '无版权网易云曲目不可播',
  );
  // 不可用（privilege=40）对 JOOX / 汽水同样生效。
  assert.equal(
    isPlayableSong(jooxSong('mid-a', { privilege: 40 })),
    false,
    '不可用 JOOX 曲目不可播',
  );
  assert.equal(
    isPlayableSong(sodaSong('700001', { privilege: 40 })),
    false,
    '不可用汽水曲目不可播',
  );
});

/* ------------------------------------------------------------------ *
 * MS-P0-3 · shouldFilterInvalidSong / splitValidSongs
 * ------------------------------------------------------------------ */

test('2.0.1 · MS-P0-3：懒解析源有标识时不得被队列过滤', () => {
  const netease = neteaseSong('2684510360');
  const kuwo = kuwoSong('MUSIC_228908');
  const joox = jooxSong('mid-a');
  const soda = sodaSong('700001');

  assert.equal(shouldFilterInvalidSong(netease), false, '网易云曲目不得被过滤');
  assert.equal(shouldFilterInvalidSong(kuwo), false, '酷我曲目不得被过滤');
  assert.equal(shouldFilterInvalidSong(joox), false, 'JOOX 曲目不得被过滤');
  assert.equal(shouldFilterInvalidSong(soda), false, '汽水曲目不得被过滤');

  // 报告里的复现：2.0.0 中 splitValidSongs([酷我, JOOX, 网易云]) → { songs: [], filteredCount: 3 }。
  const resolved = splitValidSongs([kuwo, joox, netease, soda]);
  assert.equal(resolved.filteredCount, 0, '懒解析源曲目不应被过滤');
  assert.deepEqual(
    resolved.songs.map((song) => song.id),
    [kuwo.id, joox.id, netease.id, soda.id],
    '四首第三方曲目应原样保留（顺序不变）',
  );
});

test('2.0.1 · MS-P0-3：「播放全部」得到的队列非空，且每首都判可播', () => {
  const searchResults = [
    neteaseSong('2684510360'),
    neteaseSong('2684510361'),
    kuwoSong('MUSIC_228908'),
    kuwoSong('MUSIC_228909'),
    jooxSong('mid-a'),
    sodaSong('700001'),
  ];

  const { songs: queue, filteredCount } = splitValidSongs(searchResults);
  assert.equal(filteredCount, 0, '搜索结果的「播放全部」不得过滤掉任何第三方曲目');
  assert.equal(queue.length, searchResults.length, '队列应保留全部搜索结果');
  assert.ok(queue.length > 0, '队列不得为空（2.0.0 中会得到空队列，函数直接 return false）');
  for (const song of queue) {
    assert.equal(isPlayableSong(song), true, `队列中的 ${song.id} 必须判为可播`);
  }
});

test('2.0.1 · MS-P0-3：混合队列保留懒解析源，同时保持原有酷狗过滤规则', () => {
  const kugou = kugouSong();
  const kuwo = kuwoSong('MUSIC_228908');
  const joox = jooxSong('mid-a');
  const netease = neteaseSong('2684510360');
  const soda = sodaSong('700001');
  const kuwoWithoutId = baseSong({
    id: '',
    songId: '',
    source: 'kuwo',
    title: '无标识酷我',
    name: '无标识酷我',
  });
  const emptyHashSong = kugouSong({ hash: '', audioUrl: '', mixSongId: 0, title: '无 hash 酷狗' });

  const result = splitValidSongs([kugou, kuwo, kuwoWithoutId, joox, emptyHashSong, netease, soda]);

  assert.deepEqual(
    result.songs.map((song) => song.id),
    [kugou.id, kuwo.id, joox.id, netease.id, soda.id],
    '保留有 hash 的酷狗曲目与有标识的懒解析源；过滤无标识酷我 / 无 hash 酷狗',
  );
  assert.equal(result.filteredCount, 2, '无标识酷我 + 无 hash 酷狗共过滤 2 首');
});

test('2.0.1 · MS-P0-3：无标识的懒解析源与空壳仍按原规则过滤', () => {
  // 懒解析源没有标识 → 走原规则（无 hash → 过滤）。
  assert.equal(
    shouldFilterInvalidSong(
      baseSong({ id: '', songId: '', source: 'kuwo', title: '酷我（无 rid）' }),
    ),
    true,
    '无标识酷我曲目仍应被过滤（不得放宽）',
  );
  assert.equal(
    shouldFilterInvalidSong(
      baseSong({ id: '', songId: '', source: 'netease', title: '网易云（无 id）' }),
    ),
    true,
    '无标识网易云曲目仍应被过滤（不得放宽）',
  );
  assert.equal(
    shouldFilterInvalidSong(
      baseSong({ id: '0', songId: '0', source: 'soda', title: '汽水（占位 0）' }),
    ),
    true,
    "占位 id '0' 视同无标识，仍应被过滤",
  );

  // 完全空壳（无 hash、无标题/歌手/专辑/封面、无有效 mixSongId）无论来源都应过滤。
  assert.equal(
    shouldFilterInvalidSong(
      baseSong({
        id: '',
        title: '',
        name: '',
        artist: '',
        artists: [],
        album: '',
        coverUrl: '',
        source: 'netease',
      }),
    ),
    true,
    '无标识空壳即使标了 source 也应过滤',
  );
  assert.equal(
    shouldFilterInvalidSong(
      baseSong({
        id: '',
        title: '',
        name: '',
        artist: '',
        artists: [],
        album: '',
        coverUrl: '',
      }),
    ),
    true,
    '无 source 空壳应过滤',
  );

  // 原有酷狗规则：以 hash 为准，audioUrl 不改变过滤结果（保持 2.0.0 行为）。
  assert.equal(
    shouldFilterInvalidSong(kugouSong({ hash: '', audioUrl: 'https://example.test/a.mp3' })),
    true,
    '酷狗形状仍以 hash 为过滤判据（audioUrl 不改变原规则）',
  );
});

test('2.0.1 · MS-P0-3：splitValidSongs 空数组与纯元数据边界', () => {
  assert.deepEqual(splitValidSongs([]), { songs: [], filteredCount: 0 }, '空输入返回空结果');

  // 懒解析源只要有标识就不得过滤（即使元数据不完整——标识本身就是取链依据）。
  const minimalNetease = baseSong({
    id: '2684510360',
    songId: '2684510360',
    source: 'netease',
    title: '',
    name: '',
    artist: '',
    artists: [],
    album: '',
    coverUrl: '',
  });
  assert.equal(
    shouldFilterInvalidSong(minimalNetease),
    false,
    '懒解析源有标识即不得过滤，避免再次出现「有取链依据却被队列清空」',
  );
});

/* ------------------------------------------------------------------ *
 * 调用方语义回归（队列去重 / 收藏新增与删除 / 下一首播放）
 * ------------------------------------------------------------------ */

test('2.0.1 · MS-P0-1 调用方：队列去重不得折叠不同第三方曲目，同曲仍去重', () => {
  const kuwoA = kuwoSong('MUSIC_228908');
  const kuwoB = kuwoSong('MUSIC_228909');
  const jooxA = jooxSong('mid-a');
  const neteaseA = neteaseSong('2684510360');
  const neteaseB = neteaseSong('2684510361');

  // 与 stores/playlist/queueActions.ts:331 相同的去重写法。
  const dedupe = (list: Song[]) =>
    list.filter((song, index, all) => all.findIndex((item) => isSameSong(item, song)) === index);

  const distinct = [kuwoA, kuwoB, jooxA, neteaseA, neteaseB];
  assert.deepEqual(
    dedupe(distinct).map((song) => song.id),
    distinct.map((song) => song.id),
    '五首不同第三方曲目必须全部保留（2.0.0 会折叠到只剩第一首）',
  );

  // 同一首曲目的不同对象快照仍应去重（同源同 id）。
  const sameKuwo = kuwoSong('MUSIC_228908');
  assert.equal(isSameSong(kuwoA, sameKuwo), true, '同源同 id 的重复曲目应判同一首');
  assert.deepEqual(
    dedupe([kuwoA, sameKuwo, kuwoB]).map((song) => song.id),
    [kuwoA.id, kuwoB.id],
    '重复的同一首第三方曲目仍应被去重',
  );
});

test('2.0.1 · MS-P0-1 调用方：收藏新增 / 删除与「下一首播放」只命中目标曲目', () => {
  const kuwoA = kuwoSong('MUSIC_228908');
  const kuwoB = kuwoSong('MUSIC_228909');
  const jooxA = jooxSong('mid-a');
  const neteaseA = neteaseSong('2684510360');
  const favorites = [kuwoA, kuwoB, jooxA, neteaseA];

  // favoritesActions.ts:228 的「已存在」判断：收藏 kuwoB 时不得因 kuwoA 而误报存在。
  assert.equal(
    [kuwoA].some((item) => isSameSong(item, kuwoB)),
    false,
    '收藏第二首第三方曲目时不得误报「已存在」',
  );
  assert.equal(
    favorites.some((item) => isSameSong(item, kuwoB)),
    true,
    '收藏中确有同一首曲目时应判为已存在',
  );

  // favoritesActions.ts:473 的删除写法：删除 kuwoA 不得连坐 kuwoB / 其它第三方曲目。
  assert.deepEqual(
    favorites.filter((item) => !isSameSong(item, kuwoA)).map((song) => song.id),
    [kuwoB.id, jooxA.id, neteaseA.id],
    '删除一首第三方曲目不得把其它第三方曲目一起删掉',
  );

  // utils/playback.ts:236 的「下一首播放」判断：当前曲与目标曲不同，不得提前 return。
  assert.equal(
    isSameSong(kuwoA, kuwoB),
    false,
    '「下一首播放」：当前曲与目标曲不同，不得因空 mixSongId 被误判为同一首',
  );
  assert.equal(isSameSong(kuwoA, kuwoA), true, '「下一首播放」：目标就是当前曲时仍应识别为同一首');
});
