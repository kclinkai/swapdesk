import { app, BrowserWindow, ipcMain, shell, dialog, Tray, Menu, nativeImage, nativeTheme, Notification, powerMonitor, clipboard } from 'electron';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { installationNonce, installationReadback, userRelaunchOptions } from './installation-readback';
import { Controller } from './controller';
import { workLines } from './store';
import { isValidatedAnalyticsReport } from './analytics-service';
import { ProfileRoots } from './profile-roots';
import { StateReadError } from './state-schema';
import { stateRecovery, unopenedStateAdvice } from './state-recovery';
import { TerminalRouting, nativeCliExecutor } from './terminal-routing';
import { safeError, shutdownChildren } from './runtime';
import { noticeAccountName, trayAccountName } from '../shared/account-label';
import { CreditReminders } from './credit-reminders';
import { QuotaAlerts, quotaAlertText } from './quota-alerts';
import { ShownNotices } from './shown-notices';
import { trayQuota, trayTitle } from './tray-quota';
import { backgroundWorkMenu } from './background-menu';
import { WorkAlerts, workAlertText } from './work-alerts';
import { publicWorkName } from '../shared/work-name';
import { displayPath } from '../shared/display-path';
import * as z from 'zod';
import { operationError } from './operation-error';
import { terminalStreams, unwrapCommandResult } from '../shared/response-schema';
import { translate, localizeMessage } from '../shared/localization';
import { displayEmails } from '../shared/email-display';
import { createNativeAppUpdates } from './app-update-availability';
import type { AppUpdatesPort } from './app-updates';
import { systemLocale, type Locale } from '../shared/locale-info';
import type { Account, AppEvent, AppearanceOptions, Provider, Snapshot } from '../shared/types';
import { codexAccessBlockReason } from '../shared/codex-access';
import { stopBackgroundCommand } from '../shared/background-work';
import terminalPalette from '../shared/terminal-palette.json';

const appMenuMessages = {
  about: ['SwapDesk에 관하여', 'About SwapDesk', '关于 SwapDesk'],
  services: ['서비스', 'Services', '服务'],
  hide: ['SwapDesk 숨기기', 'Hide SwapDesk', '隐藏 SwapDesk'],
  hideOthers: ['기타 숨기기', 'Hide Others', '隐藏其他'],
  unhide: ['모두 보기', 'Show All', '全部显示'],
  undo: ['실행 취소', 'Undo', '撤销'],
  redo: ['다시 실행', 'Redo', '重做'],
  cut: ['잘라내기', 'Cut', '剪切'],
  copy: ['복사', 'Copy', '复制'],
  pasteAndMatchStyle: ['붙여넣고 스타일 일치시키기', 'Paste and Match Style', '粘贴并匹配样式'],
  delete: ['삭제', 'Delete', '删除'],
  selectAll: ['모두 선택', 'Select All', '全选'],
  view: ['보기', 'View', '显示'],
  reload: ['다시 불러오기', 'Reload', '重新加载'],
  forceReload: ['강제 다시 불러오기', 'Force Reload', '强制重新加载'],
  toggleDevTools: ['개발자 도구 전환', 'Toggle Developer Tools', '切换开发者工具'],
  resetZoom: ['실제 크기', 'Actual Size', '实际大小'],
  zoomIn: ['확대', 'Zoom In', '放大'],
  zoomOut: ['축소', 'Zoom Out', '缩小'],
  togglefullscreen: ['전체 화면 시작/종료', 'Toggle Full Screen', '进入/退出全屏'],
  window: ['창', 'Window', '窗口'],
  minimize: ['최소화', 'Minimize', '最小化'],
  zoom: ['확대/축소', 'Zoom', '缩放'],
  front: ['모두 앞으로 가져오기', 'Bring All to Front', '前置全部窗口'],
  file: ['파일', 'File', '文件'],
  newSession: ['새 작업', 'New Work', '新建工作'],
  quickJump: ['빠른 이동', 'Quick Jump', '快速跳转'],
  refreshAll: ['전체 새로고침', 'Refresh All', '全部刷新'],
  refreshAllUsage: ['전체 사용량 새로고침', 'Refresh All Usage', '刷新全部用量'],
  help: ['SwapDesk 도움말', 'SwapDesk Help', 'SwapDesk 帮助'],
  openStateFolder: ['상태 폴더 열기', 'Open State Folder', '打开状态目录'],
  turnOffIntegration: ['터미널 연동 끄기', 'Turn Off Integration', '关闭终端集成'],
  turnOffIntegrationAndQuit: ['터미널 연동 끄고 종료', 'Turn Off Integration and Quit', '关闭终端集成并退出'],
  chooseExecutable: ['{0} 실행 파일 선택', 'Choose {0} Executable', '选择 {0} 可执行文件'],
  originalCli: ['원래 CLI', 'Original CLI', '原始 CLI'],
  unselected: ['미선택', 'None Selected', '未选择'],
  notInstalled: ['미설치', 'Not Installed', '未安装'],
  recoveryNeeded: ['복구 필요', 'Recovery Needed', '需要恢复'],
  noAccounts: ['계정 없음', 'No Accounts', '暂无账号'],
  cliSeparated: ['CLI 분리됨', 'CLI Disconnected', '已断开 CLI'],
  cliUnavailable: ['CLI 미연결', 'CLI Unavailable', 'CLI 不可用'],
  signInRequired: ['로그인 필요', 'Sign-In Required', '需要登录'],
  uncheckedAccount: ['미확인', 'Not Verified', '未验证'],
  authError: ['인증 오류', 'Auth Error', '认证错误'],
  subscriptionRequired: ['구독 필요', 'Subscription Required', '需要订阅'],
  accessBlocked: ['사용 제한', 'Usage Restricted', '使用受限'],
  activeSessions: ['실행 중인 작업', 'Running Work', '运行中的工作'],
  noActiveSessions: ['실행 중인 작업 없음', 'No Running Work', '无运行中的工作'],
  singleCodexCreditExpiring: [
    'Codex 리셋권 1개의 유효기간이 하루 이내로 남았습니다.',
    'A Codex reset credit expires within one day.',
    '1 张 Codex 重置券将在一天内过期。',
  ],
  trayActionFailed: ['작업을 완료하지 못했습니다.', 'Action Failed', '未能完成操作'],
  unresponsiveTitle: ['SwapDesk가 응답하지 않습니다.', 'SwapDesk is not responding.', 'SwapDesk 无响应。'],
  unresponsiveDetail: [
    '잠시 기다리거나 화면을 다시 불러올 수 있습니다. 실행 중인 작업과 저장 파일은 유지됩니다.',
    'You can wait a moment or reload the window. Running work and saved files are preserved.',
    '您可以稍候片刻或重新加载界面。运行中的工作和已保存的文件将保留。',
  ],
  wait: ['기다리기', 'Wait', '等待'],
  quitWithWork: [
    '작업 {0}개가 답변 중이거나 응답을 기다리고 있습니다. 종료할까요?',
    'Work still answering or waiting for a reply: {0}. Quit SwapDesk?',
    '仍有 {0} 个工作正在回答或等待回复。要退出吗？',
  ],
  quitWithWorkDetail: [
    '종료하면 이 작업이 중단됩니다. 이 Mac의 대화 파일은 남습니다. 메뉴 막대에 두면 창만 닫히고 작업은 계속됩니다.',
    'Quitting interrupts this work. Conversation files on this Mac stay. If you keep SwapDesk in the menu bar, only the window closes and the work continues.',
    '退出会中断这些工作。此 Mac 上的对话文件会保留。留在菜单栏时只关闭窗口，工作会继续。',
  ],
  quit: ['종료', 'Quit', '退出'],
  keepInMenuBar: ['메뉴 막대에 두기', 'Keep in Menu Bar', '留在菜单栏'],
} as const;

export function startApplication(options: { updatesFactory?: () => Promise<AppUpdatesPort> } = {}) {
  const testRoot = process.env.SWAPDESK_TEST_ROOT;
  if (testRoot) app.setPath('userData', join(testRoot, 'electron-data'));
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  // Compiling the few shaders again costs no measurable CPU at startup, while Chromium keeps over 7 MB of them on disk.
  app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
  // While anything on screen changes, drawing pages on the GPU holds Metal working memory: about 800 MB on an M3 Ultra,
  // even for one line of terminal output. Drawing them on the CPU keeps the same frame rate; the GPU still combines the layers.
  app.commandLine.appendSwitch('disable-gpu-rasterization');
  // The default four drawing threads spend most of their time waiting for each other, which costs more CPU than two threads.
  app.commandLine.appendSwitch('num-raster-threads', '2');
  const relaunchOptions = app.isPackaged && !testRoot ? userRelaunchOptions(process.argv) : {};
  const hidden = !!testRoot && process.env.SWAPDESK_TEST_HIDDEN === '1';
  const blockUpdates = hidden && !options.updatesFactory;
  function stopHiddenTest() {
    console.error('Hidden Electron test aborted before completing its isolated run');
    app.exit(1);
  }
  let window: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let quitting = false;
  // The user has agreed to quit, or nobody can be asked: a logout, a restart of the app, an update or a signal.
  let quitConfirmed = false;
  let quitQuestion: AbortController | undefined;
  let nativeQuitRequested = false;
  let nativeQuitFailure: unknown;
  let drained = false;
  let drain: Promise<void> | undefined;
  let controller: Controller | undefined;
  let updates: AppUpdatesPort | undefined;
  let readiness: ReturnType<typeof installationReadback>;
  let resumeTick: (() => void) | undefined;
  let checkWork: (() => void) | undefined;
  let menuRefreshImmediate: ReturnType<typeof setImmediate> | undefined;
  let lastAppMenuSignature: string | undefined;
  let lastTraySignature: string | undefined;
  let latestTraySnapshot: Snapshot | undefined;
  let rendererReady = false;
  let pendingAppEvent: AppEvent | undefined;
  let pendingEventTimer: ReturnType<typeof setTimeout> | undefined;
  // Nothing in a page is the user's until it receives input, so loading it again shows the same screen.
  let pageUntouched = false;
  // Only showWindow() opens a closed window. isVisible() is also false for a window that others cover.
  let windowClosed = false;
  let unloadTimer: ReturnType<typeof setTimeout> | undefined;
  let fatalHandling = false;
  let lastUnhandledRejection: { detail: string; at: number } | undefined;
  const timers = new Set<ReturnType<typeof setInterval>>();
  const home = testRoot || homedir();
  const nativeRouting = new TerminalRouting(join(home, '.swapdesk'), nativeCliExecutor(join(__dirname, 'launcher.cjs')));
  const onThemeUpdated = () => {
    if (!quitting && controller && window && !window.isDestroyed() && controller.appearance.value.mode === 'system') {
      try { window.setBackgroundColor(resolvedBackgroundColor('system')); }
      catch { /* Window may have closed between checks. */ }
    }
  };
  function forceCleanupOwnedProcesses() {
    try { controller?.sessions.forceClose(); } catch { /* Best-effort cleanup of SwapDesk-owned PTYs. */ }
    try { controller?.terminalIntegration.terminateOwned(); } catch { /* Best-effort cleanup of SwapDesk-owned children. */ }
  }
  function clearRuntimeHooks() {
    for (const timer of timers) clearInterval(timer);
    timers.clear();
    if (menuRefreshImmediate) { clearImmediate(menuRefreshImmediate); menuRefreshImmediate = undefined; }
    if (pendingEventTimer) { clearTimeout(pendingEventTimer); pendingEventTimer = undefined; }
    clearTimeout(unloadTimer);
    pendingAppEvent = undefined;
    if (resumeTick) { powerMonitor.removeListener('resume', resumeTick); resumeTick = undefined; }
    nativeTheme.removeListener('updated', onThemeUpdated);
  }
  function handleFatal(kind: 'uncaughtException' | 'unhandledRejection', error: unknown) {
    console.error(`SwapDesk fatal ${kind}:`, safeError(error));
    if (fatalHandling) return;
    fatalHandling = true;
    quitting = true;
    controller?.recordFailure('앱이 예기치 않게 종료되었습니다.', error);
    readiness?.('failed');
    clearRuntimeHooks();
    try { nativeRouting.suspend(); }
    catch (routingError) { console.error('SwapDesk failed to suspend terminal routing:', safeError(routingError)); }
    try { updates?.close(); } catch { /* Best-effort cleanup before exit. */ }
    const forceExit = setTimeout(() => {
      forceCleanupOwnedProcesses();
      app.exit(1);
    }, 5000);
    forceExit.unref();
    void Promise.allSettled([
      Promise.resolve().then(() => controller?.shutdown(4500)),
      Promise.resolve().then(() => shutdownChildren()),
    ]).finally(() => {
      clearTimeout(forceExit);
      forceCleanupOwnedProcesses();
      app.exit(1);
    });
  }
  if (hidden) {
    // Never fall back to a foreground launch or an interactive error dialog.
    process.on('uncaughtException', stopHiddenTest);
    if (process.platform === 'darwin') {
      app.on('did-become-active', stopHiddenTest);
      app.setActivationPolicy('prohibited');
    }
    app.on('browser-window-focus', stopHiddenTest);
    app.on('browser-window-created', (_, win) => win.on('show', stopHiddenTest));
    // The owned runner installs in-memory clipboard and scenario-specific dialog
    // handlers. Until then, fail closed without touching the desktop.
    const blocked = (): never => { throw new Error('Native desktop access is disabled during a hidden test'); };
    clipboard.writeText = clipboard.readText = blocked;
    dialog.showOpenDialog = dialog.showSaveDialog = dialog.showMessageBox = blocked;
    let openAtLogin = false;
    app.setLoginItemSettings = settings => { openAtLogin = !!settings.openAtLogin; };
    app.getLoginItemSettings = () => ({ openAtLogin, status: openAtLogin ? 'enabled' : 'not-registered', wasOpenedAtLogin: false, executableWillLaunchAtLogin: openAtLogin, launchItems: [] });
  } else {
    process.on('uncaughtException', error => handleFatal('uncaughtException', error));
    process.on('unhandledRejection', reason => {
      const detail = safeError(reason);
      console.error('SwapDesk unhandledRejection:', detail);
      if (quitting || !controller) return;
      const now = Date.now();
      if (lastUnhandledRejection && lastUnhandledRejection.detail === detail && now - lastUnhandledRejection.at < 5000) return;
      lastUnhandledRejection = { detail, at: now };
      controller.recordFailure('작업을 완료하지 못했습니다.', reason);
    });
  }
  const firstLanguage = systemLocale(app.getPreferredSystemLanguages()[0]);
  const language = (): Locale => controller?.store.state.settings.language ?? firstLanguage;
  const t = (source: string, values?: readonly unknown[]) => translate(source, language(), values);
  const m = (key: keyof typeof appMenuMessages) => {
    const entry = appMenuMessages[key];
    const current = language();
    return current === 'ko' ? entry[0] : current === 'zh-CN' ? entry[2] : entry[1];
  };
  function resolvedBackgroundColor(mode: AppearanceOptions['mode']) {
    if (mode === 'light') return terminalPalette.desktopAnsi.light.background;
    if (mode === 'dark') return terminalPalette.desktopAnsi.dark.background;
    return nativeTheme.shouldUseDarkColors
      ? terminalPalette.desktopAnsi.dark.background
      : terminalPalette.desktopAnsi.light.background;
  }
  function syncTheme() {
    if (quitting || !controller) return;
    const mode = controller.appearance.value.mode;
    nativeTheme.themeSource = mode;
    if (window && !window.isDestroyed()) {
      try { window.setBackgroundColor(resolvedBackgroundColor(mode)); }
      catch { /* Window may have closed between checks. */ }
    }
  }
  const developmentUrl = !app.isPackaged && process.env.SWAPDESK_DEV_URL === 'http://127.0.0.1:5178'
    ? 'http://127.0.0.1:5178/' : null;
  const documentUrl = developmentUrl ?? pathToFileURL(join(__dirname, '../dist/index.html')).href;
  let recoveryLoad: Promise<void> | undefined;
  let crashCount = 0;
  let recoveredAt: number | undefined;
  let recoveryFailed = false;
  let intentionalCrashReset = false;
  async function showRecoveryDialog() {
    if (quitting || !window || window.isDestroyed() || recoveryLoad) return;
    if (hidden) return stopHiddenTest();
    recoveryLoad = dialog.showMessageBox(window, {
      type: 'error', title: t('SwapDesk'), message: t('SwapDesk를 시작하지 못했습니다.'),
      buttons: [t('다시 시작'), t('터미널 연동 끄고 종료')], cancelId: 1,
    }).then(({ response }) => {
      if (response === 0) app.relaunch(relaunchOptions);
      else nativeQuitRequested = true;
      quitNow();
    }).catch(() => {}).finally(() => { recoveryLoad = undefined; });
    await recoveryLoad.catch(() => {});
  }
  async function recoverRenderer(force = false, crashBeforeReload = false) {
    if (quitting || !window || window.isDestroyed()) return;
    const contents = window.webContents;
    if (!contents || contents.isDestroyed()) return;
    if ((!force && !contents.isCrashed() && !recoveryFailed) || recoveryLoad) return;
    if (crashCount > 1 || recoveryFailed) {
      await showRecoveryDialog();
      return;
    }
    if (crashBeforeReload && !contents.isCrashed()) {
      intentionalCrashReset = true;
      try { contents.forcefullyCrashRenderer(); }
      catch { intentionalCrashReset = false; }
    }
    let loadFailed = false;
    recoveryLoad = window.loadURL(documentUrl).catch(() => {
      recoveryFailed = true;
      loadFailed = true;
    }).finally(() => { recoveryLoad = undefined; });
    await recoveryLoad.catch(() => {});
    if (loadFailed) {
      intentionalCrashReset = false;
      await showRecoveryDialog();
    }
  }
  // Release the renderer's memory while the window is closed. showWindow() loads the page again.
  function unloadWhileClosed() {
    clearTimeout(unloadTimer);
    unloadTimer = setTimeout(() => {
      // VoiceOver can operate the page without input events.
      if (quitting || !windowClosed || !window || window.isDestroyed() || !pageUntouched || !rendererReady || recoveryLoad || app.isAccessibilitySupportEnabled()) return;
      intentionalCrashReset = true;
      window.webContents.forcefullyCrashRenderer();
    }, 60_000);
    unloadTimer.unref();
  }
  async function showWindow() {
    windowClosed = false;
    if (quitting || !window || window.isDestroyed()) return;
    try {
      if (!hidden) {
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      }
      await recoverRenderer();
    } catch { /* Never leak a window activation rejection into handleFatal. */ }
  }
  function closeToMenuBar() {
    windowClosed = true;
    window?.hide();
    unloadWhileClosed();
  }
  function quitNow() {
    quitConfirmed = true;
    app.quit();
  }
  /** Work that loses an answer or a question when the app quits. */
  function unfinishedWork() {
    if (!controller) return [];
    const waiting = new Set(controller.sessions.waitingSessions());
    return controller.store.state.sessions.filter(session => session.kind === 'work' && (session.state === 'busy' || waiting.has(session.id)));
  }
  async function askToQuit(parent: BrowserWindow, count: number) {
    const question = quitQuestion = new AbortController();
    let response = 0;
    try {
      // The question belongs to the window. Without a visible one it would stop the whole app until it is answered.
      void showWindow();
      ({ response } = await dialog.showMessageBox(parent, {
        type: 'question', message: m('quitWithWork').replace('{0}', String(count)), detail: m('quitWithWorkDetail'),
        buttons: [m('quit'), m('keepInMenuBar'), t('취소')], defaultId: 1, cancelId: 2, signal: question.signal,
      }));
    } catch (error) {
      // An app that cannot ask must still quit.
      console.error('SwapDesk could not ask before quitting:', safeError(error));
    } finally { quitQuestion = undefined; }
    if (quitConfirmed || response === 0) quitNow();
    else if (response === 1) closeToMenuBar();
  }
  function isQueueableAppEvent(event: AppEvent) {
    return event.type !== 'state' && event.type !== 'terminal' && event.type !== 'visibility';
  }
  function sendAppEvent(event: AppEvent): boolean {
    const queueable = isQueueableAppEvent(event);
    if (quitting || !window || window.isDestroyed()) return false;
    const contents = window.webContents;
    if (!contents || contents.isDestroyed() || contents.isCrashed() || (queueable && (!rendererReady || contents.isLoadingMainFrame() || !!recoveryLoad))) {
      if (queueable) pendingAppEvent = event;
      return false;
    }
    try {
      contents.send('relay:event', event);
      if (queueable) pageUntouched = false;
      return true;
    } catch {
      if (queueable) pendingAppEvent = event;
      return false;
    }
  }
  async function activateAndSendEvent(event: AppEvent): Promise<boolean> {
    await showWindow();
    return sendAppEvent(event);
  }
  async function openSettings() {
    await activateAndSendEvent({ type: 'open-settings' });
  }
  function refreshAllFromMenu() {
    if (rendererReady && window && !window.isDestroyed() && window.isVisible()) {
      const contents = window.webContents;
      if (contents && !contents.isDestroyed() && !contents.isCrashed() && !contents.isLoadingMainFrame()) {
        if (sendAppEvent({ type: 'refresh-all' })) return;
      }
    }
    runTrayCommand(() => controller ? controller.invoke({ type: 'accounts.refresh' }) : Promise.resolve());
  }
  async function openFolder(path: string) {
    if (hidden) throw new Error('Hidden test cannot open a folder');
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
  }
  const shownNotices = new ShownNotices();
  function runTrayCommand(task: () => Promise<unknown>) {
    void Promise.resolve().then(task).catch(error => {
      if (quitting) return;
      controller?.recordFailure('작업을 완료하지 못했습니다.', error);
      const message = displayEmails(localizeMessage(safeError(error), language()), controller?.store.state.settings.hideEmails);
      if (!hidden && Notification.isSupported()) {
        try {
          const notification = new Notification({ title: m('trayActionFailed'), body: message });
          notification.once('click', () => { void showWindow().catch(() => {}); });
          notification.once('failed', () => { void showWindow().catch(() => {}); });
          shownNotices.hold(notification); notification.show();
          return;
        } catch { /* Fall back to focusing the window below. */ }
      }
      void showWindow().catch(() => {});
    });
  }
  let updateInstallation = false;
  let installationFailure: Promise<void> | undefined;
  function failInstallation(message: string) {
    if (hidden) return stopHiddenTest();
    return installationFailure ??= dialog.showMessageBox({ type: 'error', title: t('업데이트를 설치하지 못했습니다.'), message: t(message), buttons: [m('quit')] }).then(() => {}, () => {}).finally(() => {
      try { updates?.close(); } catch { /* Best-effort cleanup before exit. */ }
      app.exit(1);
    });
  }
  function runningAfterQuit() {
    if (!controller) return [];
    const { backgroundWork, home, store: { state }, terminalIntegration } = controller;
    return backgroundWorkMenu(backgroundWork, state.accounts, state.sessions, language(), (account, job) =>
      clipboard.writeText(stopBackgroundCommand(account, job, { home, terminalIntegration: terminalIntegration.status() })));
  }
  function refreshApplicationMenu(force = false) {
    if (hidden || quitting) return;
    const currentController = controller;
    const snapshot = latestTraySnapshot;
    const accounts = snapshot?.accounts ?? currentController?.store.state.accounts ?? [];
    const separationStatus = snapshot?.cliSeparation.status ?? currentController?.separationState ?? 'connected';
    const managed = separationStatus === 'connected';
    const running = runningAfterQuit();
    const appMenuSignature = JSON.stringify([language(), managed, accounts.length > 0, running]);
    if (!force && appMenuSignature === lastAppMenuSignature) return;
    lastAppMenuSignature = appMenuSignature;
    const template: Electron.MenuItemConstructorOptions[] = [
      ...(process.platform === 'darwin' ? [{
        label: app.name,
        submenu: [
          { role: 'about' as const, label: m('about') },
          { type: 'separator' as const },
          { label: t('설정'), accelerator: 'CommandOrControl+,', registerAccelerator: false, click: () => { void openSettings().catch(() => {}); } },
          { type: 'separator' as const },
          { role: 'services' as const, label: m('services') },
          { type: 'separator' as const },
          { role: 'hide' as const, label: m('hide') },
          { role: 'hideOthers' as const, label: m('hideOthers') },
          { role: 'unhide' as const, label: m('unhide') },
          { type: 'separator' as const },
          ...running,
          { role: 'quit' as const, label: m('quit') },
        ],
      }] : []),
      {
        label: m('file'),
        submenu: [
          { label: m('newSession'), accelerator: 'CommandOrControl+N', registerAccelerator: false, enabled: managed && accounts.length > 0, click: () => { void activateAndSendEvent({ type: 'new-session' }).catch(() => {}); } },
          { label: m('quickJump'), accelerator: 'CommandOrControl+K', registerAccelerator: false, click: () => { void activateAndSendEvent({ type: 'open-quick-jump' }).catch(() => {}); } },
          { type: 'separator' },
          { label: m('refreshAll'), accelerator: 'Shift+CommandOrControl+R', registerAccelerator: false, enabled: managed && accounts.length > 0, click: () => { refreshAllFromMenu(); } },
          ...(process.platform !== 'darwin' ? [
            { type: 'separator' as const },
            { label: t('설정'), accelerator: 'CommandOrControl+,', registerAccelerator: false, click: () => { void openSettings().catch(() => {}); } },
          ] : []),
        ],
      },
      {
        label: t('편집'),
        submenu: [
          { role: 'undo', label: m('undo') },
          { role: 'redo', label: m('redo') },
          { type: 'separator' },
          { role: 'cut', label: m('cut') },
          { role: 'copy', label: m('copy') },
          { role: 'paste', label: t('붙여넣기') },
          ...(process.platform === 'darwin' ? [{ role: 'pasteAndMatchStyle' as const, label: m('pasteAndMatchStyle') }] : []),
          { role: 'delete', label: m('delete') },
          { type: 'separator' },
          { role: 'selectAll', label: m('selectAll') },
        ],
      },
      {
        label: m('view'),
        submenu: [
          ...(!app.isPackaged ? [
            { role: 'reload' as const, label: m('reload') },
            { role: 'forceReload' as const, label: m('forceReload'), accelerator: 'CommandOrControl+Alt+R' },
            { role: 'toggleDevTools' as const, label: m('toggleDevTools') },
            { type: 'separator' as const },
          ] : []),
          { role: 'resetZoom', label: m('resetZoom') },
          { role: 'zoomIn', label: m('zoomIn') },
          { role: 'zoomOut', label: m('zoomOut') },
          { type: 'separator' },
          { role: 'togglefullscreen', label: m('togglefullscreen') },
        ],
      },
      {
        label: m('window'),
        role: 'windowMenu',
        submenu: [
          { role: 'minimize', label: m('minimize') },
          { role: 'zoom', label: m('zoom') },
          { role: 'close', label: t('닫기') },
          ...(process.platform === 'darwin' ? [{ type: 'separator' as const }, { role: 'front' as const, label: m('front') }] : []),
        ],
      },
      {
        label: t('도움말'),
        role: 'help',
        submenu: [
          { label: m('help'), click: () => { void activateAndSendEvent({ type: 'open-help' }).catch(() => {}); } },
          { type: 'separator' },
          { label: m('openStateFolder'), click: () => { runTrayCommand(() => openFolder(join(home, '.swapdesk'))); } },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }
  function refreshTray(force = false) {
    if (!tray || tray.isDestroyed() || quitting || !controller) return;
    try {
      const currentController = controller;
      const snapshot = latestTraySnapshot;
      const accounts = snapshot?.accounts ?? currentController.store.state.accounts;
      const sessions = snapshot && !snapshot.sessionCache?.omitted
        ? snapshot.sessions
        : currentController.store.activityCandidates();
      const cli = snapshot?.cli ?? currentController.cli;
      const active = snapshot?.active ?? currentController.store.state.active;
      const integration = snapshot?.terminalIntegration ?? currentController.terminalIntegration.status();
      const separationStatus = snapshot?.cliSeparation.status ?? currentController.separationState;
      const managed = separationStatus === 'connected';
      const canReturnNative = separationStatus !== 'detached';
      const settings = snapshot?.settings ?? currentController.store.state.settings;
      const updateView = snapshot?.updates ?? updates?.snapshot([]);
      const now = Date.now();
      const currentLanguage = language();
      const accountsById = new Map(accounts.map(account => [account.id, account]));
      const quotaSummary = (row: Account) => row.auth === 'connected' ? ` · ${trayQuota(row, now, currentLanguage)}` : '';
      const managedAccount = (provider: Provider) => {
        const account = active[provider] ? accountsById.get(active[provider]) : undefined;
        return account?.provider === provider && integration.installed && !integration.recoveryRequired
          && (integration.routingByProvider?.[provider] ?? integration.routing) === 'managed' ? account : undefined;
      };
      const title = settings.trayQuota ? trayTitle((['claude', 'codex'] as const).flatMap(provider => managedAccount(provider) ?? []), now) : '';
      const activeSessions = sessions.filter(s => s.kind === 'work' && s.archivedAt == null && !['stopped', 'error'].includes(s.state));
      const waiting = new Set(currentController.sessions.waitingSessions());
      const quotaSummaries = new Map(accounts.map(row => [row.id, quotaSummary(row)]));
      const running = runningAfterQuit();
      const signature = JSON.stringify([
        currentLanguage,
        separationStatus,
        settings.hideEmails,
        title,
        cli.claude.available,
        cli.codex.available,
        active.claude ?? null,
        active.codex ?? null,
        integration.installed,
        integration.checking ?? false,
        integration.recoveryRequired ?? false,
        integration.routing ?? null,
        integration.routingByProvider?.claude ?? null,
        integration.routingByProvider?.codex ?? null,
        updateView?.status ?? null,
        updateView?.version ?? null,
        accounts.map(a => [a.id, a.provider, a.name, a.email, a.organization, a.directory, a.auth, a.subscription, Boolean(codexAccessBlockReason(a)), quotaSummaries.get(a.id) ?? '']),
        activeSessions.map(s => [s.id, publicWorkName(s), s.accountId, s.state, waiting.has(s.id)]),
        running,
      ]);
      if (!force && signature === lastTraySignature) return;
      lastTraySignature = signature;
      const providerMenu = (provider: Provider): Electron.MenuItemConstructorOptions => {
        const providerName = provider === 'claude' ? 'Claude Code' : 'Codex';
        const rows = accounts.filter(a => a.provider === provider);
        const activeId = active[provider];
        const candidateActive = activeId ? accountsById.get(activeId) : undefined;
        const activeAccount = candidateActive?.provider === provider ? candidateActive : undefined;
        const routing = integration.routingByProvider?.[provider] ?? integration.routing;
        const isRecovery = !integration.checking && !!integration.recoveryRequired;
        const isUninstalled = !integration.checking && !integration.installed && !isRecovery;
        const isNative = !integration.checking && integration.installed && !isRecovery && routing === 'native';
        const isManagedActive = !integration.checking && !!managedAccount(provider);
        const providerCliAvailable = cli[provider].available;
        const statusLabel = isRecovery ? m('recoveryNeeded')
          : isUninstalled ? m('notInstalled')
          : isNative ? m('originalCli')
          : activeAccount ? trayAccountName(activeAccount, rows, settings.hideEmails) : m('unselected');
        const items: Electron.MenuItemConstructorOptions[] = rows.length
          ? rows.map(row => {
              const baseLabel = trayAccountName(row, rows, settings.hideEmails);
              const summary = quotaSummaries.get(row.id) ?? '';
              const disabledReason = !managed ? m('cliSeparated')
                : isRecovery ? m('recoveryNeeded')
                : !providerCliAvailable ? m('cliUnavailable')
                : row.auth === 'signed-out' ? m('signInRequired')
                : row.auth === 'unknown' ? m('uncheckedAccount')
                : row.auth === 'error' ? m('authError')
                : !row.subscription ? m('subscriptionRequired')
                : codexAccessBlockReason(row) ? m('accessBlocked')
                : undefined;
              const suffix = disabledReason ? ` (${disabledReason})` : summary;
              return {
                type: 'checkbox',
                label: `${baseLabel}${suffix}`,
                checked: isManagedActive && row.id === activeId,
                enabled: !disabledReason,
                click: () => {
                  if (!integration.installed) {
                    void activateAndSendEvent({ type: 'open-terminal-integration' }).catch(() => {});
                    return;
                  }
                  runTrayCommand(() => currentController.invoke({ type: 'terminal.select', id: row.id }));
                },
              };
            })
          : [{ label: m('noAccounts'), enabled: false }];
        items.push(
          { type: 'separator' },
          {
            label: m('turnOffIntegration'),
            enabled: canReturnNative && integration.installed && routing !== 'native',
            click: () => { runTrayCommand(() => currentController.invoke({ type: 'terminal.native', provider })); },
          },
        );
        return { label: `${providerName}: ${statusLabel}`, submenu: items };
      };
      const sessionsMenu: Electron.MenuItemConstructorOptions = {
        label: activeSessions.length ? `${m('activeSessions')} (${activeSessions.length})` : m('activeSessions'),
        submenu: activeSessions.length
          ? activeSessions.slice(0, 15).map(session => {
              const owner = accountsById.get(session.accountId);
              return {
                label: [publicWorkName(session), owner && trayAccountName(owner, accounts, settings.hideEmails), waiting.has(session.id) && t('응답 필요')].filter(Boolean).join(' · '),
                click: () => { void activateAndSendEvent({ type: 'open-session', id: session.id }).catch(() => {}); },
              };
            })
          : [{ label: m('noActiveSessions'), enabled: false }],
      };
      if (!tray || tray.isDestroyed() || quitting) return;
      tray.setTitle(title, { fontType: 'monospacedDigit' });
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: t('SwapDesk 열기'), click: () => { void showWindow().catch(() => {}); } },
        { label: m('newSession'), enabled: managed && accounts.length > 0, click: () => { void activateAndSendEvent({ type: 'new-session' }).catch(() => {}); } },
        { type: 'separator' },
        providerMenu('claude'),
        providerMenu('codex'),
        sessionsMenu,
        { type: 'separator' },
        { label: m('turnOffIntegration'), enabled: canReturnNative && integration.installed && integration.routing !== 'native', click: () => { runTrayCommand(() => currentController.invoke({ type: 'terminal.native' })); } },
        { label: m('refreshAllUsage'), enabled: managed && accounts.length > 0, click: () => { refreshAllFromMenu(); } },
        { type: 'separator' },
        ...running,
        { label: m('turnOffIntegrationAndQuit'), enabled: canReturnNative && integration.installed, click: () => { runTrayCommand(() => currentController.invoke({ type: 'terminal.nativeQuit' })); } },
        { label: m('quit'), click: () => app.quit() },
      ]));
      controller.recordOutcome('tray', '메뉴 막대의 메뉴를 갱신하지 못했습니다.');
    } catch (error) {
      // The tray can disappear during shutdown or a display change.
      if (quitting || !tray || tray.isDestroyed()) return;
      lastTraySignature = undefined;
      controller.recordOutcome('tray', '메뉴 막대의 메뉴를 갱신하지 못했습니다.', error);
    }
  }
  function scheduleMenuAndTrayRefresh() {
    if (quitting || menuRefreshImmediate) return;
    if (hidden && (!tray || tray.isDestroyed())) return;
    menuRefreshImmediate = setImmediate(() => {
      menuRefreshImmediate = undefined;
      if (quitting) return;
      refreshApplicationMenu();
      refreshTray();
    });
  }
  function repeat(callback: () => void, milliseconds: number) { const timer = setInterval(() => { if (!quitting) callback(); }, milliseconds); timer.unref(); timers.add(timer); }
  const installed = app.isPackaged && !testRoot;
  const dataDirectory = join(home, '.swapdesk');
  readiness = installed ? installationReadback(process.argv, dataDirectory, app.getVersion()) : undefined;
  app.on('second-instance', (_, argv) => {
    if (!installed || !installationNonce(argv)) void showWindow().catch(() => {});
  });
  const showDataFolder = () => openFolder(dataDirectory).catch(error =>
    dialog.showMessageBox({ type: 'error', title: t('저장 폴더를 열지 못했습니다.'), message: displayPath(dataDirectory, home), detail: localizeMessage(safeError(error), language()), buttons: [t('닫기')] }));
  // The controller constructor also reports a failed terminal fallback next to the state error.
  const unreadState = (error: unknown): StateReadError | undefined => [error, ...(error instanceof AggregateError ? error.errors : [])].find(item => item instanceof StateReadError);
  /** Asks what to do with a state that cannot be read. Returns nothing when the user quits. */
  async function openController(create: () => Controller) {
    for (;;) {
      try { return create(); }
      catch (error) {
        const failure = unreadState(error);
        const recovery = failure && !readiness && stateRecovery(failure, { home, directory: dataDirectory, language: firstLanguage, folders: () => {
          const roots = new ProfileRoots(home, dataDirectory, join(__dirname, 'launcher.cjs'));
          return (['claude', 'codex'] as const).flatMap(provider => roots.removedProfiles(provider, []).map(profile => profile.directory));
        } });
        if (!recovery) throw error;
        const { apply, ...text } = recovery, { response } = await dialog.showMessageBox({ type: 'error', ...text, defaultId: 2, cancelId: 2 });
        if (quitting) return;
        if (response === 2) { app.quit(); return; }
        if (response === 0) apply();
        else await showDataFolder();
      }
    }
  }
  app.whenReady().then(async () => {
      if (quitting) return;
      // macOS announces a logout, restart or shutdown before it tells each app to quit. A question would hold that up.
      powerMonitor.on('shutdown', () => { quitConfirmed = true; quitQuestion?.abort(); });
      // Electron sets its own signal handlers just before it is ready, and those quit like ⌘Q.
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, quitNow);
      // Earlier versions left these folders, and Chromium does not remove them.
      for (const name of ['GPUCache', 'GraphiteDawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache'])
        void rm(join(app.getPath('userData'), name), { recursive: true, force: true })
          .catch(error => console.error('SwapDesk could not remove an old shader cache:', safeError(error)));
      updates = await (options.updatesFactory ?? createNativeAppUpdates)();
      updates.subscribe(() => {
        if (updateInstallation && updates?.snapshot([]).status === 'error') {
          void failInstallation('업데이트 검증을 완료하지 못했습니다. 앱을 다시 열어 재시도하세요.')?.catch(() => {});
        }
      });
      if (quitting) { updates.close(); return; }
      controller = await openController(() => new Controller(home, dataDirectory, {
        appVersion: app.getVersion(), updates, firstLanguage,
        quit: () => { setImmediate(() => app.quit()); },
        launcherEntry: join(__dirname, 'launcher.cjs'),
        deviceTestLoopback: !!testRoot,
        codexHome: testRoot ? undefined : process.env.CODEX_HOME,
        terminalAccessibilitySupported: () => app.isAccessibilitySupportEnabled(),
        isDarkMode: () => nativeTheme.shouldUseDarkColors,
        copyText: async text => clipboard.writeText(text),
        readText: async () => clipboard.readText(),
        pickUsageCsvPath: async () => {
          const parent = window && !window.isDestroyed() ? window : undefined;
          const dialogOptions: Electron.SaveDialogOptions = {
            title: t('사용량 CSV 저장'), defaultPath: 'SwapDesk-usage.csv', filters: [{ name: 'CSV', extensions: ['csv'] }],
          };
          const result = await (parent ? dialog.showSaveDialog(parent, dialogOptions) : dialog.showSaveDialog(dialogOptions));
          return result.canceled || !result.filePath ? null : result.filePath;
        },
        openFolder,
        openLink: async url => { if (hidden) throw new Error('Hidden test cannot open a browser'); await shell.openExternal(url); },
        showItemInFolder: path => { if (hidden) throw new Error('Hidden test cannot open a folder'); shell.showItemInFolder(path); },
        pickDirectory: async () => {
          const parent = window && !window.isDestroyed() ? window : undefined;
          const dialogOptions: Electron.OpenDialogOptions = { properties: ['openDirectory'], title: t('프로젝트 폴더 선택') };
          const result = await (parent ? dialog.showOpenDialog(parent, dialogOptions) : dialog.showOpenDialog(dialogOptions));
          return result.canceled ? null : result.filePaths[0];
        },
        pickExecutable: async provider => {
          const parent = window && !window.isDestroyed() ? window : undefined;
          const dialogOptions: Electron.OpenDialogOptions = { properties: ['openFile', 'showHiddenFiles'], title: m('chooseExecutable').replace('{0}', provider === 'claude' ? 'Claude Code' : 'Codex') };
          const result = await (parent ? dialog.showOpenDialog(parent, dialogOptions) : dialog.showOpenDialog(dialogOptions));
          return result.canceled ? null : result.filePaths[0];
        },
        launchAtLoginStatus: () => {
          const { openAtLogin, status } = app.getLoginItemSettings();
          // Registrations made through the older macOS API have no status.
          return openAtLogin ? 'enabled' : status || 'not-registered';
        },
        setLaunchAtLogin: enabled => app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: app.isPackaged ? [] : [app.getAppPath()] }),
      }, event => {
        if (event.type === 'state') {
          latestTraySnapshot = event.snapshot;
          scheduleMenuAndTrayRefresh();
          checkWork?.();
        }
        sendAppEvent(event);
      }, app.isPackaged ? join(process.resourcesPath, 'design') : join(__dirname, '../resources/design')));
      if (!controller) return;
      const currentController = controller;
      const initialMode = currentController.appearance.value.mode;
      nativeTheme.themeSource = initialMode;
      nativeTheme.on('updated', onThemeUpdated);
      refreshApplicationMenu();
      windowClosed = !!readiness;
      window = new BrowserWindow({
        // Background installation still accepts a later Dock or tray activation.
        show: !hidden && !readiness,
        // Electron keeps the last size and place in its own file, and moves a window that no display would show back into view.
        ...(hidden ? { focusable: false, skipTaskbar: true, paintWhenInitiallyHidden: true } : { name: 'main', windowStatePersistence: true }),
        width: 1380, height: 940, minWidth: 980, minHeight: 700, title: 'SwapDesk', backgroundColor: resolvedBackgroundColor(initialMode), titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 20, y: 22 },
        webPreferences: { ...(hidden && { backgroundThrottling: false }), preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-frame-navigate', event => {
        if (event.isMainFrame && event.url.split('#', 1)[0] === documentUrl) return;
        event.preventDefault();
      });
      window.webContents.on('will-redirect', event => event.preventDefault());
      const publishVisibility = () => {
        if (quitting || !window || window.isDestroyed()) return;
        const contents = window.webContents;
        if (!contents || contents.isDestroyed() || contents.isCrashed()) return;
        const visible = window.isVisible() && !window.isMinimized();
        currentController.sessions.setWindowVisible(visible);
        sendAppEvent({ type: 'visibility', visible });
      };
      window.on('show', publishVisibility); window.on('hide', publishVisibility);
      window.on('minimize', publishVisibility); window.on('restore', publishVisibility);
      window.webContents.on('did-finish-load', () => {
        intentionalCrashReset = false;
        publishVisibility();
      });
      currentController.sessions.watchTerminals([]);
      let firstRead!: () => void;
      const read = new Promise<void>(resolve => { firstRead = resolve; });
      const resetRendererReady = () => {
        rendererReady = false;
        if (pendingEventTimer) { clearTimeout(pendingEventTimer); pendingEventTimer = undefined; }
      };
      window.webContents.on('did-navigate', () => { resetRendererReady(); pageUntouched = true; currentController.sessions.watchTerminals([]); });
      window.webContents.on('input-event', (_event, { type }) => {
        if (!/^(?:mouse(?:Move|Enter|Leave)|rawKeyDown|keyDown|keyUp|char)$/.test(type)) pageUntouched = false;
      });
      window.webContents.on('before-input-event', (_event, { type, key, code, meta }) => {
        // Switching apps or closing the window from the keyboard does not change the page.
        if (type === 'keyDown' && key !== 'Meta' && !(meta && code === 'KeyW')) pageUntouched = false;
      });
      window.webContents.on('destroyed', () => { resetRendererReady(); currentController.sessions.watchTerminals([]); });
      let unresponsive = false;
      let unresponsiveDialog: Promise<void> | undefined;
      window.webContents.on('responsive', () => { unresponsive = false; });
      window.webContents.on('unresponsive', () => {
        unresponsive = true;
        if (hidden || quitting || !window || window.isDestroyed() || !window.isVisible() || recoveryLoad || unresponsiveDialog) return;
        const target = window;
        unresponsiveDialog = dialog.showMessageBox(target, {
          type: 'warning',
          title: 'SwapDesk',
          message: m('unresponsiveTitle'),
          detail: m('unresponsiveDetail'),
          buttons: [m('wait'), t('다시 불러오기')],
          defaultId: 0,
          cancelId: 0,
        }).then(({ response }) => {
          if (response === 1 && unresponsive && !quitting && window === target && !target.isDestroyed()) {
            unresponsive = false;
            void recoverRenderer(true, true).catch(() => {});
          }
        }).catch(() => {}).finally(() => { unresponsiveDialog = undefined; });
      });
      window.webContents.on('render-process-gone', (_event, details) => {
        unresponsive = false;
        resetRendererReady();
        currentController.sessions.watchTerminals([]);
        if (intentionalCrashReset) {
          intentionalCrashReset = false;
          return;
        }
        readiness?.('failed');
        if (details.reason === 'clean-exit') return;
        crashCount = recoveredAt !== undefined && performance.now() - recoveredAt >= 30_000 ? 1 : crashCount + 1;
        recoveredAt = undefined;
        if (!quitting && !hidden && window && !window.isDestroyed() && window.isVisible()) {
          void recoverRenderer(true).catch(() => {});
        }
      });
      window.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
      const verifyFrame = (event: Electron.IpcMainInvokeEvent) => {
        if (quitting) throw new Error('앱이 종료 중입니다.');
        if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url.split('#', 1)[0] !== documentUrl) throw new Error('허용되지 않은 요청입니다.');
      };
      ipcMain.handle('relay:terminal-streams', (event, selection: unknown) => {
        verifyFrame(event);
        currentController.sessions.watchTerminals(terminalStreams.parse(selection));
        return true;
      });
      ipcMain.handle('relay:command', async (event, command, knownSessions) => {
        verifyFrame(event);
        try {
          if ((hidden && command?.type === 'app.restart') || (blockUpdates && typeof command?.type === 'string' && command.type.startsWith('updates.')))
            throw new Error('Hidden test cannot restart or update the app');
          const rawResult = await currentController.invoke(command, knownSessions);
          const value = (command.type === 'analytics.get' || command.type === 'analytics.collect') && isValidatedAnalyticsReport(rawResult)
            ? rawResult
            : unwrapCommandResult(command, { ok: true, value: rawResult }, knownSessions);
          if (command.type === 'snapshot') {
            firstRead();
            if (!quitting) readiness?.(currentController.store.writable ? 'snapshot' : 'failed');
            if (crashCount && recoveredAt === undefined) recoveredAt = performance.now();
            if (!rendererReady) {
              rendererReady = true;
              if (pendingAppEvent && !quitting) {
                const queued = pendingAppEvent;
                pendingAppEvent = undefined;
                if (pendingEventTimer) clearTimeout(pendingEventTimer);
                pendingEventTimer = setTimeout(() => {
                  pendingEventTimer = undefined;
                  if (!quitting && rendererReady && !pendingAppEvent) sendAppEvent(queued);
                }, 50);
                pendingEventTimer.unref();
              }
            }
          }
          if (command.type === 'appearance.update') syncTheme();
          if (command.type === 'settings.update') scheduleMenuAndTrayRefresh();
          if (command.type === 'updates.install') setImmediate(() => { updateInstallation = true; quitNow(); });
          if (!hidden && (command.type === 'app.restart' || command.type === 'separation.reconnect.apply')) setImmediate(() => { app.relaunch(relaunchOptions); quitNow(); });
          return { ok: true, value };
        } catch (error) {
          if (command?.type === 'appearance.update') syncTheme();
          const failure = operationError(error);
          return { ok: false, error: { ...failure, message: localizeMessage(failure.message, currentController.store.state.settings.language) } };
        }
      });
      window.on('close', event => { if (!quitting) { event.preventDefault(); if (currentController.store.state.settings.closeToTray) closeToMenuBar(); else app.quit(); } });
      app.on('activate', () => { void showWindow().catch(() => {}); });
      app.on('accessibility-support-changed', () => { if (!quitting) currentController.changed(); });
      const loaded = window.loadURL(documentUrl);
      void loaded.catch(() => {});
      // The window stays blank until this process lets the page open, so the checks of local CLIs and recovery start after the page read its state.
      // A page that fails, crashes or asks for nothing holds them up for five seconds at most.
      await Promise.race([read, loaded.then(() => read, () => {}), delay(5000)]);
      await nextTurn(); // The answer to the page leaves first.
      if (quitting || window.isDestroyed()) return;
      await currentController.init();
      if (currentController.managedWorkEnabled) currentController.analytics.start();
      if (quitting || window.isDestroyed()) return;
      await loaded;
      if (quitting || window.isDestroyed()) return;
      if (!hidden) {
        const icon = nativeImage.createFromPath(join(__dirname, '../resources/trayTemplate.png'));
        if (!icon.isEmpty()) {
          icon.setTemplateImage(true);
          tray = new Tray(icon);
          tray.setToolTip('SwapDesk');
          refreshTray(true);
          if (process.platform !== 'darwin') {
            tray.on('click', () => { void showWindow().catch(() => {}); });
          }
        }
      }
      if (!blockUpdates) updates.start();
      repeat(() => { if (currentController.managedWorkEnabled) void currentController.pollSessions(); }, 2000);
      repeat(() => { if (currentController.sessions.terminals.size) void currentController.pollBackgroundWork(); }, 5000);
      repeat(() => { void currentController.pollDevices().catch(() => {}); }, 10000);
      repeat(() => { void currentController.refreshAll().catch(() => {}); }, 300000);
      currentController.keepStateCopy(); repeat(() => currentController.keepStateCopy(), 3600000);
      void currentController.refreshAll('startup').catch(() => {});
      const tick = () => {
        if (quitting) return;
        void currentController.scheduleTick();
        void currentController.cleanupTick();
        void currentController.pollBackgroundWork();
      };
      void currentController.pollBackgroundWork(); repeat(tick, 15000); resumeTick = tick; powerMonitor.on('resume', tick);
      if (hidden) return;
      const reminders = new CreditReminders(), quotaAlerts = new QuotaAlerts(), workAlerts = new WorkAlerts();
      const showNotice = (key: string, failure: string, text: { title: string; body: string }, open: () => Promise<unknown>, undelivered?: () => void) => {
        const notification = new Notification(text);
        notification.once('click', () => { void open().catch(() => {}); });
        notification.once('show', () => { currentController.recordOutcome(key, failure); });
        notification.once('failed', (_event, error) => {
          undelivered?.();
          currentController.recordOutcome(key, failure, new Error(error));
        });
        shownNotices.hold(notification); notification.show();
        return () => notification.close();
      };
      const checkCredits = () => {
        const failure = '리셋권 만료 알림을 표시하지 못했습니다.';
        try {
          reminders.check(currentController.store.state.accounts, Date.now(), ({ single, manual, server }, undelivered) => {
            const title = single
              ? t(manual ? '{0} · 리셋권 메모 만료 예정' : '{0} · 리셋권 만료 예정', [single.accountName])
              : t('24시간 이내 만료 예정');
            const body = single
              ? (server && single.title === 'Codex 리셋권'
                ? m('singleCodexCreditExpiring')
                : t('{0}의 유효기간이 하루 이내로 남았습니다.', [single.title]))
              : t('서버 리셋권 {0}개 · 메모 {1}개', [server, manual]);
            showNotice('reminder', failure, { title, body }, () => activateAndSendEvent({ type: 'show-expiring-credits' }), undelivered);
          });
        } catch (error) { currentController.recordOutcome('reminder', failure, error); }
      };
      const checkQuotas = () => {
        const failure = '한도 알림을 표시하지 못했습니다.', { accounts, settings } = currentController.store.state;
        try {
          quotaAlerts.check(accounts, Date.now(), settings.quotaAlerts ? (alert, undelivered) => {
            const affected = new Set([...alert.low, ...alert.reset].map(limit => limit.accountId)), [id] = affected;
            showNotice('quota-alert', failure, quotaAlertText(alert, language()),
              () => activateAndSendEvent(affected.size === 1 ? { type: 'open-account', id } : { type: 'show-accounts' }), undelivered);
          } : undefined);
        } catch (error) { currentController.recordOutcome('quota-alert', failure, error); }
      };
      checkWork = () => {
        if (quitting) return;
        const failure = '작업 알림을 표시하지 못했습니다.', { sessions, store } = currentController, { accounts, settings } = store.state;
        try {
          workAlerts.check(store.state.sessions, new Set(sessions.waitingSessions()), id => sessions.unfinishedRequest(id), performance.now(), settings.workAlerts && Notification.isSupported() ? ({ kind, sessionId }) => {
            if (window?.isFocused() && sessions.shown(sessionId)) return;
            const session = store.state.sessions.find(row => row.id === sessionId)!;
            const account = accounts.find(row => row.id === session.accountId);
            return showNotice('work-alert', failure, workAlertText(kind, publicWorkName(session), account ? noticeAccountName(account, accounts) : t('제거된 계정'), language()),
              () => activateAndSendEvent({ type: 'open-session', id: sessionId }));
          } : undefined);
        } catch (error) { currentController.recordOutcome('work-alert', failure, error); }
      };
      repeat(() => {
        // A shown limit can expire or reset without any state change.
        scheduleMenuAndTrayRefresh();
        if (!Notification.isSupported()) return;
        checkCredits(); checkQuotas();
      }, 60000);
      readiness?.(currentController.store.writable && !window.webContents.isCrashed() ? 'initialized' : 'failed');
      if (windowClosed) unloadWhileClosed();
    }).catch(async error => {
      if (hidden) return stopHiddenTest();
      try {
        if (readiness) {
          readiness('failed');
          console.error('SwapDesk could not complete background installation startup.');
        } else if (!quitting) {
          const kind = unreadState(error)?.kind;
          const detail = kind === 'newer' || kind === 'unavailable' ? unopenedStateAdvice(kind, language()) : t('저장 파일과 계정 폴더는 보존됩니다. 저장 폴더에서 원본을 확인하거나 앱을 다시 시작하세요.');
          const result = await dialog.showMessageBox({ type: 'error', title: t('SwapDesk를 시작하지 못했습니다.'), message: localizeMessage(safeError(error), language()).replaceAll(`${home}/`, '~/'), detail, buttons: [t('저장 폴더 열기'), t('다시 시작'), t('터미널 연동 끄고 종료')], defaultId: 2, cancelId: 2 });
          if (result.response === 0) await showDataFolder();
          if (result.response === 1) app.relaunch(relaunchOptions);
          if (result.response === 2) nativeQuitRequested = true;
        }
      } catch (dialogError) {
        console.error('SwapDesk startup error handling failed:', safeError(dialogError));
      } finally {
        app.quit();
      }
    });
  let postInstallTimer: ReturnType<typeof setTimeout> | undefined;
  app.on('will-quit', () => {
    if (postInstallTimer) { clearTimeout(postInstallTimer); postInstallTimer = undefined; }
  });
  app.on('before-quit', event => {
    const interrupted = quitting ? [] : unfinishedWork();
    if (interrupted.length && !quitConfirmed && window && !window.isDestroyed()) {
      event.preventDefault();
      if (!quitQuestion) void askToQuit(window, interrupted.length);
      return;
    }
    quitting = true;
    if (drained) return;
    event.preventDefault();
    if (drain) return;
    if (!updateInstallation) {
      try { updates?.close(); } catch { /* Best-effort cleanup before shutdown. */ }
    }
    clearRuntimeHooks();
    const watchdog = setTimeout(() => {
      console.error('SwapDesk 종료 대기 시간이 초과되어 강제 종료합니다.');
      try { updates?.close(); } catch { /* Best-effort cleanup before exit. */ }
      forceCleanupOwnedProcesses();
      app.exit(1);
    }, 14_000);
    watchdog.unref();
    drain = (async () => {
      const failures: unknown[] = [];
      if (interrupted.length) {
        try { controller?.store.log('앱을 종료해 답변 중이거나 응답을 기다리던 작업이 중단됐습니다.', 'error', undefined, workLines(interrupted)); }
        catch (error) { console.error('SwapDesk could not record the interrupted work:', safeError(error)); }
      }
      try { await nativeRouting.settled(); if (nativeQuitRequested) nativeRouting.setMode('native'); else nativeRouting.suspend(); }
      catch (error) { if (nativeQuitRequested) nativeQuitFailure = error; failures.push(error); }
      const shutdownStandalone = () => {
        let cap: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([
          Promise.resolve().then(() => shutdownChildren()),
          new Promise<void>((_, reject) => {
            cap = setTimeout(() => reject(new Error('보조 CLI 작업 종료 확인 시간이 초과되었습니다.')), 3_000);
            cap.unref();
          }),
        ]).finally(() => { if (cap) clearTimeout(cap); });
      };
      const results = await Promise.allSettled([
        Promise.resolve().then(() => controller?.shutdown()),
        shutdownStandalone(),
      ]);
      for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
      if (failures.length) throw new AggregateError(failures, 'CLI 전환 또는 진행 중인 작업의 종료를 확인하지 못했습니다.');
      if (updateInstallation && updates) {
        // Keep before-quit guarded until the native installer has verified the ZIP.
        updates.install();
        drained = true;
        clearTimeout(watchdog);
        postInstallTimer = setTimeout(() => {
          postInstallTimer = undefined;
          try { updates?.close(); } catch { /* Best-effort cleanup before exit. */ }
          app.exit(1);
        }, 30_000);
        postInstallTimer.unref();
      } else {
        clearTimeout(watchdog);
        try { updates?.close(); } catch { /* Best-effort cleanup before exit. */ }
        drained = true;
        app.quit();
      }
    })().catch(async error => {
      clearTimeout(watchdog);
      try { updates?.close(); } catch { /* Best-effort cleanup before exit. */ }
      if (updateInstallation) {
        try {
          await failInstallation('진행 중인 작업의 종료 또는 업데이트 준비를 확인하지 못했습니다. 앱을 다시 열어 재시도하세요.');
          return;
        } catch { /* Fall through to exit below. */ }
      }
      else {
        console.error('SwapDesk 종료를 확인하지 못했습니다:', safeError(error));
        controller?.recordFailure('앱 종료를 마치지 못했습니다.', error);
        forceCleanupOwnedProcesses();
        if (nativeQuitFailure && !hidden) await dialog.showMessageBox({
          type: 'error', title: t('터미널 연동을 끄지 못했습니다.'), message: localizeMessage(safeError(nativeQuitFailure), language()),
          detail: t('앱을 다시 열면 새 터미널이 SwapDesk 계정으로 실행될 수 있습니다. 앱을 열어 터미널 연동에서 ‘터미널 연동 끄기’를 다시 누르세요.'), buttons: [m('quit')],
        }).catch(() => {});
      }
      forceCleanupOwnedProcesses();
      app.exit(1);
    });
  });
  if (!app.isPackaged && process.env.SWAPDESK_DEV_URL === 'http://127.0.0.1:5178' && process.channel) {
    const quitCommand = z.object({ type: z.literal('swapdesk.dev.quit') }).strict();
    process.on('message', command => { if (quitCommand.safeParse(command).success) quitNow(); });
    process.on('disconnect', quitNow);
    if (!process.connected) quitNow();
  }
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

}
