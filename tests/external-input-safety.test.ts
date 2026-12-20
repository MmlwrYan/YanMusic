import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import axios from 'axios';

import {
  explicitProviderInputError,
  extractFirstHttpUrl,
  hostLikeInputHost,
  isAllowedHostname,
  isAllowedHttpsUrl,
} from '../src/main/external/inputPolicy.ts';
import type { ProviderContext } from '../src/main/external/types.ts';
import { kugouProvider } from '../src/main/external/providers/kugou.ts';
import { neteaseProvider } from '../src/main/external/providers/netease.ts';
import { qqmusicProvider } from '../src/main/external/providers/qqmusic.ts';
import { kuwoProvider } from '../src/main/external/providers/kuwo.ts';
import { qishuiProvider } from '../src/main/external/providers/qishui.ts';
import { spotifyProvider } from '../src/main/external/providers/spotify.ts';
import { appleProvider } from '../src/main/external/providers/apple.ts';
import { textProvider } from '../src/main/external/providers/text.ts';

/**
 * MS-P1-4：外部歌单导入 SSRF 回归。
 *
 * 复现（修复前）：`kugou.ts:171` `canHandle: /kugou\.com/.test(input)` 匹配整串；
 * `:173-175` 从输入抠任意 `https?://...`；`:190-202/:204-258/:260-280` 直接
 * `ctx.fetchText` / `followRedirect` 抓取；`external/index.ts:105-123` 显式 provider
 * 跳过 `canHandle`。构造 `http://127.0.0.1:PORT/?x=kugou.com`、
 * `http://evil.example/t1.kugou.com/...` 即可让主进程访问任意主机。
 *
 * 这些用例直接驱动真实 provider 模块（axios 用 node:test mock 拦截），
 * 断言：非法输入不产生任何网络请求；短链每一跳都重新校验；显式 provider 也过校验。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), 'utf8');

afterEach(() => {
  mock.restoreAll();
});

type AxiosLikeResponse = {
  status: number;
  headers?: Record<string, string>;
  data?: unknown;
};

type AxiosHandler = (url: string) => AxiosLikeResponse | Promise<AxiosLikeResponse>;

/** 用 mock 替换 `axios.get` 并记录每次请求的 URL。 */
const mockAxiosGet = (handler: AxiosHandler): string[] => {
  const calls: string[] = [];
  mock.method(axios, 'get', async (url: unknown) => {
    const text = String(url);
    calls.push(text);
    return handler(text);
  });
  return calls;
};

const redirect = (location: string, status = 302): AxiosLikeResponse => ({
  status,
  headers: { location },
  data: '',
});

const okText = (data: string, status = 200): AxiosLikeResponse => ({
  status,
  headers: {},
  data,
});

/** 固定返回 200 的 mock：用于“绝不应发起请求”的用例。 */
const noNetwork = (): string[] =>
  mockAxiosGet(() => {
    throw new Error('不应发起任何网络请求');
  });

const createCtx = (overrides: Partial<ProviderContext> = {}): ProviderContext => ({
  fetchJson: async () => ({}),
  fetchText: async () => '',
  postForm: async () => ({}),
  ...overrides,
});

const MOBILE_KUGOU_HTML = `<script>window.$output = ${JSON.stringify({
  info: {
    listinfo: {
      name: '测试歌单',
      global_collection_id: 'collection_123',
      list_create_username: '作者',
    },
    songs: [{ name: '歌手 - 歌名', timelen: 120000 }],
  },
})};</script>`;

const KUGOU_SHARE_HTML =
  '<script>var dataFromSmarty = [{"song_name":"歌名","author_name":"歌手","timelength":120000}],//当前页面歌曲信息</script>';

const QISHUI_HTML = `<html><script>window._ROUTER_DATA = ${JSON.stringify({
  loaderData: {
    playlist_page: {
      playlistInfo: { id: '1234567890', title: '测试歌单', owner: { nickname: '测试者' } },
      medias: [
        {
          id: 'm1',
          entity: {
            track: {
              id: 't1',
              name: '歌名',
              duration: 180000,
              artists: [{ name: '歌手' }],
            },
          },
        },
      ],
    },
  },
})};\n</script></html>`;

const makeAppleToken = (): string => {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iss: 'AMPWebPlay', exp: 4102444800 })).toString(
    'base64url',
  );
  return `${header}.${payload}.signature`;
};

const appleCtx = (
  fetchJson: (url: string, headers?: Record<string, string>) => Promise<unknown>,
  fetched: string[],
): ProviderContext => {
  const token = makeAppleToken();
  return createCtx({
    fetchText: async (url) => {
      if (url === 'https://music.apple.com') return '<script src="/assets/index-abc.js"></script>';
      if (url === 'https://music.apple.com/assets/index-abc.js') return token;
      return '';
    },
    fetchJson: async (url) => {
      fetched.push(url);
      return fetchJson(url);
    },
  });
};

// ---------------------------------------------------------------------------
// 1. 纯策略函数
// ---------------------------------------------------------------------------

test('inputPolicy：hostname 白名单只按主机名判定（大小写/尾点/子域/凭据/端口）', () => {
  const domains = ['kugou.com'] as const;
  assert.equal(isAllowedHostname('kugou.com', domains), true);
  assert.equal(isAllowedHostname('www.kugou.com', domains), true);
  assert.equal(isAllowedHostname('WWW.KUGOU.COM', domains), true);
  assert.equal(isAllowedHostname('www.kugou.com.', domains), true, '单个尾点规范化后仍是酷狗主机');
  assert.equal(isAllowedHostname('kugou.com.evil.example', domains), false);
  assert.equal(isAllowedHostname('evil-kugou.com', domains), false);
  assert.equal(isAllowedHostname('notkugou.com', domains), false);
  assert.equal(isAllowedHostname('kugou.com..', domains), false);
  assert.equal(isAllowedHostname('', domains), false);

  assert.equal(isAllowedHttpsUrl(new URL('https://www.kugou.com/x'), domains), true);
  assert.equal(isAllowedHttpsUrl(new URL('https://kugou.com:443/x'), domains), true);
  assert.equal(isAllowedHttpsUrl(new URL('http://www.kugou.com/x'), domains), false, '仅 https');
  assert.equal(
    isAllowedHttpsUrl(new URL('https://kugou.com:8443/x'), domains),
    false,
    '非常规端口拒绝',
  );
  assert.equal(
    isAllowedHttpsUrl(new URL('https://user:pass@kugou.com/x'), domains),
    false,
    '拒绝带凭据的 URL',
  );
  assert.equal(
    isAllowedHttpsUrl(new URL('https://kugou.com@evil.example/x'), domains),
    false,
    '账号信息不能把主机变成 evil.example',
  );
  assert.equal(isAllowedHttpsUrl(new URL('https://evil.example/?x=kugou.com'), domains), false);
});

test('inputPolicy：extractFirstHttpUrl / hostLikeInputHost 不被整串误导', () => {
  assert.equal(
    extractFirstHttpUrl('分享歌单 https://www.kugou.com/yy/special/single/123.html 快看')?.hostname,
    'www.kugou.com',
  );
  assert.equal(
    extractFirstHttpUrl('http://evil.example/t1.kugou.com/abc')?.hostname,
    'evil.example',
  );
  assert.equal(extractFirstHttpUrl('纯文本，没有链接'), null);
  assert.equal(hostLikeInputHost('music.163.com/playlist?id=123'), 'music.163.com');
  assert.equal(hostLikeInputHost('evil.example/t1.kugou.com/abc'), 'evil.example');
  assert.equal(hostLikeInputHost('127.0.0.1/t1.kugou.com'), null);
  assert.equal(hostLikeInputHost('歌名 - 歌手'), null);
  // 无协议、带前缀文字/中文标点的链接：取第一个 host-like token（仍只用于识别）
  assert.equal(hostLikeInputHost('分享：www.kuwo.cn/playlist_detail/123'), 'www.kuwo.cn');
  assert.equal(hostLikeInputHost('x evil.example/t1.kugou.com/abc'), 'evil.example');
  assert.equal(hostLikeInputHost('kuwo.cn.evil.example/x'), 'kuwo.cn.evil.example');
  assert.equal(hostLikeInputHost('?x=kuwo.cn'), null, '查询串里的域名不算主机');
});

// ---------------------------------------------------------------------------
// 2. 酷狗：canHandle 主机白名单 + 仅 HTTPS
// ---------------------------------------------------------------------------

const KUGOU_VALID_INPUTS = [
  'https://www.kugou.com/yy/special/single/123.html',
  'https://m.kugou.com/songlist/gcid_abc/',
  'https://t1.kugou.com/abc',
  'https://kugou.com/',
  'https://M.KUGOU.COM/songlist/gcid_abc',
  'https://www.kugou.com./yy/special/single/123.html',
  '分享歌单 https://www.kugou.com/yy/special/single/123.html 快看',
];

const KUGOU_REJECTED_URLS = [
  // 审阅报告 MS-P1-4 的三种构造
  'http://127.0.0.1:8080/?x=kugou.com',
  'http://evil.example/t1.kugou.com/abc',
  'http://evil.example/kugou.com/songlist/gcid_abc',
  // 变体：https 伪装、子域/前缀/尾点/账号信息/端口/凭据
  'https://evil.example/t1.kugou.com/abc',
  'https://evil.example/kugou.com/songlist/gcid_abc',
  'https://evil.example/?x=kugou.com',
  'https://evil.example/#t1.kugou.com',
  'https://kugou.com.evil.example/yy/special/single/123.html',
  'https://evil-kugou.com/',
  'https://kugou.com.evil.example/t1.kugou.com/abc',
  'https://kugou.com@evil.example/x',
  'https://evil.example@kugou.com/x',
  'https://kugou.com:8443/yy/special/single/123.html',
  'http://www.kugou.com/yy/special/single/123.html',
  'http://t1.kugou.com/abc',
  'ftp://www.kugou.com/yy/special/single/123.html',
];

test('酷狗：canHandle 只接受白名单主机上的 HTTPS 链接（整串含 kugou.com 一律不命中）', () => {
  for (const input of KUGOU_VALID_INPUTS) {
    assert.equal(kugouProvider.canHandle(input), true, `应识别：${input}`);
  }
  for (const input of KUGOU_REJECTED_URLS) {
    assert.equal(kugouProvider.canHandle(input), false, `不应识别：${input}`);
  }
  // 无协议但明显是酷狗域名：仍交给酷狗（resolve 会给出明确错误），不落进纯文本导入
  assert.equal(kugouProvider.canHandle('www.kugou.com/yy/special/single/123.html'), true);
  assert.equal(kugouProvider.canHandle('分享 www.kugou.com/yy/special/single/123.html'), true);
  assert.equal(kugouProvider.canHandle('kugou.com.evil.example/t1.kugou.com/abc'), false);
  assert.equal(kugouProvider.canHandle('t1.kugou.com.evil.example/abc'), false);
  assert.equal(kugouProvider.canHandle('分享 evil.example/t1.kugou.com/abc'), false);
});

test('酷狗：SSRF 构造在抓取前被拒绝，不产生任何网络请求', async () => {
  const calls = noNetwork();
  for (const input of KUGOU_REJECTED_URLS) {
    await assert.rejects(
      () => kugouProvider.resolve({ input, provider: 'kugou' }, createCtx()),
      /酷狗官方 HTTPS/,
      `应拒绝：${input}`,
    );
  }
  assert.deepEqual(calls, [], '被拒绝的输入不得触发任何 axios 请求');
});

test('酷狗：合法 URL 正常解析，collection/special ID 不触发抓取', async () => {
  const calls = noNetwork();
  const collection = await kugouProvider.resolve(
    { input: 'https://www.kugou.com/yy/special/single/123.html', provider: 'kugou' },
    createCtx(),
  );
  assert.equal(collection.provider, 'kugou');
  assert.equal(collection.externalId, '123');

  const gid = await kugouProvider.resolve(
    {
      input: 'https://www.kugou.com/yy/special/single/1.html?global_specialid=collection_abc',
      provider: 'kugou',
    },
    createCtx(),
  );
  assert.equal(gid.externalId, 'collection_abc');
  assert.deepEqual(calls, []);
});

// ---------------------------------------------------------------------------
// 3. 酷狗短链：逐跳校验
// ---------------------------------------------------------------------------

test('酷狗短链：首跳就指向非酷狗主机时拒绝，且只请求一次', async () => {
  const calls = mockAxiosGet((url) => {
    if (url === 'https://t1.kugou.com/abc') return redirect('https://evil.example/steal');
    return okText('should-not-reach');
  });
  await assert.rejects(
    () =>
      kugouProvider.resolve({ input: 'https://t1.kugou.com/abc', provider: 'kugou' }, createCtx()),
    /酷狗短链解析失败/,
  );
  assert.deepEqual(calls, ['https://t1.kugou.com/abc']);
});

test('酷狗短链：第二跳降级为 http/内网时拒绝，不会请求内网地址', async () => {
  const calls = mockAxiosGet((url) => {
    if (url === 'https://t1.kugou.com/abc') return redirect('https://www.kugou.com/redirect');
    if (url === 'https://www.kugou.com/redirect') return redirect('http://127.0.0.1:8080/admin');
    return okText('should-not-reach');
  });
  await assert.rejects(
    () =>
      kugouProvider.resolve({ input: 'https://t1.kugou.com/abc', provider: 'kugou' }, createCtx()),
    /酷狗短链解析失败/,
  );
  assert.deepEqual(calls, ['https://t1.kugou.com/abc', 'https://www.kugou.com/redirect']);
  assert.equal(
    calls.some((url) => url.includes('127.0.0.1')),
    false,
    '任何一跳都不得请求 127.0.0.1',
  );
});

test('酷狗短链：重定向到非白名单主机（第 2 跳）同样拒绝', async () => {
  const calls = mockAxiosGet((url) => {
    if (url === 'https://t1.kugou.com/abc')
      return redirect('https://m.kugou.com/songlist/gcid_abc');
    if (url === 'https://m.kugou.com/songlist/gcid_abc') return redirect('https://evil.example/x');
    return okText('should-not-reach');
  });
  await assert.rejects(
    () =>
      kugouProvider.resolve({ input: 'https://t1.kugou.com/abc', provider: 'kugou' }, createCtx()),
    /酷狗短链解析失败/,
  );
  assert.deepEqual(calls, ['https://t1.kugou.com/abc', 'https://m.kugou.com/songlist/gcid_abc']);
});

test('酷狗短链：重定向循环有上限（不会无限跟随）', async () => {
  const calls = mockAxiosGet(() => redirect('https://t1.kugou.com/loop'));
  await assert.rejects(
    () =>
      kugouProvider.resolve({ input: 'https://t1.kugou.com/abc', provider: 'kugou' }, createCtx()),
    /酷狗短链解析失败/,
  );
  assert.equal(calls.length, 6, '初始请求 + 最多 5 跳重定向');
  assert.ok(calls.every((url) => url.startsWith('https://t1.kugou.com/')));
});

test('酷狗短链：命中 collection/special ID 的跳转立即返回，不再跟进', async () => {
  const calls = mockAxiosGet((url) => {
    if (url === 'https://t1.kugou.com/abc') {
      return redirect('https://www.kugou.com/yy/special/single/123.html');
    }
    return okText('should-not-reach');
  });
  const playlist = await kugouProvider.resolve(
    { input: 'https://t1.kugou.com/abc', provider: 'kugou' },
    createCtx(),
  );
  assert.equal(playlist.externalId, '123');
  assert.deepEqual(calls, ['https://t1.kugou.com/abc']);
});

test('酷狗短链：跳转到移动端歌单页时改用 m3ws 拉取 SSR 数据', async () => {
  const calls = mockAxiosGet((url) => {
    if (url === 'https://t1.kugou.com/abc') {
      return redirect('https://m.kugou.com/songlist/gcid_abc');
    }
    if (url === 'https://m.kugou.com/songlist/gcid_abc') return okText('');
    if (url === 'https://m3ws.kugou.com/songlist/gcid_abc') return okText(MOBILE_KUGOU_HTML);
    return okText('should-not-reach');
  });
  const playlist = await kugouProvider.resolve(
    { input: 'https://t1.kugou.com/abc', provider: 'kugou' },
    createCtx(),
  );
  assert.equal(playlist.provider, 'kugou');
  assert.equal(playlist.name, '测试歌单');
  assert.equal(playlist.externalId, 'collection_123');
  assert.deepEqual(playlist.tracks, [{ title: '歌名', artist: '歌手', duration: 120 }]);
  assert.deepEqual(calls, [
    'https://t1.kugou.com/abc',
    'https://m.kugou.com/songlist/gcid_abc',
    'https://m3ws.kugou.com/songlist/gcid_abc',
  ]);
});

test('酷狗短链：相对 Location 按当前地址解析并校验；最终页 dataFromSmarty 正常解析', async () => {
  const calls = mockAxiosGet((url) => {
    if (url === 'https://t1.kugou.com/abc') return redirect('/share/abc');
    if (url === 'https://t1.kugou.com/share/abc') return okText(KUGOU_SHARE_HTML);
    return okText('should-not-reach');
  });
  const playlist = await kugouProvider.resolve(
    { input: 'https://t1.kugou.com/abc', provider: 'kugou' },
    createCtx(),
  );
  assert.equal(playlist.name, '酷狗分享歌单');
  assert.deepEqual(playlist.tracks, [{ title: '歌名', artist: '歌手', duration: 120 }]);
  assert.deepEqual(calls, ['https://t1.kugou.com/abc', 'https://t1.kugou.com/share/abc']);
});

test('酷狗：普通分享页 / 移动端页的既有解析不受影响', async () => {
  const calls = mockAxiosGet((url) => {
    if (url === 'https://www.kugou.com/share/abc.html') return okText(KUGOU_SHARE_HTML);
    if (url === 'https://m.kugou.com/songlist/gcid_abc') return okText(MOBILE_KUGOU_HTML);
    return okText('');
  });

  const share = await kugouProvider.resolve(
    { input: 'https://www.kugou.com/share/abc.html', provider: 'kugou' },
    createCtx(),
  );
  assert.equal(share.name, '酷狗分享歌单');
  assert.equal(share.tracks.length, 1);

  const mobile = await kugouProvider.resolve(
    { input: 'https://m.kugou.com/songlist/gcid_abc', provider: 'kugou' },
    createCtx(),
  );
  assert.equal(mobile.name, '测试歌单');
  assert.deepEqual(calls, [
    'https://www.kugou.com/share/abc.html',
    'https://m3ws.kugou.com/songlist/gcid_abc',
    'https://m.kugou.com/songlist/gcid_abc',
  ]);
});

// ---------------------------------------------------------------------------
// 4. 显式 provider 不再跳过校验
// ---------------------------------------------------------------------------

test('显式 provider：带 URL 的输入必须通过该 provider 的 canHandle；纯 ID/文本仍放行', () => {
  const malicious = [
    'http://127.0.0.1:8080/?x=kugou.com',
    'http://evil.example/t1.kugou.com/abc',
    'http://evil.example/kugou.com/songlist/gcid_abc',
    'https://kugou.com.evil.example/yy/special/single/123.html',
  ];
  for (const input of malicious) {
    assert.ok(
      explicitProviderInputError('kugou', input, kugouProvider.canHandle),
      `显式选择酷狗也必须拒绝：${input}`,
    );
  }

  // 合法链接放行
  assert.equal(
    explicitProviderInputError(
      'kugou',
      'https://www.kugou.com/yy/special/single/123.html',
      kugouProvider.canHandle,
    ),
    null,
  );
  // 纯 ID / 纯文本不在此层拦截（由 provider.resolve 处理）
  assert.equal(
    explicitProviderInputError('netease', '123456', neteaseProvider.canHandle),
    null,
    '网易云纯数字 ID',
  );
  assert.equal(
    explicitProviderInputError('apple', 'pl.abc123', appleProvider.canHandle),
    null,
    'Apple 纯 ID',
  );
  assert.equal(
    explicitProviderInputError(
      'spotify',
      'spotify:playlist:7DJRuPbeSjLolZCM3fCBjT',
      spotifyProvider.canHandle,
    ),
    null,
    'Spotify URI',
  );
  assert.equal(
    explicitProviderInputError('kugou', '123456', kugouProvider.canHandle),
    null,
    '纯数字由 resolve 决定（不会据此发起网络请求）',
  );
  // 纯文本 provider 不发起网络请求，URL 行仍可按文本导入（保持原行为）
  assert.equal(
    explicitProviderInputError('text', 'https://evil.example/x', textProvider.canHandle),
    null,
  );
  // 各 URL 型 provider 对“整串含域名”的伪造链接都拒绝
  assert.ok(
    explicitProviderInputError(
      'netease',
      'https://evil.example/?x=163.com',
      neteaseProvider.canHandle,
    ),
  );
  assert.ok(
    explicitProviderInputError(
      'qishui',
      'https://evil.example/?playlist_id=1234567890',
      qishuiProvider.canHandle,
    ),
  );
  assert.ok(
    explicitProviderInputError(
      'apple',
      'https://evil.example/?x=music.apple.com',
      appleProvider.canHandle,
    ),
  );
  // canHandle 自身抛错时按“不匹配”处理，不让异常逃出 resolvePlaylist
  assert.ok(
    explicitProviderInputError('kugou', 'https://evil.example/x', () => {
      throw new Error('boom');
    }),
  );
});

test('index.ts 必须在显式 provider 分支调用 explicitProviderInputError（源码级守卫）', () => {
  const source = read('src/main/external/index.ts');
  assert.match(
    source,
    /explicitProviderInputError\(\s*provider\.id,\s*input,\s*provider\.canHandle\s*\)/,
    'index.ts 的显式 provider 分支未接入显式输入校验',
  );
  assert.match(source, /import \{ explicitProviderInputError \} from '\.\/inputPolicy\.ts';/);
});

// ---------------------------------------------------------------------------
// 5. 其它 provider 的来源识别：整串域名不再命中
// ---------------------------------------------------------------------------

test('其它 provider：`?x=<域名>` / 伪造路径不再被识别为对应来源', () => {
  const injections: Array<[string, string, string]> = [
    ['netease', '163.com', 'http://127.0.0.1:8080/?x=163.com'],
    ['netease', '163cn.tv', 'http://evil.example/163cn.tv/abc'],
    ['qqmusic', 'y.qq.com', 'http://127.0.0.1:8080/?x=y.qq.com'],
    ['qqmusic', 'qq.com', 'http://evil.example/qq.com/n/ryqq/playlist/123'],
    ['kuwo', 'kuwo.cn', 'http://127.0.0.1:8080/?x=kuwo.cn'],
    ['kuwo', 'kuwo.com', 'http://evil.example/kuwo.com/playlist_detail/123'],
    ['qishui', 'qishui.douyin.com', 'http://127.0.0.1:8080/?x=qishui.douyin.com'],
    [
      'qishui',
      'music.douyin.com',
      'http://evil.example/music.douyin.com/qishui/share/playlist?playlist_id=1',
    ],
    [
      'spotify',
      'open.spotify.com',
      'http://127.0.0.1:8080/?x=open.spotify.com/playlist/7DJRuPbeSjLolZCM3fCBjT',
    ],
    ['apple', 'music.apple.com', 'http://127.0.0.1:8080/?x=music.apple.com/cn/playlist/x/pl.abc'],
  ];
  const providers: Record<string, { canHandle: (input: string) => boolean }> = {
    netease: neteaseProvider,
    qqmusic: qqmusicProvider,
    kuwo: kuwoProvider,
    qishui: qishuiProvider,
    spotify: spotifyProvider,
    apple: appleProvider,
  };
  for (const [providerId, domain, input] of injections) {
    assert.equal(
      providers[providerId].canHandle(input),
      false,
      `${providerId} 不应命中整串含 ${domain} 的伪造 URL：${input}`,
    );
  }
  // 相似域名（后缀/前缀）也不能命中
  assert.equal(
    neteaseProvider.canHandle('https://music.163.com.evil.example/playlist?id=1'),
    false,
  );
  assert.equal(kuwoProvider.canHandle('https://evil-kuwo.cn/playlist_detail/1'), false);
  assert.equal(qqmusicProvider.canHandle('https://evil-y.qq.com/n/ryqq/playlist/1'), false);
  assert.equal(qishuiProvider.canHandle('https://qishui.douyin.com.evil.example/s/abc'), false);
  assert.equal(
    spotifyProvider.canHandle('https://open.spotify.com.evil.example/playlist/x'),
    false,
  );
  assert.equal(
    appleProvider.canHandle('https://music.apple.com.evil.example/cn/playlist/x/pl.abc'),
    false,
  );
  // 无协议伪造：只认第一个 host-like token，后续域名不能“救活”前面的非白名单主机
  assert.equal(kuwoProvider.canHandle('分享 evil.example/kuwo.cn/playlist_detail/1'), false);
  assert.equal(neteaseProvider.canHandle('分享 evil.example/163.com/playlist?id=1'), false);
  assert.equal(kugouProvider.canHandle('分享 evil.example/t1.kugou.com/abc'), false);
  assert.equal(kuwoProvider.canHandle('?x=kuwo.cn'), false);
});

test('其它 provider：合法链接与既有格式仍被识别（不回归）', () => {
  const cases: Array<[string, (input: string) => boolean, string]> = [
    ['netease', neteaseProvider.canHandle, 'https://music.163.com/#/playlist?id=123456'],
    ['netease', neteaseProvider.canHandle, 'https://163cn.tv/abc123'],
    ['netease', neteaseProvider.canHandle, 'http://music.163.com/playlist?id=123456'],
    ['netease', neteaseProvider.canHandle, 'music.163.com/#/playlist?id=123456'],
    ['netease', neteaseProvider.canHandle, '分享 music.163.com/#/playlist?id=123456'],
    ['qqmusic', qqmusicProvider.canHandle, 'https://y.qq.com/n/ryqq/playlist/123456'],
    [
      'qqmusic',
      qqmusicProvider.canHandle,
      'https://i.y.qq.com/n2/m/share/details/taoge.html?id=123456',
    ],
    ['qqmusic', qqmusicProvider.canHandle, 'https://qq.com/n/ryqq/playlist/123456'],
    ['qqmusic', qqmusicProvider.canHandle, 'y.qq.com/n/ryqq/playlist/123456'],
    ['kuwo', kuwoProvider.canHandle, 'https://www.kuwo.cn/playlist_detail/123456'],
    ['kuwo', kuwoProvider.canHandle, 'http://m.kuwo.cn/playlist_detail/123456'],
    ['kuwo', kuwoProvider.canHandle, 'www.kuwo.cn/playlist_detail/123456'],
    ['kuwo', kuwoProvider.canHandle, '分享 www.kuwo.cn/playlist_detail/123456'],
    [
      'qishui',
      qishuiProvider.canHandle,
      'https://music.douyin.com/qishui/share/playlist?playlist_id=1234567890',
    ],
    ['qishui', qishuiProvider.canHandle, 'https://qishui.douyin.com/s/abc123'],
    [
      'qishui',
      qishuiProvider.canHandle,
      'music.douyin.com/qishui/share/playlist?playlist_id=1234567890',
    ],
    [
      'qishui',
      qishuiProvider.canHandle,
      '分享 music.douyin.com/qishui/share/playlist?playlist_id=1234567890',
    ],
    [
      'spotify',
      spotifyProvider.canHandle,
      'https://open.spotify.com/playlist/7DJRuPbeSjLolZCM3fCBjT',
    ],
    ['spotify', spotifyProvider.canHandle, 'spotify:playlist:7DJRuPbeSjLolZCM3fCBjT'],
    ['spotify', spotifyProvider.canHandle, 'open.spotify.com/playlist/7DJRuPbeSjLolZCM3fCBjT'],
    ['apple', appleProvider.canHandle, 'https://music.apple.com/cn/playlist/xxx/pl.abc123'],
    ['apple', appleProvider.canHandle, 'music.apple.com/cn/playlist/xxx/pl.abc123'],
  ];
  for (const [providerId, canHandle, input] of cases) {
    assert.equal(canHandle(input), true, `${providerId} 应识别：${input}`);
  }
  // 纯文本 / 非 URL 文本
  assert.equal(textProvider.canHandle('歌名 - 歌手\n另一首 - 另一人'), true);
  assert.equal(textProvider.canHandle('https://example.com/x'), false);
});

// ---------------------------------------------------------------------------
// 6. 网易云短链：仅 HTTPS 白名单主机 + 逐跳校验
// ---------------------------------------------------------------------------

test('网易云：伪造主机输入不产生任何请求；http 短链被拒绝', async () => {
  const calls = noNetwork();
  for (const input of [
    'http://127.0.0.1:8080/?x=163.com',
    'http://evil.example/163cn.tv/abc',
    'https://evil.example/?x=163.com',
    'http://163cn.tv/abc',
  ]) {
    await assert.rejects(
      () => neteaseProvider.resolve({ input, provider: 'netease' }, createCtx()),
      /网易云|短链|无法|未能/,
      `应拒绝：${input}`,
    );
  }
  assert.deepEqual(calls, []);
});

test('网易云短链：跳转到非网易主机时不继续请求，最终仍被拒绝', async () => {
  const calls = mockAxiosGet((url) => {
    if (url === 'https://163cn.tv/abc') return redirect('http://127.0.0.1:8080/steal');
    return okText('should-not-reach');
  });
  await assert.rejects(
    () =>
      neteaseProvider.resolve({ input: 'https://163cn.tv/abc', provider: 'netease' }, createCtx()),
    /未能从输入中识别网易云歌单 ID/,
  );
  assert.deepEqual(calls, ['https://163cn.tv/abc']);
});

test('网易云短链：合法短链解析出目标 ID 后只抓固定 music.163.com 模板地址', async () => {
  const calls = mockAxiosGet((url) => {
    if (url === 'https://163cn.tv/abc') {
      return okText(
        '<script>location.href = "https://music.163.com/#/playlist?id=123456";</script>',
      );
    }
    return okText('should-not-reach');
  });
  const fetched: string[] = [];
  const ctx = createCtx({
    fetchJson: async (url) => {
      fetched.push(url);
      return {
        playlist: {
          name: '测试歌单',
          tracks: [{ id: 1, name: '歌名', ar: [{ name: '歌手' }], dt: 120000 }],
          trackIds: [{ id: 1 }],
        },
      };
    },
  });
  const playlist = await neteaseProvider.resolve(
    { input: 'https://163cn.tv/abc', provider: 'netease' },
    ctx,
  );
  assert.equal(playlist.name, '测试歌单');
  assert.equal(playlist.tracks.length, 1);
  assert.deepEqual(calls, ['https://163cn.tv/abc']);
  assert.deepEqual(fetched, ['https://music.163.com/api/v6/playlist/detail?id=123456&n=100000']);
});

// ---------------------------------------------------------------------------
// 7. 汽水：URL 白名单 + 短链逐跳校验 + 固定模板
// ---------------------------------------------------------------------------

test('汽水：伪造主机 / http 短链 / 非官方路径都在抓取前被拒绝', async () => {
  const calls = noNetwork();
  for (const input of [
    'http://127.0.0.1:8080/?x=qishui.douyin.com',
    'https://evil.example/?playlist_id=1234567890',
    'http://qishui.douyin.com/s/abc123',
    'https://qishui.douyin.com/other/path',
    'https://qishui.douyin.com.evil.example/s/abc123',
    'https://music.douyin.com.evil.example/qishui/share/playlist?playlist_id=1234567890',
  ]) {
    await assert.rejects(
      () => qishuiProvider.resolve({ input, provider: 'qishui' }, createCtx()),
      /汽水|官方|短链/,
      `应拒绝：${input}`,
    );
  }
  assert.deepEqual(calls, []);
});

test('汽水短链：重定向到非抖音主机时拒绝，且不请求目标地址', async () => {
  const calls = mockAxiosGet((url) => {
    if (url === 'https://qishui.douyin.com/s/abc123') return redirect('https://evil.example/steal');
    return okText('should-not-reach');
  });
  await assert.rejects(
    () =>
      qishuiProvider.resolve(
        { input: 'https://qishui.douyin.com/s/abc123', provider: 'qishui' },
        createCtx(),
      ),
    /不在允许|白名单|抖音/,
  );
  assert.deepEqual(calls, ['https://qishui.douyin.com/s/abc123']);
});

test('汽水短链：合法跳转到音乐页（同一抖音域名）后正常解析', async () => {
  const calls = mockAxiosGet((url) => {
    if (url === 'https://qishui.douyin.com/s/abc123') {
      return redirect('https://music.douyin.com/qishui/share/playlist?playlist_id=1234567890');
    }
    if (url === 'https://music.douyin.com/qishui/share/playlist?playlist_id=1234567890') {
      return okText(QISHUI_HTML);
    }
    return okText('should-not-reach');
  });
  const playlist = await qishuiProvider.resolve(
    { input: 'https://qishui.douyin.com/s/abc123', provider: 'qishui' },
    createCtx(),
  );
  assert.equal(playlist.provider, 'qishui');
  assert.equal(playlist.name, '测试歌单');
  assert.equal(playlist.externalId, '1234567890');
  assert.equal(playlist.tracks.length, 1);
  assert.equal(playlist.tracks[0].title, '歌名');
  assert.equal(playlist.tracks[0].artist, '歌手');
  assert.equal(playlist.tracks[0].duration, 180);
  assert.deepEqual(calls, [
    'https://qishui.douyin.com/s/abc123',
    'https://music.douyin.com/qishui/share/playlist?playlist_id=1234567890',
  ]);
});

test('汽水：完整链接只提取 playlist_id 并重建固定 HTTPS 模板地址（不抓用户 URL）', async () => {
  const expected = 'https://music.douyin.com/qishui/share/playlist?playlist_id=1234567890';
  const calls = mockAxiosGet((url) => {
    if (url === expected) return okText(QISHUI_HTML);
    return okText('should-not-reach');
  });
  const playlist = await qishuiProvider.resolve(
    {
      input: 'http://music.douyin.com/qishui/share/playlist?playlist_id=1234567890',
      provider: 'qishui',
    },
    createCtx(),
  );
  assert.equal(playlist.name, '测试歌单');
  assert.deepEqual(
    calls,
    [expected],
    '即便输入是 http 完整链接，抓取的也是重建后的 https 模板地址',
  );
});

// ---------------------------------------------------------------------------
// 8. Apple Music：远端分页 next 不得把请求带出官方 API 域名
// ---------------------------------------------------------------------------

test('Apple：分页 next 指向外部/伪造主机时拒绝，且不发起第二次请求', async () => {
  for (const next of [
    '//evil.example/steal',
    'https://evil.example/steal',
    'https://amp-api.music.apple.com@evil.example/steal',
  ]) {
    const fetched: string[] = [];
    const ctx = appleCtx(
      async () => ({
        data: [
          {
            id: 'pl.abc',
            attributes: { name: '测试' },
            relationships: {
              tracks: {
                data: [{ id: 't1', attributes: { name: '歌名', artistName: '歌手' } }],
                next,
              },
            },
          },
        ],
      }),
      fetched,
    );
    await assert.rejects(
      () =>
        appleProvider.resolve(
          { input: 'https://music.apple.com/cn/playlist/x/pl.abc', provider: 'apple' },
          ctx,
        ),
      /分页地址/,
      `应拒绝 next=${next}`,
    );
    assert.equal(fetched.length, 1, `next=${next} 不应触发第二次请求`);
  }
});

test('Apple：合法相对分页 next 解析为官方 API 地址并继续拉取', async () => {
  const fetched: string[] = [];
  const ctx = appleCtx(async (url) => {
    if (fetched.length === 1) {
      return {
        data: [
          {
            id: 'pl.abc',
            attributes: { name: '测试' },
            relationships: {
              tracks: {
                data: [{ id: 't1', attributes: { name: '歌名', artistName: '歌手' } }],
                next: '/v1/catalog/us/playlists/pl.abc/tracks?offset=100',
              },
            },
          },
        ],
      };
    }
    assert.equal(
      url,
      'https://amp-api.music.apple.com/v1/catalog/us/playlists/pl.abc/tracks?offset=100',
    );
    return { data: [{ id: 't2', attributes: { name: '第二首', artistName: '歌手' } }] };
  }, fetched);
  const playlist = await appleProvider.resolve(
    { input: 'https://music.apple.com/us/playlist/x/pl.abc', provider: 'apple' },
    ctx,
  );
  assert.equal(playlist.tracks.length, 2);
  assert.equal(fetched.length, 2);
});
