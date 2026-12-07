export const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
// Chrome holds back a worker that called skipWaiting() while the outgoing
// worker still has fetch events open (for up to five minutes). sw.js caps how
// long it waits for response headers; past this we stop showing "Updating..."
// and let the user try again.
export const TAKEOVER_TIMEOUT_MS = 20000;
export const RELOAD_STALL_MS = 10000;
export const RETRY_RELOAD_MS = 3000;

function noop() {}

function getDefaultWindow() {
  return typeof window !== 'undefined' ? window : null;
}

function getDefaultNavigator() {
  return typeof navigator !== 'undefined' ? navigator : null;
}

/**
 * Register the service worker and surface waiting updates without surprising
 * the user. A new worker waits by default; we only ask it to skip waiting
 * after the user accepts the refresh action.
 *
 * refresh() returns a promise that only settles if the update did not finish:
 * it resolves to { ok: false, reason } so the caller can offer a retry. On
 * success the page reloads and the promise never settles. If an update the
 * user gave up on takes control later, onUpdateReady fires again instead of
 * reloading under them.
 */
export function initPwaUpdateManager(options = {}) {
  const windowRef = options.windowRef || getDefaultWindow();
  const navigatorRef = options.navigatorRef || getDefaultNavigator();
  const serviceWorker = navigatorRef?.serviceWorker;
  if (!windowRef || !serviceWorker) return null;

  const serviceWorkerUrl = options.serviceWorkerUrl || './sw.js';
  const updateIntervalMs = options.updateIntervalMs ?? UPDATE_CHECK_INTERVAL_MS;
  const takeoverTimeoutMs = options.takeoverTimeoutMs ?? TAKEOVER_TIMEOUT_MS;
  const reloadStallMs = options.reloadStallMs ?? RELOAD_STALL_MS;
  const retryReloadMs = options.retryReloadMs ?? RETRY_RELOAD_MS;
  const onUpdateReady = options.onUpdateReady || noop;
  const onError = options.onError || ((err) => console.warn('SW registration failed:', err));
  const setTimer = (fn, ms) => (windowRef.setTimeout ? windowRef.setTimeout(fn, ms) : setTimeout(fn, ms));
  const clearTimer = (id) => (windowRef.clearTimeout ? windowRef.clearTimeout(id) : clearTimeout(id));

  let registration = null;
  let intervalId = null;
  let promptedWorker = null;
  let refreshAccepted = false;
  let pendingRefresh = null;
  let unfinishedRefresh = false;
  const trackedWorkers = new Set();

  const hasController = () => Boolean(serviceWorker.controller);

  const releaseWorker = (pending) => {
    pending.worker?.removeEventListener?.('statechange', pending.onStateChange);
    pending.worker = null;
  };

  const clearPendingTimers = (pending) => {
    if (pending.takeoverTimer !== null) clearTimer(pending.takeoverTimer);
    if (pending.stallTimer !== null) clearTimer(pending.stallTimer);
    pending.takeoverTimer = null;
    pending.stallTimer = null;
  };

  const giveUp = (pending, reason) => {
    if (pendingRefresh !== pending) return;
    pendingRefresh = null;
    refreshAccepted = false;
    unfinishedRefresh = true;
    clearPendingTimers(pending);
    releaseWorker(pending);
    pending.resolve({ ok: false, reason });
  };

  // At most one reload per accepted refresh, and only after the user asked
  // for it, so a new worker taking control can never cause a reload loop.
  const reload = (pending) => {
    if (pendingRefresh !== pending || pending.reloading) return;
    pending.reloading = true;
    clearPendingTimers(pending);
    releaseWorker(pending);
    try {
      windowRef.location?.reload?.();
    } catch (err) {
      onError(err);
    }
    pending.stallTimer = setTimer(() => giveUp(pending, 'reload-stalled'), reloadStallMs);
  };

  const activateWorker = (pending, worker) => {
    releaseWorker(pending);
    pending.worker = worker;
    worker.addEventListener?.('statechange', pending.onStateChange);
    try {
      worker.postMessage('SKIP_WAITING');
    } catch (err) {
      onError(err);
      giveUp(pending, 'message-failed');
    }
  };

  const refresh = () => {
    if (pendingRefresh) return pendingRefresh.promise;

    const pending = {
      worker: null,
      reloading: false,
      takeoverTimer: null,
      stallTimer: null,
      onStateChange: null,
      resolve: noop,
      promise: null,
    };
    pending.promise = new Promise((resolve) => { pending.resolve = resolve; });
    pending.onStateChange = () => {
      const worker = pending.worker;
      if (!worker) return;
      if (worker.state === 'activated') {
        reload(pending);
      } else if (worker.state === 'redundant') {
        // A newer build can replace the accepted one while it waits.
        const next = registration?.waiting;
        if (next && next !== worker) activateWorker(pending, next);
        else reload(pending);
      }
    };
    const retrying = unfinishedRefresh;
    pendingRefresh = pending;
    refreshAccepted = true;
    unfinishedRefresh = false;

    const worker = registration?.waiting;
    if (!worker) {
      reload(pending);
      return pending.promise;
    }
    activateWorker(pending, worker);
    // Still blocked after a full wait. This page's own requests can be what
    // keeps the old worker busy, so cancel them and let the new worker take
    // over while we're still here (controllerchange then reloads as usual).
    // Reloading straight away races Chrome: the navigation can reach the old
    // worker first and restart it, leaving the new page on the old version
    // with the update stuck waiting. Reload anyway if the stop didn't help.
    if (retrying && pendingRefresh === pending) {
      try {
        windowRef.stop?.();
      } catch (err) {
        onError(err);
      }
      if (pendingRefresh === pending && !pending.reloading) {
        pending.takeoverTimer = setTimer(() => reload(pending), retryReloadMs);
      }
      return pending.promise;
    }
    if (pendingRefresh === pending) {
      pending.takeoverTimer = setTimer(() => giveUp(pending, 'takeover-timeout'), takeoverTimeoutMs);
    }
    return pending.promise;
  };

  const notifyWaitingUpdate = (reg) => {
    if (!reg?.waiting || !hasController() || promptedWorker === reg.waiting) return;
    promptedWorker = reg.waiting;
    onUpdateReady({
      registration: reg,
      worker: reg.waiting,
      refresh,
    });
  };

  const trackInstallingWorker = (reg, worker) => {
    if (!worker || trackedWorkers.has(worker)) return;
    trackedWorkers.add(worker);
    worker.addEventListener?.('statechange', () => {
      if (worker.state === 'installed') notifyWaitingUpdate(reg);
      if (worker.state !== 'installing') trackedWorkers.delete(worker);
    });
  };

  const watchRegistration = (reg) => {
    notifyWaitingUpdate(reg);
    // The browser may have started installing an update before we registered.
    trackInstallingWorker(reg, reg.installing);
    reg.addEventListener?.('updatefound', () => trackInstallingWorker(reg, reg.installing));
  };

  const checkForUpdates = async () => {
    if (!registration?.update) return undefined;
    try {
      const result = await registration.update();
      notifyWaitingUpdate(registration);
      return result;
    } catch (err) {
      onError(err);
      return undefined;
    }
  };

  const register = async () => {
    try {
      registration = await serviceWorker.register(serviceWorkerUrl);
      watchRegistration(registration);
      await checkForUpdates();
      if (updateIntervalMs > 0 && windowRef.setInterval) {
        intervalId = windowRef.setInterval(() => { checkForUpdates(); }, updateIntervalMs);
      }
    } catch (err) {
      onError(err);
    }
  };

  const onControllerChange = () => {
    if (!refreshAccepted) {
      if (unfinishedRefresh && serviceWorker.controller) {
        unfinishedRefresh = false;
        promptedWorker = serviceWorker.controller;
        onUpdateReady({ registration, worker: serviceWorker.controller, refresh });
      }
      return;
    }
    reload(pendingRefresh);
  };

  windowRef.addEventListener?.('load', register, { once: true });
  serviceWorker.addEventListener?.('controllerchange', onControllerChange);

  return {
    checkForUpdates,
    destroy: () => {
      if (intervalId !== null && windowRef.clearInterval) windowRef.clearInterval(intervalId);
      if (pendingRefresh) {
        clearPendingTimers(pendingRefresh);
        releaseWorker(pendingRefresh);
        pendingRefresh = null;
      }
      serviceWorker.removeEventListener?.('controllerchange', onControllerChange);
    },
    getRegistration: () => registration,
    refresh,
  };
}
