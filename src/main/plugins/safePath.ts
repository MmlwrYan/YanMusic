import { isAbsolute, relative, resolve } from 'node:path';
import { getPluginIdValidationError } from './common.ts';

/**
 * P1-4（v2.0.1）：插件 ID 派生路径的**纯函数安全边界**。
 *
 * 抽成零 electron 依赖模块的原因同 `shared/pathBoundary.ts`：`pluginSqlite.ts` / `plugins.ts`
 * 在 `node --test` 进程里无法导入，而“由 pluginId 推导路径”这段逻辑必须能独立验证。
 *
 * 旧实现的问题：`join(userData, 'plugin-sqlite', pluginId)` 在 `pluginId = '..'` 时会折叠到
 * `userData`，随后 `isPathInsideRoot(userData, userData/YanMusic.sqlite)` 仍为 true —— 边界是
 * 用“由该 id 推导出的根”自证的，越界完全无法发现。因此这里不再只比较“是否在根内”，
 * 而是先严格校验 ID，再断言目标是**根目录的直接子目录**。
 */

/** `target` 是否落在 `parent` 目录之内（含 parent 自身，目录边界比较）。 */
export const isPathInsideDirectory = (parent: string, target: string): boolean => {
  const diff = relative(resolve(parent), resolve(target));
  return diff === '' || (!!diff && !diff.startsWith('..') && !isAbsolute(diff));
};

/**
 * `target` 是否为 `parent` 的**直接子目录**（恰好一层，且折叠 `..` 后仍成立）。
 *
 * - `parent` 自身、父目录、兄弟目录（含 `root-other` 这类前缀相似路径）→ false；
 * - `parent/a/b` 等更深层 → false；
 * - `parent/a/../b` 折叠后是 `parent/b` → true（由 `resolve` 归一化后判断）。
 */
export const isDirectChildDirectory = (parent: string, target: string): boolean => {
  const base = resolve(parent);
  const resolvedTarget = resolve(target);
  const diff = relative(base, resolvedTarget);
  if (!diff || diff === '.' || diff === '..' || isAbsolute(diff)) return false;
  if (diff.includes('/') || diff.includes('\\')) return false;
  return true;
};

/**
 * 解析 `<baseDir>/<pluginId>`，并断言：
 *   1. `pluginId` 通过严格校验（禁止 `.`、`..`、路径分隔符、NUL 等）；
 *   2. 结果恰为 `baseDir` 的直接子目录（不得折叠到 baseDir 或越出）。
 *
 * 任何一步失败都抛错（fail-closed），调用方不得吞掉后继续执行删除/打开操作。
 */
export const resolvePluginSubdirectory = (
  baseDir: string,
  pluginId: unknown,
  label = '插件 ID',
): string => {
  const idError = getPluginIdValidationError(pluginId, label);
  if (idError) throw new Error(idError);
  const base = resolve(baseDir);
  const target = resolve(base, pluginId as string);
  if (!isDirectChildDirectory(base, target)) {
    throw new Error(`${label} 对应的目录越出允许的根目录`);
  }
  return target;
};
