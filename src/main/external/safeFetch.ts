import axios from 'axios';
import { isAllowedHttpsUrl } from './inputPolicy.ts';

/**
 * 带“逐跳主机白名单”校验的文本抓取（MS-P1-4）。
 *
 * axios 默认会自动跟随重定向，但不会校验 `Location` 指向哪里：
 * 一个允许的短链主机只要 302 到 `http://127.0.0.1/...`，主进程就会替攻击者
 * 发起内网请求。这里改为 `maxRedirects: 0` 手动跟随，**每一跳**都重新做
 * `https:` + 主机白名单校验，超限或跳转到非白名单主机立即拒绝。
 */

export interface SafeTextFetchOptions {
  /** 允许访问的主机（自身或子域）；初始 URL 与每一跳重定向都必须命中。 */
  domains: readonly string[];
  headers?: Record<string, string>;
  /** 最大重定向跳数，默认 5 */
  maxRedirects?: number;
  /** 命中后立即停止（不再请求该目标），用于短链中提前识别歌单 ID */
  stopOn?: (url: URL) => boolean;
  timeoutMs?: number;
}

export interface SafeTextFetchResult {
  url: URL;
  status: number;
  html: string;
  /** 依次访问过的 URL（含起始地址与每一跳的重定向目标） */
  visited: URL[];
  /** 是否被 `stopOn` 提前终止（此时未请求该目标、html 为空） */
  stopped: boolean;
}

const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 15000;

export const fetchAllowedText = async (
  startUrl: URL,
  options: SafeTextFetchOptions,
): Promise<SafeTextFetchResult> => {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let current = startUrl;
  const visited: URL[] = [current];

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isAllowedHttpsUrl(current, options.domains)) {
      throw new Error('目标地址不在允许的 HTTPS 域名白名单内，已拒绝请求');
    }

    const res = await axios.get(current.toString(), {
      headers: options.headers ?? {},
      maxRedirects: 0,
      validateStatus: () => true,
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      responseType: 'text',
      transformResponse: [(data) => data],
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.location;
      if (!location) throw new Error('重定向响应缺少 Location，已中止解析');
      let next: URL;
      try {
        // Location 可能是相对路径，按当前地址解析
        next = new URL(String(location), current);
      } catch {
        throw new Error('重定向目标地址无效，已中止解析');
      }
      if (!isAllowedHttpsUrl(next, options.domains)) {
        throw new Error('重定向目标不在允许的 HTTPS 域名白名单内，已拒绝请求');
      }
      visited.push(next);
      if (options.stopOn?.(next)) {
        return { url: next, status: res.status, html: '', visited, stopped: true };
      }
      current = next;
      continue;
    }

    if (res.status >= 400) throw new Error(`远端返回 ${res.status}`);
    const html = typeof res.data === 'string' ? res.data : String(res.data ?? '');
    return { url: current, status: res.status, html, visited, stopped: false };
  }

  throw new Error('重定向次数过多，已中止解析');
};
