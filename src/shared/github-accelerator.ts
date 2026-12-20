/**
 * 纯字符串归一化（去首尾空白与末尾斜杠）。
 * ⚠️ 它**不是**安全校验：需要判断地址是否可信时请用 `normalizeTrustedGithubAcceleratorUrl`。
 */
export const normalizeGithubAcceleratorUrl = (value?: string): string =>
  String(value ?? '')
    .trim()
    .replace(/\/+$/, '');

export const isGithubHostedUrl = (value: string): boolean => {
  try {
    const { hostname } = new URL(value);
    return (
      hostname === 'github.com' ||
      hostname === 'raw.githubusercontent.com' ||
      hostname === 'codeload.github.com' ||
      hostname.endsWith('.githubusercontent.com')
    );
  } catch {
    return false;
  }
};

/**
 * 受信 GitHub 加速地址校验（MC-P0-1，2.0.1）。
 *
 * 更新源只允许来自主进程可读的持久化设置（`pinia:setting` 的 `githubProxyUrl`），
 * 不再信任渲染层每次请求里传入的 URL。这里把「哪些地址可以作为加速前缀」抽成
 * 零依赖纯函数，便于 `node --test` 直接覆盖；主进程 ipc/settings.ts 只调用它。
 *
 * 规则（fail-closed，任一条不满足即返回空串，由调用方回退直连 GitHub）：
 * - 仅 `https:`（禁止 `http:`，更新链路不接受明文传输）；
 * - 禁止 URL 内嵌凭据（`user:pass@`）；
 * - 仅默认 443 端口（显式 `:443` 会被 `new URL` 归一为空端口；其余端口一律拒绝）；
 * - 主机必须是可公开解析的域名：拒绝 IP 字面量（IPv4/IPv6；十进制、十六进制、
 *   简写等写法会先被 WHATWG URL 归一成点分四段，再由 IPv4 规则拦下）、
 *   `localhost`、单标签主机名（`intranet` / `router` 之类内网机器名），以及
 *   `.local`、`.internal`、`.lan`、`.home`、`.arpa` 等内网/保留后缀；
 * - 不允许 query / hash（避免拼成 `${accelerator}/${target}` 时语义错乱）；
 * - 路径可作为前缀保留（如 `https://mirror.example.com/github`），末尾斜杠归一掉。
 *
 * 注意：本函数只判断「地址格式与主机可信度」，不验证该主机是否真的反代 GitHub，
 * 也不替代更新包签名/完整性校验的长期信任链建设。
 */
const BLOCKED_ACCELERATOR_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  // 已知会解析到回环/内网地址的通配 DNS 服务自身
  'nip.io',
  'sslip.io',
  'xip.io',
  'localtest.me',
  'lvh.me',
  'vcap.me',
]);

// 内网/保留后缀：mDNS、ICANN 保留私有域、K8s 服务域等。
const BLOCKED_ACCELERATOR_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.intranet',
  '.lan',
  '.home',
  '.arpa',
  '.corp',
  '.private',
  '.svc',
];

// 已知会解析到回环/内网地址的通配 DNS 服务（如 `127.0.0.1.nip.io`）。
// 只按语法无法发现 DNS 解析结果，这里至少挡掉最常见的几类。
const BLOCKED_ACCELERATOR_WILDCARD_DNS_SUFFIXES = [
  '.nip.io',
  '.sslip.io',
  '.xip.io',
  '.localtest.me',
  '.lvh.me',
  '.vcap.me',
];

const IPV4_LITERAL_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
// DNS label：字母/数字开头结尾，中间可含连字符，单段最长 63 字符。
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_ACCELERATOR_URL_LENGTH = 2048;

const isPublicAcceleratorHostname = (hostname: string): boolean => {
  // IPv6 字面量在 WHATWG URL 中带方括号（如 `[::1]`、`[::ffff:7f00:1]`）。
  if (hostname.startsWith('[') || hostname.endsWith(']')) return false;
  // `new URL` 已把各种数字写法归一成点分四段 IPv4，这里统一拒绝（含公网 IP：
  // 用户应填写域名，IP 无法与 TLS 证书/可读来源对应）。
  if (IPV4_LITERAL_PATTERN.test(hostname)) return false;
  if (!hostname || hostname.length > 253) return false;
  // 末尾带点（FQDN 形式）可能造成与证书/配置不一致，直接拒绝。
  if (hostname.endsWith('.')) return false;
  // 单标签主机名（`intranet`、`router`、`metadata` 等）只可能是内网机器名。
  if (!hostname.includes('.')) return false;
  if (BLOCKED_ACCELERATOR_HOSTNAMES.has(hostname)) return false;
  const matchesBlockedSuffix = (suffixes: string[]) =>
    suffixes.some((suffix) => hostname === suffix || hostname.endsWith(suffix));
  if (matchesBlockedSuffix(BLOCKED_ACCELERATOR_HOST_SUFFIXES)) return false;
  if (matchesBlockedSuffix(BLOCKED_ACCELERATOR_WILDCARD_DNS_SUFFIXES)) return false;

  const labels = hostname.split('.');
  if (!labels.every((label) => DNS_LABEL_PATTERN.test(label))) return false;
  // 顶级域必须是含字母、至少 2 字符的合法域名标签（兜底纯数字 TLD / IP 变体）。
  const topLevelDomain = labels[labels.length - 1];
  return topLevelDomain.length >= 2 && /[a-z]/.test(topLevelDomain);
};

/**
 * 归一化并校验受信加速地址：合法返回 `https://host[/path]`（无末尾斜杠），
 * 否则返回空串。调用方应把空串视为「不启用加速，直连 GitHub」。
 */
export const normalizeTrustedGithubAcceleratorUrl = (value?: unknown): string => {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw.length > MAX_ACCELERATOR_URL_LENGTH) return '';

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return '';
  }

  if (url.protocol !== 'https:') return '';
  if (url.username || url.password) return '';
  // `new URL` 会把显式 `:443` 归一为空端口；非空即非默认端口。
  if (url.port) return '';
  if (url.search || url.hash) return '';
  if (!isPublicAcceleratorHostname(url.hostname)) return '';

  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
};

/**
 * 从渲染层设置持久化对象（`pinia:setting` 反序列化结果）中读取受信加速地址。
 * 只接受字符串字段，其余类型（数组/对象/数字等）一律视为未设置。
 */
export const readTrustedGithubAcceleratorUrl = (settings: unknown): string => {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return '';
  return normalizeTrustedGithubAcceleratorUrl(
    (settings as { githubProxyUrl?: unknown }).githubProxyUrl,
  );
};

export const applyGithubAcceleratorUrl = (url: string, acceleratorUrl?: string): string => {
  const target = String(url ?? '').trim();
  // 防御纵深：即使调用方传入了未经校验的值，也只接受受信加速地址。
  const accelerator = normalizeTrustedGithubAcceleratorUrl(acceleratorUrl);
  if (!target || !accelerator) return target;

  let targetUrl: URL;
  try {
    targetUrl = new URL(target);
  } catch {
    return target;
  }
  // 仅加速 https 的 GitHub 托管地址；http 目标、带凭据目标、非 GitHub 目标原样返回。
  if (targetUrl.protocol !== 'https:') return target;
  if (targetUrl.username || targetUrl.password) return target;
  if (!isGithubHostedUrl(target)) return target;
  return `${accelerator}/${target}`;
};

interface GithubAcceleratorFallbackOptions<T> {
  acceleratorEnabled: boolean;
  accelerated: () => Promise<T>;
  github: () => Promise<T>;
  onAcceleratorFailure?: (error: unknown) => void;
  shouldFallback?: (error: unknown) => boolean;
}

export const runGithubAcceleratorFallback = async <T>({
  acceleratorEnabled,
  accelerated,
  github,
  onAcceleratorFailure,
  shouldFallback = () => true,
}: GithubAcceleratorFallbackOptions<T>): Promise<T> => {
  if (!acceleratorEnabled) return github();
  try {
    return await accelerated();
  } catch (error) {
    if (!shouldFallback(error)) throw error;
    onAcceleratorFailure?.(error);
    return github();
  }
};
