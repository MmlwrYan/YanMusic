/**
 * 外部歌单导入（src/main/external）的输入 / URL 安全策略。
 *
 * MS-P1-4：旧实现用 `/kugou\.com/.test(input)` 这类**整串正则**判断来源，
 * 再把输入里抠出的任意 `https?://...` 直接交给 axios 抓取；攻击者可以用
 * `http://127.0.0.1/?x=kugou.com`、`http://evil/t1.kugou.com/...` 等构造
 * 让主进程访问任意主机（SSRF）。
 *
 * 本模块只做纯解析/判定，无 Electron/axios 等运行时依赖，可被 `node --test`
 * 直接导入；各 provider 的 `canHandle` 与抓取前校验都必须走这里。
 */

/** 匹配 URL 尾部的中英文标点（用户从聊天/文档里复制链接时常带上）。 */
const TRAILING_URL_PUNCTUATION = /[)\]}>,，。！？；;]+$/;

/**
 * 规范化主机名：小写、去掉单个尾点。
 * `new URL()` 已做小写化，但尾点会保留（`kugou.com.`）——DNS 上等价于 `kugou.com`，
 * 这里统一规范化，避免尾点造成白名单绕过或误拒。
 */
export const normalizeHostname = (hostname: string): string => {
  const lower = String(hostname ?? '')
    .trim()
    .toLowerCase();
  return lower.endsWith('.') ? lower.slice(0, -1) : lower;
};

/**
 * 主机名白名单：精确等于，或为 `.<domain>` 子域。
 * 只看 hostname，绝不看整串 URL/query（`?x=kugou.com` 之类不再命中）。
 */
export const isAllowedHostname = (hostname: string, domains: readonly string[]): boolean => {
  const host = normalizeHostname(hostname);
  // 空主机、连续点（`kugou.com..`）一律拒绝；单个尾点已在 normalize 中规范化。
  if (!host || host.includes('..')) return false;
  return domains.some((domain) => {
    const normalized = normalizeHostname(domain);
    return normalized.length > 0 && (host === normalized || host.endsWith(`.${normalized}`));
  });
};

/**
 * 可以安全抓取的 URL 的硬性要求：仅 `https:`、不带凭据、默认端口、
 * 主机命中白名单。用于所有“会向用户输入派生的地址发起请求”的场景。
 */
export const isAllowedHttpsUrl = (url: URL, domains: readonly string[]): boolean => {
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  // URL 解析会把 https 默认端口 443 规范化为空串；非空即非常规端口。
  if (url.port !== '') return false;
  return isAllowedHostname(url.hostname, domains);
};

/** 解析 http(s) URL（不校验主机），失败返回 null。 */
export const parseHttpUrl = (raw: string): URL | null => {
  try {
    const url = new URL(String(raw ?? '').trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url;
  } catch {
    return null;
  }
};

/**
 * 从用户输入中取第一个 http(s) URL；忽略前后文字与尾随标点。
 * 只做解析，不做主机校验——调用方必须再用白名单判定。
 */
export const extractFirstHttpUrl = (input: string): URL | null => {
  const match = String(input ?? '').match(/https?:\/\/[^\s<>"'`]+/i);
  if (!match) return null;
  return parseHttpUrl(match[0].replace(TRAILING_URL_PUNCTUATION, ''));
};

/**
 * 取无协议输入里第一个“像主机”的 token（如 `music.163.com/playlist/123`、
 * `分享：www.kuwo.cn/playlist_detail/123`）。
 *
 * 仅用于来源识别与给出明确错误，**绝不能**拿它拼 URL 去抓取；抓取路径必须走
 * `extractFirstHttpUrl` + `isAllowedHttpsUrl`。
 * 只取第一个候选：`evil.com/kuwo.cn` 得到 `evil.com`，不会因为后面出现白名单域名而命中；
 * 查询串里的 `?x=kuwo.cn`（`=`/`?`/`&` 不算分隔符）不会被当成主机。
 */
export const hostLikeInputHost = (input: string): string | null => {
  const match = String(input ?? '').match(
    /(?:^|[\s"'`【\[（(,，;；:：])((?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:[/?#]|[\s"'`】\]）),，。！？；;]|$)/i,
  );
  return match ? normalizeHostname(match[1]) : null;
};

/**
 * 来源识别：输入含 http(s) URL 时看 URL 的 hostname；否则看无协议 host。
 * 注意：这不代表允许抓取；需要抓取用户 URL 的 provider 还必须过 `isAllowedHttpsUrl`
 * 与逐跳重定向校验。
 */
export const inputMatchesHosts = (input: string, domains: readonly string[]): boolean => {
  const url = extractFirstHttpUrl(input);
  if (url) return isAllowedHostname(url.hostname, domains);
  const host = hostLikeInputHost(input);
  return host !== null && isAllowedHostname(host, domains);
};

/**
 * 显式选择 provider 时的输入校验（`resolvePlaylist` 调用）。
 *
 * 旧实现里显式 provider 直接跳过 `canHandle`：选择「酷狗」后任意 `https?://...`
 * 都会被抓取。这里规定：输入里带 http(s) URL 时（纯文本 provider 除外——它不发起
 * 任何网络请求），该 URL 必须通过 provider 自己的 `canHandle`（主机/协议白名单）；
 * 纯 ID、纯文本仍交给 provider 的 `resolve` 处理，保持既有能力。
 */
export const explicitProviderInputError = (
  providerId: string,
  input: string,
  canHandle: (input: string) => boolean,
): string | null => {
  if (providerId === 'text') return null;
  if (!/https?:\/\//i.test(String(input ?? ''))) return null;
  let matched = false;
  try {
    matched = canHandle(input);
  } catch {
    // canHandle 自身抛错时按“不匹配”处理（不能让它把 resolvePlaylist 变成未捕获异常）
    matched = false;
  }
  if (matched) return null;
  return '输入链接与所选来源不匹配（仅支持各来源官方 HTTPS 链接），请检查链接或改用自动识别';
};
