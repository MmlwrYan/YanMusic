import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * IMP-01 观测：IPC 通道「白名单」。
 *
 * ## 历史：为什么曾经只观测不强制
 *
 * 上一轮审计已确认两个结构性障碍，直接上白名单会误伤现有调用：
 *   1. 4 类窗口共用**同一个 preload**（`window.ts:360`、`desktopLyric/window.ts:142`、
 *      `pluginWindows.ts:230`、`miniPlayer.ts:473`），typed helper 面对所有窗口完全相同；
 *   2. **mini 播放器加载的就是 `dist/index.html`**（`miniPlayer.ts:231`），与主窗口
 *      （`window.ts:362`）是同一份 bundle —— 仅凭 URL 无法区分二者。
 * 因此 v1.3.0 只把「谁在调用什么」记下来，为后续强制白名单提供真实分布。
 *
 * ## 2.0.1（D/E，PS-P1-5 / MC-P1-4/P1-5）：已登记 plugin-window 强制
 *
 * 2.0.1 起，**经 `registerWindowKind` 登记为 `plugin-window` 的发送方**按 `SCOPE_RULES`
 * 强制拒绝不在允许列表里的通道（handler 抛错、listener 记录并丢弃）。
 * 其它窗口（main / mini-player / desktop-lyric）仍**只观测不拒绝**，留待 2.5/3.0 拆分
 * preload 后统一收口 —— 插件可在主窗口内与宿主同 realm 运行（sender 即主窗口），
 * 对主窗口贸然强制会误伤正品插件。
 *
 * ⚠️ 强制范围只信 `windowKinds` 登记表、**不做 URL 推断**：未登记的 `plugin-window.html`
 * 发送方仍按「不确定 → 放行」处理（例如插件窗口 `window.open('about:blank')` 产生的
 * 未登记子窗；该窗口的收口另见 `setWindowOpenHandler` 修复）。
 *
 * ## 确定性原则（宁可漏标，不可误标）
 *
 * - 无法判定的调用方（例如 index.html 同时可能是主窗口或 mini 播放器）→ 一律视为**允许**，
 *   只把 `ambiguous: true` 记进日志，供设计时量化「有多少调用无法区分」。
 * - 不确定的通道 → 作用域填 `all`。映射表里 `all` 的比例本身就是观测结论。
 *
 * ## 严格模式（默认关闭，为 v1.3.0 预留）
 *
 * 环境变量 `IPC_PERMISSION_STRICT=1|true|yes` 时，**所有窗口**判定为不允许的调用都会
 * 被拒绝。**默认关闭**；2.0.1 的 plugin-window 强制开关**不是**它，也不依赖它。
 */

export type WindowKind = 'main' | 'desktop-lyric' | 'mini-player' | 'plugin-window';

/**
 * M-1 修复（v1.2.4）：用 `webContents.id` 作为窗口身份的**权威来源**。
 *
 * 修复前的两个结构性障碍（见文件头）都源于「只靠 URL 猜窗口类型」：
 *   1. 4 类窗口共用同一份 preload；
 *   2. mini 播放器加载的就是 `dist/index.html`，与主窗口同 bundle。
 * 因此 `index.html` 一律被判为 `ambiguous: true` → 永远放行，白名单对这个维度失效。
 *
 * 但窗口是**主进程自己创建的**，创建时就确切知道它属于哪一类。把这个事实登记下来，
 * 判定时优先查表，就能在不拆 bundle、不拆 preload 的前提下得到确定结论 ——
 * 两个「结构性障碍」随即消失。
 *
 * 登记时机：各窗口在 `new BrowserWindow(...)` 之后立即调用 `registerWindowKind`。
 * 注销时机：`webContents` 的 `destroyed` 事件（在 registerWindowKind 内自动挂载）。
 */
const windowKinds = new Map<number, WindowKind>();

/**
 * 登记某个 webContents 的窗口类型（主进程创建窗口后调用）。
 * 返回一个注销函数；同时自动挂到 `destroyed` 上，避免 id 复用造成误判。
 *
 * `once` 只用于挂 `destroyed`；测试传入的是最小 stub，故为可选。
 * 这里刻意放宽到 `any[]`，因为 Electron 对 `once` 做了大量事件重载，
 * 用具体签名（如 `(event: string, listener: () => void)`）无法被真实
 * `WebContents` 赋值（TS2345）。本类型只描述「有 id、可能能挂 destroyed」。
 */
type MinimalWebContents = {
  id: number;
  // 见上：必须放宽以兼容 Electron 重载过的 once
  once?: (...args: any[]) => any;
};

export const registerWindowKind = (webContents: MinimalWebContents, kind: WindowKind): void => {
  windowKinds.set(webContents.id, kind);
  const dispose = () => windowKinds.delete(webContents.id);
  // 仅在有 once 的完整 Electron webContents 上挂事件（测试里传入的是最小 stub）
  if (typeof webContents.once === 'function') {
    webContents.once('destroyed', dispose);
  }
};

/** 注销（`destroyed` 之外也可手动调用） */
export const unregisterWindowKind = (webContentsId: number): void => {
  windowKinds.delete(webContentsId);
};

/** 查询已登记的窗口类型；未登记返回 null（回退到 URL 判定） */
export const windowKindOf = (webContentsId: unknown): WindowKind | null =>
  typeof webContentsId === 'number' ? (windowKinds.get(webContentsId) ?? null) : null;

/** 供测试用：清空登记表 */
export const resetWindowKinds = (): void => {
  windowKinds.clear();
};

/** `all` = 不作限制（默认，用于「不确定」的通道） */
export type ChannelScope = 'all' | readonly WindowKind[];

interface ScopeRule {
  /** 以 `:` 结尾按前缀匹配（`plugins:` 等），否则精确匹配（`get-all-fonts` 等） */
  readonly prefix: string;
  readonly scope: ChannelScope;
  /** 判定依据（写清楚，便于后续收紧时复核） */
  readonly basis: string;
}

/**
 * 四类窗口都允许的作用域（显式列出，便于审计「哪些通道对插件窗口放行」）。
 * 仅用于只读/播放状态类通道；管理类与特权通道仍严格限定 `['main']`。
 */
const ALL_WINDOW_KINDS: readonly WindowKind[] = [
  'main',
  'mini-player',
  'desktop-lyric',
  'plugin-window',
];

/**
 * 2.0.1：`appControl` 暴露的宿主设置同步通道（preload/index.ts:299-319）。
 * 此前全部走 `DEFAULT_SCOPE='all'`，已登记插件窗口可借此改写关闭行为/主题/自动启动/
 * DevTools/任务栏等宿主设置，故统一收窄到主窗口（`check-for-updates` 另行单列）。
 */
const APP_CONTROL_SETTING_CHANNELS: readonly string[] = [
  'update-close-behavior',
  'update-theme',
  'update-remember-window-size',
  'update-power-save-blocker',
  'update-high-dpi-settings',
  'update-auto-launch',
  'update-start-minimized',
  'update-devtools-enabled',
  'update-taskbar-cover-preview',
  'update-taskbar-progress',
];

/**
 * 通道 → 允许窗口 的规则表。
 *
 * 填写原则：**先按「最宽松合理」填**。只有能从代码/界面职责明确推断时才收窄，
 * 其余一律 `all`。`all` 的条目数量本身就是「白名单设计尚未成熟」的度量。
 *
 * 2.0.1（D/E）收紧口径：
 *  - 规则表同时是「已登记 plugin-window 发送方」的强制白名单（见 `observeIpcCall`）；
 *    其它窗口仍只观测，因此 `all` 条目对它们不产生行为变化。
 *  - 新增条目先回答：**plugin-window 是否真的需要它**？不需要 → 收窄到 `['main']`
 *    （或明确不含 plugin-window 的窗口集合）。
 *  - `scopeForChannel` 是「首条命中」：`plugins:` 的能力前缀必须排在其管理类兜底之前。
 */
const SCOPE_RULES: readonly ScopeRule[] = [
  // ── 明确属于主窗口的设置 / 管理界面 ──
  { prefix: 'app:', scope: ['main'], basis: '版本与更新信息面板在主窗口设置页' },
  { prefix: 'api-server:', scope: ['main'], basis: '内置 API 服务开关在主窗口设置页' },
  { prefix: 'logging:', scope: ['main'], basis: '日志设置在主窗口设置页' },
  { prefix: 'network:', scope: ['main'], basis: '网络/代理设置在主窗口设置页' },
  { prefix: 'settings-backup:', scope: ['main'], basis: '设置备份在主窗口设置页' },
  { prefix: 'update:', scope: ['main'], basis: '更新检查/下载 UI 在主窗口' },
  {
    prefix: 'check-for-updates',
    scope: ['main'],
    basis: '2.0.1：更新检查是独立通道名（不带 update: 前缀），只允许主窗口触发（MC-P0-1 / P1-5）',
  },
  { prefix: 'update-disable-gpu-acceleration', scope: ['main'], basis: 'GPU 设置开关在主窗口' },
  // 2.0.1：appControl 的 update-* 设置同步通道（此前走 DEFAULT_SCOPE='all'）。
  ...APP_CONTROL_SETTING_CHANNELS.map((prefix) => ({
    prefix,
    scope: ['main'] as readonly WindowKind[],
    basis: 'appControl 宿主设置同步通道（preload/index.ts appControl.sync*）；设置 UI 只在主窗口',
  })),
  { prefix: 'diagnostics:', scope: ['main'], basis: '内存诊断面板在主窗口设置页' },
  { prefix: 'clear-app-data', scope: ['main'], basis: '清除数据在主窗口设置页' },
  { prefix: 'open-log-directory', scope: ['main'], basis: '打开日志目录按钮在主窗口设置页' },
  { prefix: 'open-disclaimer', scope: ['main'], basis: '免责声明入口在主窗口' },
  {
    prefix: 'open-external',
    scope: ['main'],
    basis: '2.0.1：外部链接仅由主窗口 UI 打开；插件窗口不得驱动 shell.openExternal（P1-5）',
  },
  { prefix: 'quit-app', scope: ['main'], basis: '退出入口在主窗口' },
  { prefix: 'window-toggle', scope: ['main'], basis: '主窗口最小化/最大化控制' },
  {
    prefix: 'window-control',
    scope: ['main'],
    basis:
      '主窗口标题栏的最小化/最大化/关闭/全屏（TitleBar/OverlayHeader）；mini 与歌词窗不走该通道',
  },
  {
    prefix: 'shortcuts:',
    scope: ['main'],
    basis:
      '全局快捷键注册/刷新在主窗口设置页（原仅收窄 shortcuts:refresh，现覆盖 shortcuts:register）',
  },
  {
    prefix: 'get-all-fonts',
    scope: ALL_WINDOW_KINDS,
    basis:
      '字体列表由主窗口外观设置与四类窗口的插件 runtime/插件浮窗 ctx.fonts 共同读取（只读枚举）',
  },
  {
    prefix: 'audio:',
    scope: ['main'],
    basis: '音效导入/删除/下载社区音效/对账全在主窗口设置页；plugin-window 不应改音频资源',
  },
  {
    prefix: 'tray:',
    scope: ['main'],
    basis:
      '托盘播放态同步来自主窗口 player store（App.vue syncTrayPlayback）；plugin-window 不应改托盘状态',
  },

  // ── 2.0.1：第三方包直接注册、尚未接入 ipcRegistry 的通道 ──
  // `enable-loopback-audio` / `disable-loopback-audio` 由 electron-audio-loopback 直接
  // `ipcMain.handle` 注册（index.ts 调 initAudioLoopback），既不经过 registry 也不经过
  // observeIpcCall。此处仅登记「仅主窗口」的目标策略；本轮无法实际强制（见报告残余风险）。
  {
    prefix: 'enable-loopback-audio',
    scope: ['main'],
    basis: '录音识别回环采集仅主窗口 Recognize 页使用；第三方包直连注册，2.0.1 仅登记目标策略',
  },
  {
    prefix: 'disable-loopback-audio',
    scope: ['main'],
    basis: '同上：仅主窗口 Recognize 页使用；第三方包直连注册，当前不经过 registry',
  },

  // ── 播放引擎控制：主窗口 / mini 播放器 / 桌面歌词都有播放控制 UI ──
  {
    prefix: 'mpv:',
    scope: ['main', 'mini-player', 'desktop-lyric'],
    basis: '三处都有播放控制；plugin-window 无播放控制 UI',
  },

  // ── 播放状态 / 窗口状态同步：生产者只应是主窗口，其余窗口只消费或发命令 ──
  {
    prefix: 'now-playing:sync-snapshot',
    scope: ['main'],
    basis:
      '主窗口是播放态快照唯一生产者（App.vue initNowPlayingSync）；nowPlaying.ts:249 亦按 sender 校验主窗口',
  },
  {
    prefix: 'now-playing:',
    scope: ALL_WINDOW_KINDS,
    basis:
      '只读快照与播放控制命令（get-snapshot/command）由插件 runtime 与插件浮窗使用；sync-snapshot 已在前收窄',
  },
  {
    prefix: 'mini-player:sync-snapshot',
    scope: ['main'],
    basis:
      '主窗口是 mini 快照唯一生产者（App.vue initMiniPlayerSync）；miniPlayer.ts:681-685 也拒绝 mini 自身覆盖',
  },
  {
    prefix: 'mini-player:',
    scope: ['main', 'mini-player'],
    basis:
      'mini 窗口 UI（get-snapshot/get-bounds/move/set-expanded 等）与主窗口入口（show/hide/toggle）；plugin-window 不应控制 mini 播放器',
  },
  {
    prefix: 'desktop-lyric:sync-snapshot',
    scope: ['main'],
    basis:
      '主窗口是歌词快照唯一生产者（renderer/desktopLyric/sync.ts）；plugin-window 不应伪造歌词状态',
  },
  {
    prefix: 'desktop-lyric:',
    scope: ['main', 'desktop-lyric'],
    basis:
      '主窗口控制/同步 + 桌面歌词窗口自身 UI（移动/缩放/锁定/命令）；plugin-window 不应控制宿主歌词窗',
  },

  // ── 窗口拖拽：无边框窗口（主窗口 / 桌面歌词 / mini）都会用 ──
  {
    prefix: 'window-drag:',
    scope: ['main', 'mini-player', 'desktop-lyric'],
    basis: '三者都是自绘标题栏的无边框窗口；插件浮窗走 plugins:window:*',
  },

  // ── 分享：剪贴板读取/截图只允许主窗口；纯文本复制保留给插件窗口 ──
  {
    prefix: 'share:read-clipboard',
    scope: ['main'],
    basis: '剪贴板读取仅主窗口分享识别使用（App.vue:138）；插件窗口不得读剪贴板（MC-P1-5）',
  },
  {
    prefix: 'share:capture-rect-to-clipboard',
    scope: ['main'],
    basis: '截图到剪贴板由主窗口历史/乐记页面发起；插件窗口不得截屏',
  },
  {
    prefix: 'share:',
    scope: ['main', 'plugin-window'],
    basis: 'share:copy 由主窗口分享与插件调用；插件窗口仅保留纯文本复制能力',
  },

  // ── 存储：主窗口与 mini/歌词窗口共用 Pinia 持久化；2.0.1 起 plugin-window 拒绝 ──
  {
    prefix: 'storage:',
    scope: ['main', 'mini-player', 'desktop-lyric'],
    basis:
      '主窗口与 mini/歌词窗口通过 sqlitePersist/Pinia 读写同一份存储；2.0.1 起 plugin-window 拒绝（MC-P1-4 的插件窗口向量；键级 ACL 另行跟进）',
  },

  // ── 网络请求：插件窗口不得绕过插件能力门禁直接触达音源路由 ──
  {
    prefix: 'api:request',
    scope: ['main', 'mini-player', 'desktop-lyric'],
    basis:
      '2.0.1：插件窗口排除（MS-P1-5）。主窗口音源请求必需；mini/歌词窗口的插件 runtime 仍可能经 kugouVerification 等触发 utils/request，故保留',
  },
  {
    prefix: 'external:',
    scope: ['main'],
    basis:
      '2.0.1：外部歌单导入入口只在主窗口 ImportPlaylistDialog（MS-P1-5）；插件窗口不得触发抓取',
  },

  // ── 插件能力通道：plugin-window 仍需要它们（P-3 身份绑定负责「只能操作自己的资源」） ──
  // 必须排在下方 `plugins:` 管理类兜底之前（首条命中）。
  // 说明：mini/桌面歌词窗口同样会运行插件 runtime 并调用部分能力通道；本轮仅强制
  // 已登记 plugin-window，其它窗口即使 scope 未包含也只记录不拒绝（与 plugins:data: 同口径）。
  {
    prefix: 'plugins:data:',
    scope: ['main', 'plugin-window'],
    basis:
      "插件 SDK ctx.storage 经插件窗口调用；主窗口插件页也可读（2.0.1 约定保持 ['main','plugin-window']；mini/歌词窗口的插件 runtime 也会调用，本轮只观测）",
  },
  {
    prefix: 'plugins:window:',
    scope: ['main', 'plugin-window'],
    basis: '插件浮窗拖拽/缩放/显隐/素材与上下文读取（pluginWindows.ts）；插件窗口自身必须可用',
  },
  {
    prefix: 'plugins:fs:',
    scope: ['main', 'plugin-window'],
    basis: '插件文件能力（P-3 身份绑定）；插件窗口 ctx.fs 与主窗口插件 runtime 使用',
  },
  {
    prefix: 'plugins:process:',
    scope: ['main', 'plugin-window'],
    basis: '插件进程能力（P-3 身份绑定）；插件窗口 ctx.process 与主窗口插件 runtime 使用',
  },
  {
    prefix: 'plugins:net:',
    scope: ['main', 'plugin-window'],
    basis: '插件原生网络（P-3 身份绑定）；插件窗口 ctx.net 与主窗口插件 runtime 使用',
  },
  {
    prefix: 'plugins:web-server:',
    scope: ['main', 'plugin-window'],
    basis: '插件本地 Web 服务（P-3 身份绑定）；插件窗口 ctx.webServer 使用',
  },
  {
    prefix: 'plugins:sqlite:',
    scope: ['main', 'plugin-window'],
    basis: '插件 SQLite 能力（P-3 身份绑定）；插件窗口 ctx.sqlite 使用',
  },
  {
    prefix: 'plugins:host:',
    scope: ['main', 'plugin-window'],
    basis: '插件浮窗向宿主窗口置顶（show-on-top）；插件窗口 ctx.host 使用',
  },
  {
    prefix: 'plugins:read-asset',
    scope: ['main', 'plugin-window'],
    basis: '只读插件入口/样式素材（P-3 身份绑定）；插件 runtime 与插件窗口均可读取自身素材',
  },
  {
    prefix: 'plugins:failure:report',
    scope: ALL_WINDOW_KINDS,
    basis:
      '插件运行失败上报：插件窗口启动失败（plugin-window/main.ts:188）与各窗口插件 runtime 都会调用；不是管理动作',
  },
  // 兜底：其余 plugins:* 全是宿主管理/安装/生命周期动作（list、marketplace:*、install-local、
  // set-enabled、set-safe-mode、uninstall、runtime-reload、icons:*、dialog:*、startup:*、
  // active-session:set、failure:clear、get-directory/open-directory 等）。
  // 只允许主窗口；已登记 plugin-window 的调用会被强制拒绝（PS-P1-3 / P1-5）。
  {
    prefix: 'plugins:',
    scope: ['main'],
    basis:
      '插件管理/安装/市场/启停/安全模式/卸载/运行时重载/图标/对话框/列表/启动会话/失败清除等宿主管理动作仅主窗口；插件窗口能力前缀已在上方逐一放行',
  },

  // ── P-4a（v1.3.0）：原「在 ipcRegistry 之外直连注册」的 9 条，现已并入规则表 ──
  //
  // 这 9 条此前**既不在规则表内**（走 DEFAULT_SCOPE，等于无显式判定依据），
  // 也**绕开观测**（直连 ipcMain.handle/on，不经 ipcRegistry 的 observeIpcCall）。
  // v1.3.0 把两者都补上：显式条目 + 显式观测调用（见 audioSpectrum.ts / mediaControls.ts
  // 的 handleObserved 包装，以及 thumbar.ts 已改为 ipcRegistry.registerListener）。
  //
  // 2.0.1 复核：
  // - `audio-spectrum:` 保持 `all`：插件浮窗与四类窗口的插件 runtime 都在用（ctx.audio.spectrum），
  //   且 audioSpectrum.ts 的直连 handleObserved **不消费** observeIpcCall 的 rejected；
  // - `media-control:` 保持 `all`：mediaControls.ts 同样直连且不消费 rejected，scope 收窄
  //   在本轮无法真正拦截（残余风险见报告）；收窄留待该模块改用 ipcRegistry 后；
  // - `thumbar:` 收窄为 `['main']`：只由主窗口 player store 上报（stores/player.ts:90），
  //   且已走 ipcRegistry.registerListener，plugin-window 强制可生效。
  {
    prefix: 'audio-spectrum:',
    scope: 'all',
    basis:
      '频谱订阅/快照：插件浮窗与四类窗口的插件 runtime 都可能调用（ctx.audio.spectrum）；直连 handleObserved 不消费拒绝结果，保持 all',
  },
  {
    prefix: 'media-control:',
    scope: 'all',
    basis:
      '播放状态/元数据上报来自主窗口 player store；mediaControls.ts 直连 handleObserved 且不消费 rejected，本轮无法通过 scope 拦截（残余风险），保持 all',
  },
  {
    prefix: 'thumbar:',
    scope: ['main'],
    basis:
      '任务栏缩略图播放态上报来自主窗口 player store（stores/player.ts:90）；经 ipcRegistry 注册，2.0.1 起 plugin-window 被拒绝',
  },
];

const DEFAULT_SCOPE: ChannelScope = 'all';

/** 查一个通道的作用域（未命中规则 → `all`，即不限制）。 */
export const scopeForChannel = (channel: string): ChannelScope => {
  for (const rule of SCOPE_RULES) {
    if (rule.prefix.endsWith(':') ? channel.startsWith(rule.prefix) : channel === rule.prefix) {
      return rule.scope;
    }
  }
  return DEFAULT_SCOPE;
};

/** 供测试与文档使用：哪些通道被收窄、哪些是 `all`。 */
export const describeScopeTable = () =>
  SCOPE_RULES.map((rule) => ({ prefix: rule.prefix, scope: rule.scope, basis: rule.basis }));

export interface SenderClassification {
  /** 该 URL 可能属于哪些窗口（index.html 会同时命中 main 与 mini-player） */
  readonly kinds: readonly WindowKind[];
  /** true = 仅凭 URL 无法唯一确定窗口类型（IMP-01 的结构性障碍） */
  readonly ambiguous: boolean;
  /** 归一化后的页面名，写进日志便于分析 */
  readonly page: string;
  /** M-1：判定依据 —— 登记表命中（authoritative）还是 URL 推断（heuristic） */
  readonly via: 'registry' | 'url';
}

const pageNameOf = (url: string): string => {
  const clean = url.split('#')[0].split('?')[0];
  const match = /\/([^/]+\.html)$/.exec(clean);
  return match ? match[1] : clean ? '(非页面)' : '(空)';
};

/** 四个窗口页面的文件名 → 窗口类型（`index.html` 单独处理，因为它对应两类窗口） */
const PAGE_KIND: Readonly<Record<string, WindowKind>> = {
  'desktop-lyric.html': 'desktop-lyric',
  'plugin-window.html': 'plugin-window',
};

/**
 * 判定发送方窗口类型。
 *
 * **优先走 `webContentsId` 登记表**（M-1 修复）：窗口是主进程创建的，它确切知道
 * 类型，这比 URL 推断可靠得多，并且能让 `index.html`（主窗口 vs mini 播放器）
 * 从 `ambiguous` 变成**确定**。
 *
 * 登记表未命中时才回退到 URL 推断 —— 这是**兼容路径**，用于覆盖尚未接入登记
 * 的非常规发送方（例如未来新增的窗口、或测试注入的 stub）。
 */
export const classifySender = (url: unknown, webContentsId?: unknown): SenderClassification => {
  const text = typeof url === 'string' ? url : '';
  const page = pageNameOf(text);

  // ① 登记表命中：权威判定，永不 ambiguous
  const registered = windowKindOf(webContentsId);
  if (registered) {
    return { kinds: [registered], ambiguous: false, page, via: 'registry' };
  }

  // ② 回退：URL 推断
  if (!text) return { kinds: [], ambiguous: true, page: '(空)', via: 'url' };
  const direct = PAGE_KIND[page];
  if (direct) return { kinds: [direct], ambiguous: false, page, via: 'url' };
  if (page === 'index.html') {
    return { kinds: ['main', 'mini-player'], ambiguous: true, page, via: 'url' };
  }
  // 未知页面（例如未来的新窗口、或异常导航）：无法判定 → 视为不确定
  return { kinds: [], ambiguous: true, page, via: 'url' };
};

export interface IpcCallDecision {
  readonly channel: string;
  readonly page: string;
  readonly kinds: readonly WindowKind[];
  readonly scope: ChannelScope;
  readonly ambiguous: boolean;
  /** 判定依据来源（registry = 权威，url = 推断） */
  readonly via: 'registry' | 'url';
  /** false 仅当调用方窗口类型**可确定**且不在作用域内 */
  readonly allowed: boolean;
}

/** 纯判定：不写日志、不抛错。 */
export const evaluateIpcCall = (
  channel: string,
  url: unknown,
  webContentsId?: unknown,
): IpcCallDecision => {
  const scope = scopeForChannel(channel);
  const { kinds, ambiguous, page, via } = classifySender(url, webContentsId);

  if (scope === 'all') {
    return { channel, page, kinds, scope, ambiguous, via, allowed: true };
  }
  // 无法确定窗口类型时一律放行：宁可漏标不可误标
  if (ambiguous) {
    return { channel, page, kinds, scope, ambiguous, via, allowed: true };
  }
  return {
    channel,
    page,
    kinds,
    scope,
    ambiguous,
    via,
    allowed: kinds.some((k) => scope.includes(k)),
  };
};

/**
 * 2.0.1（D/E，PS-P1-5 / MC-P1-4/P1-5）：**已登记 plugin-window 发送方**的 scope 强制。
 *
 * ## 为什么只强制 plugin-window
 *
 * - 四类窗口共用同一份 preload；插件窗口是唯一运行不可信第三方代码的独立窗口；
 * - 插件也可在主窗口内与宿主同 realm 运行（sender 即主窗口），对主窗口强制无法区分
 *   「宿主 UI 调用」与「主窗口内插件调用」，会大面积误拒正品插件；
 * - 因此 main / mini-player / desktop-lyric 保持只观测，留待 2.5/3.0 拆分 preload 后统一收口。
 *
 * ## 为什么只信登记表
 *
 * 只有 `registerWindowKind(win.webContents, 'plugin-window')` 登记过的发送方才进入强制范围。
 * URL 推断（`plugin-window.html`）**不触发强制**：未登记窗口（例如 `window.open('about:blank')`
 * 产生的子窗）仍按「不确定 → 放行」处理，避免误拒；这类窗口的收口由窗口创建侧负责。
 */
export const isRegisteredPluginWindowSender = (webContentsId: unknown): boolean =>
  windowKindOf(webContentsId) === 'plugin-window';

/** 拒绝来源：strict 环境变量（全窗口）或 2.0.1 plugin-window 强制范围 */
export type IpcRejectionSource = 'strict' | 'plugin-window-scope';

export interface PluginWindowEnforcementResult {
  /** 发送方是否进入 2.0.1 的 plugin-window 强制范围（已登记 plugin-window） */
  readonly enforced: boolean;
  /** 是否应因 plugin-window scope 不允许而拒绝本次调用 */
  readonly rejected: boolean;
}

/**
 * 纯判定：本次调用是否因 2.0.1 的 plugin-window 强制范围被拒绝。
 * 与 `IPC_PERMISSION_STRICT` 无关；`observeIpcCall` 会把结果汇总进 `rejectedBy`。
 */
export const evaluatePluginWindowEnforcement = (
  decision: Pick<IpcCallDecision, 'allowed'>,
  webContentsId: unknown,
): PluginWindowEnforcementResult => {
  const enforced = isRegisteredPluginWindowSender(webContentsId);
  return { enforced, rejected: enforced && !decision.allowed };
};

/** 严格模式开关（默认关闭）。仅认显式的真值，避免 "0"/"false" 被误判为开启。 */
export const isStrictModeEnabled = (value: unknown = process.env.IPC_PERMISSION_STRICT): boolean =>
  typeof value === 'string' && /^(1|true|yes|on)$/i.test(value.trim());

export const IPC_PERMISSION_STRICT_ENV = 'IPC_PERMISSION_STRICT';
export const IPC_VIOLATION_LOG_FILENAME = 'ipc-permission-violations.log';

let logDirectory: string | null = null;

/** 由启动处注入日志目录（`app.getPath('logs')`）。未注入时只在控制台输出。 */
export const configureIpcPermissionLog = (directory: string | null): void => {
  logDirectory = directory;
};

interface ViolationCounter {
  count: number;
  firstAt: string;
}

const violationCounters = new Map<string, ViolationCounter>();
/** 同一「通道 + 页面 + 判定」重复出现时的采样间隔：首次必写，之后每 N 次写一条汇总 */
const REPEAT_SAMPLE_INTERVAL = 200;

const writeLine = (record: Record<string, unknown>): void => {
  const line = JSON.stringify(record);
  if (!logDirectory) return;
  try {
    mkdirSync(logDirectory, { recursive: true });
    appendFileSync(path.join(logDirectory, IPC_VIOLATION_LOG_FILENAME), `${line}\n`, 'utf8');
  } catch {
    // 观测失败绝不影响主流程
  }
};

export interface ObservedIpcCall {
  readonly channel: string;
  readonly url: unknown;
  readonly webContentsId: unknown;
}

export interface ObserveResult extends IpcCallDecision {
  /** 本次调用是否被拒绝（strict 模式，或 2.0.1 已登记 plugin-window 强制） */
  readonly rejected: boolean;
  /** 拒绝来源；未拒绝为 null。两者同时成立时记 `plugin-window-scope`（更具体） */
  readonly rejectedBy: IpcRejectionSource | null;
  /** 发送方是否进入 2.0.1 的 plugin-window 强制范围 */
  readonly enforced: boolean;
  /** 该键第几次出现（首次为 1） */
  readonly occurrences: number;
}

/**
 * 生成拒绝文案（handler 抛错 / listener 记录共用；纯函数便于测试两种来源的文案）。
 * 仅在 `rejectedBy !== null` 时调用；传入 null 时按 strict 文案兜底，避免静默空消息。
 */
export const describeIpcRejection = (
  observation: Pick<ObserveResult, 'channel' | 'page' | 'rejectedBy'>,
): string =>
  observation.rejectedBy === 'plugin-window-scope'
    ? `[IPC] channel "${observation.channel}" is not permitted for page ${observation.page} (plugin-window scope enforcement)`
    : `[IPC] channel "${observation.channel}" is not permitted for page ${observation.page} (strict mode)`;

/**
 * 观测入口：判定 + 采样写日志 + 汇总拒绝来源。
 *
 * - 默认（strict 关闭）下，**非 plugin-window 窗口永不拒绝**，只记录；
 * - 已登记 plugin-window 发送方：`allowed=false` 时 `rejected=true`、
 *   `rejectedBy='plugin-window-scope'`，由 registry 的 handler 抛错 / listener 丢弃；
 * - 显式开启 `IPC_PERMISSION_STRICT` 时，所有窗口的 `allowed=false` 均记为 `strict`。
 *
 * 采样策略：同一 (通道, 页面, 允许性) 键**首次必写**，之后每 200 次写一条带累计次数的
 * 汇总记录 —— 避免高频通道（如 storage:kv:get）把日志刷爆，同时保留完整计数。
 */
export const observeIpcCall = ({ channel, url, webContentsId }: ObservedIpcCall): ObserveResult => {
  const decision = evaluateIpcCall(channel, url, webContentsId);
  const strict = isStrictModeEnabled();
  const enforcement = evaluatePluginWindowEnforcement(decision, webContentsId);
  const rejectedBy: IpcRejectionSource | null = !decision.allowed
    ? enforcement.rejected
      ? 'plugin-window-scope'
      : strict
        ? 'strict'
        : null
    : null;
  const rejected = rejectedBy !== null;
  const occurrences = decision.allowed ? 0 : bumpCounter(decision);

  if (!decision.allowed) {
    const key = `${decision.channel}|${decision.page}`;
    if (occurrences === 1 || occurrences % REPEAT_SAMPLE_INTERVAL === 0) {
      writeLine({
        at: new Date().toISOString(),
        kind: occurrences === 1 ? 'violation' : 'violation-summary',
        channel: decision.channel,
        page: decision.page,
        // 发送方 URL 只记文件路径部分，避免把可能的查询参数写进日志
        kinds: decision.kinds,
        scope: decision.scope,
        ambiguous: decision.ambiguous,
        via: decision.via,
        webContentsId: typeof webContentsId === 'number' ? webContentsId : -1,
        occurrences,
        strictMode: strict,
        enforced: enforcement.enforced,
        rejected,
        rejectedBy,
        note: rejected
          ? rejectedBy === 'plugin-window-scope'
            ? 'blocked by 2.0.1 plugin-window scope enforcement; handler throws / listener drops'
            : 'blocked by strict mode; handler throws / listener drops'
          : 'whitelist observation only; call was still executed',
        key,
      });
    }
  }

  return { ...decision, enforced: enforcement.enforced, rejected, rejectedBy, occurrences };
};

const bumpCounter = (decision: IpcCallDecision): number => {
  const key = `${decision.channel}|${decision.page}`;
  const existing = violationCounters.get(key);
  if (existing) {
    existing.count += 1;
    return existing.count;
  }
  violationCounters.set(key, { count: 1, firstAt: new Date().toISOString() });
  return 1;
};

/** 供测试用：重置内部计数。 */
export const resetIpcPermissionObservation = (): void => {
  violationCounters.clear();
  logDirectory = null;
  windowKinds.clear();
};

/**
 * **在 `ipcRegistry` 之外直连注册**的通道清单。
 *
 * ⚠️ P-4a（v1.3.0）后语义已变，阅读时注意区分两件事：
 *
 * - **仍不在 `ipcRegistry` 内**（故仍不出现在 `tests/ipc-channel-contract.test.ts`
 *   的注册扫描里）—— `audio-spectrum:*` / `media-control:*` 仍用 `ipcMain.handle`，
 *   `thumbar:update-play-state` 已改为 `ipcRegistry.registerListener`（P-2）；
 * - **但已接入观测**：`audioSpectrum.ts` / `mediaControls.ts` 用 `handleObserved`
 *   包装补上了 `observeIpcCall` 调用，故本清单**不再等于「未观测」**。
 *
 * 保留本清单的价值：它是「不经注册表注册」这一事实的**单一出处记录**，
 * 供 `tests/ipc-permission-observation.test.ts` 校验，防止将来有人新增裸注册
 * 却既不接观测、也不登记在此。
 *
 * ⚠️ 2.0.1（D/E）后必须看清**强制边界**：
 * - 本清单中的 `audio-spectrum:*` / `media-control:*` 由 `handleObserved` 直连注册，
 *   它们调用 `observeIpcCall` 后**不消费返回的 `rejected`** —— 即使 scope 收窄，
 *   2.0.1 的 plugin-window 强制也**无法真正拦截这 8 条**。为免日志谎报「已拒绝」，
 *   规则表对二者保持 `all` 并记录残余风险；后续应改用 `ipcRegistry` 注册。
 * - `thumbar:update-play-state` 已走 `ipcRegistry.registerListener`，强制可生效（规则表已收窄到 `['main']`）。
 * - `enable-loopback-audio` / `disable-loopback-audio` 由 `electron-audio-loopback` 直接
 *   `ipcMain.handle` 注册，**不在本清单**：既不经过 registry 也不经过 `observeIpcCall`，
 *   规则表仅登记目标策略，当前无实际强制与观测。
 *
 * 本版仍**不开启 `IPC_PERMISSION_STRICT`**（默认关闭）；2.0.1 的 plugin-window 强制
 * 由 `evaluatePluginWindowEnforcement` 独立驱动，与 strict 开关无关。
 */
export const EXTERNALLY_REGISTERED_CHANNELS = [
  'audio-spectrum:subscribe',
  'audio-spectrum:unsubscribe',
  'audio-spectrum:get-status',
  'audio-spectrum:get-snapshot',
  'media-control:update-state',
  'media-control:update-metadata',
  'media-control:update-timeline',
  'media-control:available',
  'thumbar:update-play-state',
] as const;
