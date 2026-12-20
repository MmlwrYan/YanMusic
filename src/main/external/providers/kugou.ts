import log from 'electron-log';
import type {
  ExternalPlaylist,
  ExternalTrack,
  ResolvePlaylistRequest,
} from '../../../shared/external';
import type { ExternalProvider } from '../types';
import {
  extractFirstHttpUrl,
  hostLikeInputHost,
  isAllowedHostname,
  isAllowedHttpsUrl,
  normalizeHostname,
} from '../inputPolicy.ts';
import { fetchAllowedText } from '../safeFetch.ts';

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';

/**
 * 允许抓取的酷狗主机（含子域）。MS-P1-4：只看 `new URL().hostname`，
 * 并且只接受 `https:`；任何用户输入派生的请求（含短链每一跳）都必须先过这层。
 */
const KUGOU_DOMAINS = ['kugou.com'] as const;
const SHORT_LINK_HOST = 't1.kugou.com';
const MAX_SHORT_LINK_REDIRECTS = 5;

const isKugouUrl = (url: URL): boolean => isAllowedHttpsUrl(url, KUGOU_DOMAINS);

/**
 * 来源识别（auto 嗅探）：
 * - 带协议的输入：必须是白名单内的酷狗 HTTPS URL；
 * - 无协议但以酷狗域名开头的输入（如 `m.kugou.com/...`）仍交给酷狗，
 *   由 `resolve` 给出「请粘贴完整 HTTPS 链接」的明确错误（旧实现也会命中 canHandle）。
 * 不再用 `/kugou\.com/.test(input)` 匹配整串（`?x=kugou.com`、`evil/t1.kugou.com` 一律不命中）。
 */
const isKugouInput = (input: string): boolean => {
  const url = extractFirstHttpUrl(input);
  if (url) return isKugouUrl(url);
  const host = hostLikeInputHost(input);
  return host !== null && isAllowedHostname(host, KUGOU_DOMAINS);
};

const isShortLinkUrl = (url: URL): boolean => normalizeHostname(url.hostname) === SHORT_LINK_HOST;

/**
 * 从已校验的 URL 中提取歌单 global_collection_id（仅限有效的 collection_xxx 格式）
 */
const extractCollectionId = (url: URL): string | null => {
  const gid =
    url.searchParams.get('global_specialid') || url.searchParams.get('global_collection_id');
  if (gid && gid.startsWith('collection_')) return gid;

  // kugou.com/yy/special/single/{id}.html
  const specialMatch = url.pathname.match(/\/special\/single\/(\d+)\.html/);
  if (specialMatch) return specialMatch[1];
  return null;
};

/**
 * 从移动端歌单页面 HTML 中提取 window.$output 数据
 */
const parseMobilePageOutput = (
  html: string,
): { listinfo: Record<string, unknown>; songs: Record<string, unknown>[] } | null => {
  const match = html.match(/window\.\$output\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
  if (!match) return null;

  try {
    const data = JSON.parse(match[1]) as Record<string, unknown>;
    const info = data.info as Record<string, unknown> | undefined;
    if (!info) return null;

    const listinfo = (info.listinfo as Record<string, unknown>) || {};
    const songs = Array.isArray(info.songs) ? (info.songs as Record<string, unknown>[]) : [];
    return { listinfo, songs };
  } catch {
    return null;
  }
};

/**
 * 从移动端歌单数据构建 ExternalPlaylist
 */
const buildFromMobilePage = (output: {
  listinfo: Record<string, unknown>;
  songs: Record<string, unknown>[];
}): ExternalPlaylist | null => {
  const { listinfo, songs } = output;
  if (songs.length === 0) return null;

  const tracks: ExternalTrack[] = songs
    .filter((s) => s.name || s.audio_name)
    .map((s) => {
      const rawName = String(s.name || s.audio_name || '');
      // name 格式通常是 "歌手 - 歌名"
      const sepIdx = rawName.indexOf(' - ');
      let title = rawName;
      let artist = '';
      if (sepIdx > 0) {
        artist = rawName.substring(0, sepIdx);
        title = rawName.substring(sepIdx + 3);
      }
      const duration = typeof s.timelen === 'number' ? Math.round(s.timelen / 1000) : undefined;
      return { title, artist, duration };
    });

  if (tracks.length === 0) return null;

  const name = String(listinfo.name || '酷狗歌单');
  const coverUrl = String(listinfo.pic || '').replace('{size}', '480');
  const creator = String(listinfo.list_create_username || '');

  // 检查是否有有效的 global_collection_id
  const gid = String(listinfo.global_collection_id || '');
  const externalId = gid.startsWith('collection_') ? gid : undefined;

  return {
    provider: 'kugou',
    externalId,
    name,
    coverUrl: coverUrl || undefined,
    creator: creator || undefined,
    tracks,
  };
};

/**
 * 从 PC 分享页面 HTML 中提取 dataFromSmarty 歌曲数据
 */
const parseSharePageTracks = (html: string): ExternalTrack[] => {
  // 数据格式: var dataFromSmarty = [...],//当前页面歌曲信息
  const match = html.match(/var\s+dataFromSmarty\s*=\s*(\[[\s\S]*?\])\s*[,;]/);
  if (!match) return [];

  try {
    const data = JSON.parse(match[1]) as Array<Record<string, unknown>>;
    return data
      .filter((item) => item.song_name || item.audio_name)
      .map((item) => {
        const title = String(item.song_name || '').replace(/&amp;/g, '&');
        const artist = String(item.author_name || '').replace(/&amp;/g, '&');
        const duration =
          typeof item.timelength === 'number' ? Math.round(item.timelength / 1000) : undefined;
        return { title, artist, duration };
      });
  } catch {
    return [];
  }
};

/**
 * 检查 URL 是否为移动端歌单页面（m.kugou.com/songlist/gcid_xxx）
 */
const isMobileSonglistUrl = (url: URL): boolean => /\/songlist\/gcid_/.test(url.pathname);

/**
 * 构建移动端歌单页面 URL（确保使用 m3ws.kugou.com 以获取 SSR 数据）
 * 入参已通过主机白名单校验，这里只做 https 与主机名改写。
 */
const buildMobileSonglistUrl = (url: URL): URL => {
  const next = new URL(url.toString());
  next.protocol = 'https:';
  if (normalizeHostname(next.hostname) === 'm.kugou.com') {
    next.hostname = 'm3ws.kugou.com';
  }
  return next;
};

const extractCollectionIdFrom = (urls: URL[]): string | null => {
  for (const item of urls) {
    const id = extractCollectionId(item);
    if (id) return id;
  }
  return null;
};

export const kugouProvider: ExternalProvider = {
  id: 'kugou',
  canHandle: isKugouInput,
  resolve: async (req: ResolvePlaylistRequest): Promise<ExternalPlaylist> => {
    const input = String(req?.input ?? '').trim();
    // 抓取前校验：必须是白名单内的酷狗 HTTPS 链接；不再从输入里抠任意 URL 直接抓。
    const url = extractFirstHttpUrl(input);
    if (!url || !isKugouUrl(url)) {
      throw new Error('仅支持酷狗官方 HTTPS 歌单链接（kugou.com），请检查链接是否正确。');
    }
    // 日志只记 origin + pathname，避免把 query 里的参数原样落盘
    log.info('[Kugou] Resolving URL:', `${url.origin}${url.pathname}`);

    // 1. 直接从 URL 提取 collection_xxx / special single ID
    const collectionId = extractCollectionId(url);
    if (collectionId) {
      return {
        provider: 'kugou',
        externalId: collectionId,
        name: '',
        tracks: [],
      };
    }

    // 2. 移动端歌单页面（m.kugou.com/songlist/gcid_xxx）
    if (isMobileSonglistUrl(url)) {
      try {
        const res = await fetchAllowedText(buildMobileSonglistUrl(url), {
          domains: KUGOU_DOMAINS,
          headers: { 'User-Agent': MOBILE_UA },
        });
        const output = parseMobilePageOutput(res.html);
        if (output) {
          const playlist = buildFromMobilePage(output);
          if (playlist) return playlist;
        }
      } catch (e) {
        log.warn('[Kugou] Mobile page fetch failed:', e);
      }
    }

    // 3. 短链接（t1.kugou.com）：逐跳校验重定向；遇到歌单 ID 立即返回，否则跟进到最终页解析
    if (isShortLinkUrl(url)) {
      let visited: URL[] = [];
      let finalHtml = '';
      try {
        const res = await fetchAllowedText(url, {
          domains: KUGOU_DOMAINS,
          maxRedirects: MAX_SHORT_LINK_REDIRECTS,
          stopOn: (next) => extractCollectionId(next) !== null,
        });
        visited = res.visited;
        finalHtml = res.html;
        log.info(
          '[Kugou] Short link redirect chain:',
          visited.map((item) => `${item.origin}${item.pathname}`),
        );
      } catch (e) {
        // 跳转到非白名单主机 / 超过跳数等一律拒绝，不再回退去抓原始短链
        log.warn('[Kugou] Short link resolve failed:', e);
        throw new Error(
          `酷狗短链解析失败：${e instanceof Error ? e.message : '请检查链接是否正确'}`,
        );
      }

      // 3a. 重定向链中出现 collection ID / special single ID
      const redirectCollectionId = extractCollectionIdFrom(visited);
      if (redirectCollectionId) {
        return {
          provider: 'kugou',
          externalId: redirectCollectionId,
          name: '',
          tracks: [],
        };
      }

      // 3b. 重定向到移动端歌单页面：改用 m3ws 页面拿 SSR 数据
      const mobileHop = visited.find((item) => isMobileSonglistUrl(item));
      if (mobileHop) {
        try {
          const mobile = await fetchAllowedText(buildMobileSonglistUrl(mobileHop), {
            domains: KUGOU_DOMAINS,
            headers: { 'User-Agent': MOBILE_UA },
          });
          const output = parseMobilePageOutput(mobile.html);
          if (output) {
            const playlist = buildFromMobilePage(output);
            if (playlist) return playlist;
          }
        } catch (e) {
          log.warn('[Kugou] Mobile page fetch failed:', e);
        }
      }

      // 3c. 从最终页 HTML 提取歌曲（PC 分享页 dataFromSmarty）
      const tracks = parseSharePageTracks(finalHtml);
      log.info(
        '[Kugou] Share page HTML length:',
        finalHtml.length,
        'has dataFromSmarty:',
        finalHtml.includes('dataFromSmarty'),
        'Parsed tracks:',
        tracks.length,
      );
      if (tracks.length > 0) {
        return {
          provider: 'kugou',
          name: '酷狗分享歌单',
          tracks,
        };
      }
      throw new Error('无法从该酷狗链接中提取歌单信息，请检查链接是否正确。');
    }

    // 4. 其他 kugou.com 页面：尝试从 HTML 提取
    try {
      const res = await fetchAllowedText(url, { domains: KUGOU_DOMAINS });
      // 先尝试移动端格式
      const output = parseMobilePageOutput(res.html);
      if (output) {
        const playlist = buildFromMobilePage(output);
        if (playlist) return playlist;
      }
      // 再尝试 PC 分享页面格式
      const tracks = parseSharePageTracks(res.html);
      if (tracks.length > 0) {
        return {
          provider: 'kugou',
          name: '酷狗分享歌单',
          tracks,
        };
      }
    } catch (e) {
      log.warn('[Kugou] Page fetch failed:', e);
    }

    throw new Error('无法从该酷狗链接中提取歌单信息，请检查链接是否正确。');
  },
};
