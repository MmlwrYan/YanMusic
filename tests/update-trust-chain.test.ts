import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  applyGithubAcceleratorUrl,
  normalizeTrustedGithubAcceleratorUrl,
  readTrustedGithubAcceleratorUrl,
} from '../src/shared/github-accelerator.ts';
import { stripComments } from './helpers/sourceText.ts';

/**
 * MC-P0-1（2.0.1）：更新信任链 —— 主进程忽略渲染层传入的更新源。
 *
 * 复现（修复前）：
 *   1. `check-for-updates` 直接采用 payload.githubProxyUrl，仅 `.trim()` 后交给
 *      `applyGithubAcceleratorUrl`（只校验 `^https?://`），攻击者可用
 *      `https://attacker.example` 或 `http://...` 成为 electron-updater 的 feed；
 *   2. `checkArchLinuxManualUpdate` 的下载 URL 用同一个渲染层值加速；
 *   3. 构建无 Windows 代码签名，`update:install` 最终可执行攻击者安装包。
 *
 * 修复分两层：
 *   - 纯函数：只接受「持久化设置中、公网 https origin、无凭据/非 443 端口/
 *     localhost/内网 IP」的加速前缀（`tests` 直接行为断言）；
 *   - 接线：`src/main/ipc/settings.ts` 只从 `getPersistedRendererSettings()` 读取，
 *     不再读 payload 的 githubProxyUrl；Arch 手动下载使用同一受信值
 *     （源码级守卫，见文件末尾）。
 *
 * 注意：本文件不覆盖「安装包签名校验」与「update:install 仅主窗口可触发」——
 * 前者需要发布链路配置（main-core P0-1 的长期项），后者由 `fix-ipc` 在
 * `ipc/permissions.ts` / `registry.ts` 强制。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), 'utf8');

const GITHUB_FEED_URL = 'https://github.com/MmlwrYan/YanMusic/releases/latest/download';
const GITHUB_ASSET_URL =
  'https://github.com/MmlwrYan/YanMusic/releases/download/v2.0.1/YanMusic-2.0.1-linux-x64.pacman';

test('受信加速地址：合法公网 https 前缀被接受并归一化', () => {
  const cases: Array<[string, string]> = [
    ['https://ghfast.top', 'https://ghfast.top'],
    ['https://ghfast.top/', 'https://ghfast.top'],
    ['  https://ghfast.top///  ', 'https://ghfast.top'],
    ['https://ghfast.top:443', 'https://ghfast.top'],
    ['HTTPS://GHFAST.TOP', 'https://ghfast.top'],
    ['https://gh-proxy.com', 'https://gh-proxy.com'],
    // 路径可作为加速前缀保留（末尾斜杠归一掉）
    ['https://mirror.example.com/github', 'https://mirror.example.com/github'],
    ['https://mirror.example.com/github/', 'https://mirror.example.com/github'],
    // 含 "localhost" 字样的公网域名不是回环地址，不应误杀
    ['https://localhost.example.com', 'https://localhost.example.com'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(
      normalizeTrustedGithubAcceleratorUrl(input),
      expected,
      `应接受并归一化为 ${expected}：${input}`,
    );
  }
});

test('受信加速地址：仅允许 https，拒绝 http/其它协议/畸形输入', () => {
  for (const value of [
    '',
    '   ',
    'ghfast.top',
    'not a url',
    'http://ghfast.top',
    'http://ghfast.top:443',
    'ftp://ghfast.top',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/plain,https://ghfast.top',
    'https://',
  ]) {
    assert.equal(
      normalizeTrustedGithubAcceleratorUrl(value),
      '',
      `应拒绝：${JSON.stringify(value)}`,
    );
  }
  for (const value of [null, undefined, 42, {}, [], ['https://ghfast.top'], true]) {
    assert.equal(
      normalizeTrustedGithubAcceleratorUrl(value),
      '',
      `非字符串应拒绝：${JSON.stringify(value)}`,
    );
  }
});

test('受信加速地址：拒绝凭据、非 443 端口、query/hash', () => {
  for (const value of [
    'https://user:pass@ghfast.top',
    'https://user:pass@ghfast.top/',
    'https://user@ghfast.top',
    'https://ghfast.top:8443',
    'https://ghfast.top:80',
    'https://ghfast.top:0',
    'https://ghfast.top/?foo=bar',
    'https://ghfast.top/path?x=1',
    'https://ghfast.top/#frag',
    'https://ghfast.top/path#x',
  ]) {
    assert.equal(
      normalizeTrustedGithubAcceleratorUrl(value),
      '',
      `应拒绝（凭据/端口/query/hash）：${value}`,
    );
  }
});

test('受信加速地址：拒绝 localhost、IP 字面量与内网/保留主机名', () => {
  const blocked = [
    // localhost 家族
    'https://localhost',
    'https://localhost/',
    'https://localhost:443',
    'https://LOCALHOST',
    'https://localhost.localdomain',
    'https://foo.localhost',
    // IPv4 字面量（含 WHATWG URL 会归一的十进制/十六进制/简写形式）
    'https://127.0.0.1',
    'https://127.0.0.1:443',
    'https://0.0.0.0',
    'https://10.0.0.1',
    'https://172.16.0.1',
    'https://172.31.255.255',
    'https://192.168.1.10',
    'https://169.254.169.254',
    'https://2130706433',
    'https://0x7f000001',
    'https://0177.0.0.1',
    'https://127.1',
    // IPv6 字面量
    'https://[::1]',
    'https://[::]',
    'https://[fe80::1]',
    'https://[::ffff:127.0.0.1]',
    // 单标签内网机器名
    'https://router',
    'https://metadata',
    // 内网/保留后缀
    'https://foo.local',
    'https://foo.internal',
    'https://metadata.google.internal',
    'https://foo.lan',
    'https://foo.home',
    'https://foo.home.arpa',
    'https://foo.corp',
    'https://foo.intranet',
    'https://kubernetes.default.svc',
    // 已知回环/内网通配 DNS
    'https://127.0.0.1.nip.io',
    'https://10.0.0.1.sslip.io',
    'https://nip.io',
    'https://localtest.me',
    // 非法/可疑域名语法
    'https://example.com.',
    'https://exa_mple.com',
    'https://-bad.example.com',
    'https://bad-.example.com',
    'https://example..com',
    'https://example.123',
    'https://example.c',
  ];
  for (const value of blocked) {
    assert.equal(
      normalizeTrustedGithubAcceleratorUrl(value),
      '',
      `应拒绝（localhost/内网/非法域名）：${value}`,
    );
  }
});

test('readTrustedGithubAcceleratorUrl：只从持久化设置对象读取字符串字段', () => {
  assert.equal(
    readTrustedGithubAcceleratorUrl({ githubProxyUrl: 'https://ghfast.top/' }),
    'https://ghfast.top',
  );
  assert.equal(
    readTrustedGithubAcceleratorUrl({ githubProxyUrl: '  https://ghfast.top  ' }),
    'https://ghfast.top',
  );
  assert.equal(readTrustedGithubAcceleratorUrl({ githubProxyUrl: 'http://ghfast.top' }), '');
  assert.equal(readTrustedGithubAcceleratorUrl({ githubProxyUrl: 'https://127.0.0.1' }), '');
  assert.equal(readTrustedGithubAcceleratorUrl({ githubProxyUrl: '' }), '');
  assert.equal(readTrustedGithubAcceleratorUrl({}), '');
  assert.equal(readTrustedGithubAcceleratorUrl(null), '');
  assert.equal(readTrustedGithubAcceleratorUrl(undefined), '');
  assert.equal(readTrustedGithubAcceleratorUrl([]), '');
  assert.equal(readTrustedGithubAcceleratorUrl('https://ghfast.top'), '');
  // 被篡改成数组/对象/数字时不得被 String() 隐式转换后放行
  assert.equal(readTrustedGithubAcceleratorUrl({ githubProxyUrl: ['https://ghfast.top'] }), '');
  assert.equal(
    readTrustedGithubAcceleratorUrl({ githubProxyUrl: { href: 'https://ghfast.top' } }),
    '',
  );
  assert.equal(readTrustedGithubAcceleratorUrl({ githubProxyUrl: 123 }), '');
});

test('applyGithubAcceleratorUrl：只把受信前缀用于 https GitHub 目标', () => {
  assert.equal(
    applyGithubAcceleratorUrl(GITHUB_FEED_URL, 'https://ghfast.top/'),
    `https://ghfast.top/${GITHUB_FEED_URL}`,
  );
  assert.equal(
    applyGithubAcceleratorUrl(GITHUB_FEED_URL, 'https://mirror.example.com/github'),
    `https://mirror.example.com/github/${GITHUB_FEED_URL}`,
  );
  assert.equal(
    applyGithubAcceleratorUrl(GITHUB_ASSET_URL, 'https://ghfast.top'),
    `https://ghfast.top/${GITHUB_ASSET_URL}`,
  );
  assert.equal(
    applyGithubAcceleratorUrl(
      'https://raw.githubusercontent.com/MmlwrYan/YanMusic/main/a.yml',
      'https://ghfast.top',
    ),
    'https://ghfast.top/https://raw.githubusercontent.com/MmlwrYan/YanMusic/main/a.yml',
  );

  // 未经校验的加速地址一律不生效（即使调用方忘了先校验）
  for (const badAccelerator of [
    'http://ghfast.top',
    'https://localhost',
    'https://127.0.0.1',
    'https://user:pass@ghfast.top',
    'https://ghfast.top:8443',
    'https://foo.internal',
    '',
    undefined,
  ]) {
    assert.equal(
      applyGithubAcceleratorUrl(GITHUB_FEED_URL, badAccelerator),
      GITHUB_FEED_URL,
      `非法加速地址不得生效：${JSON.stringify(badAccelerator)}`,
    );
  }

  // 非 GitHub 目标 / 非 https 目标 / 带凭据目标不得被加速
  for (const target of [
    'https://evil.example/https',
    'https://github.com.evil.example/x',
    'https://github.com@evil.example/x',
    'http://github.com/MmlwrYan/YanMusic/releases/latest/download',
    'https://user:pass@github.com/MmlwrYan/YanMusic/releases/latest/download',
    'not a url',
    '',
  ]) {
    assert.equal(
      applyGithubAcceleratorUrl(target, 'https://ghfast.top'),
      target,
      `非受信目标不应被加速：${JSON.stringify(target)}`,
    );
  }
});

test('MC-P0-1：settings.ts 不再从 payload 读取 githubProxyUrl，改读持久化设置', () => {
  // 先剥注释再扫描（项目约定，见 tests/helpers/sourceText.ts）：说明性注释里会
  // 写出被忽略的字段名，不应被守卫误判成「代码仍在读取」。
  const source = stripComments(read('src/main/ipc/settings.ts'));

  // 1) 任何位置都不得再出现「从 payload 读 githubProxyUrl」
  assert.doesNotMatch(
    source,
    /payload\s*\??\.\s*githubProxyUrl/,
    'settings.ts 仍从 IPC payload 读取 githubProxyUrl —— 渲染层/插件窗口可再次控制更新源',
  );

  // 2) 接线：读取持久化设置 + 调用纯函数校验
  assert.match(
    source,
    /import\s*\{[^}]*\bgetPersistedRendererSettings\b[^}]*\}\s*from\s*'\.\.\/storage\/persistedStores'/,
    'settings.ts 必须从 persistedStores 读取 pinia:setting',
  );
  assert.match(
    source,
    /import\s*\{[^}]*\breadTrustedGithubAcceleratorUrl\b[^}]*\}\s*from\s*'\.\.\/\.\.\/shared\/github-accelerator'/,
    'settings.ts 必须使用 shared/github-accelerator 的受信校验函数',
  );

  // 3) 受信 helper：只读持久化设置，不接受 payload
  const helperStart = source.indexOf('const getTrustedGithubAcceleratorUrl = ');
  assert.ok(helperStart >= 0, '未找到 getTrustedGithubAcceleratorUrl 受信读取 helper');
  const helperEnd = source.indexOf('\nconst requestJson', helperStart);
  assert.ok(helperEnd > helperStart, '未找到 getTrustedGithubAcceleratorUrl 结尾');
  const helperBody = source.slice(helperStart, helperEnd);
  assert.match(helperBody, /getPersistedRendererSettings\s*\(/, '受信 helper 未读取持久化设置');
  assert.match(
    helperBody,
    /readTrustedGithubAcceleratorUrl\s*\(/,
    '受信 helper 未调用 readTrustedGithubAcceleratorUrl 校验地址',
  );
  assert.doesNotMatch(helperBody, /\bpayload\b/, '受信 helper 不应触碰渲染层 payload');

  // 4) check-for-updates：只读有界布尔，两条更新路径都使用受信值
  const handlerStart = source.indexOf("'check-for-updates'");
  assert.ok(handlerStart >= 0, '未找到 check-for-updates 注册');
  const handlerEnd = source.indexOf("'update:get-state'", handlerStart);
  assert.ok(handlerEnd > handlerStart, '未找到 check-for-updates 处理器结尾');
  const handlerBody = source.slice(handlerStart, handlerEnd);
  assert.doesNotMatch(
    handlerBody,
    /githubProxyUrl/,
    'check-for-updates 处理器仍出现/读取 githubProxyUrl —— 应只从受信 helper 取加速地址',
  );
  const payloadFields = [...handlerBody.matchAll(/payload\s*\??\.\s*([A-Za-z_$][\w$]*)/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(
    payloadFields,
    ['silent', 'prerelease'],
    'check-for-updates 只允许从 payload 读取有界布尔 silent / prerelease',
  );
  assert.match(
    handlerBody,
    /const acceleratorUrl = getTrustedGithubAcceleratorUrl\(\)/,
    'check-for-updates 必须从受信 helper 取加速地址',
  );
  assert.match(
    handlerBody,
    /checkArchLinuxManualUpdate\(\{\s*prerelease,\s*silent,\s*acceleratorUrl\s*\}\)/,
    'Arch Linux 手动更新路径必须使用受信加速地址',
  );
  assert.match(
    handlerBody,
    /checkForUpdatesWithFallback\(\{\s*prerelease,\s*acceleratorUrl\s*\}\)/,
    '常规更新检查必须使用受信加速地址',
  );
});

test('MC-P0-1：Arch Linux 手动更新下载 URL 使用同一受信加速值', () => {
  const source = stripComments(read('src/main/ipc/settings.ts'));
  const fnStart = source.indexOf('const checkArchLinuxManualUpdate = ');
  assert.ok(fnStart >= 0, '未找到 checkArchLinuxManualUpdate');
  const fnEnd = source.indexOf("ipcRegistry.registerHandler('app:get-info'", fnStart);
  assert.ok(fnEnd > fnStart, '未找到 checkArchLinuxManualUpdate 结尾');
  const fnBody = source.slice(fnStart, fnEnd);

  assert.doesNotMatch(
    fnBody,
    /githubProxyUrl/,
    'checkArchLinuxManualUpdate 仍在使用渲染层传入的 githubProxyUrl',
  );
  assert.match(
    fnBody,
    /applyGithubAcceleratorUrl\(\s*archiveAsset\.browser_download_url,\s*payload\.acceleratorUrl\s*\)/,
    'Arch Linux 下载 URL 未使用受信加速地址',
  );
  assert.match(
    fnBody,
    /acceleratorUrl:\s*string/,
    'checkArchLinuxManualUpdate 的加速地址入参应改名为 acceleratorUrl（语义为受信值）',
  );
});

test('MC-P0-1：settings.ts 中所有 applyGithubAcceleratorUrl 调用都不使用 payload.githubProxyUrl', () => {
  const source = stripComments(read('src/main/ipc/settings.ts'));
  const callArgs = [...source.matchAll(/applyGithubAcceleratorUrl\(([^)]*)\)/g)].map(
    (match) => match[1],
  );
  assert.equal(callArgs.length, 2, '应有 check / Arch 下载两处 applyGithubAcceleratorUrl 调用');
  for (const args of callArgs) {
    assert.doesNotMatch(args, /githubProxyUrl/, `调用仍使用渲染层 githubProxyUrl：${args}`);
  }
  // 加速地址只能来自受信 helper 或已校验的 context
  assert.ok(
    callArgs.some((args) => /context\.acceleratorUrl/.test(args)),
    '常规更新 feed 未使用受信 context.acceleratorUrl',
  );
  assert.ok(
    callArgs.some((args) => /payload\.acceleratorUrl/.test(args)),
    'Arch 下载 URL 未使用受信 payload.acceleratorUrl',
  );
});
