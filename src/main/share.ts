import { app, type BrowserWindow } from 'electron';
import { resolve } from 'path';
import log from './logger';
import { parseShareUrl, SHARE_SCHEME, type ShareTarget } from '../shared/share';
import { showMainWindow } from './window';

let getMainWindowRef: (() => BrowserWindow | null) | null = null;
const pendingTargets: ShareTarget[] = [];

/**
 * 从 argv 里找分享链接。P1-8：argv 来自第二实例/系统协议唤起，是不可信外部输入，
 * 逐项包 try/catch；即便 `parseShareUrl` 以后被改坏，也不让它把主进程事件循环打崩。
 */
const findShareUrl = (argv: readonly unknown[]): string | undefined => {
  for (const item of argv) {
    if (typeof item !== 'string') continue;
    try {
      if (parseShareUrl(item)) return item;
    } catch (e) {
      log.warn('[Share] Failed to parse argv item:', e);
    }
  }
  return undefined;
};

const dispatchShareTarget = (target: ShareTarget) => {
  const win = getMainWindowRef?.();
  if (!win || win.isDestroyed()) {
    pendingTargets.push(target);
    return;
  }

  if (win.webContents.isLoading()) {
    pendingTargets.push(target);
    win.webContents.once('did-finish-load', flushPendingShareTargets);
    return;
  }

  showMainWindow();
  win.webContents.send('share:open', target);
};

export const flushPendingShareTargets = () => {
  try {
    const win = getMainWindowRef?.();
    if (!win || win.isDestroyed() || pendingTargets.length === 0) return;
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', flushPendingShareTargets);
      return;
    }

    const targets = pendingTargets.splice(0);
    showMainWindow();
    targets.forEach((target) => {
      try {
        win.webContents.send('share:open', target);
      } catch (e) {
        log.warn('[Share] Failed to deliver pending share target:', e);
      }
    });
  } catch (e) {
    log.warn('[Share] Failed to flush pending share targets:', e);
  }
};

/**
 * 打开分享链接。P1-8：外部协议链接是不可信输入，整个入口包 try/catch，
 * 解析/调度失败只记告警并返回 false，绝不向 `open-url` / 启动流程抛错。
 */
export const openShareUrl = (url: string) => {
  try {
    const target = parseShareUrl(url);
    if (!target) return false;
    log.info('[Share] Open share target', target);
    dispatchShareTarget(target);
    return true;
  } catch (e) {
    log.warn('[Share] Failed to open share url:', e);
    return false;
  }
};

export const openShareUrlFromArgv = (argv: string[]) => {
  try {
    const url = findShareUrl(Array.isArray(argv) ? argv : []);
    return url ? openShareUrl(url) : false;
  } catch (e) {
    log.warn('[Share] Failed to open share url from argv:', e);
    return false;
  }
};

export const registerShareProtocol = (getMainWindow: () => BrowserWindow | null) => {
  getMainWindowRef = getMainWindow;

  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(SHARE_SCHEME, process.execPath, [resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient(SHARE_SCHEME);
  }
};
