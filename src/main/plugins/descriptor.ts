import { app } from 'electron';
import { createHash } from 'crypto';
import { existsSync, readFileSync, statSync } from 'fs';
import { basename, extname, join } from 'path';
import { pathToFileURL } from 'url';
import { coerce as semverCoerce, satisfies as semverSatisfies, valid as semverValid } from 'semver';
import { replaceEchoMusicBranding } from '../../shared/plugin-branding';
import { findUnknownCapabilityKeys } from '../../shared/plugin-capabilities';
import {
  normalizePluginVersionRange,
  readPluginVersionRequirement,
  shouldEnforcePluginVersionRequirement,
} from '../../shared/plugin-compatibility';
import type {
  EchoPluginCompatibility,
  EchoPluginDescriptor,
  EchoPluginManifest,
  PluginWindowDescriptor,
  PluginWindowManifest,
} from '../../shared/plugins';
import {
  PLUGIN_IMAGE_EXTENSIONS,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_WINDOW_MAX_HEIGHT,
  PLUGIN_WINDOW_MAX_WIDTH,
  PLUGIN_WINDOW_MIN_HEIGHT,
  PLUGIN_WINDOW_MIN_WIDTH,
  clamp,
  getPluginIdValidationError,
  isValidPluginId,
  normalizePluginId,
} from './common';
import { resolvePluginFile } from './path';

const isRemoteImageSource = (source: string) =>
  /^https?:\/\//i.test(source) || /^data:image\//i.test(source);

export const isSupportedPluginImage = (source: string) =>
  isRemoteImageSource(source) || PLUGIN_IMAGE_EXTENSIONS.has(extname(source).toLowerCase());

export const appendUrlCacheKey = (source: string, cacheKey: string) => {
  const target = String(source || '').trim();
  const key = String(cacheKey || '').trim();
  if (!target || !key || /^data:image\//i.test(target)) return target;

  try {
    const url = new URL(target);
    url.searchParams.set('v', key);
    return url.toString();
  } catch {
    return target;
  }
};

export const getManifestIconSource = (manifest: EchoPluginManifest) => {
  const icon = manifest.icon;
  if (typeof icon === 'string' && isSupportedPluginImage(icon.trim())) return icon.trim();
  return '';
};

const normalizeWindowDimension = (value: unknown, fallback: number, min: number, max: number) => {
  const next = Math.round(Number(value));
  if (!Number.isFinite(next) || next <= 0) return fallback;
  return clamp(next, min, max);
};

const normalizePluginWindowDescriptors = (
  pluginId: string,
  directory: string,
  manifest: EchoPluginManifest,
): { windows: PluginWindowDescriptor[]; error: string } => {
  const rawWindows = manifest.contributes?.windows;
  if (!rawWindows) return { windows: [], error: '' };
  if (!Array.isArray(rawWindows)) return { windows: [], error: 'contributes.windows 必须是数组' };

  const windows: PluginWindowDescriptor[] = [];
  const seenWindowIds = new Set<string>();

  for (const rawWindow of rawWindows as PluginWindowManifest[]) {
    const windowId = normalizePluginId(rawWindow?.id);
    if (!windowId) return { windows, error: '插件窗口 id 不能为空' };
    if (seenWindowIds.has(windowId)) {
      return { windows, error: `插件窗口 id 重复: ${windowId}` };
    }
    seenWindowIds.add(windowId);

    const main = String(rawWindow?.main || '').trim();
    if (!main) return { windows, error: `插件窗口 ${windowId} 缺少 main 入口` };
    const mainFile = resolvePluginFile(directory, main);
    if (!mainFile) return { windows, error: `插件窗口 ${windowId} 入口路径非法` };

    const style = String(rawWindow?.style || '').trim();
    const styleFile = style ? resolvePluginFile(directory, style) : '';
    if (style && !styleFile) return { windows, error: `插件窗口 ${windowId} 样式路径非法` };

    const defaultWidth = normalizeWindowDimension(
      rawWindow.defaultWidth,
      420,
      PLUGIN_WINDOW_MIN_WIDTH,
      PLUGIN_WINDOW_MAX_WIDTH,
    );
    const defaultHeight = normalizeWindowDimension(
      rawWindow.defaultHeight,
      72,
      PLUGIN_WINDOW_MIN_HEIGHT,
      PLUGIN_WINDOW_MAX_HEIGHT,
    );
    const minWidth = normalizeWindowDimension(
      rawWindow.minWidth,
      Math.min(defaultWidth, PLUGIN_WINDOW_MIN_WIDTH),
      PLUGIN_WINDOW_MIN_WIDTH,
      PLUGIN_WINDOW_MAX_WIDTH,
    );
    const minHeight = normalizeWindowDimension(
      rawWindow.minHeight,
      Math.min(defaultHeight, PLUGIN_WINDOW_MIN_HEIGHT),
      PLUGIN_WINDOW_MIN_HEIGHT,
      PLUGIN_WINDOW_MAX_HEIGHT,
    );
    const maxWidth = normalizeWindowDimension(
      rawWindow.maxWidth,
      Math.max(defaultWidth, minWidth),
      minWidth,
      PLUGIN_WINDOW_MAX_WIDTH,
    );
    const maxHeight = normalizeWindowDimension(
      rawWindow.maxHeight,
      Math.max(defaultHeight, minHeight),
      minHeight,
      PLUGIN_WINDOW_MAX_HEIGHT,
    );

    windows.push({
      pluginId,
      id: windowId,
      type: 'floating',
      title: String(rawWindow.title || `${manifest.name || pluginId} - ${windowId}`),
      main,
      style,
      mainFile,
      styleFile,
      defaultWidth: clamp(defaultWidth, minWidth, maxWidth),
      defaultHeight: clamp(defaultHeight, minHeight, maxHeight),
      minWidth,
      minHeight,
      maxWidth,
      maxHeight,
      position: rawWindow.position === 'center' ? 'center' : 'top-center',
      transparent: rawWindow.transparent !== false,
      alwaysOnTop: rawWindow.alwaysOnTop !== false,
      skipTaskbar: rawWindow.skipTaskbar !== false,
      resizable: Boolean(rawWindow.resizable),
      movable: rawWindow.movable !== false,
      rememberBounds: rawWindow.rememberBounds !== false,
      allowOutsideWorkArea: Boolean(rawWindow.allowOutsideWorkArea),
      acceptFirstMouse: Boolean(rawWindow.acceptFirstMouse),
    });
  }

  return { windows, error: '' };
};

const createFallbackManifest = (manifestPath: string): EchoPluginManifest => ({
  id: basename(manifestPath),
  name: basename(manifestPath),
  version: '0.0.0',
});

export const readManifest = (
  manifestPath: string,
): { manifest: EchoPluginManifest; error: string } => {
  try {
    const raw = readFileSync(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    // manifest.json 解析成功但顶层不是对象（null / 数组 / 字符串）时，后续读 `manifest.id`
    // 会直接抛 TypeError，导致该目录在 listPlugins 里被整体跳过、界面完全看不到原因。
    // 这里统一降级为“读取失败”，走 invalid 描述符路径，给用户明确错误。
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        manifest: createFallbackManifest(manifestPath),
        error: 'manifest.json 顶层必须是对象',
      };
    }
    return { manifest: parsed as EchoPluginManifest, error: '' };
  } catch (error) {
    return {
      manifest: createFallbackManifest(manifestPath),
      error: error instanceof Error ? error.message : 'manifest 读取失败',
    };
  }
};

const getHostVersion = () =>
  semverValid(app.getVersion()) ?? semverCoerce(app.getVersion())?.version ?? '';

/**
 * 主程序版本要求的读取与判定规则见 `shared/plugin-compatibility`（纯函数，已有单测）。
 * 本文件只负责：取宿主版本 → 判断该要求是否参与比较 → 必要时交给 semver。
 */
const validateyanmusicVersionRequirement = (manifest: EchoPluginManifest) => {
  const requirement = readPluginVersionRequirement(manifest.requires);
  // 旧键（上游 EchoMusic 的 2.x 编号）不参与判定，格式怪异也不该拦人。
  if (!requirement || !shouldEnforcePluginVersionRequirement(requirement.source)) return '';

  const { error } = normalizePluginVersionRange(requirement.value);
  return error ? `requires.yanmusicVersion ${error}` : '';
};

const validateManifestCapabilities = (manifest: EchoPluginManifest) => {
  const capabilities = manifest.capabilities;
  if (capabilities === undefined) return '';
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    return 'manifest.capabilities 必须是对象';
  }
  if (capabilities.audioSource !== undefined && typeof capabilities.audioSource !== 'boolean') {
    return 'manifest.capabilities.audioSource 必须是布尔值';
  }
  if (capabilities.audioSpectrum !== undefined && typeof capabilities.audioSpectrum !== 'boolean') {
    return 'manifest.capabilities.audioSpectrum 必须是布尔值';
  }
  if (capabilities.kugouApi !== undefined && typeof capabilities.kugouApi !== 'boolean') {
    return 'manifest.capabilities.kugouApi 必须是布尔值';
  }
  if (
    capabilities.kugouVerification !== undefined &&
    typeof capabilities.kugouVerification !== 'boolean'
  ) {
    return 'manifest.capabilities.kugouVerification 必须是布尔值';
  }
  if (capabilities.localFiles !== undefined && typeof capabilities.localFiles !== 'boolean') {
    return 'manifest.capabilities.localFiles 必须是布尔值';
  }
  if (capabilities.lyricEffects !== undefined && typeof capabilities.lyricEffects !== 'boolean') {
    return 'manifest.capabilities.lyricEffects 必须是布尔值';
  }
  if (capabilities.lyrics !== undefined && typeof capabilities.lyrics !== 'boolean') {
    return 'manifest.capabilities.lyrics 必须是布尔值';
  }
  if (capabilities.process !== undefined && typeof capabilities.process !== 'boolean') {
    return 'manifest.capabilities.process 必须是布尔值';
  }
  if (capabilities.sqlite !== undefined && typeof capabilities.sqlite !== 'boolean') {
    return 'manifest.capabilities.sqlite 必须是布尔值';
  }
  if (
    capabilities.unrestrictedNetwork !== undefined &&
    typeof capabilities.unrestrictedNetwork !== 'boolean'
  ) {
    return 'manifest.capabilities.unrestrictedNetwork 必须是布尔值';
  }
  if (capabilities.webServer !== undefined && typeof capabilities.webServer !== 'boolean') {
    return 'manifest.capabilities.webServer 必须是布尔值';
  }
  return '';
};

export const getyanmusicCompatibility = (manifest: EchoPluginManifest): EchoPluginCompatibility => {
  const hostVersion = getHostVersion();
  const requirement = readPluginVersionRequirement(manifest.requires);

  if (!requirement) {
    return {
      compatible: true,
      currentyanmusicVersion: hostVersion,
      requiredyanmusicVersion: '',
      requiredEchoMusicVersion: '',
      message: '',
    };
  }

  const raw = String(requirement.value ?? '').trim();

  // 上游旧键只记录、不判定：它写的是 EchoMusic 的 2.x 编号，与本项目 1.x **不可比**，
  // 硬比会把所有继承自上游的插件判成「版本不兼容」——而该判定同时是安装与
  // 插件窗口打开的硬门禁，后果远大于一句提示。
  //
  // ⚠️ 原文只回填到 `requiredEchoMusicVersion`，**不得**回填 `requiredyanmusicVersion`：
  // 后者语义是「要求的本项目版本」，会被 UI 直接展示；把 2.x 编号塞进去，
  // 等于给 1.x 用户看一个永远不成立的版本要求。见 shared/plugins 的字段注释。
  if (!shouldEnforcePluginVersionRequirement(requirement.source)) {
    return {
      compatible: true,
      currentyanmusicVersion: hostVersion,
      requiredyanmusicVersion: '',
      requiredEchoMusicVersion: raw,
      message: '',
    };
  }

  const { range, error } = normalizePluginVersionRange(requirement.value);
  if (error || !range || !hostVersion) {
    return {
      compatible: false,
      currentyanmusicVersion: hostVersion,
      requiredyanmusicVersion: raw,
      requiredEchoMusicVersion: '',
      message: error ? `requires.yanmusicVersion ${error}` : '无法确认当前 YanMusic 版本',
    };
  }

  const compatible = semverSatisfies(hostVersion, range, { includePrerelease: true });
  return {
    compatible,
    currentyanmusicVersion: hostVersion,
    requiredyanmusicVersion: range,
    requiredEchoMusicVersion: '',
    message: compatible ? '' : `版本不兼容：需要 YanMusic 主程序 ${range}，当前版本 ${hostVersion}`,
  };
};

export const validateManifest = (manifest: EchoPluginManifest, manifestError: string) => {
  if (manifestError) return manifestError;
  // P1-4：manifest.id 是 SQLite 子目录名、卸载目录名与身份主体，必须严格校验。
  // 旧实现只检查 `normalizePluginId(manifest.id)` 非空，`..` / `.` 会被原样放行。
  const pluginIdError = getPluginIdValidationError(manifest.id, 'manifest.id');
  if (pluginIdError) return pluginIdError;
  if (!String(manifest.name ?? '').trim()) return 'manifest.name 不能为空';
  if (!String(manifest.version ?? '').trim()) return 'manifest.version 不能为空';
  const capabilitiesError = validateManifestCapabilities(manifest);
  if (capabilitiesError) return capabilitiesError;
  const versionRequirementError = validateyanmusicVersionRequirement(manifest);
  if (versionRequirementError) return versionRequirementError;
  return '';
};

/**
 * manifest.id 缺失/非法时，给描述符一个**安全**的兜底 id。
 *
 * 旧实现直接回退到 `directoryName`（`normalizePluginId(directoryName) || directoryName`）；
 * 当目录名是 `.` / `..` / 以点开头等旧式命名时，`id` 会再次变成可参与路径拼接的越界值。
 * 这里只接受严格合法的目录名；否则按目录名派生稳定的 `invalid-<hash>`（不含路径字符）。
 *
 * 兜底 id 仅用于展示/定位/卸载；该插件仍会被 `validateManifest` 标为 invalid，
 * 因此不能启用、不能打开 SQLite/Web 服务/进程等能力。
 */
const getFallbackPluginId = (directoryName: string) => {
  if (isValidPluginId(directoryName)) return normalizePluginId(directoryName);
  const digest = createHash('sha256').update(String(directoryName)).digest('hex').slice(0, 8);
  return `invalid-${digest}`;
};

export const toDescriptor = (
  directory: string,
  directoryName: string,
  enabledState: Record<string, boolean>,
): EchoPluginDescriptor => {
  const manifestPath = join(directory, PLUGIN_MANIFEST_FILE);
  const { manifest, error: manifestError } = readManifest(manifestPath);
  // P1-4：只有严格合法的 manifest.id 才能作为身份；非法值（`..`、`.`、路径分隔符…）
  // 绝不参与 SQLite 根目录、卸载目录名、KV 前缀等派生。
  // 注意：`manifestIdError` 由下方的 validateManifest 统一写入 error，插件仍标记 invalid。
  const manifestIdError = getPluginIdValidationError(manifest.id, 'manifest.id');
  const id =
    (manifestIdError ? '' : normalizePluginId(manifest.id)) || getFallbackPluginId(directoryName);
  const mainFile = resolvePluginFile(directory, manifest.main || 'index.js');
  const styleFile = manifest.style ? resolvePluginFile(directory, manifest.style) : '';
  const { windows, error: windowError } = normalizePluginWindowDescriptors(id, directory, manifest);
  const iconSource = getManifestIconSource(manifest);
  const iconFile =
    iconSource && !isRemoteImageSource(iconSource) ? resolvePluginFile(directory, iconSource) : '';
  const iconFileExists = Boolean(iconFile && existsSync(iconFile));
  const iconVersion = String(manifest.version || '0.0.0');
  const iconCacheKey = iconFileExists
    ? `${iconVersion}-${Math.round(statSync(iconFile).mtimeMs)}`
    : iconVersion;
  const validationError = validateManifest(manifest, manifestError);
  const compatibility = getyanmusicCompatibility(manifest);
  const mainError = !validationError && mainFile && !existsSync(mainFile) ? '插件入口不存在' : '';
  const styleError =
    !validationError && styleFile && !existsSync(styleFile) ? '插件样式文件不存在' : '';
  const missingMainWindow = windows.find((item) => !existsSync(item.mainFile));
  const missingStyleWindow = windows.find((item) => item.styleFile && !existsSync(item.styleFile));
  const invalidMainExtensionWindow = windows.find(
    (item) => !['.js', '.mjs'].includes(extname(item.mainFile).toLowerCase()),
  );
  const invalidStyleExtensionWindow = windows.find(
    (item) => item.styleFile && extname(item.styleFile).toLowerCase() !== '.css',
  );
  const missingWindowError =
    !validationError && !windowError
      ? (missingMainWindow && `插件窗口 ${missingMainWindow.id} 入口不存在`) ||
        (missingStyleWindow && `插件窗口 ${missingStyleWindow.id} 样式文件不存在`) ||
        ''
      : '';
  const windowExtensionError =
    !validationError && !windowError && !missingWindowError
      ? (invalidMainExtensionWindow &&
          `插件窗口 ${invalidMainExtensionWindow.id} 入口必须是 .js 或 .mjs`) ||
        (invalidStyleExtensionWindow &&
          `插件窗口 ${invalidStyleExtensionWindow.id} 样式必须是 .css`) ||
        ''
      : '';
  const error =
    validationError ||
    mainError ||
    styleError ||
    windowError ||
    missingWindowError ||
    windowExtensionError;
  const invalid = Boolean(error);

  // V4-19（v1.4.0）：未知 capability 键 —— **只告知，不阻断**。
  //
  // 之所以不做成 `error`：上游会持续新增能力字段，fail-closed 会让任何上游新字段都装不上
  //（与 v1.3.3 修掉的「13/13 全被拦」同类事故）。之所以不能静默：运行时实测
  // `water-lyrics` 的 `capabilities.lyricsPage` 在本项目 0 命中，装完启用即 TypeError，
  // 而界面只显示「出错」两个字。
  //
  // 判定逻辑在 shared/plugin-capabilities.ts（零依赖，可真行为单测）。
  // ⚠️ 这里**刻意不 import logger**：本模块 import 了 electron，而 logger ↔ storage 是
  // 已知的循环链（见 MEMORY.md「主进程禁止模块顶层跨模块调用」）。日志出口放在
  // `plugins.ts::listPlugins()` —— 那里本来就有 log，且是唯一会遍历全部插件的地方。
  const capabilityWarnings = findUnknownCapabilityKeys(manifest.capabilities);

  return {
    id,
    name: String(manifest.name || id),
    version: String(manifest.version || '0.0.0'),
    description: replaceEchoMusicBranding(manifest.description),
    author: replaceEchoMusicBranding(manifest.author),
    directoryName,
    directory,
    manifestPath,
    mainFile,
    styleFile,
    iconUrl: iconFileExists
      ? appendUrlCacheKey(pathToFileURL(iconFile).toString(), iconCacheKey)
      : isRemoteImageSource(iconSource)
        ? appendUrlCacheKey(iconSource, iconCacheKey)
        : '',
    windows,
    enabled: !invalid && compatibility.compatible && Boolean(enabledState[id]),
    invalid,
    error,
    compatibility,
    capabilityWarnings,
    manifest: {
      ...manifest,
      id,
      name: String(manifest.name || id),
      version: String(manifest.version || '0.0.0'),
      description: replaceEchoMusicBranding(manifest.description),
      author: replaceEchoMusicBranding(manifest.author),
    },
  };
};
