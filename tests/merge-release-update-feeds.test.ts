import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 更新 feed 合并脚本的**行为测试**（v2.0.1，NB-01 / NB-02 / NB-15）。
 *
 * ## 为什么必须有这组测试
 *
 * 合并脚本只在 release job 里跑，而 release job 只在**推 tag** 时执行 ——
 * 单测阶段不会真的去发布一次。如果只靠「release 时跑一下」，NB-01/NB-02 的
 * 故障形态（Windows arm64 拿到 x64 feed、macOS x64 没 feed）可能要等到下一个
 * 版本才能发现。因此这里用临时目录 + 真实子进程驱动脚本，覆盖：
 *
 *   - 正向：双架构条目合并、去重、中间文件删除、最终仍是 22 个产物；
 *   - 反向（fail-closed）：缺中间 feed、重复条目、架构错位、版本不一致、
 *     产物 sha512/size 不符、缺产物、最终 feed 已存在、feed 格式异常。
 *
 * 反向用例同时断言「失败时不会写出最终 feed」—— 半成品 feed 比没有 feed 更危险。
 *
 * 测试里的 feed 文本按 electron-builder（js-yaml dump）的真实形态构造：
 * `files:` 块序列 + 每条 `url`/`sha512`/`size` + 顶层 `path`/`sha512`/`releaseDate`。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(repoRoot, 'scripts', 'merge-release-update-feeds.mjs');

const manifest = await import('../scripts/release-asset-manifest.mjs');
const mergeModule = await import('../scripts/merge-release-update-feeds.mjs');

const VERSION = '9.9.9';
const PAYLOAD_SUFFIXES: string[] = [...manifest.EXPECTED_PAYLOAD_SUFFIXES];

const sha512 = (data: Buffer | string): string =>
  createHash('sha512').update(data).digest('base64');

interface Payload {
  suffix: string;
  url: string;
  size: number;
  sha512: string;
}

interface FeedEntryInput {
  url: string;
  sha512: string;
  size: number;
  extra?: Record<string, string | number>;
}

interface Fixture {
  dir: string;
  /** 按产物名索引（合并脚本的 `files[].url` 直接对应这里的 key）。 */
  payloadsByUrl: Record<string, Payload>;
  /** 按后缀索引，方便按平台取产物。 */
  payloads: Record<string, Payload>;
  /** 两个 Linux 最终 feed 的原始内容（合并脚本不得改动它们）。 */
  linuxFeeds: { x64: string; arm64: string };
}

/** 写一个 payload 文件并返回它的 url/size/sha512。 */
const writePayload = (dir: string, suffix: string, content = `payload:${suffix}`): Payload => {
  const url = `YanMusic-${VERSION}-${suffix}`;
  const bytes = Buffer.from(content, 'utf8');
  writeFileSync(path.join(dir, url), bytes);
  return { suffix, url, size: bytes.length, sha512: sha512(bytes) };
};

/** 按 electron-builder（js-yaml dump）的块风格拼一份 feed 文本。 */
const buildFeedText = (options: {
  version?: string;
  entries: FeedEntryInput[];
  topPath?: string;
  topSha512?: string;
  releaseDate?: string;
}): string => {
  const {
    version = VERSION,
    entries,
    topPath,
    topSha512,
    releaseDate = '2026-12-20T10:00:00.000Z',
  } = options;
  const lines = [`version: ${version}`, 'files:'];
  for (const entry of entries) {
    lines.push(`  - url: ${entry.url}`);
    lines.push(`    sha512: ${entry.sha512}`);
    lines.push(`    size: ${entry.size}`);
    for (const [key, value] of Object.entries(entry.extra ?? {})) {
      lines.push(`    ${key}: ${value}`);
    }
  }
  const primary = entries[0];
  lines.push(`path: ${topPath ?? primary.url}`);
  lines.push(`sha512: ${topSha512 ?? primary.sha512}`);
  lines.push(`releaseDate: '${releaseDate}'`);
  return `${lines.join('\n')}\n`;
};

/** 把 Payload 转成 feed 条目（默认原样，可覆盖个别字段构造反例）。 */
const feedEntry = (payload: Payload, overrides: Partial<FeedEntryInput> = {}): FeedEntryInput => ({
  url: payload.url,
  sha512: payload.sha512,
  size: payload.size,
  ...overrides,
});

/**
 * 建一个「合并前」的发布目录：
 *   18 个平台产物 + 2 个 Linux 最终 feed + 4 个中间 feed = 24 个文件。
 */
const createReleaseDir = (): Fixture => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'yan-merge-feeds-'));
  const payloads: Record<string, Payload> = {};
  const payloadsByUrl: Record<string, Payload> = {};
  for (const suffix of PAYLOAD_SUFFIXES) {
    const payload = writePayload(dir, suffix);
    payloads[suffix] = payload;
    payloadsByUrl[payload.url] = payload;
  }

  const linuxFeeds = {
    x64: '# linux x64 feed（合并脚本不得改动）\nversion: 9.9.9\n',
    arm64: '# linux arm64 feed（合并脚本不得改动）\nversion: 9.9.9\n',
  };
  writeFileSync(path.join(dir, 'latest-linux.yml'), linuxFeeds.x64);
  writeFileSync(path.join(dir, 'latest-linux-arm64.yml'), linuxFeeds.arm64);

  // build job 上传的 4 个唯一中间 feed（Windows 以 x64 为主，macOS 以 arm64 为主）。
  // Windows 的 NSIS 差分更新条目会额外带 `blockMapSize`（真实 electron-builder 输出如此），
  // 用来验证合并只拼接 files 条目、不会丢掉/改坏 extra 字段。
  writeFileSync(
    path.join(dir, 'latest-win-x64.yml'),
    buildFeedText({
      entries: [feedEntry(payloads['Windows-Setup-x64.exe'], { extra: { blockMapSize: 123 } })],
    }),
  );
  writeFileSync(
    path.join(dir, 'latest-win-arm64.yml'),
    buildFeedText({
      entries: [feedEntry(payloads['Windows-Setup-arm64.exe'], { extra: { blockMapSize: 456 } })],
    }),
  );
  writeFileSync(
    path.join(dir, 'latest-mac-arm64.yml'),
    buildFeedText({
      entries: [feedEntry(payloads['mac-arm64.zip']), feedEntry(payloads['macOS-arm64.dmg'])],
    }),
  );
  writeFileSync(
    path.join(dir, 'latest-mac-x64.yml'),
    buildFeedText({
      entries: [feedEntry(payloads['mac-x64.zip']), feedEntry(payloads['macOS-x64.dmg'])],
    }),
  );

  return { dir, payloads, payloadsByUrl, linuxFeeds };
};

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** 以子进程运行合并脚本（与 release job 的调用方式一致）。 */
const runMerge = (dir: string, args: string[] = [`--version=v${VERSION}`]): ExecResult => {
  try {
    const stdout = execFileSync(process.execPath, [script, dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      // 清掉外部 GITHUB_REF_NAME，保证版本校验只由显式 --version 决定。
      env: { ...process.env, GITHUB_REF_NAME: '' },
    });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    const e = error as { status?: number | null; stdout?: unknown; stderr?: unknown };
    return {
      code: e.status ?? 1,
      stdout: String(e.stdout || ''),
      stderr: String(e.stderr || ''),
    };
  }
};

/**
 * 跑一个「必须失败」的用例：
 *   - 退出码非 0；
 *   - stderr 命中全部预期错误关键字；
 *   - 不写出最终 feed（半成品比没有更危险）；
 *   - 可选 inspect 在清理前做额外断言（例如中间文件仍保留）。
 */
const expectFailure = (options: {
  mutate?: (fx: Fixture) => void;
  args?: string[];
  expected: RegExp[];
  inspect?: (fx: Fixture) => void;
}): void => {
  const fx = createReleaseDir();
  try {
    options.mutate?.(fx);
    const r = runMerge(fx.dir, options.args);
    assert.notEqual(r.code, 0, `应失败，却成功了（exit 0）：\n${r.stdout}`);
    for (const pattern of options.expected) {
      assert.match(r.stderr, pattern, `stderr 应命中 ${pattern}，实际：\n${r.stderr}`);
    }
    assert.equal(
      existsSync(path.join(fx.dir, 'latest.yml')),
      false,
      '失败时不得写出最终 latest.yml（半成品 feed 会误导客户端）',
    );
    assert.equal(
      existsSync(path.join(fx.dir, 'latest-mac.yml')),
      false,
      '失败时不得写出最终 latest-mac.yml',
    );
    options.inspect?.(fx);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
};

test('NB-01/NB-02：合并 Windows x64+arm64 与 macOS arm64+x64，删中间文件，最终仍是 22 个产物', () => {
  const fx = createReleaseDir();
  try {
    const before = readdirSync(fx.dir).sort();
    assert.equal(before.length, 24, '合并前应为 18 payload + 2 Linux feed + 4 中间 feed = 24');
    for (const name of mergeModule.UPDATE_FEED_INTERMEDIATES) {
      assert.ok(before.includes(name), `合并前应存在中间 feed ${name}`);
    }

    const r = runMerge(fx.dir);
    assert.equal(r.code, 0, `应成功，却退出 ${r.code}：\n${r.stderr}`);
    assert.match(r.stdout, /更新 feed 已合并/);
    assert.match(r.stdout, /latest\.yml（files: 2）/);
    assert.match(r.stdout, /latest-mac\.yml（files: 4）/);

    // ① 中间文件全部删除；最终目录恰好是清单里的 22 个产物（输出干净）。
    const remaining = readdirSync(fx.dir).sort();
    for (const name of mergeModule.UPDATE_FEED_INTERMEDIATES) {
      assert.ok(!remaining.includes(name), `中间 feed ${name} 应已删除（否则会多出附件）`);
    }
    const expectedFinal = [
      ...PAYLOAD_SUFFIXES.map((suffix) => `YanMusic-${VERSION}-${suffix}`),
      ...manifest.EXPECTED_METADATA,
    ].sort();
    assert.equal(remaining.length, 22, `合并后应为 22 个产物，实际 ${remaining.length} 个`);
    assert.deepEqual(remaining, expectedFinal, '合并后的目录必须与发布清单逐项一致');

    // ② Linux 的最终 feed 不参与合并、内容保持原样。
    assert.equal(readFileSync(path.join(fx.dir, 'latest-linux.yml'), 'utf8'), fx.linuxFeeds.x64);
    assert.equal(
      readFileSync(path.join(fx.dir, 'latest-linux-arm64.yml'), 'utf8'),
      fx.linuxFeeds.arm64,
    );

    // ③ Windows：files 同时包含 x64 与 arm64 的 exe，且 NsisUpdater 的判据能按架构选中。
    const win = mergeModule.parseUpdateFeed(
      readFileSync(path.join(fx.dir, 'latest.yml'), 'utf8'),
      'latest.yml',
    );
    const winX64 = fx.payloads['Windows-Setup-x64.exe'];
    const winArm64 = fx.payloads['Windows-Setup-arm64.exe'];
    const winUrls = win.files.map((entry) => entry.fields.get('url') ?? '');
    assert.deepEqual(
      winUrls,
      [winX64.url, winArm64.url],
      'latest.yml 的 files 必须同时有 x64 与 arm64 的 exe（x64 在前）',
    );
    assert.equal(win.topLevel.get('version'), VERSION);
    assert.equal(
      win.topLevel.get('path'),
      winX64.url,
      '顶层 path 沿用主 feed（x64），保持旧字段语义',
    );
    assert.equal(
      win.topLevel.get('sha512'),
      winX64.sha512,
      '顶层 sha512 必须与 path 指向的 exe 一致',
    );
    // 合并只移动 files 条目，条目里的额外字段（如 NSIS 的 blockMapSize）必须原样保留。
    assert.equal(win.files[0].fields.get('blockMapSize'), '123', 'x64 条目的 blockMapSize 应保留');
    assert.equal(
      win.files[1].fields.get('blockMapSize'),
      '456',
      'arm64 条目的 blockMapSize 应保留',
    );
    for (const arch of ['x64', 'arm64']) {
      // NsisUpdater：findFile(files, "exe") 先过滤 .exe，再找路径里含 process.arch 的条目。
      const selected = win.files.find((entry) => {
        const url = (entry.fields.get('url') ?? '').toLowerCase();
        return url.endsWith('.exe') && url.includes(arch);
      });
      assert.ok(selected, `Windows ${arch} 客户端必须能在 latest.yml 里选到对应 exe`);
      assert.equal(selected.fields.get('url'), arch === 'x64' ? winX64.url : winArm64.url);
    }

    // ④ macOS：files 同时包含 arm64/x64 的 zip 与 dmg；MacUpdater 的过滤逻辑两边都能选到 zip。
    const mac = mergeModule.parseUpdateFeed(
      readFileSync(path.join(fx.dir, 'latest-mac.yml'), 'utf8'),
      'latest-mac.yml',
    );
    const macArm64Zip = fx.payloads['mac-arm64.zip'];
    const macArm64Dmg = fx.payloads['macOS-arm64.dmg'];
    const macX64Zip = fx.payloads['mac-x64.zip'];
    const macX64Dmg = fx.payloads['macOS-x64.dmg'];
    const macUrls = mac.files.map((entry) => entry.fields.get('url') ?? '');
    assert.deepEqual(
      macUrls,
      [macArm64Zip.url, macArm64Dmg.url, macX64Zip.url, macX64Dmg.url],
      'latest-mac.yml 的 files 必须同时有 arm64/x64 的 zip 与 dmg（arm64 在前）',
    );
    assert.equal(mac.topLevel.get('version'), VERSION);
    assert.equal(mac.topLevel.get('path'), macArm64Zip.url, '顶层 path 沿用主 feed（arm64）');
    assert.equal(mac.topLevel.get('sha512'), macArm64Zip.sha512);
    const arm64MacFiles = mac.files.filter((entry) =>
      (entry.fields.get('url') ?? '').includes('arm64'),
    );
    const x64MacFiles = mac.files.filter(
      (entry) => !(entry.fields.get('url') ?? '').includes('arm64'),
    );
    assert.ok(
      arm64MacFiles.some((entry) => (entry.fields.get('url') ?? '').endsWith('.zip')),
      'arm64 Mac 必须能选到 zip（否则 Squirrel 无法更新）',
    );
    assert.ok(
      x64MacFiles.some((entry) => (entry.fields.get('url') ?? '').endsWith('.zip')),
      'x64 Mac 必须能选到 zip —— 这正是 v2.0.0 缺失的（NB-02）',
    );

    // ⑤ 合并结果里的每个条目都能对上真实产物（sha512/size 未被拼接写坏）。
    for (const feed of [win, mac]) {
      for (const entry of feed.files) {
        const url = entry.fields.get('url') ?? '';
        const payload = fx.payloadsByUrl[url];
        assert.ok(payload, `${feed.label} 引用了未知产物 ${url}`);
        assert.equal(entry.fields.get('sha512'), payload.sha512, `${url} 的 sha512 应原样保留`);
        assert.equal(entry.fields.get('size'), String(payload.size), `${url} 的 size 应原样保留`);
      }
    }
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('NB-01/NB-02：缺少任一中间 feed → fail-closed，且不产出最终 feed、不删其它中间文件', () => {
  expectFailure({
    mutate: (fx) => rmSync(path.join(fx.dir, 'latest-win-arm64.yml')),
    expected: [/缺少中间 feed/, /latest-win-arm64\.yml/],
    inspect: (fx) => {
      // 失败路径不得删除已存在的中间文件（否则重跑/排查都少了证据）。
      assert.equal(existsSync(path.join(fx.dir, 'latest-win-x64.yml')), true);
      assert.equal(existsSync(path.join(fx.dir, 'latest-mac-arm64.yml')), true);
      assert.equal(existsSync(path.join(fx.dir, 'latest-mac-x64.yml')), true);
    },
  });
});

test('NB-15：同一 feed 内出现重复条目 → fail-closed', () => {
  expectFailure({
    mutate: (fx) => {
      const x64 = fx.payloads['Windows-Setup-x64.exe'];
      writeFileSync(
        path.join(fx.dir, 'latest-win-x64.yml'),
        buildFeedText({ entries: [feedEntry(x64), feedEntry(x64)] }),
      );
    },
    expected: [/重复 url|重复条目/, /latest-win-x64\.yml/],
  });
});

test('NB-15：两腿 feed 接错（arm64 中间文件混入 x64 exe）→ 架构错位 + 重复条目都拦住', () => {
  expectFailure({
    mutate: (fx) => {
      const arm64 = fx.payloads['Windows-Setup-arm64.exe'];
      const x64 = fx.payloads['Windows-Setup-x64.exe'];
      writeFileSync(
        path.join(fx.dir, 'latest-win-arm64.yml'),
        buildFeedText({ entries: [feedEntry(arm64), feedEntry(x64)] }),
      );
    },
    expected: [/架构标记/, /重复条目/],
  });
});

test('NB-15：中间 feed 与约定架构不符（x64 中间文件里只有 arm64 exe）→ fail-closed', () => {
  expectFailure({
    mutate: (fx) => {
      const arm64 = fx.payloads['Windows-Setup-arm64.exe'];
      writeFileSync(
        path.join(fx.dir, 'latest-win-x64.yml'),
        buildFeedText({ entries: [feedEntry(arm64)] }),
      );
    },
    expected: [/架构标记/, /Windows-Setup-x64\.exe/],
  });
});

test('NB-15：两腿 feed 的 version 不一致 → fail-closed', () => {
  expectFailure({
    mutate: (fx) => {
      const arm64 = fx.payloads['Windows-Setup-arm64.exe'];
      writeFileSync(
        path.join(fx.dir, 'latest-win-arm64.yml'),
        buildFeedText({ version: '9.9.8', entries: [feedEntry(arm64)] }),
      );
    },
    expected: [/version=.*9\.9\.8.*不一致/],
  });
});

test('NB-15：feed 版本与目标发布版本（--version）不一致 → fail-closed', () => {
  expectFailure({
    args: ['--version=v8.8.8'],
    expected: [/与目标版本 8\.8\.8 不一致/],
  });
});

test('NB-15：产物 sha512 与 feed 不一致 → fail-closed', () => {
  expectFailure({
    mutate: (fx) => {
      // 保持文件大小不变、只改内容 → 单独制造 sha512 不一致（不是 size 不一致）。
      const x64 = fx.payloads['Windows-Setup-x64.exe'];
      writeFileSync(path.join(fx.dir, x64.url), Buffer.alloc(x64.size, 0x41));
    },
    expected: [/sha512 与 feed 不一致/, /Windows-Setup-x64\.exe/],
  });
});

test('NB-15：产物 size 与 feed 不一致 → fail-closed', () => {
  expectFailure({
    mutate: (fx) => {
      const x64 = fx.payloads['Windows-Setup-x64.exe'];
      writeFileSync(
        path.join(fx.dir, 'latest-win-x64.yml'),
        buildFeedText({ entries: [feedEntry(x64, { size: x64.size + 1 })] }),
      );
    },
    expected: [/大小与 feed 不一致/, /Windows-Setup-x64\.exe/],
  });
});

test('NB-15：feed 引用的产物不存在（漏传 payload）→ fail-closed', () => {
  expectFailure({
    mutate: (fx) => rmSync(path.join(fx.dir, fx.payloads['mac-arm64.zip'].url)),
    expected: [/不在发布目录中/, /mac-arm64\.zip/],
  });
});

test('NB-15：feed 的顶层 path 不在 files 列表中 → fail-closed', () => {
  expectFailure({
    mutate: (fx) => {
      const x64 = fx.payloads['Windows-Setup-x64.exe'];
      writeFileSync(
        path.join(fx.dir, 'latest-win-x64.yml'),
        buildFeedText({
          entries: [feedEntry(x64)],
          topPath: `YanMusic-${VERSION}-Windows-Setup-x64.exe.bogus`,
        }),
      );
    },
    expected: [/顶层 path=.*不在 files 列表中/],
  });
});

test('NB-15：feed 不是 electron-builder 的块序列格式（如内联 files）→ fail-closed', () => {
  expectFailure({
    mutate: (fx) => {
      writeFileSync(path.join(fx.dir, 'latest-win-x64.yml'), 'version: 9.9.9\nfiles: []\n');
    },
    expected: [/不支持内联|files 列表为空/],
  });
});

test('NB-01/NB-02：已存在最终 feed 时拒绝覆盖（防止旧流程同名 feed 混入）→ fail-closed', () => {
  const fx = createReleaseDir();
  try {
    const sentinel = '# stale latest.yml from old pipeline\n';
    const finalPath = path.join(fx.dir, 'latest.yml');
    writeFileSync(finalPath, sentinel);

    const r = runMerge(fx.dir);
    assert.notEqual(r.code, 0, '最终 feed 已存在时应失败，而不是覆盖');
    assert.match(r.stderr, /已存在最终 feed/);
    assert.equal(readFileSync(finalPath, 'utf8'), sentinel, '失败时不得改动已存在的最终 feed');
    assert.equal(existsSync(path.join(fx.dir, 'latest-win-x64.yml')), true, '失败时不得删中间文件');
    assert.equal(existsSync(path.join(fx.dir, 'latest-mac.yml')), false);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('NB-01/NB-02：合并成功后再跑一次 → 中间 feed 已删除，必须失败而不是重复合并', () => {
  const fx = createReleaseDir();
  try {
    const first = runMerge(fx.dir);
    assert.equal(first.code, 0, `首次合并应成功：\n${first.stderr}`);
    const second = runMerge(fx.dir);
    assert.notEqual(second.code, 0, '中间 feed 已删除时再次运行应失败（不能对最终 feed 二次合并）');
    assert.match(second.stderr, /缺少中间 feed/);
    // 第二次失败不应破坏第一次的成果。
    assert.equal(existsSync(path.join(fx.dir, 'latest.yml')), true);
    assert.equal(existsSync(path.join(fx.dir, 'latest-mac.yml')), true);
    assert.equal(readdirSync(fx.dir).length, 22, '第二次失败后仍应是 22 个产物');
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
