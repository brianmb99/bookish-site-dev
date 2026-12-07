// connect_router.js — /connect, where an assistant sends the user to approve
// the Bookish connector (docs/ASSISTANT_CONNECTOR_DESIGN.md §2.1). Works like
// the invite link (friends_router.js): capture the sealed request from the
// fragment, clean the URL, sign in if needed, then open the consent dialog.

import * as tarnService from './tarn_service.js';

const STASH_KEY = 'bookish.pendingConnect';
const REQUEST_RE = /^[A-Za-z0-9_-]{40,16384}$/;
const STASH_TTL_MS = 15 * 60 * 1000;

let _captured = false;

function storage(win) {
  try { return win.sessionStorage; } catch { return null; }
}

/** The pending request, or null (missing, malformed or older than 15 minutes). */
export function readPendingConnect(win = window) {
  try {
    const p = JSON.parse(storage(win)?.getItem(STASH_KEY) || 'null');
    if (!p || typeof p.request !== 'string' || !REQUEST_RE.test(p.request)) return null;
    if (!(Date.now() - p.at < STASH_TTL_MS)) { clearPendingConnect(win); return null; }
    return p;
  } catch {
    return null;
  }
}

function writePendingConnect(p, win = window) {
  try { storage(win)?.setItem(STASH_KEY, JSON.stringify(p)); } catch { /* private mode */ }
}

export function clearPendingConnect(win = window) {
  try { storage(win)?.removeItem(STASH_KEY); } catch { /* ignore */ }
}

/** /connect#r=<sealed request> → stash it and clean the URL to '/'. */
export function captureConnectFromUrl(win = window) {
  if (_captured) return;
  _captured = true;
  const { pathname, hash } = win.location;
  if (pathname.replace(/\/+$/, '') !== '/connect') return;
  const request = new URLSearchParams(hash.replace(/^#/, '')).get('r');
  if (request && REQUEST_RE.test(request)) writePendingConnect({ request, at: Date.now() }, win);
  try { win.history.replaceState(null, '', '/'); } catch { /* the stash is the bridge */ }
}

/**
 * Open the consent dialog if a request is pending and the user is signed in.
 * Call after each auth change; `freshAuth` marks a sign-in or account
 * creation that just happened inside this flow (Allow then skips the
 * password check, like creating a key right after signing in).
 */
export async function maybeOpenPendingConnect({ freshAuth = false } = {}) {
  const pending = readPendingConnect();
  if (!pending || !tarnService.isLoggedIn()) return;
  if (freshAuth && pending.promptedAt) writePendingConnect({ ...pending, freshAuthAt: Date.now() });
  try {
    const mod = await import('../components/connect_assistant_modal.js');
    await mod.openConnectAssistantModal(readPendingConnect() || pending);
  } catch (err) {
    console.error('[Bookish:Connect] failed to open the consent dialog:', err);
  }
}

/** Signed out with a pending request: open the sign-in sheet; the dialog follows sign-in. */
export async function maybePromptSignInForConnect() {
  if (tarnService.isLoggedIn()) return false;
  const pending = readPendingConnect();
  if (!pending) return false;
  const accountUI = await waitForAccountUI(3000);
  if (!accountUI?.openAccountModal) return false;
  writePendingConnect({ ...pending, promptedAt: Date.now() });
  try {
    await accountUI.openAccountModal('signin');
    return true;
  } catch (err) {
    console.warn('[Bookish:Connect] failed to open sign-in:', err?.message || err);
    return false;
  }
}

function waitForAccountUI(timeoutMs) {
  if (window.accountUI) return Promise.resolve(window.accountUI);
  return new Promise(resolve => {
    const start = Date.now();
    const tick = () => {
      if (window.accountUI) return resolve(window.accountUI);
      if (Date.now() - start > timeoutMs) return resolve(null);
      setTimeout(tick, 100);
    };
    tick();
  });
}

export function _resetForTest() { _captured = false; }
