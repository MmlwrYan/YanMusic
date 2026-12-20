import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PLUGIN_IDENTITY_CHANNELS,
  createPluginSenderGuard,
  evaluatePluginIdentity,
  getUnknownSenderTotal,
  registerPluginSender,
  resetPluginSenderRegistryForTest,
  resetUnknownSenderCountersForTest,
  resolvePluginIdByWebContentsId,
  unregisterPluginSender,
  type PluginIdentityInvalidClaimInfo,
  type PluginIdentityMismatchInfo,
  type PluginIdentityUnknownSenderInfo,
} from '../src/main/plugins/senderIdentity.ts';

/**
 * P-3（v1.3.0）守卫：插件能力调用的**发送方身份绑定**（M-1）。
 *
 * ## 锁的是什么
 *
 * 修复前所有 `plugins:` 能力通道按**调用方自报的 `pluginId` 入参**做能力判定，
 * 于是任何能触达 IPC 的代码都能冒充其他插件（删他人的库、以他人身份写文件/发请求）。
 * 本文件锁定「以发送方反查结果为准」这一语义。
 *
 * **P-1 不能替代本项**：插件与宿主同 realm，可直接访问 `window.electron.plugins.*`。
 * P-1 收窄入口，P-3 才是不信自报身份。
 *
 * ## 两类断言
 *
 * - **真行为断言**（用例 1–3）：`senderIdentity.ts` **零依赖**，直接 import 驱动真实函数。
 * - **源码守卫**（用例 4–5）：扫描本仓库所有 `plugins:` 注册，保证「首参是 pluginId 的通道」
 *   与白名单**双向一致** —— 防将来新增通道漏纳入（漏了 = 该通道身份校验静默失效）。
 *
 * ⚠️ 鉴别力验证（本文件必须能红）：
 *  ① `evaluatePluginIdentity` 改成恒 `allow` → 用例 2 变红；
 *  ② 从 `PLUGIN_IDENTITY_CHANNELS` 删掉 `plugins:sqlite:delete` → 用例 2、4 变红；
 *  ③ `registerPluginSender` 改成不写入 → 用例 1 变红。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const collectMainSources = (): Array<{ rel: string; source: string }> => {
  const results: Array<{ rel: string; source: string }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      if (!statSync(full).isFile()) continue;
      results.push({
        rel: path.relative(repoRoot, full).replace(/\\/g, '/'),
        source: readFileSync(full, 'utf8'),
      });
    }
  };
  walk(path.join(repoRoot, 'src', 'main'));
  return results;
};

/** 提取「首参形如 pluginId」的 plugins: 通道（含 `async (event, pluginId` 写法）。 */
const collectPluginIdFirstArgChannels = (): string[] => {
  const found: string[] = [];
  for (const { source } of collectMainSources()) {
    const re = /register(?:Handler|Listener)\(\s*'([^']+)'\s*,\s*([\s\S]{0,260}?)(?:=>|\{)/g;
    for (const m of source.matchAll(re)) {
      const channel = m[1];
      if (!channel.startsWith('plugins:')) continue;
      // `pluginId\b` 不会误匹配 `pluginIds`（\b 在 s 后不成立）—— 这正是我们要的：
      // `pluginIds: string[]` 是宿主批量上报，不是插件自证身份。
      if (/(?:_event|event)\s*,\s*pluginId\b/.test(m[2])) found.push(channel);
    }
  }
  return found;
};

// ── 真行为断言 ──────────────────────────────────────────────────────────

test('P-3：注册表按 webContentsId 反查插件身份，注销后失效', () => {
  resetPluginSenderRegistryForTest();

  assert.equal(resolvePluginIdByWebContentsId(1), null, '未登记时应返回 null（未知来源）');
  assert.equal(resolvePluginIdByWebContentsId(undefined), null, 'undefined 应返回 null');

  registerPluginSender(42, 'plugin.alpha');
  assert.equal(resolvePluginIdByWebContentsId(42), 'plugin.alpha');

  // 非法入参静默忽略（不抛错，也不产生错误映射）
  registerPluginSender(0, 'plugin.zero');
  registerPluginSender(-1, 'plugin.negative');
  registerPluginSender(43, '   ');
  assert.equal(resolvePluginIdByWebContentsId(0), null, '非正整数 id 不得登记');
  assert.equal(resolvePluginIdByWebContentsId(-1), null, '负数 id 不得登记');
  assert.equal(resolvePluginIdByWebContentsId(43), null, '空 pluginId 不得登记');

  unregisterPluginSender(42);
  assert.equal(resolvePluginIdByWebContentsId(42), null, '注销后必须失效');

  resetPluginSenderRegistryForTest();
});

test('P-3：evaluatePluginIdentity 的判定语义（五情形显式区分，唯一判定口径）', () => {
  // 1) 反查成功且一致 → 放行（正品插件的正常路径）
  assert.equal(evaluatePluginIdentity('plugin.a', 'plugin.a'), 'allow');

  // 2) 反查成功但不一致 → 拒绝（本项要拦的冒充行为）
  assert.equal(
    evaluatePluginIdentity('plugin.a', 'plugin.b'),
    'mismatch',
    '声明 B、实际来自 A 必须被拒 —— 这正是 M-1 要堵的冒充路径',
  );

  // 3) 未知来源（插件在主窗口内运行，无法反查）→ **放行**，但单独成一类，
  //    以便 guard 为它留下观测计数（规划 §7 要求「放行 + 打 warn 观测」）。
  assert.equal(
    evaluatePluginIdentity(null, 'plugin.a'),
    'unknown-sender',
    '未知来源必须与「一致放行」区分开，否则无法统计「有多少次没能反查」',
  );

  // 4) 仅「未提供 pluginId」（undefined）才不适用（如可选参数的 plugins:failure:clear）
  assert.equal(evaluatePluginIdentity('plugin.a', undefined), 'not-applicable');

  // 5) P1-2（v2.0.1）：声明了 pluginId 但不是合法字符串 → invalid，必须拒绝。
  //    旧实现把这一整类都判成 not-applicable 放行；下游 normalizePluginId 再用 String()
  //    把 ['plugin.victim'] 拼成 'plugin.victim'，插件窗口即可冒充任意插件。
  assert.equal(evaluatePluginIdentity('plugin.a', null), 'invalid');
  assert.equal(evaluatePluginIdentity('plugin.a', ''), 'invalid');
  assert.equal(evaluatePluginIdentity('plugin.a', '   '), 'invalid');
  assert.equal(evaluatePluginIdentity('plugin.a', 123), 'invalid');
  assert.equal(evaluatePluginIdentity('plugin.a', ['plugin.a']), 'invalid');
  assert.equal(evaluatePluginIdentity('plugin.a', ['plugin.', 'a']), 'invalid');
  assert.equal(evaluatePluginIdentity('plugin.a', { id: 'plugin.a' }), 'invalid');

  // 归一化为空的路径穿越/非法 ID 同样 invalid —— 即使发送方未知也不得放行
  assert.equal(evaluatePluginIdentity(null, '..'), 'invalid');
  assert.equal(evaluatePluginIdentity(null, '.'), 'invalid');
  assert.equal(evaluatePluginIdentity(null, 'a/b'), 'invalid');
  assert.equal(evaluatePluginIdentity('plugin.a', '..'), 'invalid');

  // 比较前双方做同一 normalizePluginId（与下游能力实现口径一致）
  assert.equal(evaluatePluginIdentity('plugin.a', ' plugin.a '), 'allow');
  assert.equal(evaluatePluginIdentity('plugin.a', 'plugin.a!'), 'allow');
});

test('P-3：createPluginSenderGuard 只对白名单通道生效，并回传拒绝原因', () => {
  resetPluginSenderRegistryForTest();
  registerPluginSender(7, 'plugin.owner');

  const mismatches: PluginIdentityMismatchInfo[] = [];
  const guard = createPluginSenderGuard({ onMismatch: (info) => mismatches.push(info) });

  // 非白名单通道：任何情况都放行（身份校验不适用于它）
  assert.deepEqual(
    guard({ channel: 'plugins:list', webContentsId: 7, args: ['plugin.other'] }),
    { ok: true },
    '非白名单通道不得被拦截',
  );
  assert.deepEqual(guard({ channel: 'storage:kv:get', webContentsId: 7, args: ['pinia:user'] }), {
    ok: true,
  });

  // 白名单通道 + 一致 → 放行
  assert.deepEqual(
    guard({ channel: 'plugins:sqlite:delete', webContentsId: 7, args: ['plugin.owner', 'db'] }),
    { ok: true },
  );

  // 白名单通道 + 不一致 → 拒绝，且必须回调（供审计日志）
  const denied = guard({
    channel: 'plugins:sqlite:delete',
    webContentsId: 7,
    args: ['plugin.victim', 'db'],
  });
  assert.equal(denied.ok, false, '冒充他人身份删库必须被拒');
  if (!denied.ok) assert.match(denied.error, /身份不匹配/);
  assert.equal(mismatches.length, 1, '拒绝时必须回调一次（否则没有审计痕迹）');
  assert.equal(mismatches[0].resolvedPluginId, 'plugin.owner');
  assert.equal(mismatches[0].claimedPluginId, 'plugin.victim');

  // 白名单通道 + 未知来源 → 放行，且**不得**产生审计噪声
  assert.deepEqual(
    guard({ channel: 'plugins:sqlite:delete', webContentsId: 999, args: ['plugin.anyone', 'db'] }),
    { ok: true },
    '未知来源放行（保守策略）',
  );
  assert.equal(mismatches.length, 1, '放行不得触发 mismatch 回调');

  resetPluginSenderRegistryForTest();
});

/**
 * P1-2（v2.0.1）回归：数组/对象/数字/null 等非字符串 claimed pluginId 以及 `..` 等
 * 归一化为空的声明必须被**拒绝**，不能再走旧实现的 `not-applicable` 放行。
 *
 * 复现（修复前直接加载真实模块）：
 *   registerPluginSender(7, 'plugin.attacker');
 *   guard({channel:'plugins:sqlite:delete', webContentsId:7, args:[['plugin.victim'],'main']})
 *     → { ok: true }   // 旧行为
 * 修复后 → { ok: false }，且不产生 unknown-sender 计数。
 */
test('P1-2：非字符串 / 非法 pluginId 必须被守卫拒绝（数组绕过回归）', () => {
  resetPluginSenderRegistryForTest();
  resetUnknownSenderCountersForTest();
  registerPluginSender(7, 'plugin.attacker');

  const invalidClaims: PluginIdentityInvalidClaimInfo[] = [];
  const mismatches: PluginIdentityMismatchInfo[] = [];
  const unknowns: PluginIdentityUnknownSenderInfo[] = [];
  const guard = createPluginSenderGuard({
    onInvalidClaim: (info) => invalidClaims.push(info),
    onMismatch: (info) => mismatches.push(info),
    onUnknownSender: (info) => unknowns.push(info),
  });

  const attackClaims: unknown[] = [
    ['plugin.victim'],
    ['plugin.', 'victim'],
    123,
    { toString: () => 'plugin.victim' },
    null,
    '',
    '   ',
    '..',
    '.',
    'plugin.victim/../../x',
  ];
  for (const claimed of attackClaims) {
    const result = guard({
      channel: 'plugins:sqlite:delete',
      webContentsId: 7,
      args: [claimed, 'main'],
    });
    assert.equal(
      result.ok,
      false,
      `非法 pluginId 声明必须被拒（${Array.isArray(claimed) ? 'array' : typeof claimed}）`,
    );
    if (!result.ok) assert.match(result.error, /插件身份非法/);
  }
  assert.equal(invalidClaims.length, attackClaims.length, '每次非法声明都应回调一次观测');
  assert.equal(invalidClaims[0].claimedType, 'array');
  assert.equal(mismatches.length, 0, '非法声明不是 mismatch，不得混入冒充统计');
  assert.equal(unknowns.length, 0, '非法声明不是 unknown-sender，不得放行或计入');
  assert.equal(getUnknownSenderTotal(), 0, '非法声明不得计入未知来源');

  // 未登记发送方（= 主窗口来源）同样不能借非字符串声明绕过：invalid 优先于 unknown-sender。
  const fromUnknown = guard({
    channel: 'plugins:data:set',
    webContentsId: 999,
    args: [['plugin.victim'], 'k', 1],
  });
  assert.equal(fromUnknown.ok, false, '未登记发送方 + 数组合法声明也必须拒绝');
  const traversalFromUnknown = guard({
    channel: 'plugins:sqlite:open',
    webContentsId: 999,
    args: ['..', { name: 'YanMusic' }],
  });
  assert.equal(traversalFromUnknown.ok, false, '未登记发送方 + ".." 也必须拒绝');

  resetPluginSenderRegistryForTest();
  resetUnknownSenderCountersForTest();
});

// ── 源码守卫：白名单与真实注册双向一致 ──────────────────────────────────

test('P-3：未知来源必须触发观测回调（规划 §7 要求「放行 + 打 warn 观测」）', () => {
  resetPluginSenderRegistryForTest();
  resetUnknownSenderCountersForTest();

  const unknowns: PluginIdentityUnknownSenderInfo[] = [];
  const mismatches: PluginIdentityMismatchInfo[] = [];
  const guard = createPluginSenderGuard({
    onUnknownSender: (info) => unknowns.push(info),
    onMismatch: (info) => mismatches.push(info),
  });

  // 未知来源（未登记该 webContents）+ 白名单通道 + 已声明 pluginId → 放行，但必须留痕
  assert.deepEqual(
    guard({ channel: 'plugins:data:set', webContentsId: 12345, args: ['plugin.x', 'k', 1] }),
    { ok: true },
    '未知来源按保守策略放行',
  );
  assert.equal(unknowns.length, 1, '未知来源必须触发一次观测回调（否则将来无从判断能否收紧）');
  assert.equal(unknowns[0].channel, 'plugins:data:set');
  assert.equal(unknowns[0].claimedPluginId, 'plugin.x');
  assert.equal(unknowns[0].occurrences, 1, '首次出现 occurrences 应为 1');
  assert.equal(mismatches.length, 0, '未知来源不是 mismatch，不得计入冒充');

  // 同一通道再次出现：仍在采样窗口内（首次之后要到第 200 次才再报），故计数增加但不再回调
  guard({ channel: 'plugins:data:set', webContentsId: 12345, args: ['plugin.x', 'k', 2] });
  assert.equal(unknowns.length, 1, '同一通道的第 2 次不应重复回调（采样避免刷爆日志）');

  // 非白名单通道不触发任何回调
  guard({ channel: 'storage:kv:get', webContentsId: 12345, args: ['pinia:user'] });
  assert.equal(unknowns.length, 1, '非白名单通道不得产生未知来源观测');

  resetPluginSenderRegistryForTest();
  resetUnknownSenderCountersForTest();
});

test('P-3：凡「首参是 pluginId」的 plugins: 通道都必须纳入身份校验白名单', () => {
  const actual = collectPluginIdFirstArgChannels();
  assert.ok(actual.length >= 40, `扫描到的通道过少（${actual.length}）—— 守卫可能失效`);

  const missing = actual.filter((channel) => !PLUGIN_IDENTITY_CHANNELS.has(channel));
  assert.deepEqual(
    missing,
    [],
    '以下通道的首参是 pluginId 却不在 PLUGIN_IDENTITY_CHANNELS 中 —— ' +
      '这些通道可被冒充调用，身份校验静默失效。请评估后加入白名单（或改写入参语义）',
  );
});

test('P-3：白名单不得含「首参不是 pluginId」的通道（防误拒正品插件）', () => {
  const actual = new Set(collectPluginIdFirstArgChannels());
  const redundant = [...PLUGIN_IDENTITY_CHANNELS].filter((channel) => !actual.has(channel));
  assert.deepEqual(
    redundant,
    [],
    '以下通道在白名单中，但其注册签名的首参并非 pluginId —— ' +
      '若其首参是别的字符串（如 key/sourceId），校验会拿它去比对 sender 归属，**可能误拒正品插件**。' +
      '请从白名单移除，或修正该通道的入参语义',
  );
});

test('P1-2：IPC 注册处必须安装守卫并接上非法声明审计出口（源码接线）', () => {
  const source = readFileSync(path.join(repoRoot, 'src/main/ipc/plugins.ts'), 'utf8');
  assert.match(
    source,
    /setIpcSenderGuard\(\s*createPluginSenderGuard\(\{/,
    '必须安装插件发送方身份守卫',
  );
  assert.match(
    source,
    /onInvalidClaim:\s*\(info\)\s*=>\s*\{[\s\S]{0,220}?log\.error\(/,
    '非法声明必须接审计日志出口（否则数组绕过尝试不可观测）',
  );
});
