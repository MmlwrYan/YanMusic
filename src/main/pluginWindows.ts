import { ipcRegistry } from './ipc/registry';
import { registerWindowKind } from './ipc/permissions';
import { registerPluginSender, unregisterPluginSender } from './plugins/senderIdentity';
import { BrowserWindow, app, screen } from 'electron';
import { join } from 'path';
import type {
  PluginShowOnTopOptions,
  PluginWindowBounds,
  PluginWindowDescriptor,
  PluginWindowResult,
  PluginWindowShowOptions,
} from '../shared/plugins';
import {
  getPluginDescriptor,
  getPluginWindowDescriptor,
  isPluginRendererGoneFailureReason,
  normalizePluginId,
  reportPluginFailure,
} from './plugins';
import { getKvStorage } from './storage/kv';
import log from './logger';
import { WindowDragController } from './pluginWindowInteraction';
import { attachLoadFailureRecovery } from './loadFailureRecovery';
import { getPluginIdValidationError } from './plugins/common';

type PluginWindowRecord = {
  pluginId: string;
  windowId: string;
  descriptor: PluginWindowDescriptor;
  window: BrowserWindow;
  persistTimer: ReturnType<typeof setTimeout> | null;
  usesPanel: boolean;
  dragController: WindowDragController;
};

const pluginWindowUrl = process.env.VITE_DEV_SERVER_URL;
const pluginWindowHtml = join(__dirname, '../../dist/plugin-window.html');
const pluginWindows = new Map<string, PluginWindowRecord>();
const PLUGIN_WINDOW_RESTACK_DELAYS_MS =
  process.platform === 'win32'
    ? [0, 120, 800]
    : process.platform === 'darwin'
      ? [120, 320]
      : [0, 120];
const PLUGIN_WINDOW_DOCK_RESTORE_DELAYS_MS = [0, 120, 320];
let pluginWindowDockTimers: ReturnType<typeof setTimeout>[] = [];

const getWindowKey = (pluginId: string, windowId: string) =>
  `${normalizePluginId(pluginId)}:${normalizePluginId(windowId)}`;

const getBoundsStorageKey = (pluginId: string, windowId: string) =>
  `plugin-window:${normalizePluginId(pluginId)}:${normalizePluginId(windowId)}:bounds`;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const canUseWindow = (win: BrowserWindow | null | undefined): win is BrowserWindow =>
  Boolean(win && !win.isDestroyed());

/**
 * 取消当前浮窗上正在进行的拖拽/缩放：回滚到会话起点，并通知渲染层结束本地交互状态。
 * 窗口关闭、渲染进程退出、隐藏窗口时调用。
 */
const cancelPluginWindowInteraction = (record: PluginWindowRecord) => {
  const cancelled = record.dragController.cancelAll();
  let bounds = cancelled.bounds;
  if (!bounds && canUseWindow(record.window)) {
    try {
      bounds = record.window.getBounds();
    } catch {
      bounds = null;
    }
  }
  try {
    if (!record.window.webContents.isDestroyed()) {
      if (bounds) record.window.webContents.send('plugins:window:cancel-interaction', bounds);
      else record.window.webContents.send('plugins:window:cancel-interaction');
    }
  } catch {
    // The renderer may have gone away while the window was being closed.
  }
  return bounds;
};

const clearDockRestoreTimers = () => {
  if (!pluginWindowDockTimers.length) return;
  pluginWindowDockTimers.forEach((timer) => clearTimeout(timer));
  pluginWindowDockTimers = [];
};

const scheduleDockRestore = () => {
  if (process.platform !== 'darwin') return;
  clearDockRestoreTimers();
  pluginWindowDockTimers = PLUGIN_WINDOW_DOCK_RESTORE_DELAYS_MS.map((delay) =>
    setTimeout(() => {
      app.dock?.show();
    }, delay),
  );
};

const shouldUsePluginWindowPanel = (descriptor: Pick<PluginWindowDescriptor, 'alwaysOnTop'>) =>
  process.platform === 'darwin' && descriptor.alwaysOnTop;

const getStoredBounds = (descriptor: PluginWindowDescriptor): Partial<PluginWindowBounds> => {
  if (!descriptor.rememberBounds) return {};
  const saved = getKvStorage().get<Partial<PluginWindowBounds>>(
    getBoundsStorageKey(descriptor.pluginId, descriptor.id),
  );
  if (!saved || typeof saved !== 'object') return {};
  return {
    ...(typeof saved.x === 'number' ? { x: saved.x } : {}),
    ...(typeof saved.y === 'number' ? { y: saved.y } : {}),
    ...(typeof saved.width === 'number' ? { width: saved.width } : {}),
    ...(typeof saved.height === 'number' ? { height: saved.height } : {}),
  };
};

const persistBounds = (record: PluginWindowRecord) => {
  if (!record.descriptor.rememberBounds || !canUseWindow(record.window)) return;
  const bounds = record.window.getBounds();
  getKvStorage().set(getBoundsStorageKey(record.pluginId, record.windowId), bounds);
};

const schedulePersistBounds = (record: PluginWindowRecord) => {
  if (record.persistTimer) clearTimeout(record.persistTimer);
  record.persistTimer = setTimeout(() => {
    record.persistTimer = null;
    persistBounds(record);
  }, 180);
};

const getFallbackPoint = (descriptor: PluginWindowDescriptor, width: number, height: number) => {
  const area = screen.getPrimaryDisplay().workArea;
  const x = Math.round(area.x + (area.width - width) / 2);
  const y =
    descriptor.position === 'center'
      ? Math.round(area.y + (area.height - height) / 2)
      : Math.round(area.y + Math.max(12, area.height * 0.08));
  return { x, y };
};

const getConstraintArea = (descriptor: PluginWindowDescriptor, display: Electron.Display) =>
  descriptor.allowOutsideWorkArea ? display.bounds : display.workArea;

const constrainBounds = (
  descriptor: PluginWindowDescriptor,
  bounds: Partial<PluginWindowBounds>,
): PluginWindowBounds => {
  const width = clamp(
    Math.round(Number(bounds.width) || descriptor.defaultWidth),
    descriptor.minWidth,
    descriptor.maxWidth,
  );
  const height = clamp(
    Math.round(Number(bounds.height) || descriptor.defaultHeight),
    descriptor.minHeight,
    descriptor.maxHeight,
  );
  const fallback = getFallbackPoint(descriptor, width, height);
  const rawX = typeof bounds.x === 'number' ? bounds.x : fallback.x;
  const rawY = typeof bounds.y === 'number' ? bounds.y : fallback.y;
  const display = screen.getDisplayNearestPoint({
    x: Math.round(rawX + width / 2),
    y: Math.round(rawY + height / 2),
  });
  const area = getConstraintArea(descriptor, display);
  const maxX = Math.max(area.x, area.x + area.width - width);
  const maxY = Math.max(area.y, area.y + area.height - height);

  return {
    width,
    height,
    x: clamp(Math.round(rawX), area.x, maxX),
    y: clamp(Math.round(rawY), area.y, maxY),
  };
};

const resolveInitialBounds = (
  descriptor: PluginWindowDescriptor,
  options: PluginWindowShowOptions = {},
) =>
  constrainBounds(descriptor, {
    ...getStoredBounds(descriptor),
    ...(typeof options.width === 'number' ? { width: options.width } : {}),
    ...(typeof options.height === 'number' ? { height: options.height } : {}),
    ...(typeof options.x === 'number' ? { x: options.x } : {}),
    ...(typeof options.y === 'number' ? { y: options.y } : {}),
  });

const syncPresentation = (win: BrowserWindow, descriptor: PluginWindowDescriptor) => {
  win.setBackgroundColor('#00000000');
  win.setSkipTaskbar(descriptor.skipTaskbar);
  if (descriptor.alwaysOnTop) {
    win.setAlwaysOnTop(true, 'screen-saver');
    if (typeof win.moveTop === 'function') win.moveTop();
  } else {
    win.setAlwaysOnTop(false, 'normal');
  }
  if (process.platform === 'darwin') {
    win.setVisibleOnAllWorkspaces(descriptor.alwaysOnTop, {
      visibleOnFullScreen: descriptor.alwaysOnTop,
    });
    scheduleDockRestore();
  }
};

const schedulePresentationSync = (win: BrowserWindow, descriptor: PluginWindowDescriptor) => {
  for (const delay of PLUGIN_WINDOW_RESTACK_DELAYS_MS) {
    setTimeout(() => {
      if (!win.isDestroyed()) syncPresentation(win, descriptor);
    }, delay);
  }
};

const loadPluginWindow = async (win: BrowserWindow, descriptor: PluginWindowDescriptor) => {
  const query = {
    pluginId: descriptor.pluginId,
    windowId: descriptor.id,
  };
  // S-2：插件窗口加载失败兜底。插件窗口常有焦点问题，弹框可能看不见，
  // 但它同样是用户主动打开的界面 —— 仍然给用户一次「重试」的机会。
  attachLoadFailureRecovery(win, {
    label: `插件窗口 ${query.pluginId}`,
    promptUser: true,
  });

  if (pluginWindowUrl) {
    const target = new URL('plugin-window.html', pluginWindowUrl);
    target.searchParams.set('pluginId', query.pluginId);
    target.searchParams.set('windowId', query.windowId);
    await win.loadURL(target.toString());
    return;
  }

  await win.loadFile(pluginWindowHtml, { query });
};

const createPluginWindow = async (
  descriptor: PluginWindowDescriptor,
  options: PluginWindowShowOptions = {},
) => {
  const preload = join(__dirname, '../preload/index.js');
  const alwaysOnTop = options.alwaysOnTop ?? descriptor.alwaysOnTop;
  const allowOutsideWorkArea = options.allowOutsideWorkArea ?? descriptor.allowOutsideWorkArea;
  const effectiveDescriptor = { ...descriptor, alwaysOnTop, allowOutsideWorkArea };
  const bounds = resolveInitialBounds(effectiveDescriptor, options);
  const usesPanel = shouldUsePluginWindowPanel(effectiveDescriptor);

  const win = new BrowserWindow({
    title: descriptor.title,
    ...bounds,
    minWidth: descriptor.minWidth,
    minHeight: descriptor.minHeight,
    maxWidth: descriptor.maxWidth,
    maxHeight: descriptor.maxHeight,
    frame: false,
    transparent: descriptor.transparent,
    backgroundColor: '#00000000',
    show: false,
    resizable: descriptor.resizable,
    movable: descriptor.movable,
    hasShadow: false,
    skipTaskbar: descriptor.skipTaskbar,
    alwaysOnTop,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    acceptFirstMouse: descriptor.acceptFirstMouse,
    ...(process.platform === 'darwin'
      ? { type: usesPanel ? 'panel' : 'toolbar' }
      : process.platform === 'linux'
        ? { type: 'toolbar' }
        : {}),
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
      backgroundThrottling: true, // v1.2.6：最小化后节流
      zoomFactor: 1.0,
      partition: `persist:plugin-window-${descriptor.pluginId}-${descriptor.id}`,
    },
  });

  // M-1：登记本窗口的 webContents 类型，供 IPC 白名单做权威判定。
  registerWindowKind(win.webContents, 'plugin-window');

  const record: PluginWindowRecord = {
    pluginId: descriptor.pluginId,
    windowId: descriptor.id,
    descriptor: effectiveDescriptor,
    window: win,
    persistTimer: null,
    usesPanel,
    dragController: null as unknown as WindowDragController,
  };
  record.dragController = new WindowDragController({
    getWindow: () => record.window,
    getTargetWebContents: () => record.window.webContents,
    canStart: (kind) =>
      kind === 'resize'
        ? record.descriptor.resizable !== false
        : record.descriptor.movable !== false,
    transformBounds: (bounds) => constrainBounds(record.descriptor, bounds),
    persist: () => schedulePersistBounds(record),
  });
  pluginWindows.set(getWindowKey(descriptor.pluginId, descriptor.id), record);
  // P-3（v1.3.0，M-1）：登记本插件窗口的 WebContents → pluginId。
  // 这是**发送方反查**的唯一数据源：插件能力通道的发送方身份由它决定，
  // 而不是由调用方自报的 pluginId 入参决定（详见 plugins/senderIdentity.ts）。
  registerPluginSender(win.webContents.id, descriptor.pluginId);

  win.once('ready-to-show', () => {
    syncPresentation(win, effectiveDescriptor);
    if (win.isMinimized()) win.restore();
    win.showInactive();
    schedulePresentationSync(win, effectiveDescriptor);
  });
  win.on('move', () => schedulePersistBounds(record));
  win.on('resize', () => schedulePersistBounds(record));
  win.on('closed', () => {
    cancelPluginWindowInteraction(record);
    record.dragController.dispose();
    if (record.persistTimer) clearTimeout(record.persistTimer);
    const key = getWindowKey(descriptor.pluginId, descriptor.id);
    if (pluginWindows.get(key) === record) pluginWindows.delete(key);
    // P-3：注销发送方登记，避免 WebContents id 复用导致身份串号
    unregisterPluginSender(win.webContents.id);
    if (pluginWindows.size === 0) clearDockRestoreTimers();
    // 显式移除所有事件监听器，防止闭包持有 record 引用
    win.removeAllListeners();
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    cancelPluginWindowInteraction(record);
    record.dragController.dispose();
    if (!isPluginRendererGoneFailureReason(details.reason)) return;

    log.warn('[PluginWindow] renderer process gone', {
      pluginId: descriptor.pluginId,
      windowId: descriptor.id,
      reason: details.reason,
    });
    reportPluginFailure({
      pluginId: descriptor.pluginId,
      reason: 'render-process-gone',
      message: `插件窗口 ${descriptor.id} 渲染进程异常退出：${details.reason}`,
    });
  });
  win.on('unresponsive', () => {
    reportPluginFailure({
      pluginId: descriptor.pluginId,
      reason: 'unresponsive',
      message: `插件窗口 ${descriptor.id} 渲染进程无响应。`,
    });
  });

  await loadPluginWindow(win, descriptor);
  return record;
};

const recreatePluginWindowForPresentation = async (
  record: PluginWindowRecord,
  descriptor: PluginWindowDescriptor,
  options: PluginWindowShowOptions = {},
) => {
  const previousWindow = record.window;
  const previousBounds = previousWindow.getBounds();
  const recreateOptions: PluginWindowShowOptions = {
    ...previousBounds,
    ...options,
    alwaysOnTop: descriptor.alwaysOnTop,
    allowOutsideWorkArea: descriptor.allowOutsideWorkArea,
  };

  if (record.persistTimer) {
    clearTimeout(record.persistTimer);
    record.persistTimer = null;
  }
  persistBounds(record);

  if (process.platform === 'darwin') {
    previousWindow.setVisibleOnAllWorkspaces(false, {
      visibleOnFullScreen: false,
    });
  }
  previousWindow.setAlwaysOnTop(false, 'normal');
  previousWindow.hide();

  const key = getWindowKey(record.pluginId, record.windowId);
  if (pluginWindows.get(key) === record) pluginWindows.delete(key);
  previousWindow.destroy();

  return createPluginWindow(descriptor, recreateOptions);
};

/**
 * 按（归一化后的）pluginId / windowId 取窗口记录。
 *
 * P1-2 / P1-4：归一化后为空（非字符串、`.`、`..`、路径分隔符等）直接视为不存在，
 * 避免旧 `normalizePluginId` 把数组拼成合法 id、或把 `..` 带进窗口 key 后命中他人窗口。
 */
const getRecord = (pluginId: string, windowId: string) => {
  const normalizedPluginId = normalizePluginId(pluginId);
  const normalizedWindowId = normalizePluginId(windowId);
  if (!normalizedPluginId || !normalizedWindowId) return null;
  return pluginWindows.get(`${normalizedPluginId}:${normalizedWindowId}`) ?? null;
};

export const getPluginWindow = (pluginId: string, windowId: string) =>
  getRecord(pluginId, windowId)?.window ?? null;

export const showPluginWindow = async (
  pluginId: string,
  windowId: string,
  options: PluginWindowShowOptions = {},
): Promise<PluginWindowResult> => {
  // P1-4：创建窗口会派生 `persist:plugin-window-<pluginId>-<windowId>` 分区名，
  // 这里与其它能力入口一致，先要求严格合法的 pluginId（非字符串、`..`、分隔符直接拒绝）。
  const pluginIdError = getPluginIdValidationError(pluginId, '插件 ID');
  if (pluginIdError) return { ok: false, error: pluginIdError };

  const plugin = getPluginDescriptor(pluginId);
  if (!plugin) return { ok: false, error: '插件不存在' };
  if (plugin.invalid) return { ok: false, error: plugin.error || '插件无效' };
  if (!plugin.compatibility.compatible) {
    return { ok: false, error: plugin.compatibility.message || '插件版本不兼容' };
  }
  if (!plugin.enabled) return { ok: false, error: '插件未启用' };

  const descriptor = getPluginWindowDescriptor(pluginId, windowId);
  if (!descriptor) return { ok: false, error: '插件窗口不存在' };

  let record = getRecord(descriptor.pluginId, descriptor.id);
  if (!record || !canUseWindow(record.window)) {
    record = await createPluginWindow(descriptor, options);
  } else {
    const nextDescriptor = {
      ...record.descriptor,
      ...(typeof options.alwaysOnTop === 'boolean' ? { alwaysOnTop: options.alwaysOnTop } : {}),
      ...(typeof options.allowOutsideWorkArea === 'boolean'
        ? { allowOutsideWorkArea: options.allowOutsideWorkArea }
        : {}),
    };
    const shouldRecreate =
      process.platform === 'darwin' &&
      record.usesPanel !== shouldUsePluginWindowPanel(nextDescriptor);

    if (shouldRecreate) {
      record = await recreatePluginWindowForPresentation(record, nextDescriptor, options);
    } else {
      const alwaysOnTopChanged = record.descriptor.alwaysOnTop !== nextDescriptor.alwaysOnTop;
      const allowOutsideWorkAreaChanged =
        record.descriptor.allowOutsideWorkArea !== nextDescriptor.allowOutsideWorkArea;
      record.descriptor = nextDescriptor;
      if (alwaysOnTopChanged) syncPresentation(record.window, record.descriptor);
      if (
        typeof options.width === 'number' ||
        typeof options.height === 'number' ||
        typeof options.x === 'number' ||
        typeof options.y === 'number' ||
        allowOutsideWorkAreaChanged
      ) {
        record.window.setBounds(resolveInitialBounds(record.descriptor, options));
      }
      if (!record.window.isVisible()) record.window.showInactive();
      schedulePresentationSync(record.window, record.descriptor);
    }
  }

  return { ok: true, window: record.descriptor, bounds: record.window.getBounds() };
};

export const hidePluginWindow = (pluginId: string, windowId: string): PluginWindowResult => {
  const record = getRecord(pluginId, windowId);
  if (!record || !canUseWindow(record.window)) return { ok: false, error: '插件窗口未打开' };
  cancelPluginWindowInteraction(record);
  record.window.hide();
  return { ok: true, window: record.descriptor, bounds: record.window.getBounds() };
};

export const closePluginWindow = (pluginId: string, windowId: string): PluginWindowResult => {
  const record = getRecord(pluginId, windowId);
  if (!record || !canUseWindow(record.window)) return { ok: false, error: '插件窗口未打开' };
  persistBounds(record);
  record.window.close();
  return { ok: true, window: record.descriptor };
};

export const movePluginWindow = (
  pluginId: string,
  windowId: string,
  bounds: Partial<PluginWindowBounds>,
): PluginWindowResult => {
  const record = getRecord(pluginId, windowId);
  if (!record || !canUseWindow(record.window)) return { ok: false, error: '插件窗口未打开' };
  const current = record.window.getBounds();
  const next = constrainBounds(record.descriptor, { ...current, ...bounds });
  record.window.setBounds(next);
  persistBounds(record);
  return { ok: true, window: record.descriptor, bounds: next };
};

export const getPluginWindowBounds = (pluginId: string, windowId: string): PluginWindowResult => {
  const record = getRecord(pluginId, windowId);
  if (!record || !canUseWindow(record.window)) return { ok: false, error: '插件窗口未打开' };
  return { ok: true, window: record.descriptor, bounds: record.window.getBounds() };
};

export const setPluginWindowIgnoreMouseEvents = (
  pluginId: string,
  windowId: string,
  ignore: boolean,
): PluginWindowResult => {
  const record = getRecord(pluginId, windowId);
  if (!record || !canUseWindow(record.window)) return { ok: false, error: '插件窗口未打开' };
  if (ignore) {
    record.window.setIgnoreMouseEvents(true, { forward: true });
  } else {
    record.window.setIgnoreMouseEvents(false);
  }
  return { ok: true, window: record.descriptor, bounds: record.window.getBounds() };
};

const raiseWindowToFront = (win: BrowserWindow, focus: boolean) => {
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) {
    if (focus) win.show();
    else win.showInactive();
  }
  if (typeof win.moveTop === 'function') win.moveTop();
  if (focus) win.focus();
};

export const showPluginWindowOnTop = (
  pluginId: string,
  windowId: string,
  options: PluginShowOnTopOptions = {},
): PluginWindowResult => {
  const record = getRecord(pluginId, windowId);
  if (!record || !canUseWindow(record.window)) return { ok: false, error: '插件窗口未打开' };
  raiseWindowToFront(record.window, options?.focus !== false);
  return { ok: true, window: record.descriptor, bounds: record.window.getBounds() };
};

export const closePluginWindows = (pluginId?: string) => {
  for (const record of Array.from(pluginWindows.values())) {
    if (pluginId && record.pluginId !== normalizePluginId(pluginId)) continue;
    try {
      if (canUseWindow(record.window)) {
        persistBounds(record);
        record.window.close();
      }
    } catch {
      // ignore windows that are already closing
    }
  }
};

export const getPluginWindowContext = (pluginId: string, windowId: string) => {
  // P1-2 / P1-4：非字符串或非法 pluginId 不得命中任何插件窗口上下文。
  const pluginIdError = getPluginIdValidationError(pluginId, '插件 ID');
  if (pluginIdError) return { ok: false as const, error: pluginIdError };

  const plugin = getPluginDescriptor(pluginId);
  if (!plugin) return { ok: false as const, error: '插件不存在' };
  if (plugin.invalid) return { ok: false as const, error: plugin.error || '插件无效' };
  if (!plugin.compatibility.compatible) {
    return {
      ok: false as const,
      error: plugin.compatibility.message || '插件版本不兼容',
    };
  }
  if (!plugin.enabled) return { ok: false as const, error: '插件未启用' };
  const windowDescriptor =
    plugin.windows.find((item) => item.id === normalizePluginId(windowId)) ?? null;
  if (!windowDescriptor) return { ok: false as const, error: '插件窗口不存在' };
  return { ok: true as const, plugin, window: windowDescriptor };
};

export const registerPluginWindowHandlers = () => {
  const isMovable = (record: PluginWindowRecord) => record.descriptor.movable !== false;
  const isResizable = (record: PluginWindowRecord) => record.descriptor.resizable !== false;

  ipcRegistry.registerHandler(
    'plugins:window:start-drag',
    (event, pluginId: string, windowId: string, sessionId: string) => {
      const record = getRecord(pluginId, windowId);
      if (!record || !canUseWindow(record.window)) return false;
      if (!isMovable(record)) {
        record.dragController.clearSession(sessionId, event.sender);
        return false;
      }
      return record.dragController.start(sessionId, event.sender);
    },
  );
  ipcRegistry.registerListener(
    'plugins:window:drag-move',
    (event, pluginId: string, windowId: string, sessionId: string, x: number, y: number) => {
      const record = getRecord(pluginId, windowId);
      if (!record || !canUseWindow(record.window)) return;
      if (!isMovable(record)) {
        record.dragController.clearSession(sessionId, event.sender);
        return;
      }
      record.dragController.move(sessionId, event.sender, x, y);
    },
  );
  ipcRegistry.registerHandler(
    'plugins:window:end-drag',
    (event, pluginId: string, windowId: string, sessionId: string) => {
      const record = getRecord(pluginId, windowId);
      if (!record || !canUseWindow(record.window)) return null;
      if (!isMovable(record)) {
        record.dragController.clearSession(sessionId, event.sender);
        return null;
      }
      return record.dragController.end(sessionId, event.sender) ?? null;
    },
  );
  ipcRegistry.registerHandler(
    'plugins:window:cancel-drag',
    (event, pluginId: string, windowId: string, sessionId: string) => {
      const record = getRecord(pluginId, windowId);
      if (!record || !canUseWindow(record.window)) return null;
      if (!isMovable(record)) {
        record.dragController.clearSession(sessionId, event.sender);
        return null;
      }
      return record.dragController.cancel(sessionId, event.sender) ?? null;
    },
  );
  ipcRegistry.registerHandler(
    'plugins:window:start-resize',
    (event, pluginId: string, windowId: string, sessionId: string) => {
      const record = getRecord(pluginId, windowId);
      if (!record || !canUseWindow(record.window) || !isResizable(record)) return false;
      return record.dragController.start(sessionId, event.sender, 'resize');
    },
  );
  ipcRegistry.registerListener(
    'plugins:window:resize',
    (event, pluginId: string, windowId: string, sessionId: string, bounds: PluginWindowBounds) => {
      const record = getRecord(pluginId, windowId);
      if (!record || !canUseWindow(record.window) || !isResizable(record)) return;
      record.dragController.resize(sessionId, event.sender, bounds);
    },
  );
  ipcRegistry.registerHandler(
    'plugins:window:end-resize',
    (event, pluginId: string, windowId: string, sessionId: string) => {
      const record = getRecord(pluginId, windowId);
      if (!record || !canUseWindow(record.window) || !isResizable(record)) return null;
      return record.dragController.end(sessionId, event.sender, 'resize') ?? null;
    },
  );
  ipcRegistry.registerHandler(
    'plugins:window:cancel-resize',
    (event, pluginId: string, windowId: string, sessionId: string) => {
      const record = getRecord(pluginId, windowId);
      if (!record || !canUseWindow(record.window) || !isResizable(record)) return null;
      return record.dragController.cancel(sessionId, event.sender, 'resize') ?? null;
    },
  );
  ipcRegistry.registerHandler(
    'plugins:window:show',
    (_event, pluginId: string, windowId: string, options) =>
      showPluginWindow(pluginId, windowId, options),
  );
  ipcRegistry.registerHandler('plugins:window:hide', (_event, pluginId: string, windowId: string) =>
    hidePluginWindow(pluginId, windowId),
  );
  ipcRegistry.registerHandler(
    'plugins:window:close',
    (_event, pluginId: string, windowId: string) => closePluginWindow(pluginId, windowId),
  );
  ipcRegistry.registerHandler(
    'plugins:window:move',
    (_event, pluginId: string, windowId: string, bounds) =>
      movePluginWindow(pluginId, windowId, bounds),
  );
  ipcRegistry.registerHandler(
    'plugins:window:get-bounds',
    (_event, pluginId: string, windowId: string) => getPluginWindowBounds(pluginId, windowId),
  );
  ipcRegistry.registerHandler(
    'plugins:window:set-ignore-mouse-events',
    (_event, pluginId: string, windowId: string, ignore: boolean) =>
      setPluginWindowIgnoreMouseEvents(pluginId, windowId, ignore),
  );
  ipcRegistry.registerHandler(
    'plugins:window:show-on-top',
    (_event, pluginId: string, windowId: string, options?: PluginShowOnTopOptions) =>
      showPluginWindowOnTop(pluginId, windowId, options),
  );
  ipcRegistry.registerHandler(
    'plugins:window:get-context',
    (_event, pluginId: string, windowId: string) => getPluginWindowContext(pluginId, windowId),
  );
};
