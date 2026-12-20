import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PLUGIN_WEB_SERVER_MAX_IN_FLIGHT_REQUESTS,
  PLUGIN_WEB_SERVER_MAX_PENDING_REQUESTS,
  PLUGIN_WEB_SERVER_RATE_LIMIT_MAX_REQUESTS,
  PLUGIN_WEB_SERVER_RATE_LIMIT_WINDOW_MS,
  consumePluginWebServerRateLimit,
  createPluginWebServerRateLimitState,
  evaluatePluginWebServerRequestGate,
  getPluginWebServerAllowedHosts,
  getPluginWebServerAllowedOrigins,
} from '../src/main/plugins/webServerPolicy.ts';

/**
 * P1-6（v2.0.1）：插件本地 Web 服务 Host / Origin / Sec-Fetch-Site 校验与限流回归。
 *
 * 背景（review/plugin-system.md P1-6）：
 * - 服务只监听 127.0.0.1，但“回环”不等于“可信来源”：任意网页可向回环端口发请求；
 * - 旧实现没有 Host 校验（DNS rebinding）、没有 Origin 校验（CSRF）、没有速率/并发/pending 上限；
 * - 状态查询 `getPluginWebServerStatusForPlugin` 也不校验能力/安全模式/所有权。
 *
 * 断言分两层：
 * - **真行为**：直接 import 零依赖的 `plugins/webServerPolicy.ts` 驱动准入与限流；
 * - **源码接线**：`pluginWebServer.ts` / `plugins.ts` / `ipc/plugins.ts` 依赖 electron，
 *   断言校验确实发生在读请求体之前，且 limit / owner 校验真的接上了。
 *
 * ⚠️ 鉴别力验证（本文件必须能红）：
 *  ① 把 `evaluatePluginWebServerRequestGate` 改成恒 `{ok:true}` → Host/Origin 用例变红；
 *  ② 把 `pluginWebServer.ts` 的 gate 调用移到 `await getRequestBody` 之后 → 顺序守卫变红；
 *  ③ 去掉 `getPluginWebServerStatus` 的 owner 校验 → 源码守卫变红。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), 'utf8');

const PORT = 43210;
const localHost = `127.0.0.1:${PORT}`;

test('P1-6：Host 必须是 127.0.0.1/localhost + 实际端口', () => {
  // 放行：本机回环 + 正确端口（大小写不敏感）
  for (const host of [localHost, `localhost:${PORT}`, `LOCALHOST:${PORT}`]) {
    assert.deepEqual(
      evaluatePluginWebServerRequestGate({ host }, PORT),
      { ok: true },
      `Host=${host} 应放行`,
    );
  }

  // 拒绝：缺失/空/数组、端口不匹配、外部域、DNS rebinding 伪装、IPv6（服务未监听）
  const rejectedHosts: Array<Record<string, string | string[] | undefined>> = [
    {},
    { host: '' },
    { host: '   ' },
    { host: [`127.0.0.1:${PORT}`] },
    { host: '127.0.0.1' }, // 非 80 端口不能省略端口
    { host: `127.0.0.1:${PORT + 1}` },
    { host: `localhost:${PORT + 1}` },
    { host: `evil.example:${PORT}` },
    { host: `127.0.0.1.evil.example:${PORT}` },
    { host: `localhost.evil.example:${PORT}` },
    { host: `[::1]:${PORT}` },
    { host: `127.0.0.1:${PORT}@evil.example` },
  ];
  for (const headers of rejectedHosts) {
    const result = evaluatePluginWebServerRequestGate(headers, PORT);
    assert.equal(result.ok, false, `Host 头 ${JSON.stringify(headers.host)} 必须被拒`);
    if (!result.ok) assert.ok([400, 403].includes(result.status));
  }

  // 80 端口允许省略 :80（浏览器对默认端口会省略）
  assert.equal(evaluatePluginWebServerRequestGate({ host: '127.0.0.1' }, 80).ok, true);
  assert.equal(evaluatePluginWebServerRequestGate({ host: 'localhost' }, 80).ok, true);
  assert.equal(evaluatePluginWebServerRequestGate({ host: '127.0.0.1:80' }, 80).ok, true);
  assert.ok(getPluginWebServerAllowedHosts(80).includes('localhost'));
});

test('P1-6：Origin 若存在必须是本机源（null / 外部域 / 错误端口 / https 全部拒绝）', () => {
  // 无 Origin：本机脚本 / curl / Node 客户端 —— 保持兼容，放行
  assert.deepEqual(evaluatePluginWebServerRequestGate({ host: localHost }, PORT), { ok: true });

  // 本机源：127.0.0.1 / localhost + 正确端口
  for (const origin of [`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]) {
    assert.deepEqual(
      evaluatePluginWebServerRequestGate({ host: localHost, origin }, PORT),
      { ok: true },
      `Origin=${origin} 应放行`,
    );
  }

  // 拒绝：null（file:// / 沙箱）、外部域、端口不匹配、https、带凭据/路径、数组
  const rejectedOrigins = [
    'null',
    '',
    '   ',
    'http://evil.example',
    `http://evil.example:${PORT}`,
    `http://127.0.0.1:${PORT + 1}`,
    `http://localhost:${PORT + 1}`,
    `https://127.0.0.1:${PORT}`,
    `http://127.0.0.1.evil.example:${PORT}`,
    `http://user:pass@127.0.0.1:${PORT}`,
    `http://127.0.0.1:${PORT}/path`,
  ];
  for (const origin of rejectedOrigins) {
    const result = evaluatePluginWebServerRequestGate({ host: localHost, origin }, PORT);
    assert.equal(result.ok, false, `Origin=${origin} 必须被拒`);
    if (!result.ok) assert.equal(result.status, 403);
  }
  assert.equal(
    evaluatePluginWebServerRequestGate(
      { host: localHost, origin: [`http://127.0.0.1:${PORT}`] },
      PORT,
    ).ok,
    false,
    '多个/数组 Origin 头必须被拒',
  );

  assert.deepEqual(getPluginWebServerAllowedOrigins(PORT).sort(), [
    `http://127.0.0.1:${PORT}`,
    `http://localhost:${PORT}`,
  ]);
});

test('P1-6：Sec-Fetch-Site 仅允许 same-origin / none；跨站/同站跨源请求拒绝', () => {
  // 缺省（本机客户端）与安全的浏览器值放行
  for (const fetchSite of [undefined, 'same-origin', 'none', 'SAME-ORIGIN']) {
    const headers =
      fetchSite === undefined
        ? { host: localHost }
        : { host: localHost, 'sec-fetch-site': fetchSite };
    assert.deepEqual(
      evaluatePluginWebServerRequestGate(headers, PORT),
      { ok: true },
      `Sec-Fetch-Site=${String(fetchSite)} 应放行`,
    );
  }

  // 浏览器自动标注的跨站/同站跨源请求：即使没有 Origin 也拒绝（降低 GET CSRF 面）
  for (const fetchSite of ['cross-site', 'same-site', '', ['cross-site']]) {
    const result = evaluatePluginWebServerRequestGate(
      { host: localHost, 'sec-fetch-site': fetchSite },
      PORT,
    );
    assert.equal(result.ok, false, `Sec-Fetch-Site=${JSON.stringify(fetchSite)} 必须被拒`);
    if (!result.ok) assert.equal(result.status, 403);
  }

  // 合法本机 Origin + 跨站 fetch-site 仍拒绝（防止伪造 Origin 绕过）
  assert.equal(
    evaluatePluginWebServerRequestGate(
      { host: localHost, origin: `http://127.0.0.1:${PORT}`, 'sec-fetch-site': 'cross-site' },
      PORT,
    ).ok,
    false,
  );
});

test('P1-6：非法端口/缺失 headers 不得放行（fail-closed）', () => {
  assert.equal(evaluatePluginWebServerRequestGate({ host: localHost }, 0).ok, false);
  assert.equal(evaluatePluginWebServerRequestGate({ host: localHost }, -1).ok, false);
  assert.equal(evaluatePluginWebServerRequestGate({ host: localHost }, 70000).ok, false);
  assert.equal(evaluatePluginWebServerRequestGate(undefined, PORT).ok, false);
});

test('P1-6：每 server 固定窗口限流——窗口内达到上限后 429，窗口过去后恢复', () => {
  const state = createPluginWebServerRateLimitState();
  const start = 1_000_000;

  // 上限内全部放行
  for (let i = 0; i < PLUGIN_WEB_SERVER_RATE_LIMIT_MAX_REQUESTS; i++) {
    assert.equal(
      consumePluginWebServerRateLimit(state, start + i).allowed,
      true,
      `第 ${i + 1} 次应放行`,
    );
  }

  // 达到上限后拒绝，并给出 Retry-After（秒）
  const blocked = consumePluginWebServerRateLimit(
    state,
    start + PLUGIN_WEB_SERVER_RATE_LIMIT_MAX_REQUESTS,
  );
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 10);

  // 同一窗口末尾仍拒绝，Retry-After 至少 1 秒
  const nearEnd = consumePluginWebServerRateLimit(
    state,
    start + PLUGIN_WEB_SERVER_RATE_LIMIT_WINDOW_MS - 1,
  );
  assert.equal(nearEnd.allowed, false);
  assert.equal(nearEnd.retryAfterSeconds, 1);

  // 进入下一窗口后重新计数
  assert.equal(
    consumePluginWebServerRateLimit(state, start + PLUGIN_WEB_SERVER_RATE_LIMIT_WINDOW_MS).allowed,
    true,
  );
  assert.equal(
    consumePluginWebServerRateLimit(state, start + PLUGIN_WEB_SERVER_RATE_LIMIT_WINDOW_MS + 1)
      .allowed,
    true,
  );
});

test('P1-6：限流状态按 server 独立（互不串号）', () => {
  const first = createPluginWebServerRateLimitState();
  const second = createPluginWebServerRateLimitState();
  const start = 5_000_000;
  for (let i = 0; i < PLUGIN_WEB_SERVER_RATE_LIMIT_MAX_REQUESTS; i++) {
    consumePluginWebServerRateLimit(first, start + i);
  }
  assert.equal(consumePluginWebServerRateLimit(first, start + 500).allowed, false);
  assert.equal(
    consumePluginWebServerRateLimit(second, start + 500).allowed,
    true,
    '一个插件的 server 打满不得影响另一个插件',
  );
});

test('P1-6：并发/pending 上限常量合理且被写入策略', () => {
  assert.ok(PLUGIN_WEB_SERVER_MAX_PENDING_REQUESTS >= 8);
  assert.ok(PLUGIN_WEB_SERVER_MAX_PENDING_REQUESTS <= 64);
  assert.ok(PLUGIN_WEB_SERVER_MAX_IN_FLIGHT_REQUESTS >= PLUGIN_WEB_SERVER_MAX_PENDING_REQUESTS);
  assert.ok(PLUGIN_WEB_SERVER_RATE_LIMIT_MAX_REQUESTS >= 60);
  assert.ok(PLUGIN_WEB_SERVER_RATE_LIMIT_WINDOW_MS >= 1_000);
});

/** 对真实 HTTP server 发一个请求，可自定义 Host/Origin 等头部。 */
const requestRaw = (
  port: number,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: '/', method: 'GET', headers },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });

test('P1-6：真实 HTTP 请求的 Host/Origin/Sec-Fetch-Site 判定（socket 级验证）', async () => {
  const server = createServer((req, res) => {
    const port = (server.address() as AddressInfo).port;
    const result = evaluatePluginWebServerRequestGate(req.headers, port);
    res.writeHead(result.ok ? 200 : result.status, {
      'content-type': 'text/plain; charset=utf-8',
    });
    res.end(result.ok ? 'ok' : result.error);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    // 本机客户端（Node http）：Host 自动为 127.0.0.1:<port>，无 Origin → 放行
    assert.deepEqual(await requestRaw(port), { status: 200, body: 'ok' });

    // 本机 Origin → 放行
    assert.equal((await requestRaw(port, { origin: `http://127.0.0.1:${port}` })).status, 200);

    // DNS rebinding 伪装 Host
    assert.equal((await requestRaw(port, { host: `evil.example:${port}` })).status, 403);
    // 非本机 Origin / Origin: null
    assert.equal((await requestRaw(port, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await requestRaw(port, { origin: 'null' })).status, 403);
    // 浏览器标注的跨站请求（即使无 Origin）
    assert.equal((await requestRaw(port, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await requestRaw(port, { 'sec-fetch-site': 'same-origin' })).status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ── 源码接线守卫（依赖 electron 的主进程模块无法直接 import） ─────────────────

test('P1-6：pluginWebServer 必须在读取请求体之前做 Host/Origin 校验，并接上限流/并发/pending 上限', () => {
  const source = read('src/main/pluginWebServer.ts');

  const gateCall = source.indexOf(
    'const gate = evaluatePluginWebServerRequestGate(request.headers, record.port);',
  );
  const bodyRead = source.indexOf('const body = await getRequestBody(request);');
  assert.ok(gateCall >= 0, '未找到 Host/Origin 校验调用');
  assert.ok(bodyRead >= 0, '未找到请求体读取调用');
  assert.ok(
    gateCall < bodyRead,
    'Host/Origin 校验必须在读取请求体之前执行（否则攻击者仍可灌 2MB body）',
  );

  assert.match(
    source,
    /const rate = consumePluginWebServerRateLimit\(record\.rateLimit\)/,
    '速率限制未接入请求入口',
  );
  assert.match(source, /429/, '限流/并发超限应回 429');
  assert.match(
    source,
    /record\.pendingRequests\.size >= PLUGIN_WEB_SERVER_MAX_PENDING_REQUESTS/,
    'pending 上限未接入',
  );
  assert.match(
    source,
    /record\.activeRequests > PLUGIN_WEB_SERVER_MAX_IN_FLIGHT_REQUESTS/,
    '在途请求上限未接入',
  );
  assert.match(source, /activeRequests: 0/, 'record 缺少 activeRequests 初始化');
  assert.match(
    source,
    /rateLimit: createPluginWebServerRateLimitState\(\)/,
    'record 缺少 rateLimit 初始化',
  );
});

test('P1-6：webServer 状态查询必须有 owner 校验并接同 listen 的门禁（源码接线）', () => {
  const webServer = read('src/main/pluginWebServer.ts');
  assert.match(
    webServer,
    /export const getPluginWebServerStatus = \(\s*pluginId: string,\s*webContents: WebContents,?\s*\): PluginWebServerStatusResult => \{[\s\S]*?record\.ownerWebContentsId !== webContents\.id/,
    'getPluginWebServerStatus 必须校验 owner',
  );

  const plugins = read('src/main/plugins.ts');
  const statusStart = plugins.indexOf('export const getPluginWebServerStatusForPlugin');
  assert.ok(statusStart >= 0, '未找到 getPluginWebServerStatusForPlugin');
  const statusEnd = plugins.indexOf(
    'export const respondPluginWebServerRequestForPlugin',
    statusStart,
  );
  assert.ok(statusEnd > statusStart, '无法定位状态查询函数结尾');
  const statusBody = plugins.slice(statusStart, statusEnd);
  assert.match(statusBody, /getPluginSafeMode\(\)/, '状态查询未检查安全模式');
  assert.match(statusBody, /findPlugin\(pluginId\)/, '状态查询未检查插件存在/有效性');
  assert.match(
    statusBody,
    /getPluginWebServerAccessError\(plugin\)/,
    '状态查询未复用 listen 能力门禁',
  );
  assert.match(
    statusBody,
    /getPluginWebServerStatus\(plugin\.id, webContents\)/,
    '状态查询未传 webContents 做 owner 校验',
  );

  const ipc = read('src/main/ipc/plugins.ts');
  assert.match(
    ipc,
    /'plugins:web-server:status',[\s\S]{0,260}?getPluginWebServerStatusForPlugin\(pluginId, event\.sender\)/,
    'IPC 状态查询必须把 event.sender 传下去',
  );
});
