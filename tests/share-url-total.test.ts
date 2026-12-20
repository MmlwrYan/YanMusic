import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  LEGACY_SHARE_WEB_BASE_URLS,
  SHARE_WEB_BASE_URL,
  buildShareUrl,
  buildShareWebUrl,
  extractShareTarget,
  isShareUrl,
  parseShareUrl,
  parseShareWebUrl,
  type ShareTarget,
} from '../src/shared/share.ts';

/**
 * P1-8：分享 URL 解析必须 total（绝不因外部输入的畸形百分号编码抛 `URIError`）。
 *
 * 复现（修复前）：
 *   `parseShareUrl('yanmusic://song/%E0%A4%A')`          → URIError: URI malformed
 *   `parseShareUrl('yanmusic://song/%')`                 → URIError
 *   `parseShareUrl('https://mmlwryan.github.io/YanMusic/share/song/%E0%A4%A')` → URIError
 *   `extractShareTarget('...yanmusic://song/%E0%A4%A')`  → URIError
 * 主进程 `open-url` / `second-instance` / 启动路径直接调用 `parseShareUrl` 且无 try/catch，
 * 畸形协议链接可让主进程 uncaughtException 并被 fatalErrorGuard 退出。
 *
 * 修复口径：`parseCustomShareUrl` / `parseShareWebUrl` 的 `decodeURIComponent` 全部走
 * 安全解码（失败返回 null），`parseShareUrl` / `extractShareTarget` 再加总兜底；
 * `main/share.ts` 的入口（argv 解析 / openShareUrl）逐层 try/catch。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), 'utf8');

const SONG_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const LEGACY_BASE = LEGACY_SHARE_WEB_BASE_URLS[0];

/** 所有已知的畸形/恶意输入：解析必须返回 null 且绝不抛错。 */
const MALFORMED_INPUTS = [
  // 审阅报告 P1-8 的探针输入
  'yanmusic://song/%E0%A4%A',
  'yanmusic://song/%',
  'https://mmlwryan.github.io/YanMusic/share/song/%E0%A4%A',
  'https://mmlwryan.github.io/YanMusic/share/song/%',
  'yanmusic://song/%E0%A4%A 前缀文字',
  // 其它不完整 / 非法百分号序列
  'yanmusic://song/%E0%A4',
  'yanmusic://song/%E0',
  'yanmusic://song/%A',
  'yanmusic://song/%ZZ',
  'yanmusic://song/%2',
  'yanmusic://song/%00',
  'yanmusic://song/%C0%AF',
  'yanmusic://song/%ED%A0%80',
  'yanmusic://song/%F0%9F%98',
  'yanmusic://playlist/%E0%A4%A',
  'yanmusic://plugin/%E0%A4%A',
  'yanmusic://listen-together/%',
  'yanmusic://%E0%A4%A/abc',
  'yanmusic://song/' + SONG_ID + '/%E0%A4%A',
  'yanmusic://song/%E0%A4%A/' + SONG_ID,
  // 落地页路径与嵌套 target 参数
  `${SHARE_WEB_BASE_URL}song/%E0%A4%A`,
  `${SHARE_WEB_BASE_URL}playlist/%`,
  `${SHARE_WEB_BASE_URL}?type=song&id=%E0%A4%A`,
  `${SHARE_WEB_BASE_URL}?target=${encodeURIComponent('yanmusic://song/%E0%A4%A')}`,
  `${SHARE_WEB_BASE_URL}?target=yanmusic%3A%2F%2Fsong%2F%25E0%25A4%25A`,
  `${SHARE_WEB_BASE_URL}?target=yanmusic%3A%2F%2Fsong%2F%25`,
  `${LEGACY_BASE}song/%E0%A4%A`,
  `${LEGACY_BASE}?target=${encodeURIComponent('yanmusic://song/%')}`,
  // 其它协议/空/非 URL
  'javascript:alert(1)',
  'file:///etc/passwd',
  'https://evil.example/share/song/' + SONG_ID,
  'yanmusic://song/',
  'yanmusic://',
  '',
  '   ',
  '%%%',
  '%E0%A4%A',
];

const assertTotal = (input: string, expectedNull = true) => {
  let parsed: ShareTarget | null = null;
  assert.doesNotThrow(
    () => {
      parsed = parseShareUrl(input);
      parseShareWebUrl(input);
      extractShareTarget(input);
      isShareUrl(input);
    },
    `外部输入不应抛错：${JSON.stringify(input)}`,
  );
  if (expectedNull) {
    assert.equal(parsed, null, `畸形输入应解析为 null：${JSON.stringify(input)}`);
  }
  return parsed;
};

test('P1-8：畸形分享 URL 表（含审阅探针 %E0%A4%A）一律返回 null 且不抛错', () => {
  for (const input of MALFORMED_INPUTS) {
    assertTotal(input, true);
  }
});

test('P1-8：非字符串 / 空值输入也不抛错', () => {
  for (const input of [undefined, null, 0, 123, {}, [], true] as unknown[]) {
    assert.doesNotThrow(() => {
      parseShareUrl(input as string);
      parseShareWebUrl(input as string);
      extractShareTarget(input as string);
      isShareUrl(input as string);
    });
    assert.equal(parseShareUrl(input as string), null);
    assert.equal(extractShareTarget(input as string), null);
  }
});

test('P1-8：确定性 fuzz —— 随机百分号/路径/协议片段都不抛错，结果只可能是 null 或合法 target', () => {
  let seed = 0x2f6e2b1;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pieces = [
    'yanmusic://',
    'https://mmlwryan.github.io/YanMusic/share/',
    'song',
    'playlist',
    'plugin',
    'listen-together',
    SONG_ID,
    'a',
    '0',
    '..',
    '/',
    '?',
    '#',
    '=',
    '&',
    'id',
    'type',
    'target',
    '%',
    '%E0',
    '%A4',
    '%A',
    '%00',
    '%2F',
    '%25',
    '%ZZ',
    '%F0%9F%98',
    '%C0%AF',
    ' ',
    '中',
    '🙂',
  ];
  const validTypes = new Set(['song', 'playlist', 'artist', 'album', 'plugin', 'listen-together']);

  for (let i = 0; i < 400; i++) {
    const length = 1 + Math.floor(random() * 10);
    let input = '';
    for (let j = 0; j < length; j++) {
      input += pieces[Math.floor(random() * pieces.length)];
    }
    assert.doesNotThrow(
      () => {
        const target = parseShareUrl(input);
        const extracted = extractShareTarget(input);
        const web = parseShareWebUrl(input);
        if (target) {
          assert.ok(validTypes.has(target.type), `非法 type：${target.type}（输入：${input}）`);
          assert.ok(target.id.length > 0, `空 id（输入：${input}）`);
        }
        if (web && !target) {
          // 理论上 parseShareUrl 覆盖 parseShareWebUrl，这里只做防御性断言
          assert.ok(validTypes.has(web.type), `非法 web type：${web.type}`);
        }
        if (extracted) {
          assert.ok(validTypes.has(extracted.type));
        }
      },
      `fuzz 输入不应抛错：${JSON.stringify(input)}`,
    );
  }
});

test('P1-8：合法编码与既有分享格式仍正常解析（修复不改变有效行为）', () => {
  // 自定义协议
  const custom = parseShareUrl(`yanmusic://song/${SONG_ID}`);
  assert.equal(custom?.type, 'song');
  assert.equal(custom?.id, SONG_ID);

  // 合法百分号编码仍应解码（%61 = a）
  const encodedId = SONG_ID.replace(/^a/, '%61');
  assert.equal(parseShareUrl(`yanmusic://song/${encodedId}`)?.id, SONG_ID);

  // 带 query 的分享目标
  const withQuery = parseShareUrl(`yanmusic://song/${SONG_ID}?title=hello%20world&sharer=yan`);
  assert.equal(withQuery?.query?.title, 'hello world');
  assert.equal(withQuery?.query?.sharer, 'yan');

  // playlist / plugin / listen-together
  assert.equal(parseShareUrl('yanmusic://playlist/123456')?.id, '123456');
  assert.equal(parseShareUrl('yanmusic://plugin/my-plugin_1.2')?.id, 'my-plugin_1.2');
  assert.equal(parseShareUrl('yanmusic://listen-together/room-1')?.type, 'listen-together');

  // 分享落地页：查询参数、路径、旧域名、嵌套 target
  assert.equal(parseShareWebUrl(`${SHARE_WEB_BASE_URL}?type=song&id=${SONG_ID}`)?.id, SONG_ID);
  assert.equal(
    parseShareWebUrl(`https://mmlwryan.github.io/YanMusic/share/song/${SONG_ID}`)?.id,
    SONG_ID,
  );
  assert.equal(parseShareWebUrl(`${LEGACY_BASE}?type=song&id=${SONG_ID}`)?.id, SONG_ID);
  assert.equal(
    parseShareWebUrl(`${LEGACY_BASE}?target=${encodeURIComponent(`yanmusic://song/${SONG_ID}`)}`)
      ?.id,
    SONG_ID,
  );

  // 从整段文本中提取
  const extracted = extractShareTarget(`快看这个歌单 yanmusic://song/${SONG_ID} 好听`);
  assert.equal(extracted?.id, SONG_ID);

  // build → parse 往返
  const built = parseShareUrl(buildShareUrl({ type: 'song', id: SONG_ID }));
  assert.equal(built?.id, SONG_ID);
  const builtWeb = parseShareWebUrl(buildShareWebUrl({ type: 'song', id: SONG_ID }));
  assert.equal(builtWeb?.id, SONG_ID);
});

test('P1-8：一段文本里畸形链接在前、合法链接在后时仍能提取合法目标', () => {
  const target = extractShareTarget(
    `坏的 yanmusic://song/%E0%A4%A 好的 yanmusic://song/${SONG_ID}`,
  );
  assert.ok(target, '应跳过畸形链接并命中后面的合法链接');
  assert.equal(target!.type, 'song');
  assert.equal(target!.id, SONG_ID);
});

test('P1-8：main/share.ts 的 argv 解析与 openShareUrl 入口均有 try/catch 兜底（源码级守卫）', () => {
  const source = read('src/main/share.ts');

  const bodyOf = (name: string): string => {
    const start = source.indexOf(`const ${name}`);
    assert.ok(start >= 0, `未找到 ${name}`);
    const rest = source.slice(start);
    const nextExport = rest.indexOf('\nexport ');
    return nextExport === -1 ? rest : rest.slice(0, nextExport);
  };

  for (const name of ['findShareUrl', 'openShareUrl', 'openShareUrlFromArgv']) {
    const body = bodyOf(name);
    assert.match(body, /try\s*\{/, `${name} 缺少 try 兜底（畸形/异常外部输入可能打崩主进程）`);
    assert.match(body, /catch\s*\(/, `${name} 缺少 catch 分支`);
  }
  assert.match(source, /log\.warn\('\[Share\] Failed to parse argv item:'/);
  assert.match(source, /log\.warn\('\[Share\] Failed to open share url:'/);
  // 协议入口（open-url / second-instance / 启动 argv）都应经由上述 total 入口
  const appSource = read('src/main/app.ts');
  assert.match(appSource, /app\.on\('open-url',[\s\S]{0,200}?openShareUrl\(url\)/);
  assert.match(appSource, /app\.on\('second-instance',[\s\S]{0,300}?openShareUrlFromArgv\(argv\)/);
  assert.match(appSource, /openShareUrlFromArgv\(process\.argv\)/);
});
