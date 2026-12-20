import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PLUGIN_ID_MAX_LENGTH,
  getPluginIdValidationError,
  isValidPluginId,
  normalizePluginId,
} from '../src/main/plugins/common.ts';
import {
  isDirectChildDirectory,
  isPathInsideDirectory,
  resolvePluginSubdirectory,
} from '../src/main/plugins/safePath.ts';

/**
 * P1-4（v2.0.1）：插件 ID 严格校验 + 路径穿越修复的回归测试。
 *
 * 背景（review/plugin-system.md P1-4）：
 * - 旧 `normalizePluginId` 只做字符过滤，保留 `.` / `..`；
 * - `validateManifest` 只检查归一化后非空 → `manifest.id = ".."` 可加载；
 * - `pluginSqlite.getPluginSqliteRoot = join(userData, 'plugin-sqlite', pluginId)` 在
 *   `pluginId='..'` 时折叠到 `userData`，随后 `isPathInsideRoot(userData, userData/YanMusic.sqlite)`
 *   仍为 true（自证边界）；
 * - `uninstall('..')` → `rmSync(userData, {recursive:true})`；`open('..', {name:'YanMusic'})`
 *   打开应用主库。
 *
 * 本文件区分两类断言：
 * - **真行为**：直接 import 零依赖的 `common.ts` / `safePath.ts` 驱动严格校验与安全路径解析；
 * - **源码接线**：`pluginSqlite.ts` / `plugins.ts` / `descriptor.ts` 依赖 electron，无法在
 *   node --test 直接加载，故断言其确实调用了上述安全 helper（防回退）。
 *
 * ⚠️ 鉴别力验证（本文件必须能红）：
 *  ① `normalizePluginId` 改回 `String(value ?? '')` 并放行 `..` → 行为用例变红；
 *  ② `resolvePluginSubdirectory` 去掉 ID 校验 → `..` 用例变红；
 *  ③ `uninstallPlugin` 去掉 `isDirectChildDirectory` 或 `getPluginIdValidationError` → 源码守卫变红。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), 'utf8');

const base = path.join(tmpdir(), 'yanmusic-plugin-id-security', 'plugin-sqlite');

test('P1-4：合法插件 ID 保持兼容（大小写、点、下划线、短横线、长度上限）', () => {
  const validIds = [
    'water-lyrics',
    'demo-plugin',
    'com.example.plugin',
    'Demo_Plugin-2',
    'a',
    'a'.repeat(PLUGIN_ID_MAX_LENGTH),
    'plugin.a.b',
  ];
  for (const id of validIds) {
    assert.equal(getPluginIdValidationError(id), '', `${id} 应判定为合法 ID`);
    assert.equal(isValidPluginId(id), true);
    assert.equal(normalizePluginId(id), id, `${id} 的宽松归一化应保持不变`);
  }
});

test('P1-4：`.` / `..` / 路径分隔符 / NUL / 首尾点 / 连续点 / 保留名 / 超长 一律拒绝', () => {
  const invalidIds: unknown[] = [
    '',
    '   ',
    '.',
    '..',
    '...',
    '.hidden',
    'trailing.',
    'a..b',
    'a/b',
    'a\\b',
    'a\0b',
    'a b',
    ' plugin.a',
    'plugin.a ',
    'CON',
    'con',
    'nul',
    'NUL.txt',
    'com1',
    'LPT9',
    'a'.repeat(PLUGIN_ID_MAX_LENGTH + 1),
    ['plugin.victim'],
    ['plugin.', 'victim'],
    123,
    {},
    null,
    undefined,
  ];
  for (const id of invalidIds) {
    assert.notEqual(
      getPluginIdValidationError(id),
      '',
      `${typeof id === 'string' ? JSON.stringify(id) : typeof id} 应被严格校验拒绝`,
    );
    assert.equal(isValidPluginId(id), false);
  }

  // 错误信息要可定位（UI / 日志能看出是哪条规则）
  assert.match(getPluginIdValidationError('..', 'manifest.id'), /manifest\.id/);
  assert.match(getPluginIdValidationError('..'), /不能是 "\." 或 "\.\."/);
  assert.match(getPluginIdValidationError('a/b'), /路径分隔符/);
  assert.match(getPluginIdValidationError('a\0b'), /空字符/);
  assert.match(getPluginIdValidationError('CON'), /保留设备名/);
  assert.match(getPluginIdValidationError(['plugin.victim']), /必须是字符串/);
});

test('P1-2 / P1-4：normalizePluginId 不再强转非字符串、不再保留或静默吞掉穿越段', () => {
  // 数组/对象/数字：旧实现 String(['plugin.victim']) → 'plugin.victim'
  assert.equal(normalizePluginId(['plugin.victim']), '');
  assert.equal(normalizePluginId(['plugin.', 'victim']), '');
  assert.equal(normalizePluginId({ id: 'plugin.victim' }), '');
  assert.equal(normalizePluginId(123), '');
  assert.equal(normalizePluginId(null), '');
  assert.equal(normalizePluginId(undefined), '');

  // 点段 / 路径分隔符 / NUL
  assert.equal(normalizePluginId('.'), '');
  assert.equal(normalizePluginId('..'), '');
  assert.equal(normalizePluginId('...'), '');
  assert.equal(normalizePluginId('a..b'), '');
  assert.equal(normalizePluginId('.hidden'), '');
  assert.equal(normalizePluginId('trailing.'), '');
  assert.equal(normalizePluginId('a/b'), '', '不得把 a/b 静默归一成 ab');
  assert.equal(normalizePluginId('a\\b'), '');
  assert.equal(normalizePluginId('a\0b'), '');

  // 宽松兼容仍在：合法 ID 裁剪首尾空白、过滤非法符号（但严格校验会拒绝这些原始值）
  assert.equal(normalizePluginId(' water-lyrics '), 'water-lyrics');
  assert.equal(normalizePluginId('plugin.a!'), 'plugin.a');
  assert.equal(normalizePluginId('a b'), 'ab');
});

test('P1-4：resolvePluginSubdirectory 拒绝一切穿越/非法 ID，合法 ID 得到直接子目录', () => {
  const badIds: unknown[] = [
    '..',
    '.',
    '...',
    'a..b',
    'a/b',
    'a\\b',
    'CON',
    '',
    ' plugin ',
    ['x'],
    42,
  ];
  for (const bad of badIds) {
    assert.throws(
      () => resolvePluginSubdirectory(base, bad, '插件 ID'),
      /插件 ID|越出/,
      `${typeof bad === 'string' ? JSON.stringify(bad) : typeof bad} 不得解析为插件子目录`,
    );
  }

  const root = resolvePluginSubdirectory(base, 'water-lyrics', '插件 ID');
  assert.equal(root, path.resolve(base, 'water-lyrics'));
  assert.equal(isDirectChildDirectory(base, root), true);
  assert.equal(isPathInsideDirectory(base, root), true);

  // SQLite 数据库文件（main.sqlite）是插件根的直接子文件 —— pluginSqlite 的断言依赖这一点
  assert.equal(isDirectChildDirectory(root, path.join(root, 'main.sqlite')), true);
});

test('P1-4：isDirectChildDirectory 只接受恰好一层子路径', () => {
  const root = path.resolve(base, 'plugin-a');
  assert.equal(isDirectChildDirectory(base, root), true);
  // 更深层、根自身、父目录、前缀相似兄弟目录、折叠后越界 → false
  assert.equal(isDirectChildDirectory(base, path.join(root, 'sub')), false);
  assert.equal(isDirectChildDirectory(base, base), false);
  assert.equal(isDirectChildDirectory(base, path.dirname(base)), false);
  assert.equal(isDirectChildDirectory(base, `${base}-other`), false);
  assert.equal(isDirectChildDirectory(base, path.join(base, 'sub', '..', '..', 'other')), false);
  // 先进入子目录再 `..` 折叠回 base 的直接子路径 → true（resolve 归一化后判断）
  assert.equal(isDirectChildDirectory(base, path.join(base, 'sub', '..', 'plugin-a')), true);
});

// ── 源码接线守卫（依赖 electron 的主进程模块无法直接 import） ─────────────────

test('P1-4：pluginSqlite 根目录解析与删除目标必须走严格校验（源码接线）', () => {
  const source = read('src/main/pluginSqlite.ts');

  assert.match(
    source,
    /const getPluginSqliteRoot = \(pluginId: string\) => \{[\s\S]*?resolvePluginSubdirectory\(base, pluginId/,
    'getPluginSqliteRoot 必须用 resolvePluginSubdirectory 做严格校验 + 直接子目录断言',
  );
  assert.match(
    source,
    /const getPluginSqliteRoot = \(pluginId: string\) => \{[\s\S]*?isDirectChildDirectory\(base, root\)/,
    'getPluginSqliteRoot 必须再断言一次直接子目录',
  );
  assert.match(
    source,
    /export const deletePluginSqliteDatabases = \(pluginId: string\) => \{[\s\S]*?getPluginSqliteRoot\(pluginId\)[\s\S]*?isDirectChildDirectory\(base, root\)[\s\S]*?rmSync\(root,/,
    'deletePluginSqliteDatabases 必须先校验直接子目录，再 rmSync 该子目录（不得删除 userData）',
  );
  assert.match(
    source,
    /const assertDatabasePathInsideRoot = \(pluginId: string, databasePath: string\) => \{[\s\S]*?isPathInsideRoot\(root, resolved\)[\s\S]*?isDirectChildDirectory\(root, resolved\)/,
    '数据库路径断言必须同时校验“根内”与“直接子文件”',
  );
});

test('P1-4：uninstall / install / findPlugin 必须校验 ID 与直接子目录（源码接线）', () => {
  const source = read('src/main/plugins.ts');

  assert.match(
    source,
    /const findPlugin = \(pluginId: unknown\) => \{[\s\S]*?typeof pluginId !== 'string'[\s\S]*?normalizePluginId\(pluginId\)[\s\S]*?find\(\(plugin\) => plugin\.id === normalizedPluginId\)/,
    'findPlugin 必须先拒绝非字符串，再按归一化 id 查找',
  );
  assert.match(
    source,
    /export const uninstallPlugin = async \(pluginId: string\): Promise<PluginUninstallResult> => \{[\s\S]*?getPluginIdValidationError\(pluginId, '插件 ID'\)[\s\S]*?getPluginIdValidationError\(plugin\.id, '插件 ID'\)[\s\S]*?isDirectChildDirectory\(root, directory\)/,
    'uninstallPlugin 必须先严格校验入参与描述符 id，并断言删除目标是插件根的直接子目录',
  );
  assert.match(
    source,
    /const installPluginDirectory = async[\s\S]*?getPluginIdValidationError\(manifestResult\.manifest\.id, 'manifest\.id'\)[\s\S]*?isDirectChildDirectory\(root, targetDirectory\)/,
    'installPluginDirectory 必须严格校验 manifest.id 并限制安装目标为直接子目录',
  );
  assert.match(
    source,
    /export const installPluginFromMarketplace = async[\s\S]*?getPluginIdValidationError\(pluginId, '插件 ID'\)/,
    'installPluginFromMarketplace 入口必须严格校验 pluginId',
  );
  assert.match(
    source,
    /const requireValidPluginId = \(pluginId: unknown, label = '插件 ID'\): string => \{[\s\S]*?getPluginIdValidationError\(pluginId, label\)/,
    'plugins:data 存储入口必须集中做严格 ID 校验',
  );
});

test('P1-4：manifest 校验与描述符兜底不得把非法 id 带入路径（源码接线）', () => {
  const source = read('src/main/plugins/descriptor.ts');

  assert.match(
    source,
    /export const validateManifest = \(manifest: EchoPluginManifest, manifestError: string\) => \{[\s\S]*?getPluginIdValidationError\(manifest\.id, 'manifest\.id'\)/,
    'validateManifest 必须严格校验 manifest.id（不能只判 normalize 非空）',
  );
  assert.ok(
    !/if \(!normalizePluginId\(manifest\.id\)\) return 'manifest\.id 不能为空'/.test(source),
    '旧的“只判归一化非空”校验不得回退',
  );
  assert.match(
    source,
    /const manifestIdError = getPluginIdValidationError\(manifest\.id, 'manifest\.id'\);[\s\S]*?getFallbackPluginId\(directoryName\)/,
    '非法 manifest.id 不得再参与描述符 id；必须回退到安全的目录名 / invalid-<hash>',
  );
  assert.match(
    source,
    /const getFallbackPluginId = \(directoryName: string\) => \{[\s\S]*?isValidPluginId\(directoryName\)[\s\S]*?invalid-/,
    '兜底 id 必须校验目录名；否则按目录名派生安全的 invalid-<hash>',
  );
});
