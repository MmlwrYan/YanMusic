import type { ExternalPlaylist, ExternalTrack } from '../../../shared/external';
import type { ExternalProvider, ProviderContext } from '../types';
import {
  extractFirstHttpUrl,
  hostLikeInputHost,
  isAllowedHostname,
  isAllowedHttpsUrl,
  parseHttpUrl,
} from '../inputPolicy.ts';
import { fetchAllowedText } from '../safeFetch.ts';

/**
 * 输入来源白名单（MS-P1-4 同类审计）：
 * - `163.com` 及其子域：完整歌单链接只用于提取 ID，随后抓固定模板地址；
 * - `163cn.tv`：短链。**会抓取用户输入 URL**，因此只允许 HTTPS 且每一跳都校验。
 */
const NETEASE_INPUT_DOMAINS = ['163.com', '163cn.tv'] as const;
const NETEASE_SHORT_LINK_DOMAINS = ['163cn.tv'] as const;
/** 短链解析时允许重定向到的网易自有域名（仍只允许 HTTPS）。 */
const NETEASE_SHORT_LINK_REDIRECT_DOMAINS = ['163cn.tv', '163.com'] as const;

const isNeteaseShortLink = (url: URL): boolean =>
  isAllowedHostname(url.hostname, NETEASE_SHORT_LINK_DOMAINS);

/** 不再用 `/163\.com|163cn\.tv/` 匹配整串；先解析 URL 再看 hostname。 */
const isNeteaseInput = (input: string): boolean => {
  const url = extractFirstHttpUrl(input);
  if (url) {
    if (isNeteaseShortLink(url)) return isAllowedHttpsUrl(url, NETEASE_SHORT_LINK_DOMAINS);
    return isAllowedHostname(url.hostname, NETEASE_INPUT_DOMAINS);
  }
  const host = hostLikeInputHost(input);
  return host !== null && isAllowedHostname(host, NETEASE_INPUT_DOMAINS);
};

const ID_PATTERNS: RegExp[] = [
  /music\.163\.com\/[^\s]*?[?#&]id=(\d+)/i,
  /music\.163\.com\/[^\s]*?playlist[\/]?(\d+)/i,
  /playlist[\/=](\d+)/i,
];

const extractId = (input: string): string | null => {
  const trimmed = input.trim();
  // 纯数字 ID
  if (/^\d{6,}$/.test(trimmed)) return trimmed;
  for (const p of ID_PATTERNS) {
    const m = trimmed.match(p);
    if (m && m[1]) return m[1];
  }
  return null;
};

const normalizeArtist = (ar: unknown): string => {
  if (!Array.isArray(ar)) return '';
  return ar
    .map((a) => (a && typeof a === 'object' ? String((a as any).name ?? '') : ''))
    .filter(Boolean)
    .join(' / ');
};

const mapTrack = (t: any): ExternalTrack | null => {
  const title = String(t?.name ?? '').trim();
  if (!title) return null;
  return {
    externalId: String(t?.id ?? ''),
    title,
    artist: normalizeArtist(t?.ar),
    album: t?.al?.name ? String(t.al.name) : undefined,
    duration:
      typeof t?.dt === 'number' && t.dt > 0
        ? Math.round(t.dt / 1000)
        : typeof t?.duration === 'number' && t.duration > 0
          ? Math.round(t.duration / 1000)
          : undefined,
  };
};

// 批量拉取曲目详情，绕开 playlist/detail 只返回前若干完整曲目的限制
const fetchTrackDetailsByIds = async (
  ctx: ProviderContext,
  ids: string[],
  headers: Record<string, string>,
): Promise<Map<string, ExternalTrack>> => {
  const map = new Map<string, ExternalTrack>();
  const BATCH = 500;
  for (let i = 0; i < ids.length; i += BATCH) {
    const slice = ids.slice(i, i + BATCH);
    const c = JSON.stringify(slice.map((id) => ({ id })));
    try {
      const body = await ctx.postForm('https://music.163.com/api/v3/song/detail', { c }, headers);
      const songs: any[] = Array.isArray(body?.songs) ? body.songs : [];
      for (const s of songs) {
        const mapped = mapTrack(s);
        if (mapped && mapped.externalId) map.set(mapped.externalId, mapped);
      }
    } catch {
      // 单批失败不阻塞其余批次
    }
  }
  return map;
};

export const neteaseProvider: ExternalProvider = {
  id: 'netease',
  canHandle: isNeteaseInput,
  resolve: async (req, ctx): Promise<ExternalPlaylist> => {
    const rawInput = String(req?.input ?? '');
    let input = rawInput;

    // 短链解析：只有「输入里的第一个 URL 且为白名单内 HTTPS 短链」才会被抓取；
    // 重定向逐跳校验（只允许 163cn.tv / 163.com 的 HTTPS 地址），不再抓任意 URL。
    const firstUrl = extractFirstHttpUrl(rawInput);
    if (firstUrl && isNeteaseShortLink(firstUrl)) {
      if (!isAllowedHttpsUrl(firstUrl, NETEASE_SHORT_LINK_DOMAINS)) {
        throw new Error('网易云短链仅支持 HTTPS 官方链接');
      }
      try {
        const shortPage = await fetchAllowedText(firstUrl, {
          domains: NETEASE_SHORT_LINK_REDIRECT_DOMAINS,
          maxRedirects: 3,
        });
        // 短链页通常是一段 JS 重定向（或直接 302 到歌曲页），从页面里找目标 URL
        const target = shortPage.html.match(/https?:\/\/[^\s"']*music\.163\.com[^\s"']*/);
        if (target) {
          const targetUrl = parseHttpUrl(target[0]);
          // 只接受网易自有域名；目标 URL 仅用于提取 ID，不会直接抓取
          if (targetUrl && isAllowedHostname(targetUrl.hostname, ['163.com'])) {
            input = targetUrl.toString();
          }
        }
      } catch {
        // 忽略短链解析失败，继续用原输入 regex（不会退回去抓原始短链）
      }
    }

    const id = extractId(input);
    if (!id) throw new Error('未能从输入中识别网易云歌单 ID');

    const url = `https://music.163.com/api/v6/playlist/detail?id=${id}&n=100000`;
    const headers = {
      Referer: 'https://music.163.com/',
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
    };

    const body = await ctx.fetchJson(url, headers);
    const playlist = body?.playlist;
    if (!playlist) {
      throw new Error('网易云返回数据为空，可能歌单不存在或为私密歌单');
    }

    const rawTracks: any[] = Array.isArray(playlist.tracks) ? playlist.tracks : [];
    const initialMap = new Map<string, ExternalTrack>();
    for (const t of rawTracks) {
      const mapped = mapTrack(t);
      if (mapped && mapped.externalId) initialMap.set(mapped.externalId, mapped);
    }

    // playlist/detail 仅完整返回前若干首，需要按 trackIds 顺序补齐其余
    const orderedIds: string[] = Array.isArray(playlist.trackIds)
      ? (playlist.trackIds as any[])
          .map((x) => (x && typeof x === 'object' ? String(x.id ?? '') : String(x ?? '')))
          .filter(Boolean)
      : [];

    const missingIds = orderedIds.filter((id) => !initialMap.has(id));
    if (missingIds.length > 0) {
      const fetched = await fetchTrackDetailsByIds(ctx, missingIds, headers);
      for (const [id, tr] of fetched) initialMap.set(id, tr);
    }

    const tracks: ExternalTrack[] =
      orderedIds.length > 0
        ? orderedIds.map((id) => initialMap.get(id)).filter((t): t is ExternalTrack => !!t)
        : Array.from(initialMap.values());

    return {
      provider: 'netease',
      externalId: id,
      name: String(playlist.name ?? '未命名歌单'),
      description: playlist.description ? String(playlist.description) : undefined,
      coverUrl: playlist.coverImgUrl ? String(playlist.coverImgUrl) : undefined,
      creator: playlist.creator?.nickname ? String(playlist.creator.nickname) : undefined,
      tracks,
    };
  },
};
