import type { Song, SongRelateGood } from '@/models/song';

export interface SongPrivilegeTag {
  label: string;
  color: string;
  message: string;
}

export interface SongDerivedState {
  isVip: boolean;
  isPaid: boolean;
  isNoCopyright: boolean;
  isUnavailable: boolean;
  canPlay: boolean;
  isPlayable: boolean;
  unavailableMessage: string | null;
  qualityTag: string;
  privilegeTags: SongPrivilegeTag[];
}

const QUALITY_LABEL_MAP: Record<string, string> = {
  super: 'DSD',
  high: 'Hi-Res',
  flac: 'SQ',
  '320': 'HQ',
};

const EFFECT_QUALITIES = new Set([
  'piano',
  'vocal',
  'accompaniment',
  'subwoofer',
  'ancient',
  'surnay',
  'dj',
  'viper_tape',
  'viper_atmos',
  'viper_clear',
]);

const AUDIO_QUALITY_ORDER: Array<'128' | '320' | 'flac' | 'high' | 'super'> = [
  '128',
  '320',
  'flac',
  'high',
  'super',
];

/**
 * VIP / 付费判定。
 *
 * ## 网易云分支（v2.0.0）：靠 `fee`，因为**没有** `privilege`/`payType`
 *
 * 酷狗用 `privilege` + `payType` 表达权益；网易云的搜索端点不返回这两个字段，
 * 它给的是 `fee`。若不补这一支，网易云的付费/VIP 曲目在本项目里
 * **永远被当成免费歌**，于是「不可播」时只会给出笼统的「暂时无法获取可用音源」，
 * 用户不知道是自己没买还是真没版权。
 *
 * ## ⚠️ `fee` 只用于**提示**，绝不用于判定能不能播
 *
 * 2026-10-17 实测（5 个关键词 60 首，按 `fee` 分组）：
 *
 * | `fee` | 取链结果 | 含义 |
 * |---|---|---|
 * | 0 | 有 url | 免费可播 |
 * | 1 | **url 为空** + `resConsumable: true` | 需购买/VIP |
 * | 8 | **有 url**（完整 12 MB） | **付费但可播** |
 *
 * ⇒ `fee === 8` 的歌**照样能放**。若拿 `fee` 去卡可播性，会**误杀一大批能放的歌**。
 * 因此这里只把它映射成「提示标签」，可播性仍由**取链结果**决定
 * （见 `neteaseSource.ts` 与 `canPlaySong` 的注释）。
 */
export const isVipSong = (song: Song): boolean =>
  (song.privilege === 10 && song.payType === 3) || song.fee === 1;

export const isPaidSong = (song: Song): boolean =>
  (song.privilege === 10 && song.payType === 2) || song.fee === 4 || song.fee === 8;

export const isNoCopyrightSong = (song: Song): boolean => song.privilege === 5;

export const isUnavailableSong = (song: Song): boolean => song.privilege === 40;

export const canPlaySong = (song: Song): boolean => {
  if (isUnavailableSong(song)) return false;
  if (isNoCopyrightSong(song)) return song.oldCpy === 1;
  return true;
};

/**
 * 「懒解析源」：曲目进列表时 `hash` / `audioUrl` 都是空，播放前才按 `source` 分流去取链。
 *
 * v2.0.1：这里必须是一份**能力清单**，而不是只写 `netease`。
 * 2.0.0 只特判了网易云，导致同为懒解析的酷我 / JOOX 被判「不可播」：
 * 行内点击被静默拒绝、`SongList` 整行置灰（MS-P0-2）。
 * `soda` 在渲染层尚未接线（见 review/music-sources.md MS-P1-1），但它的 `Song` 形状
 * 同样以 `id` 为取链依据，故一并纳入，避免接入时再踩一次「能力清单漏项」。
 */
const LAZY_RESOLVED_SOURCES = new Set(['netease', 'kuwo', 'joox', 'soda']);

/** 文本字段统一转字符串并去首尾空白；`null` / `undefined` 视为空串。 */
const trimSongText = (value: unknown): string =>
  value === undefined || value === null ? '' : String(value).trim();

/**
 * 统一 `source`：缺省 / 空串按酷狗处理（曲目身份比较与懒解析判定共用同一口径）。
 */
const normalizeSongSource = (source: Song['source']): string => {
  const normalized = trimSongText(source).toLowerCase();
  return normalized || 'kugou';
};

/**
 * 统一标识字段：去空白；空值与 `'0'` 都视为「没有标识」。
 *
 * `'0'` 必须排除：酷狗 mapper 的 `pickValue` 不会跳过数字 `0`，字段缺失时 `id` 可能
 * 落成占位值 `'0'`；若把它当有效 id，两首互不相关的酷狗曲目会被误判为同一首。
 */
const normalizeSongIdentifier = (value: unknown): string => {
  const normalized = trimSongText(value);
  return !normalized || normalized === '0' ? '' : normalized;
};

/**
 * 懒解析源是否带有「可用于取链的标识」。
 *
 * - 网易云 / 汽水：`id` / `songId`；
 * - 酷我：另有 `kuwoRid`（取链时用它校验身份）；
 * - JOOX：另有 `jooxMid`（取链的唯一依据）。
 *
 * 只认**该源**的字段：`joox` 曲目带一个 `kuwoRid` 并不能用来取链，反之亦然。
 */
const hasLazySourceIdentifier = (song: Song): boolean => {
  const source = normalizeSongSource(song.source);
  if (!LAZY_RESOLVED_SOURCES.has(source)) return false;

  const identifiers: unknown[] = [song.id, song.songId];
  if (source === 'kuwo') identifiers.push(song.kuwoRid);
  if (source === 'joox') identifiers.push(song.jooxMid);
  return identifiers.some((value) => Boolean(normalizeSongIdentifier(value)));
};

/**
 * 该曲目**具备取链依据**（不代表一定取得到，取链结果才是最终判据）。
 *
 * ## 懒解析源（v2.0.0 的网易云；v2.0.1 补齐酷我 / JOOX / 汽水）
 *
 * 原判据是 `hash || audioUrl` —— 这是**酷狗形状**的假设：酷狗曲目一进列表就带 `hash`，
 * 懒解析源曲目两者都是空：
 * - `hash` 恒为空（没有酷狗 hash，靠各源 id）；
 * - `audioUrl` 是**懒解析**的，播放前本来就是空。
 *
 * 于是这些曲目一律被判为「不可播」，`resolvePlayableSongForRequest` / `playTrack`
 * 直接拒绝 —— 用户看到的现象是「点了没反应」或「当前歌曲暂不可播放」。
 * 更糟的是**日志里一行 netease / kuwo 都没有**，因为请求根本没发出去。
 *
 * ⇒ 懒解析源的可播性只能由**取链结果**决定（`neteaseSource.ts` / `thirdPartySource.ts`
 * 负责），这里只判断「有没有取链依据」：
 * - 有该源的可用标识（`id` / `songId` / 源专属 id 字段）→ 放行；
 * - 没有标识的（含无 source、无 id 的空壳）仍按 `hash || audioUrl` 规则，**不得放宽**。
 *
 * ⚠️ 新增懒解析源时**必须**同时更新这里与 `shouldFilterInvalidSong`；
 * 2.0.0 的教训正是「两处判据只改了一处」导致队列过滤仍把第三方曲目清空（MS-P0-3）。
 */
const hasResolvableSource = (song: Song): boolean => {
  if (hasLazySourceIdentifier(song)) return true;
  return Boolean(trimSongText(song.hash) || trimSongText(song.audioUrl));
};

export const isPlayableSong = (song: Song): boolean =>
  hasResolvableSource(song) && canPlaySong(song);

/**
 * 判断两首曲目是否为「同一首」。
 *
 * 判据（满足任一即同曲）：
 * 1. `mixSongId` 相同，且双方都是**有效**值（空串 / `'0'` 视为缺失，不参与匹配）；
 * 2. `hash` 相同（忽略大小写与首尾空白），且双方都非空；
 * 3. 同 `source` 且同 `id`（`source` 缺省按酷狗处理）。
 *
 * ## v2.0.1 修复（MS-P0-1）
 *
 * 2.0.0 对 `mixSongId` 只做了 `?? '0'`，但网易云 / 酷我 / JOOX 给的是**空串**：
 * `'' !== '0'` 且 `'' === ''` → 任意两首第三方曲目都被判为同一首。
 * 后果是队列去重折叠、收藏/歌单误报「已存在」、删除时连坐、下一首播放插不进去。
 *
 * 这里把空值与 `'0'` 统一成「无键」，并补上 `source + id` 的命名空间化身份：
 * 跨源同 id（如网易云 `123` 与酷我 `123`）不相等；缺省 `source` 的酷狗曲目仍按酷狗比较。
 * 哈希与有效 `mixSongId` 的既有匹配保持不变（不因来源不同而失效）。
 */
export const isSameSong = (left: Song, right: Song): boolean => {
  // ① mixSongId：空 / '0' 不参与匹配（第三方 mapper 给的是空串，不是 undefined）
  const leftMixSongId = normalizeSongIdentifier(left.mixSongId);
  const rightMixSongId = normalizeSongIdentifier(right.mixSongId);
  if (leftMixSongId && rightMixSongId && leftMixSongId === rightMixSongId) {
    return true;
  }

  // ② 酷狗 hash：保持既有匹配（忽略大小写与首尾空白）
  const leftHash = trimSongText(left.hash).toLowerCase();
  const rightHash = trimSongText(right.hash).toLowerCase();
  if (leftHash && rightHash && leftHash === rightHash) {
    return true;
  }

  // ③ 同源 + 同 id：跨源同 id 不算同一首；source 缺省按酷狗处理
  if (normalizeSongSource(left.source) !== normalizeSongSource(right.source)) return false;
  const leftId = normalizeSongIdentifier(left.id);
  const rightId = normalizeSongIdentifier(right.id);
  return Boolean(leftId && rightId && leftId === rightId);
};

export const getSongPrivilegeTags = (song: Song): SongPrivilegeTag[] => {
  const tags: SongPrivilegeTag[] = [];

  if (isPaidSong(song)) {
    tags.push({ label: '付费', color: '#EF4444', message: '需要购买' });
  }
  if (isVipSong(song)) {
    tags.push({ label: 'VIP', color: '#F59E0B', message: '需要VIP' });
  }
  if (!isPlayableSong(song) && isNoCopyrightSong(song)) {
    tags.push({ label: '版权', color: '#8B5CF6', message: '无版权' });
  }
  if (isUnavailableSong(song)) {
    tags.push({ label: '音源', color: '#6B7280', message: '不可用' });
  }

  return tags;
};

export const getSongUnavailableMessage = (song: Song): string | null => {
  if (isPlayableSong(song)) return null;
  if (isPaidSong(song)) return '需要购买';
  if (isNoCopyrightSong(song)) return '无版权';
  if (isUnavailableSong(song)) return '不可用';
  return '暂无音源';
};

export const getSongQualityTag = (song: Pick<Song, 'relateGoods'>): string => {
  const goods = song.relateGoods ?? [];
  const hasQuality = (quality: string, level: number) =>
    goods.some((item: SongRelateGood) => item.quality === quality || item.level === level);

  if (hasQuality('super', 7)) return 'DSD';
  if (hasQuality('high', 6)) return 'Hi-Res';
  if (hasQuality('flac', 5)) return 'SQ';
  if (hasQuality('320', 4)) return 'HQ';
  return '';
};

export const getSongQualityTags = (relateGoods: SongRelateGood[] | undefined): string[] => {
  if (!relateGoods?.length) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const item of relateGoods) {
    const quality = item.quality ?? '';
    const normalized = QUALITY_LABEL_MAP[quality] ?? '';
    if (!normalized || EFFECT_QUALITIES.has(quality) || seen.has(normalized)) continue;
    seen.add(normalized);
    tags.push(normalized);
  }
  return tags;
};

export const getSongEffectTags = (relateGoods: SongRelateGood[] | undefined): string[] => {
  if (!relateGoods?.length) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const item of relateGoods) {
    const quality = item.quality ?? '';
    if (!quality || !EFFECT_QUALITIES.has(quality) || seen.has(quality)) continue;
    seen.add(quality);
    tags.push(quality);
  }
  return tags;
};

export const doesRelateGoodMatchQuality = (
  item: SongRelateGood,
  quality: '128' | '320' | 'flac' | 'high' | 'super',
): boolean => {
  if (quality === '128') return true;

  const normalizedQuality = String(item.quality ?? '')
    .trim()
    .toLowerCase();
  const level = item.level;

  if (quality === '320') {
    return normalizedQuality === '320' || normalizedQuality === 'hq' || level === 4;
  }

  if (quality === 'flac') {
    return normalizedQuality === 'flac' || normalizedQuality === 'sq' || level === 5;
  }

  if (quality === 'high') {
    return (
      normalizedQuality === 'high' ||
      normalizedQuality === 'hires' ||
      normalizedQuality === 'hi-res' ||
      normalizedQuality === 'res' ||
      level === 6
    );
  }

  // super (DSD)
  return normalizedQuality === 'super' || normalizedQuality === 'dsd' || level === 7;
};

export const hasSongQuality = (
  song: Pick<Song, 'relateGoods'>,
  quality: '128' | '320' | 'flac' | 'high' | 'super',
): boolean => {
  if (quality === '128') return true;
  const goods = song.relateGoods ?? [];
  return goods.some((item: SongRelateGood) => doesRelateGoodMatchQuality(item, quality));
};

export const getAvailableSongQualities = (
  song: Pick<Song, 'relateGoods'>,
): Array<'128' | '320' | 'flac' | 'high' | 'super'> => {
  const result: Array<'128' | '320' | 'flac' | 'high' | 'super'> = ['128'];
  if (hasSongQuality(song, '320')) result.push('320');
  if (hasSongQuality(song, 'flac')) result.push('flac');
  if (hasSongQuality(song, 'high')) result.push('high');
  if (hasSongQuality(song, 'super')) result.push('super');
  return result;
};

export const getSongQualityCandidates = (
  preferred: '128' | '320' | 'flac' | 'high' | 'super',
  compatibilityMode = true,
): Array<'128' | '320' | 'flac' | 'high' | 'super'> => {
  const normalized = AUDIO_QUALITY_ORDER.includes(preferred) ? preferred : '128';
  const index = AUDIO_QUALITY_ORDER.indexOf(normalized);
  if (!compatibilityMode) return [normalized];
  return AUDIO_QUALITY_ORDER.slice(0, index + 1).reverse() as Array<
    '128' | '320' | 'flac' | 'high' | 'super'
  >;
};

export const resolveEffectiveSongQuality = (
  song: Pick<Song, 'relateGoods'>,
  preferred: '128' | '320' | 'flac' | 'high' | 'super',
  compatibilityMode = true,
): '128' | '320' | 'flac' | 'high' | 'super' => {
  const goods = song.relateGoods ?? [];
  if (goods.length === 0) return preferred;

  const candidates = getSongQualityCandidates(preferred, compatibilityMode);
  for (const quality of candidates) {
    if (hasSongQuality(song, quality)) return quality;
  }

  const available = getAvailableSongQualities(song);
  return available[available.length - 1] ?? '128';
};

export const getSongDerivedState = (song: Song): SongDerivedState => {
  const isVip = isVipSong(song);
  const isPaid = isPaidSong(song);
  const isNoCopyright = isNoCopyrightSong(song);
  const isUnavailable = isUnavailableSong(song);
  const canPlay = canPlaySong(song);
  const isPlayable = isPlayableSong(song);
  const unavailableMessage = getSongUnavailableMessage(song);
  const qualityTag = getSongQualityTag(song);
  const privilegeTags = getSongPrivilegeTags(song);

  return {
    isVip,
    isPaid,
    isNoCopyright,
    isUnavailable,
    canPlay,
    isPlayable,
    unavailableMessage,
    qualityTag,
    privilegeTags,
  };
};

/** 酷狗形状的「可用 hash」判据；懒解析源不靠 hash，见 `hasLazySourceIdentifier`。 */
export const hasUsableSongHash = (song: Song): boolean => Boolean(trimSongText(song.hash));

export const isMeaninglessHashlessSong = (song: Song): boolean => {
  const title = String(song.name ?? '').trim();
  const artist = String(song.artist ?? '').trim();
  const album = String(song.album ?? '').trim();
  const cover = String(song.coverUrl ?? '').trim();
  const hash = String(song.hash ?? '').trim();
  const mixSongId = String(song.mixSongId ?? '0').trim();
  const artists = song.artists ?? [];

  return (
    !hash &&
    !title &&
    !artist &&
    artists.length === 0 &&
    !album &&
    !cover &&
    (!mixSongId || mixSongId === '0')
  );
};

/**
 * 队列过滤判据：`true` = 丢弃。
 *
 * ## v2.0.1 修复（MS-P0-3）
 *
 * 旧实现只有 `isMeaninglessHashlessSong || !hasUsableSongHash`，而网易云 / 酷我 / JOOX
 * 的 `hash` 恒为空、`audioUrl` 懒解析 → 整个第三方队列被清空（搜索页「播放全部」失效）。
 * 现在：懒解析源只要**有可用标识**就绝不丢弃；其余曲目保持原规则（`hash` 为准）。
 *
 * ⚠️ 它与 `isPlayableSong` 是两套判据：`isPlayableSong` 用于行内播放 / 取链前校验，
 * 队列过滤走这里（`splitValidSongs` → `resolvePlayableQueue`）。两者必须同步维护，
 * 不能再用其中一个「代表」另一个（2.0.0 的测试假绿就源于此）。
 */
export const shouldFilterInvalidSong = (song: Song): boolean => {
  if (hasLazySourceIdentifier(song)) return false;
  return isMeaninglessHashlessSong(song) || !hasUsableSongHash(song);
};

/**
 * 过滤队列中的无效曲目并统计被丢弃数量。
 *
 * `shouldFilterInvalidSong` 是唯一判据；判据本身的来源说明见上。
 */
export const splitValidSongs = (songs: Song[]): { songs: Song[]; filteredCount: number } => {
  const validSongs: Song[] = [];
  let filteredCount = 0;

  for (const song of songs) {
    if (shouldFilterInvalidSong(song)) {
      filteredCount += 1;
      continue;
    }
    validSongs.push(song);
  }

  return {
    songs: validSongs,
    filteredCount,
  };
};
