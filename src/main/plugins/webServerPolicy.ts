/**
 * P1-6（v2.0.1）：插件本地 Web 服务的请求准入策略（零 electron 依赖，可真行为单测）。
 *
 * ## 背景
 *
 * 插件 Web 服务只监听 `127.0.0.1`，但“回环地址”不等于“可信来源”：
 * - 任意网页都可以向 `http://127.0.0.1:<port>` 发请求（表单 / `fetch(..., {mode:'no-cors'})` /
 *   图片 / 导航）——`remoteAddress` 恒为回环，无法区分“本机可信客户端”与“浏览器里的恶意网页”；
 * - DNS rebinding 可让外部域名解析到 127.0.0.1；服务端若不校验 `Host`，页面就可能读取响应；
 * - 旧实现没有任何 Host / Origin 校验，也没有速率/并发/pending 上限。
 *
 * ## 策略（P1-6 的最小充分集合）
 *
 * 1. `Host` 必须存在且是 `127.0.0.1:<port>` / `localhost:<port>`（端口必须等于实际监听端口，
 *    80 端口允许省略 `:80`）——挡住 DNS rebinding 与“用错误 Host 访问本机服务”；
 * 2. `Origin` **若存在**必须是 `http://127.0.0.1:<port>` / `http://localhost:<port>`；
 *    `Origin: null`（file:// / 沙箱 / 重定向等不可信来源）拒绝；不存在则放行
 *    （curl / Node / 本地脚本通常不带 Origin，保持兼容）；
 * 3. `Sec-Fetch-Site` **若存在**只允许 `same-origin` / `none`：现代浏览器会自动发送它，
 *    可拦住“恶意网页用不带 Origin 的 GET 触发插件处理器”的 CSRF 面，而同源页面与地址栏
 *    直接访问（`none`）不受影响；
 * 4. 每 server 的 pending 数、在途请求数与请求速率上限见下方常量（在 `pluginWebServer.ts`
 *    的请求入口执行）。
 *
 * ⚠️ 刻意**不强制 token**：`listen` 结果里的 `url` / `origin` 是既有插件契约（`server.url`），
 * 强制 token 会破坏所有现有插件与外部客户端。token 作为可选的 2.1 能力记录在交付说明中。
 */

/** 同一插件 Web 服务同时等待插件响应的请求数上限。 */
export const PLUGIN_WEB_SERVER_MAX_PENDING_REQUESTS = 32;
/** 同一插件 Web 服务此刻正在处理（含读取请求体）的请求数上限。 */
export const PLUGIN_WEB_SERVER_MAX_IN_FLIGHT_REQUESTS = 48;
/** 速率限制窗口（毫秒）。 */
export const PLUGIN_WEB_SERVER_RATE_LIMIT_WINDOW_MS = 10_000;
/** 每个窗口内允许进入 handler 的请求数。 */
export const PLUGIN_WEB_SERVER_RATE_LIMIT_MAX_REQUESTS = 240;

export type PluginWebServerRequestHeaders = Record<string, string | string[] | undefined>;

export type PluginWebServerRequestGateResult =
  { ok: true } | { ok: false; status: 400 | 403; error: string };

export interface PluginWebServerRateLimitState {
  windowStartedAt: number;
  count: number;
}

export const createPluginWebServerRateLimitState = (): PluginWebServerRateLimitState => ({
  windowStartedAt: 0,
  count: 0,
});

const readSingleHeaderValue = (value: string | string[] | undefined): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

/** 允许的 Host 头（小写）。`localhost` 与 `127.0.0.1` 都指向本机回环。 */
export const getPluginWebServerAllowedHosts = (port: number): string[] => {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (port === 80) hosts.push('127.0.0.1', 'localhost');
  return hosts;
};

/** 允许的 Origin（小写）。只接受 http 回环源；端口必须等于实际监听端口。 */
export const getPluginWebServerAllowedOrigins = (port: number): string[] => {
  const origins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  if (port === 80) origins.push('http://127.0.0.1', 'http://localhost');
  return origins;
};

/**
 * 校验 Host / Origin / Sec-Fetch-Site。
 *
 * 返回 `{ ok: false, status }` 时调用方应直接回 400/403，**不得**读取请求体或转发给插件。
 */
export const evaluatePluginWebServerRequestGate = (
  headers: PluginWebServerRequestHeaders | undefined,
  port: number,
): PluginWebServerRequestGateResult => {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, status: 400, error: '插件 Web 服务端口无效' };
  }

  const host = readSingleHeaderValue(headers?.host);
  if (!host) {
    // 缺少 Host、多个 Host、或非字符串值：HTTP/1.1 必须带唯一 Host，直接拒绝。
    return { ok: false, status: 400, error: '缺少或非法的 Host 头' };
  }
  if (!getPluginWebServerAllowedHosts(port).includes(host.toLowerCase())) {
    return { ok: false, status: 403, error: 'Host 头不是本机地址' };
  }

  const hasOrigin =
    Boolean(headers) &&
    Object.prototype.hasOwnProperty.call(headers, 'origin') &&
    headers?.origin !== undefined;
  if (hasOrigin) {
    const origin = readSingleHeaderValue(headers?.origin);
    if (!origin || origin.toLowerCase() === 'null') {
      return { ok: false, status: 403, error: 'Origin 头非法' };
    }
    if (!getPluginWebServerAllowedOrigins(port).includes(origin.toLowerCase())) {
      return { ok: false, status: 403, error: 'Origin 头不是本机源' };
    }
  }

  const hasFetchSite =
    Boolean(headers) &&
    Object.prototype.hasOwnProperty.call(headers, 'sec-fetch-site') &&
    headers?.['sec-fetch-site'] !== undefined;
  if (hasFetchSite) {
    const fetchSite = readSingleHeaderValue(headers?.['sec-fetch-site']);
    if (!fetchSite || !['same-origin', 'none'].includes(fetchSite.toLowerCase())) {
      return { ok: false, status: 403, error: 'Sec-Fetch-Site 不允许跨站访问' };
    }
  }

  return { ok: true };
};

/**
 * 消耗一次请求配额（固定窗口）。`state` 由调用方按 server 持有。
 *
 * 返回 `allowed: false` 时，调用方应回 429 并带 `Retry-After: retryAfterSeconds`。
 * 使用 `now` 注入以便单测推进时间、避免依赖真实时钟。
 */
export const consumePluginWebServerRateLimit = (
  state: PluginWebServerRateLimitState,
  now: number = Date.now(),
): { allowed: boolean; retryAfterSeconds: number } => {
  const currentTime = Number.isFinite(now) ? now : Date.now();
  const windowExpired =
    state.windowStartedAt <= 0 ||
    currentTime < state.windowStartedAt ||
    currentTime - state.windowStartedAt >= PLUGIN_WEB_SERVER_RATE_LIMIT_WINDOW_MS;
  if (windowExpired) {
    state.windowStartedAt = currentTime;
    state.count = 0;
  }

  if (state.count >= PLUGIN_WEB_SERVER_RATE_LIMIT_MAX_REQUESTS) {
    const remainingMs =
      state.windowStartedAt + PLUGIN_WEB_SERVER_RATE_LIMIT_WINDOW_MS - currentTime;
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
  }

  state.count += 1;
  return { allowed: true, retryAfterSeconds: 0 };
};
