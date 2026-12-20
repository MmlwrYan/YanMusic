export const PLUGIN_STATE_KEY = 'plugins:enabled';
export const PLUGIN_SAFE_MODE_KEY = 'plugins:safe-mode';
export const PLUGIN_LAST_FAILURE_KEY = 'plugins:last-failure';
export const PLUGIN_STARTUP_SESSION_KEY = 'plugins:startup-session';
export const PLUGIN_ACTIVE_SESSION_KEY = 'plugins:active-session';
export const PLUGIN_INSTALL_TIMES_KEY = 'plugins:install-times';
export const PLUGIN_MARKETPLACE_SOURCES_KEY = 'plugins:marketplace:sources';
export const PLUGIN_MARKETPLACE_CACHE_KEY = 'plugins:marketplace:cache';
export const PLUGIN_PROCESS_CONSENTS_KEY = 'plugins:process-consents';
export const PLUGIN_MANIFEST_FILE = 'manifest.json';
/**
 * 在线插件源索引文件名。
 *
 * 该名称是**外部契约**：它由第三方插件源仓库（含上游官方源
 * `hoowhoami/EchoMusicPlugins`）在仓库根目录提供的文件名决定，客户端按此名拉取
 * `https://raw.githubusercontent.com/<repo>/HEAD/<该文件>`。改名会使所有既有插件源
 * 立刻无法浏览，属于破坏兼容的改动，因此**有意保留**上游名称不改。
 * 详见 `docs/agent/02-echo-cleanup.md` 的「有意保留项」。
 */
export const PLUGIN_MARKETPLACE_INDEX_FILE = 'echo-plugins.json';
export const PLUGIN_MARKETPLACE_CACHE_VERSION = 7;
/** 官方源在 Gitee 的地址（**v1.3.2 起为默认**）。 */
export const GITEE_PLUGIN_MARKETPLACE_MIRROR_URL = 'https://gitee.com/mmlwryan/yanmusicplugins';
/** 官方源在 GitHub 的地址（v1.3.2 起**降级为可选源**，不再是默认）。 */
export const GITHUB_PLUGIN_MARKETPLACE_MIRROR_URL = 'https://github.com/MmlwrYan/YanMusicPlugins';
/**
 * 内置官方插件源。
 *
 * - v1.3.1 起由上游 `hoowhoami/EchoMusicPlugins` 换到**自有仓库**（重建索引，
 *   使插件包由自己的仓库分发，不再依赖上游仓库的可用性与改名）。
 * - **v1.3.2 起默认改用 Gitee 镜像**：`gitee.com` 在国内可直连，而 `github.com`
 *   实测常不可达（2026-10-03：直连 reset/timeout、经代理 `502`）。两个地址内容一致，
 *   由同名索引指向同一批插件（镜像内容逐字节一致，见
 *   `docs/agent/v1.3.1/gitee-plugin-source-endpoints-2026-10-03.md`）。
 *
 * 上游仓库与 GitHub 形态的自有仓库仍可作为**普通可选源**手动添加 —— 只换默认值，不砍能力。
 */
export const DEFAULT_PLUGIN_MARKETPLACE_SOURCE_URL = GITEE_PLUGIN_MARKETPLACE_MIRROR_URL;
export const DEFAULT_PLUGIN_MARKETPLACE_SOURCE_ID = 'gitee:mmlwryan/yanmusicplugins';
/**
 * **历史版本的官方源 id**（每切换一次内置官方源就会新增一条）。
 *
 * 官方源的 `id` 由 URL 派生（`<provider>:<owner>/<repo>`），所以换源会让**旧源不再是「官方」**，
 * 但它落盘时带着 `official: true` —— 后果有两层：
 * 1. 界面上它仍被当成「官方源」而**不可删除**（`plugins.ts` 的删除守卫按 `official` 判定），
 *    用户被永久卡在一个自己不需要的源上；
 * 2. 它默认仍处于启用状态，会与新官方源**重复同步同一份索引**。
 *
 * 因此读取源列表时把符合「落盘 `official === true` + id 在此清单中」的条目剔除。
 * 只认「应用自己创建过」的（`official === true`）—— 手动添加同名 URL 的源 `official` 为 false，
 * 不会被误删。
 *
 * 注：`github:hoowhoami/echomusicplugins` 这条是 v1.3.1 换源时留下的，属于**当时就存在**的遗留。
 */
export const LEGACY_OFFICIAL_PLUGIN_MARKETPLACE_SOURCE_IDS: readonly string[] = [
  'github:hoowhoami/echomusicplugins',
  'github:mmlwryan/yanmusicplugins',
];

/** 该条目是否为「旧版本的官方源」（应被迁移剔除）。纯函数，便于直接单测。 */
export const isLegacyOfficialMarketplaceSourceEntry = (
  source: { official?: unknown; id?: unknown } | null | undefined,
): boolean => {
  if (!source || source.official !== true) return false;
  return LEGACY_OFFICIAL_PLUGIN_MARKETPLACE_SOURCE_IDS.includes(String(source.id ?? '').trim());
};
export const DEFAULT_PLUGIN_MARKETPLACE_STATS_API_URL =
  'https://echomusic-plugin-marketplace.hoowhoami.dpdns.org';
/**
 * 内置官方插件源在界面上的显示名。
 * 一律使用本地名称，不采用远端索引（echo-plugins.json 的 name 字段）返回的名称，
 * 避免远端数据把上游品牌文案带进应用界面。
 */
export const OFFICIAL_PLUGIN_MARKETPLACE_SOURCE_NAME = 'YanMusic 官方插件源';

export const PLUGIN_IMAGE_EXTENSIONS = new Set([
  '.apng',
  '.avif',
  '.gif',
  '.jpg',
  '.jpeg',
  '.png',
  '.svg',
  '.webp',
]);
// 该清单需与本地可播放格式（FFmpeg 解码/解复用白名单）保持一致，作为唯一事实源。
export const PLUGIN_AUDIO_EXTENSIONS = new Set([
  '.aac',
  '.aif',
  '.aiff',
  '.alac',
  '.ape',
  '.caf',
  '.dff',
  '.dsf',
  '.flac',
  '.m4a',
  '.mp3',
  '.oga',
  '.ogg',
  '.opus',
  '.wav',
  '.wave',
  '.webm',
  '.wma',
  '.wv',
]);
export const PLUGIN_LYRIC_EXTENSIONS = new Set(['.krc', '.lrc', '.qrc', '.srt', '.ttml', '.txt']);
export const PLUGIN_PLAYLIST_EXTENSIONS = new Set(['.m3u', '.m3u8', '.pls']);
export const PLUGIN_CUE_EXTENSIONS = new Set(['.cue']);

export const MAX_PLUGIN_IMAGE_SCAN_LIMIT = 1000;
export const DEFAULT_PLUGIN_FILE_SCAN_LIMIT = 2000;
export const MAX_PLUGIN_FILE_SCAN_LIMIT = 10000;
export const DEFAULT_PLUGIN_READ_BYTES = 1024 * 1024;
export const MAX_PLUGIN_READ_BYTES = 4 * 1024 * 1024;
export const MAX_PLUGIN_WRITE_BYTES = 8 * 1024 * 1024;
export const PLUGIN_WINDOW_MIN_WIDTH = 180;
export const PLUGIN_WINDOW_MIN_HEIGHT = 48;
export const PLUGIN_WINDOW_MAX_WIDTH = 1400;
export const PLUGIN_WINDOW_MAX_HEIGHT = 900;
export const PLUGIN_MARKETPLACE_FETCH_TIMEOUT_MS = 30_000;
export const PLUGIN_MARKETPLACE_DOWNLOAD_TIMEOUT_MS = 180_000;
export const PLUGIN_MARKETPLACE_EXTRACT_TIMEOUT_MS = 120_000;
export const MAX_PLUGIN_PROCESS_ARGS = 64;
export const MAX_PLUGIN_PROCESS_ARG_LENGTH = 8192;
export const MAX_PLUGIN_PROCESS_ENV_ENTRIES = 64;
export const MAX_PLUGIN_PROCESS_ENV_VALUE_LENGTH = 8192;
export const MAX_PLUGIN_PACKAGE_SIZE_BYTES = 80 * 1024 * 1024;
export const WINDOWS_EXECUTABLE_EXTENSIONS = new Set(['.exe', '.com']);
export const BLOCKED_PLUGIN_PROCESS_ENV_KEYS = new Set([
  'yanmusic_PLUGIN_DIR',
  'yanmusic_PLUGIN_ID',
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'DYLD_INSERT_LIBRARIES',
  'LD_PRELOAD',
]);

export const PLUGIN_ID_MAX_LENGTH = 64;
const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WINDOWS_RESERVED_PLUGIN_ID_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/**
 * 插件 ID 严格校验（P1-4，v2.0.1）。
 *
 * 插件 ID 同时是身份、SQLite 子目录名、卸载目标目录名与 KV 前缀。旧实现只做“删掉非法字符”
 * 的归一化（`normalizePluginId`），于是 `.` / `..` 被原样保留、`a/b` 被静默改成 `ab`：
 * `manifest.id = ".."` 时 `join(userData, 'plugin-sqlite', '..')` 会折叠到 `userData`，
 * 打开应用主库甚至 `rmSync(userData)` 都成为可能。
 *
 * 这里给出**用于身份/路径的严格口径**：非空、≤64、仅 `[A-Za-z0-9._-]`、以字母数字开头、
 * 禁止首尾点、连续点、路径分隔符、NUL 与 Windows 保留设备名。
 * 返回空串表示合法；否则返回可直接展示的中文错误信息。
 */
export const getPluginIdValidationError = (value: unknown, label = '插件 ID'): string => {
  if (typeof value !== 'string') return `${label} 必须是字符串`;
  if (value !== value.trim()) return `${label} 不能包含首尾空白`;
  if (!value) return `${label} 不能为空`;
  if (value.length > PLUGIN_ID_MAX_LENGTH) {
    return `${label} 不能超过 ${PLUGIN_ID_MAX_LENGTH} 个字符`;
  }
  if (value.includes('\0')) return `${label} 不能包含空字符`;
  if (value.includes('/') || value.includes('\\')) return `${label} 不能包含路径分隔符`;
  if (value === '.' || value === '..') return `${label} 不能是 "." 或 ".."`;
  if (value.startsWith('.') || value.endsWith('.')) return `${label} 不能以点开头或结尾`;
  if (value.includes('..')) return `${label} 不能包含连续的 ".."`;
  if (!PLUGIN_ID_PATTERN.test(value)) {
    return `${label} 只能包含字母、数字、点、下划线和短横线，且必须以字母或数字开头`;
  }
  if (WINDOWS_RESERVED_PLUGIN_ID_PATTERN.test(value)) {
    return `${label} 不能使用 Windows 保留设备名`;
  }
  return '';
};

/** 插件 ID 是否严格合法（用于身份/路径/安装/卸载等安全主体）。 */
export const isValidPluginId = (value: unknown): value is string =>
  getPluginIdValidationError(value) === '';

/**
 * 宽松归一化（兼容旧调用方：窗口 id、失败记录、历史 KV 键等）。
 *
 * 与严格校验的区别：仍会删掉 `[A-Za-z0-9._-]` 之外的字符（如空格），因此**不能**拿它做
 * 安全校验；安全主体请用 `getPluginIdValidationError` / `isValidPluginId`。
 *
 * 但即使宽松路径也不再接受以下输入（否则会重新打开 P1-2 / P1-4 的绕过面）：
 * - 非字符串（旧实现 `String(value ?? '')` 会把 `['plugin.victim']` 拼成 `plugin.victim`）；
 * - 空串、`.`、`..`、首尾点、连续点；
 * - 路径分隔符 / NUL（旧实现会静默删掉字符，`a/b` 变成 `ab`，归一化造成身份碰撞）。
 */
export const normalizePluginId = (value: unknown): string => {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/[\\/\0]/.test(trimmed)) return '';
  const filtered = trimmed.replace(/[^a-zA-Z0-9._-]/g, '');
  if (!filtered || filtered.startsWith('.') || filtered.endsWith('.') || filtered.includes('..')) {
    return '';
  }
  return filtered;
};

export const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

export const comparePluginText = (left: string, right: string) =>
  left.localeCompare(right, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
