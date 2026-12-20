import type { ExternalPlaylist, ExternalTrack } from '../../../shared/external';
import type { ExternalProvider } from '../types';
import {
  extractFirstHttpUrl,
  hostLikeInputHost,
  isAllowedHostname,
  isAllowedHttpsUrl,
} from '../inputPolicy.ts';
import { fetchAllowedText } from '../safeFetch.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/**
 * 汽水音乐输入白名单（MS-P1-4 同类审计）：
 * - `qishui.douyin.com`：短链。**会抓取用户输入 URL**，只允许 HTTPS 官方短链路径，重定向逐跳校验；
 * - `music.douyin.com`：完整歌单链接。仅提取 `playlist_id` 后抓固定模板地址，不直接抓用户 URL。
 */
const QISHUI_SHORT_DOMAINS = ['qishui.douyin.com'] as const;
const QISHUI_PLAYLIST_DOMAINS = ['music.douyin.com'] as const;
const QISHUI_INPUT_DOMAINS = ['qishui.douyin.com', 'music.douyin.com'] as const;
/**
 * 短链/页面请求允许的主机（含重定向目标）：仅抖音自有域名，且必须 HTTPS。
 * 首跳已在 `resolvePageUrl` 收窄到 qishui.douyin.com / music.douyin.com；
 * 重定向允许整个 douyin.com（抖音自有子域），避免官方短链跳到 m./www. 等子域时误伤。
 */
const QISHUI_FETCH_DOMAINS = ['douyin.com'] as const;
const QISHUI_SHORT_PATH = /^\/s\/[A-Za-z0-9]+$/;

const buildPlaylistUrl = (id: string): string =>
  `https://music.douyin.com/qishui/share/playlist?playlist_id=${id}`;

/** 不再用整串正则识别来源：先解析 URL 再看 hostname。 */
const isQishuiInput = (input: string): boolean => {
  const url = extractFirstHttpUrl(input);
  if (url) {
    if (isAllowedHostname(url.hostname, QISHUI_SHORT_DOMAINS)) {
      return isAllowedHttpsUrl(url, QISHUI_SHORT_DOMAINS);
    }
    return isAllowedHostname(url.hostname, QISHUI_INPUT_DOMAINS);
  }
  // 无协议输入：`music.douyin.com/qishui/share/playlist?...` 仍可识别
  const host = hostLikeInputHost(input);
  return host !== null && isAllowedHostname(host, QISHUI_INPUT_DOMAINS);
};

/**
 * 从用户输入中提取/重建歌单页面 URL
 * 支持格式：
 * - 短链：https://qishui.douyin.com/s/xxxxx（逐跳校验重定向）
 * - 完整链接：https://music.douyin.com/qishui/share/playlist?playlist_id=xxx（重建为固定模板）
 * - 纯数字 ID
 */
const resolvePageUrl = (input: string): string => {
  const trimmed = String(input ?? '').trim();

  // 纯数字 ID
  if (/^\d{10,}$/.test(trimmed)) return buildPlaylistUrl(trimmed);

  const url = extractFirstHttpUrl(trimmed);
  if (url) {
    // 短链：只有 https + qishui.douyin.com + /s/<token> 才允许直接抓取
    if (isAllowedHostname(url.hostname, QISHUI_SHORT_DOMAINS)) {
      if (!isAllowedHttpsUrl(url, QISHUI_SHORT_DOMAINS) || !QISHUI_SHORT_PATH.test(url.pathname)) {
        throw new Error('汽水音乐短链仅支持 HTTPS 官方分享链接');
      }
      return url.toString();
    }
    // 完整歌单链接：只取 playlist_id，重建固定地址；不抓用户输入的 URL
    if (isAllowedHostname(url.hostname, QISHUI_PLAYLIST_DOMAINS)) {
      const playlistId = url.searchParams.get('playlist_id') || '';
      if (/^\d+$/.test(playlistId)) return buildPlaylistUrl(playlistId);
    }
    throw new Error('仅支持汽水音乐官方 HTTPS 歌单链接（qishui.douyin.com / music.douyin.com）');
  }

  // 无协议输入：只认 `playlist_id`，重建固定地址
  const idMatch = trimmed.match(/[?&]playlist_id=(\d+)/);
  if (idMatch) return buildPlaylistUrl(idMatch[1]);

  throw new Error('未能从输入中识别汽水音乐歌单链接或 ID');
};

interface QishuiArtist {
  id?: string;
  name?: string;
  simple_display_name?: string;
}

interface QishuiTrack {
  id?: string;
  name?: string;
  duration?: number;
  artists?: QishuiArtist[];
  album?: {
    id?: string;
    name?: string;
  };
}

interface QishuiMedia {
  id?: string;
  type?: string;
  entity?: {
    track?: QishuiTrack;
  };
}

interface QishuiPlaylistInfo {
  id?: string;
  title?: string;
  count_tracks?: number;
  url_cover?: {
    uri?: string;
    urls?: string[];
  };
  owner?: {
    nickname?: string;
    public_name?: string;
  };
}

interface QishuiPageData {
  medias?: QishuiMedia[];
  playlistInfo?: QishuiPlaylistInfo;
}

const normalizeArtist = (artists?: QishuiArtist[]): string => {
  if (!Array.isArray(artists) || artists.length === 0) return '';
  return artists
    .map((a) => a?.name || a?.simple_display_name || '')
    .filter(Boolean)
    .join(' / ');
};

const buildCoverUrl = (urlCover?: QishuiPlaylistInfo['url_cover']): string | undefined => {
  if (!urlCover?.urls?.length || !urlCover.uri) return undefined;
  return `${urlCover.urls[0]}${urlCover.uri}~tplv-b829550vbb-crop-center:720:720.jpg`;
};

const mapTrack = (media: QishuiMedia): ExternalTrack | null => {
  const track = media?.entity?.track;
  if (!track?.name) return null;
  return {
    externalId: track.id || media.id || undefined,
    title: track.name.trim(),
    artist: normalizeArtist(track.artists),
    album: track.album?.name || undefined,
    // 汽水的 duration 单位是毫秒，转为秒
    duration:
      typeof track.duration === 'number' && track.duration > 0
        ? Math.round(track.duration / 1000)
        : undefined,
  };
};

/**
 * 从 HTML 中解析 _ROUTER_DATA 嵌入的歌单数据
 */
const parsePageData = (html: string): QishuiPageData => {
  const startMarker = '_ROUTER_DATA';
  const startIdx = html.indexOf(startMarker);
  if (startIdx === -1) {
    throw new Error('无法从汽水音乐页面中提取数据，可能页面结构已变更');
  }
  const jsonStart = html.indexOf('{', startIdx);
  if (jsonStart === -1) {
    throw new Error('无法从汽水音乐页面中定位数据起始位置');
  }
  // JSON 后紧跟 ";\n" + 其他脚本代码
  const endMarkers = [';\nfunction', ';\n</script>', ';\n'];
  let jsonStr = '';
  for (const marker of endMarkers) {
    const endIdx = html.indexOf(marker, jsonStart);
    if (endIdx !== -1) {
      jsonStr = html.slice(jsonStart, endIdx);
      break;
    }
  }
  if (!jsonStr) {
    throw new Error('无法从汽水音乐页面中提取完整数据');
  }

  try {
    const routerData = JSON.parse(jsonStr);
    return routerData?.loaderData?.playlist_page ?? {};
  } catch {
    throw new Error('解析汽水音乐页面数据失败');
  }
};

export const qishuiProvider: ExternalProvider = {
  id: 'qishui',
  canHandle: isQishuiInput,
  resolve: async (req): Promise<ExternalPlaylist> => {
    const pageUrl = resolvePageUrl(String(req?.input ?? ''));

    // 请求歌单分享页面：短链重定向逐跳校验（仅抖音自有 HTTPS 域名），
    // 完整链接已重建为固定模板地址。
    const page = await fetchAllowedText(new URL(pageUrl), {
      domains: QISHUI_FETCH_DOMAINS,
      headers: { 'User-Agent': UA },
      maxRedirects: 5,
    });
    const pageData = parsePageData(page.html);

    const playlistInfo = pageData.playlistInfo;
    if (!playlistInfo) {
      throw new Error('汽水音乐返回数据中无歌单信息，可能歌单不存在或为私密歌单');
    }

    const medias = pageData.medias ?? [];
    if (medias.length === 0) {
      throw new Error('该歌单没有歌曲或为私密歌单');
    }

    const tracks = medias.map(mapTrack).filter((t): t is ExternalTrack => t !== null);

    return {
      provider: 'qishui',
      externalId: playlistInfo.id || undefined,
      name: playlistInfo.title || '未命名歌单',
      coverUrl: buildCoverUrl(playlistInfo.url_cover),
      creator: playlistInfo.owner?.nickname || playlistInfo.owner?.public_name || undefined,
      tracks,
    };
  },
};
