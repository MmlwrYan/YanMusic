import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  classifySender,
  configureIpcPermissionLog,
  describeIpcRejection,
  describeScopeTable,
  evaluateIpcCall,
  evaluatePluginWindowEnforcement,
  EXTERNALLY_REGISTERED_CHANNELS,
  IPC_PERMISSION_STRICT_ENV,
  IPC_VIOLATION_LOG_FILENAME,
  isRegisteredPluginWindowSender,
  observeIpcCall,
  registerWindowKind,
  resetIpcPermissionObservation,
  scopeForChannel,
  unregisterWindowKind,
  type WindowKind,
} from '../src/main/ipc/permissions.ts';
import { PLUGIN_IDENTITY_CHANNELS } from '../src/main/plugins/senderIdentity.ts';

/**
 * 2.0.1（D/E，PS-P1-3/P1-5、MC-P1-4/P1-5、MS-P1-5）：IPC 窗口范围强制。
 *
 * ## 本轮语义
 *
 * - **已登记 plugin-window 发送方**：按 `SCOPE_RULES` 强制 —— 不在允许列表里的通道，
 *   handler 抛错、listener 记录并丢弃（`observeIpcCall` 返回 `rejected=true`）；
 * - **其它窗口（main / mini-player / desktop-lyric）与未登记发送方**：仍只观测不拒绝；
 * - `IPC_PERMISSION_STRICT` 仍默认关闭，且与 plugin-window 强制相互独立。
 *
 * ## 文件结构
 *
 * 1. 纯函数 / 判定语义（`isRegisteredPluginWindowSender` / `evaluatePluginWindowEnforcement`）；
 * 2. 规则表审计：preload 暴露的每个通道都必须被显式规则覆盖（不依赖 `DEFAULT_SCOPE`）；
 * 3. 全量允许面审计：已登记 plugin-window 的允许集合 = 显式白名单，其余一律拒绝；
 * 4. 行为：observeIpcCall / 日志 / 来源优先级 / 未登记不强制；
 * 5. 定向回归：plugins 管理类、更新/外链/appControl、存储、窗口/托盘/歌词/mini、
 *    api:request 与 external；
 * 6. 已知缺口（media-control/audio-spectrum 直连 handler、loopback 第三方注册）——
 *    防止只改规则表却没有真正拦截却声称「已强制」。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), 'utf8');

const PLUGIN_URL = 'file:///C:/app/dist/plugin-window.html';
const MAIN_URL = 'file:///C:/app/dist/index.html';
const LYRIC_URL = 'file:///C:/app/dist/desktop-lyric.html';

type KindEntry = readonly [id: number, kind: WindowKind];

const withSenderKinds = (entries: readonly KindEntry[], fn: () => void) => {
  resetIpcPermissionObservation();
  for (const [id, kind] of entries) registerWindowKind({ id }, kind);
  try {
    fn();
  } finally {
    resetIpcPermissionObservation();
  }
};

const withEnv = (value: string | undefined, fn: () => void) => {
  const previous = process.env[IPC_PERMISSION_STRICT_ENV];
  if (value === undefined) delete process.env[IPC_PERMISSION_STRICT_ENV];
  else process.env[IPC_PERMISSION_STRICT_ENV] = value;
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env[IPC_PERMISSION_STRICT_ENV];
    else process.env[IPC_PERMISSION_STRICT_ENV] = previous;
  }
};

const withTempLog = (fn: (dir: string) => void) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ipc-plugin-scope-'));
  try {
    resetIpcPermissionObservation();
    configureIpcPermissionLog(dir);
    fn(dir);
  } finally {
    resetIpcPermissionObservation();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
};

/** 与 `ipc-channel-contract.test.ts` 同一套解析：preload 主动 invoke/send 的通道。 */
const preloadChannels = (): string[] => {
  const source = read('src/preload/index.ts');
  const channels = new Set<string>();
  const patterns = [
    /(?:ipcRenderer\.(?:invoke|send)|invokeWithPlainPayload(?:<[^>]*>)?|sendWithPlainPayload)\(\s*'([^']+)'/g,
    /(?:ipcRenderer\.(?:invoke|send)|invokeWithPlainPayload(?:<[^>]*>)?|sendWithPlainPayload)\(\s*"([^"]+)"/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) channels.add(match[1]);
  }
  return [...channels].sort();
};

const PRELOAD_CHANNELS = preloadChannels();

/** 当前由规则表显式命中的规则前缀（首条命中由 `scopeForChannel` 决定，这里只查覆盖）。 */
const explicitlyCovered = (channel: string): boolean => {
  const table = describeScopeTable();
  return table.some((rule) =>
    rule.prefix.endsWith(':') ? channel.startsWith(rule.prefix) : channel === rule.prefix,
  );
};

/**
 * 已登记 plugin-window 的**完整允许面**（= 2.0.1 审计结论）。
 *
 * 组成：
 *  - 插件能力通道（P-3 身份绑定，只能操作自身资源）：data / window / fs / process / net /
 *    web-server / sqlite / read-asset / host / failure:report；
 *  - 播放控制与只读状态：now-playing:get-snapshot / command、audio-spectrum:*；
 *  - 字体枚举：get-all-fonts（插件浮窗 ctx.fonts）；
 *  - 纯文本复制：share:copy；
 *  - `media-control:*` 仅因规则表仍保持 `all` 而出现在这里（已知缺口：mediaControls.ts
 *    直连注册且不消费 rejected，本轮无法真正拦截，见文件末尾「已知缺口」用例）。
 *
 * 其余 preload 通道（管理类、更新、外链、appControl、存储、窗口/托盘/歌词/mini 等）
 * 一律对已登记 plugin-window 强制拒绝。新增通道若需对插件窗口开放，必须显式改这里。
 */
const PLUGIN_WINDOW_ALLOWED_CHANNELS: readonly string[] = [
  'audio-spectrum:get-snapshot',
  'audio-spectrum:get-status',
  'audio-spectrum:subscribe',
  'audio-spectrum:unsubscribe',
  'get-all-fonts',
  'media-control:available',
  'media-control:update-metadata',
  'media-control:update-state',
  'media-control:update-timeline',
  'now-playing:command',
  'now-playing:get-snapshot',
  'plugins:data:delete',
  'plugins:data:get',
  'plugins:data:set',
  'plugins:failure:report',
  'plugins:fs:delete-file',
  'plugins:fs:get-file-url',
  'plugins:fs:list-files',
  'plugins:fs:list-image-files',
  'plugins:fs:read-audio-metadata',
  'plugins:fs:read-file-bytes',
  'plugins:fs:read-text-file',
  'plugins:fs:write-file',
  'plugins:host:show-on-top',
  'plugins:net:cancel',
  'plugins:net:request',
  'plugins:process:launch',
  'plugins:process:terminate',
  'plugins:read-asset',
  'plugins:sqlite:all',
  'plugins:sqlite:close',
  'plugins:sqlite:delete',
  'plugins:sqlite:exec',
  'plugins:sqlite:get',
  'plugins:sqlite:list',
  'plugins:sqlite:open',
  'plugins:sqlite:run',
  'plugins:sqlite:transaction',
  'plugins:web-server:close',
  'plugins:web-server:listen',
  'plugins:web-server:respond',
  'plugins:web-server:status',
  'plugins:window:cancel-drag',
  'plugins:window:cancel-resize',
  'plugins:window:close',
  'plugins:window:drag-move',
  'plugins:window:end-drag',
  'plugins:window:end-resize',
  'plugins:window:get-bounds',
  'plugins:window:get-context',
  'plugins:window:hide',
  'plugins:window:move',
  'plugins:window:read-asset',
  'plugins:window:resize',
  'plugins:window:set-ignore-mouse-events',
  'plugins:window:show',
  'plugins:window:show-on-top',
  'plugins:window:start-drag',
  'plugins:window:start-resize',
  'share:copy',
].sort();

/**
 * 仍保持 `'all'` 的通道：audio-spectrum 需对插件浮窗开放；media-control 因直连 handler
 * 不消费 rejected 而无法强制（残余风险）。二者都不具强制力。
 */
const ALL_SCOPE_CHANNELS: readonly string[] = [
  'audio-spectrum:get-snapshot',
  'audio-spectrum:get-status',
  'audio-spectrum:subscribe',
  'audio-spectrum:unsubscribe',
  'media-control:available',
  'media-control:update-metadata',
  'media-control:update-state',
  'media-control:update-timeline',
];

// ────────────────────────────────────────────────────────────────────────────
// 1. 纯函数 / 判定语义
// ────────────────────────────────────────────────────────────────────────────

test('纯函数：isRegisteredPluginWindowSender 只认登记表，不做 URL 推断', () => {
  resetIpcPermissionObservation();
  registerWindowKind({ id: 8301 }, 'plugin-window');
  registerWindowKind({ id: 8302 }, 'main');

  assert.equal(isRegisteredPluginWindowSender(8301), true);
  assert.equal(isRegisteredPluginWindowSender(8302), false, '主窗口不属于强制范围');
  assert.equal(isRegisteredPluginWindowSender(8399), false, '未登记 id 不强制');
  assert.equal(isRegisteredPluginWindowSender(undefined), false);
  assert.equal(isRegisteredPluginWindowSender('8301'), false, '字符串 id 不当作已登记');
  assert.equal(classifySender(PLUGIN_URL, 8399).kinds[0], 'plugin-window');

  unregisterWindowKind(8301);
  assert.equal(isRegisteredPluginWindowSender(8301), false, '注销后不再强制（防 id 复用误判）');
  resetIpcPermissionObservation();
});

test('纯函数：evaluatePluginWindowEnforcement 仅对已登记 plugin-window 且 allowed=false 拒绝', () => {
  resetIpcPermissionObservation();
  registerWindowKind({ id: 8311 }, 'plugin-window');
  registerWindowKind({ id: 8312 }, 'main');

  const denied = evaluateIpcCall('plugins:list', PLUGIN_URL, 8311);
  assert.equal(denied.allowed, false);
  assert.deepEqual(evaluatePluginWindowEnforcement(denied, 8311), {
    enforced: true,
    rejected: true,
  });
  assert.deepEqual(evaluatePluginWindowEnforcement(denied, 8312), {
    enforced: false,
    rejected: false,
  });

  const allowed = evaluateIpcCall('plugins:data:get', PLUGIN_URL, 8311);
  assert.equal(allowed.allowed, true);
  assert.deepEqual(evaluatePluginWindowEnforcement(allowed, 8311), {
    enforced: true,
    rejected: false,
  });

  // 未登记、但 URL 推断为 plugin-window → 不进入强制（宁可漏标不可误标）
  const inferred = evaluateIpcCall('plugins:list', PLUGIN_URL, 8399);
  assert.equal(inferred.allowed, false);
  assert.deepEqual(evaluatePluginWindowEnforcement(inferred, 8399), {
    enforced: false,
    rejected: false,
  });

  resetIpcPermissionObservation();
});

test('describeIpcRejection：文案区分 plugin-window 强制与 strict 模式', () => {
  const plugin = describeIpcRejection({
    channel: 'plugins:list',
    page: 'plugin-window.html',
    rejectedBy: 'plugin-window-scope',
  });
  assert.ok(plugin.includes('plugins:list'));
  assert.ok(plugin.includes('plugin-window.html'));
  assert.ok(plugin.includes('plugin-window scope enforcement'));
  assert.ok(!plugin.includes('strict mode'));

  const strict = describeIpcRejection({
    channel: 'app:get-info',
    page: 'desktop-lyric.html',
    rejectedBy: 'strict',
  });
  assert.ok(strict.includes('app:get-info'));
  assert.ok(strict.includes('desktop-lyric.html'));
  assert.ok(strict.includes('strict mode'));
  assert.ok(!strict.includes('plugin-window'));
});

// ────────────────────────────────────────────────────────────────────────────
// 2. 规则表审计
// ────────────────────────────────────────────────────────────────────────────

test('审计：preload 暴露的每个通道都被 SCOPE_RULES 显式覆盖（不依赖 DEFAULT_SCOPE）', () => {
  assert.ok(
    PRELOAD_CHANNELS.length > 150,
    `解析到的 preload 通道过少（${PRELOAD_CHANNELS.length}）`,
  );

  const uncovered = PRELOAD_CHANNELS.filter((channel) => !explicitlyCovered(channel));
  assert.deepEqual(
    uncovered,
    [],
    '以下 preload 通道会回落到 DEFAULT_SCOPE=all，相当于对 plugin-window 默认放行：' +
      '请为它们补 SCOPE_RULES 条目（管理/特权通道 → [main]；确需放行 plugin-window 的写进白名单）',
  );

  const table = describeScopeTable();
  assert.ok(table.length > 0, '规则表为空 —— 守卫失效');
  const emptyBasis = table.filter((rule) => !rule.basis || !String(rule.basis).trim());
  assert.deepEqual(
    emptyBasis.map((rule) => rule.prefix),
    [],
    '规则表中存在未填写 basis 的条目',
  );
});

test('审计：仅 audio-spectrum / media-control 保持 all-scope，其余 preload 通道均已收窄', () => {
  withSenderKinds([[8801, 'plugin-window']], () => {
    const allScope = PRELOAD_CHANNELS.filter((channel) => scopeForChannel(channel) === 'all');
    assert.deepEqual(allScope, ALL_SCOPE_CHANNELS);
  });
});

test('规则顺序：能力前缀先于 plugins: 兜底；sync-snapshot 先于前缀放行', () => {
  const table = describeScopeTable();
  const indexOf = (prefix: string) => table.findIndex((rule) => rule.prefix === prefix);

  const pluginsFallback = indexOf('plugins:');
  assert.ok(pluginsFallback >= 0, '缺少 plugins: 管理类兜底');
  const pluginCapabilities = [
    'plugins:data:',
    'plugins:window:',
    'plugins:fs:',
    'plugins:process:',
    'plugins:net:',
    'plugins:web-server:',
    'plugins:sqlite:',
    'plugins:host:',
    'plugins:read-asset',
    'plugins:failure:report',
  ];
  for (const prefix of pluginCapabilities) {
    const index = indexOf(prefix);
    assert.ok(index >= 0, `缺少 ${prefix}`);
    assert.ok(index < pluginsFallback, `${prefix} 必须排在 plugins: 兜底之前（首条命中）`);
  }

  assert.ok(indexOf('share:read-clipboard') < indexOf('share:'));
  assert.ok(indexOf('share:capture-rect-to-clipboard') < indexOf('share:'));
  assert.ok(indexOf('now-playing:sync-snapshot') < indexOf('now-playing:'));
  assert.ok(indexOf('mini-player:sync-snapshot') < indexOf('mini-player:'));
  assert.ok(indexOf('desktop-lyric:sync-snapshot') < indexOf('desktop-lyric:'));

  // 首条命中语义回归
  assert.deepEqual(scopeForChannel('plugins:data:get'), ['main', 'plugin-window']);
  assert.deepEqual(scopeForChannel('plugins:list'), ['main']);
  assert.deepEqual(scopeForChannel('share:copy'), ['main', 'plugin-window']);
  assert.deepEqual(scopeForChannel('share:read-clipboard'), ['main']);
  assert.deepEqual(scopeForChannel('now-playing:get-snapshot'), [
    'main',
    'mini-player',
    'desktop-lyric',
    'plugin-window',
  ]);
  assert.deepEqual(scopeForChannel('now-playing:sync-snapshot'), ['main']);
});

test('审计：已登记 plugin-window 的允许面 = 显式白名单，其余 146 条一律拒绝', () => {
  withSenderKinds([[8811, 'plugin-window']], () => {
    const allowed: string[] = [];
    const denied: string[] = [];
    for (const channel of PRELOAD_CHANNELS) {
      const decision = evaluateIpcCall(channel, PLUGIN_URL, 8811);
      if (decision.allowed) allowed.push(channel);
      else denied.push(channel);
    }

    assert.deepEqual(allowed, [...PLUGIN_WINDOW_ALLOWED_CHANNELS]);
    const expectedDenied = PRELOAD_CHANNELS.filter(
      (channel) => !PLUGIN_WINDOW_ALLOWED_CHANNELS.includes(channel),
    );
    assert.deepEqual(denied, expectedDenied);
    assert.ok(denied.length > 100, '拒绝面过小，规则表可能没生效');
  });
});

test('P-3 身份绑定通道：能力通道放行 plugin-window，管理类身份通道拒绝', () => {
  // PLUGIN_IDENTITY_CHANNELS 里同时包含「能力通道」与三个生命周期管理通道；
  // 前者对插件窗口必须可用（否则插件浮窗能力瘫痪），后者按 2.0.1 收归主窗口。
  const management = new Set(['plugins:set-enabled', 'plugins:uninstall', 'plugins:failure:clear']);
  withSenderKinds([[8821, 'plugin-window']], () => {
    for (const channel of PLUGIN_IDENTITY_CHANNELS) {
      const allowed = evaluateIpcCall(channel, PLUGIN_URL, 8821).allowed;
      assert.equal(
        allowed,
        !management.has(channel),
        `${channel} 的 plugin-window 允许性不符合预期（能力通道应放行，管理通道应拒绝）`,
      );
    }
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 3. 行为：observeIpcCall / 日志 / 其它窗口观测
// ────────────────────────────────────────────────────────────────────────────

test('行为：已登记 plugin-window 对非白名单通道一律 rejected，白名单通道放行（strict 关闭）', () => {
  withSenderKinds([[8831, 'plugin-window']], () => {
    withEnv(undefined, () => {
      for (const channel of PRELOAD_CHANNELS) {
        const expectedAllowed = PLUGIN_WINDOW_ALLOWED_CHANNELS.includes(channel);
        const result = observeIpcCall({
          channel,
          url: PLUGIN_URL,
          webContentsId: 8831,
        });
        assert.equal(result.enforced, true, `${channel} 应进入 plugin-window 强制范围`);
        assert.equal(result.rejected, !expectedAllowed, `${channel} 拒绝判定不符合白名单`);
        assert.equal(
          result.rejectedBy,
          expectedAllowed ? null : 'plugin-window-scope',
          `${channel} 拒绝来源应为 plugin-window-scope`,
        );
      }
    });
  });
});

test('其它窗口 / 未登记发送方：保持只观测，不因 scope 被强制拒绝', () => {
  withSenderKinds(
    [
      [8841, 'main'],
      [8842, 'mini-player'],
      [8843, 'desktop-lyric'],
    ],
    () =>
      withEnv(undefined, () => {
        // 主窗口调管理类：允许
        const main = observeIpcCall({
          channel: 'plugins:list',
          url: MAIN_URL,
          webContentsId: 8841,
        });
        assert.equal(main.allowed, true);
        assert.equal(main.rejected, false);

        // mini 调仅主窗口通道：allowed=false，但只观测不拒绝
        const mini = observeIpcCall({
          channel: 'plugins:list',
          url: MAIN_URL,
          webContentsId: 8842,
        });
        assert.equal(mini.allowed, false);
        assert.equal(mini.enforced, false);
        assert.equal(mini.rejected, false);
        assert.equal(mini.rejectedBy, null);

        // 桌面歌词调仅主窗口通道：同上
        const lyric = observeIpcCall({
          channel: 'app:get-info',
          url: LYRIC_URL,
          webContentsId: 8843,
        });
        assert.equal(lyric.allowed, false);
        assert.equal(lyric.enforced, false);
        assert.equal(lyric.rejected, false);
        assert.equal(lyric.rejectedBy, null);

        // 未登记的 plugin-window URL（例如未受管子窗）：仍只观测
        const unregistered = observeIpcCall({
          channel: 'plugins:list',
          url: PLUGIN_URL,
          webContentsId: 8849,
        });
        assert.equal(unregistered.allowed, false);
        assert.equal(unregistered.via, 'url');
        assert.equal(unregistered.enforced, false);
        assert.equal(unregistered.rejected, false);
        assert.equal(unregistered.rejectedBy, null);
      }),
  );
});

test('严格模式与 plugin-window 强制相互独立，且拒绝来源优先级明确', () => {
  withSenderKinds(
    [
      [8851, 'plugin-window'],
      [8852, 'desktop-lyric'],
    ],
    () => {
      withEnv(undefined, () => {
        const plugin = observeIpcCall({
          channel: 'plugins:list',
          url: PLUGIN_URL,
          webContentsId: 8851,
        });
        assert.equal(plugin.rejected, true, 'strict 关闭时 plugin-window 仍应被拒');
        assert.equal(plugin.rejectedBy, 'plugin-window-scope');

        const lyric = observeIpcCall({
          channel: 'app:get-info',
          url: LYRIC_URL,
          webContentsId: 8852,
        });
        assert.equal(lyric.rejected, false, 'strict 关闭时其它窗口不得被拒');
      });

      withEnv('1', () => {
        const plugin = observeIpcCall({
          channel: 'plugins:list',
          url: PLUGIN_URL,
          webContentsId: 8851,
        });
        assert.equal(plugin.rejectedBy, 'plugin-window-scope', '两种来源同时成立时记更具体的来源');

        const lyric = observeIpcCall({
          channel: 'app:get-info',
          url: LYRIC_URL,
          webContentsId: 8852,
        });
        assert.equal(lyric.enforced, false);
        assert.equal(lyric.rejected, true, 'strict 开启后其它窗口才被拒');
        assert.equal(lyric.rejectedBy, 'strict');
      });
    },
  );
});

test('拒绝日志：记录 rejectedBy/enforced，且不再谎报「调用仍被执行」', () => {
  withTempLog((dir) => {
    registerWindowKind({ id: 8861 }, 'plugin-window');
    withEnv(undefined, () => {
      const result = observeIpcCall({
        channel: 'plugins:list',
        url: PLUGIN_URL,
        webContentsId: 8861,
      });
      assert.equal(result.rejected, true);
      assert.equal(result.rejectedBy, 'plugin-window-scope');

      const file = path.join(dir, IPC_VIOLATION_LOG_FILENAME);
      assert.ok(existsSync(file), '强制拒绝也应写入违规日志');
      const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
      assert.equal(lines.length, 1);
      const record = JSON.parse(lines[0]) as Record<string, unknown>;

      assert.equal(record.kind, 'violation');
      assert.equal(record.channel, 'plugins:list');
      assert.equal(record.page, 'plugin-window.html');
      assert.deepEqual(record.kinds, ['plugin-window']);
      assert.deepEqual(record.scope, ['main']);
      assert.equal(record.enforced, true);
      assert.equal(record.strictMode, false);
      assert.equal(record.rejected, true);
      assert.equal(record.rejectedBy, 'plugin-window-scope');
      assert.ok(String(record.note).includes('blocked'), '日志应写明调用已被拦截');
      assert.ok(
        !String(record.note).includes('still executed'),
        '强制拒绝后不得再写「调用仍被执行」',
      );
    });
  });
});

test('registry 接线：拒绝由 observation.rejected 驱动（handler 抛错 / listener 记录并丢弃）', () => {
  const registry = read('src/main/ipc/registry.ts');
  assert.match(
    registry,
    /import\s*\{[^}]*\bdescribeIpcRejection\b[^}]*\}\s*from\s*'\.\/permissions'/,
    'registry 必须复用 permissions.ts 的拒绝文案纯函数',
  );
  assert.equal(
    (registry.match(/observeIpcCall\(/g) || []).length,
    2,
    'handler 与 listener 两条路径都要观测',
  );
  assert.equal(
    (registry.match(/observation\.rejected\b/g) || []).length,
    2,
    'handler 与 listener 两条路径都要消费 rejected',
  );
  // handler：抛错（调用方 await 能感知）
  assert.match(registry, /throw new Error\(describeIpcRejection\(observation\)\)/);
  // listener：记录并 return（无法向调用方抛错）
  assert.match(
    registry,
    /log\.error\('\[IPC\] listener blocked by permission enforcement',\s*\{[\s\S]*?\}\);\s*return;/,
  );
});

// ────────────────────────────────────────────────────────────────────────────
// 4. 定向回归：补齐的规则
// ────────────────────────────────────────────────────────────────────────────

test('D：plugins 管理类 / 安装类 IPC 对 plugin-window 全部强制拒绝', () => {
  const management = [
    'plugins:list',
    'plugins:get-directory',
    'plugins:open-directory',
    'plugins:marketplace:sources:list',
    'plugins:marketplace:sources:add',
    'plugins:marketplace:sources:patch',
    'plugins:marketplace:sources:remove',
    'plugins:marketplace:list',
    'plugins:marketplace:install',
    'plugins:runtime-reload',
    'plugins:install-local',
    'plugins:set-enabled',
    'plugins:set-safe-mode',
    'plugins:uninstall',
    'plugins:startup:mark',
    'plugins:startup:clear',
    'plugins:active-session:set',
    'plugins:failure:clear',
    'plugins:dialog:select-directory',
    'plugins:dialog:select-files',
    'plugins:icons:refresh',
    'plugins:icons:restore-default-desktop',
    'plugins:icons:restore-default-taskbar',
    'plugins:icons:set-runtime-window-icon',
    'plugins:icons:restore-default-window-icon',
  ];
  withSenderKinds([[8871, 'plugin-window']], () => {
    withEnv(undefined, () => {
      for (const channel of management) {
        assert.equal(
          evaluateIpcCall(channel, PLUGIN_URL, 8871).allowed,
          false,
          `${channel} 不应允许 plugin-window`,
        );
        const observed = observeIpcCall({ channel, url: PLUGIN_URL, webContentsId: 8871 });
        assert.equal(observed.rejected, true, `${channel} 应被强制拒绝`);
        assert.equal(observed.rejectedBy, 'plugin-window-scope');
      }
    });
  });
});

test('D/E：更新、外链、appControl、存储、窗口/托盘/歌词/mini 等特权通道对 plugin-window 拒绝', () => {
  const privileged = [
    // 更新链路（MC-P0-1 / P1-5）
    'check-for-updates',
    'update:download',
    'update:cancel-download',
    'update:install',
    'update:get-state',
    // appControl：外链、日志目录、免责声明、清数据、退出、设置同步
    'open-external',
    'open-log-directory',
    'open-disclaimer',
    'clear-app-data',
    'quit-app',
    'update-close-behavior',
    'update-theme',
    'update-remember-window-size',
    'update-power-save-blocker',
    'update-high-dpi-settings',
    'update-auto-launch',
    'update-start-minimized',
    'update-devtools-enabled',
    'update-disable-gpu-acceleration',
    'update-taskbar-cover-preview',
    'update-taskbar-progress',
    // 窗口 / 快捷键 / 托盘
    'window-control',
    'window-toggle',
    'shortcuts:register',
    'shortcuts:refresh',
    'tray:sync-playback',
    // 设置 / 诊断
    'logging:get-settings',
    'logging:update-settings',
    'network:update-settings',
    'settings-backup:inspect',
    'settings-backup:export',
    'settings-backup:import',
    'diagnostics:get-app-memory',
    // 存储（MC-P1-4 的插件窗口向量；键级 ACL 另行跟进）
    'storage:kv:get',
    'storage:kv:set',
    'storage:kv:delete',
    'storage:reset-all',
    'storage:playback:get-snapshot',
    'storage:history:get-entries',
    // 分享：仅剪贴板读取/截图收窄，share:copy 仍放行
    'share:read-clipboard',
    'share:capture-rect-to-clipboard',
    // 桌面歌词 / mini / mpv
    'desktop-lyric:get-snapshot',
    'desktop-lyric:show',
    'desktop-lyric:hide',
    'desktop-lyric:update-settings',
    'desktop-lyric:command',
    'desktop-lyric:sync-snapshot',
    'mini-player:get-snapshot',
    'mini-player:show',
    'mini-player:hide',
    'mini-player:toggle',
    'mini-player:sync-snapshot',
    'mini-player:move',
    'mini-player:command',
    'mpv:play',
    'mpv:set-volume',
    'mpv:load',
    'mpv:set-impulse-response',
    // 播放态生产 / 任务栏 / API / 外部导入 / 音频资源
    'now-playing:sync-snapshot',
    'thumbar:update-play-state',
    'app:get-info',
    'api-server:start',
    'external:resolve-playlist',
    'api:request',
    'audio:import-impulse-response',
    'audio:delete-audio-effect',
    'audio:download-community-audio-effect',
    'audio:reconcile-audio-effects',
  ];
  withSenderKinds([[8881, 'plugin-window']], () => {
    withEnv(undefined, () => {
      for (const channel of privileged) {
        assert.equal(
          evaluateIpcCall(channel, PLUGIN_URL, 8881).allowed,
          false,
          `${channel} 不应允许 plugin-window`,
        );
        const observed = observeIpcCall({ channel, url: PLUGIN_URL, webContentsId: 8881 });
        assert.equal(observed.rejected, true, `${channel} 应被强制拒绝`);
        assert.equal(observed.rejectedBy, 'plugin-window-scope');
      }
    });
  });
});

test('E：api:request 排除 plugin-window；mini/lyric 因插件 runtime 仍保留调用资格', () => {
  assert.deepEqual(scopeForChannel('api:request'), ['main', 'mini-player', 'desktop-lyric']);
  assert.deepEqual(scopeForChannel('external:resolve-playlist'), ['main']);

  withSenderKinds(
    [
      [8891, 'main'],
      [8892, 'mini-player'],
      [8893, 'desktop-lyric'],
      [8894, 'plugin-window'],
    ],
    () => {
      assert.equal(evaluateIpcCall('api:request', MAIN_URL, 8891).allowed, true);
      // mini/桌面歌词会运行插件 runtime（如 kugouVerification 经 utils/request），故保留
      assert.equal(evaluateIpcCall('api:request', MAIN_URL, 8892).allowed, true);
      assert.equal(evaluateIpcCall('api:request', LYRIC_URL, 8893).allowed, true);
      assert.equal(evaluateIpcCall('api:request', PLUGIN_URL, 8894).allowed, false);

      assert.equal(evaluateIpcCall('external:resolve-playlist', MAIN_URL, 8891).allowed, true);
      assert.equal(evaluateIpcCall('external:resolve-playlist', PLUGIN_URL, 8894).allowed, false);
    },
  );
});

test('插件窗口能力通道放行（P-3 身份绑定兜底，不能因收窄误伤正品插件）', () => {
  const capabilitySample = [
    'plugins:data:get',
    'plugins:data:set',
    'plugins:data:delete',
    'plugins:window:show',
    'plugins:window:hide',
    'plugins:window:close',
    'plugins:window:start-drag',
    'plugins:window:drag-move',
    'plugins:window:get-context',
    'plugins:window:read-asset',
    'plugins:fs:list-files',
    'plugins:fs:read-text-file',
    'plugins:fs:write-file',
    'plugins:process:launch',
    'plugins:net:request',
    'plugins:web-server:listen',
    'plugins:sqlite:open',
    'plugins:sqlite:all',
    'plugins:read-asset',
    'plugins:host:show-on-top',
    'plugins:failure:report',
    'now-playing:get-snapshot',
    'now-playing:command',
    'audio-spectrum:get-status',
    'audio-spectrum:subscribe',
    'get-all-fonts',
    'share:copy',
  ];
  withSenderKinds([[8901, 'plugin-window']], () => {
    withEnv(undefined, () => {
      for (const channel of capabilitySample) {
        assert.equal(
          evaluateIpcCall(channel, PLUGIN_URL, 8901).allowed,
          true,
          `${channel} 应允许 plugin-window（插件窗口能力）`,
        );
        const observed = observeIpcCall({ channel, url: PLUGIN_URL, webContentsId: 8901 });
        assert.equal(observed.rejected, false, `${channel} 不应被拒绝`);
      }
    });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 5. 已知缺口（防止「只改规则就宣称已强制」）
// ────────────────────────────────────────────────────────────────────────────

test('已知缺口：audio-spectrum/media-control 直连 handler 不消费 rejected，规则保持 all', () => {
  // 这两个模块仍是 ipcMain.handle + handleObserved；observeIpcCall 的返回值被忽略。
  // 因此规则表若把它们收窄到 main，只会产生「日志说拒绝了、实际仍执行」的假强制。
  // 本轮保持 all 并把残余风险写进报告；后续改用 ipcRegistry 后再收窄。
  for (const file of ['src/main/audioSpectrum.ts', 'src/main/mediaControls.ts']) {
    const source = read(file);
    assert.ok(source.includes('observeIpcCall('), `${file} 必须保留显式观测`);
    assert.match(source, /ipcMain\.handle\(channel/, `${file} 仍为直连注册（handleObserved）`);
    assert.ok(
      !source.includes('rejected'),
      `${file} 若开始消费 rejected，请同步收窄规则表并更新本测试`,
    );
  }
  assert.equal(scopeForChannel('audio-spectrum:get-status'), 'all');
  assert.equal(scopeForChannel('media-control:update-state'), 'all');
  // 反例：thumbar 已走 registry，可以真正强制，因此规则已收窄
  assert.deepEqual(scopeForChannel('thumbar:update-play-state'), ['main']);
});

test('已知缺口：loopback 两通道由第三方直连注册，不在 registry / 观测内', () => {
  // electron-audio-loopback 直接 ipcMain.handle；本表规则仅登记目标策略，当前不会被执行。
  assert.deepEqual(scopeForChannel('enable-loopback-audio'), ['main']);
  assert.deepEqual(scopeForChannel('disable-loopback-audio'), ['main']);
  assert.deepEqual(evaluateIpcCall('enable-loopback-audio', PLUGIN_URL, 8911).kinds, [
    'plugin-window',
  ]);
  assert.ok(
    !(EXTERNALLY_REGISTERED_CHANNELS as readonly string[]).includes('enable-loopback-audio'),
    'loopback 不在 EXTERNALLY_REGISTERED_CHANNELS 中（它连观测都未接入）',
  );
  // 第三方包在 index.ts 直接初始化，主进程源码里没有可被注册表拦截的注册点
  assert.ok(read('src/main/index.ts').includes('initAudioLoopback'));
  const registrySource = read('src/main/ipc/registry.ts');
  assert.ok(!registrySource.includes('enable-loopback-audio'));
});
