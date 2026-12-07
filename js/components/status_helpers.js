import { debugLog } from '../core/debug_log.js';

export const STATUS_TOAST_ID = 'bookishStatusToast';
export const CELEBRATION_TOAST_ID = 'celebrationToast';
export const MARK_READ_UNDO_MS = 5500;
export const STATUS_TOAST_STYLE = 'position:fixed;top:calc(var(--header-height) + env(safe-area-inset-top) + 8px);left:50%;transform:translateX(-50%);z-index:9001;';

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function getDocument(documentRef) {
  return documentRef || globalThis.document;
}

export function removeExistingToast(documentRef) {
  getDocument(documentRef)?.getElementById(STATUS_TOAST_ID)?.remove();
}

// The first-book toast (#celebrationToast in index.html) sits in the same
// fixed slot, so a newer status toast replaces it rather than stacking on it.
function hideCelebrationToast(doc) {
  const celebration = doc.getElementById(CELEBRATION_TOAST_ID);
  if (celebration) celebration.style.display = 'none';
}

function createToast({ className, html, role, documentRef }) {
  const doc = getDocument(documentRef);
  removeExistingToast(doc);
  hideCelebrationToast(doc);
  const toast = doc.createElement('div');
  toast.id = STATUS_TOAST_ID;
  toast.className = className;
  toast.setAttribute('role', role || 'status');
  toast.innerHTML = html;
  toast.setAttribute('style', STATUS_TOAST_STYLE);
  doc.body.appendChild(toast);
  return toast;
}

function hideToast(toast) {
  toast.classList.add('hiding');
  setTimeout(() => toast.remove(), 300);
}

export function showStatusToast(message, options = {}) {
  const toast = createToast({
    className: 'toast status-toast',
    html: `<span class="toast-message">${escapeHtml(message)}</span>`,
    documentRef: options.document,
  });
  setTimeout(() => hideToast(toast), options.durationMs ?? 2000);
  return toast;
}

export function showSubscriptionSuccessToast(message, options = {}) {
  const toast = createToast({
    className: 'toast status-toast celebration-toast',
    role: 'status',
    html: `
      <span class="toast-icon" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
      </span>
      <span class="toast-message">${escapeHtml(message)}</span>
    `,
    documentRef: options.document,
  });
  setTimeout(() => hideToast(toast), options.durationMs ?? 4500);
  return toast;
}

export function showMarkAsReadUndoToast(options = {}) {
  const toast = createToast({
    className: 'toast status-toast status-toast-with-action',
    role: 'status',
    html: '<span class="toast-message">Marked as finished</span><button type="button" class="toast-undo-btn">Undo</button>',
    documentRef: options.document,
  });

  let cleared = false;
  const remove = () => {
    if (cleared) return;
    cleared = true;
    hideToast(toast);
  };
  const timer = setTimeout(remove, options.durationMs ?? MARK_READ_UNDO_MS);

  toast.querySelector('.toast-undo-btn')?.addEventListener('click', async () => {
    if (cleared || options.canUndo?.() === false) return;
    cleared = true;
    clearTimeout(timer);
    await options.onUndo?.();
    hideToast(toast);
  });

  return toast;
}

export function showUpdateReadyToast(options = {}) {
  const toast = createToast({
    className: 'toast status-toast status-toast-with-action pwa-update-toast',
    role: 'status',
    html: '<span class="toast-message">New version ready</span><button type="button" class="toast-action-btn">Update</button>',
    documentRef: options.document,
  });

  const btn = toast.querySelector('.toast-action-btn');
  const message = toast.querySelector('.toast-message');
  btn?.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = 'Updating...';
    let result;
    try {
      result = await options.onRefresh?.();
    } catch (err) {
      result = { ok: false, reason: err?.message || 'error' };
    }
    if (result?.ok !== false || !toast.isConnected) return;
    if (message) message.textContent = "Update didn't finish";
    btn.textContent = 'Try again';
    btn.disabled = false;
  });

  return toast;
}

export function setStatusLine(statusEl, message) {
  if (!statusEl) return;
  statusEl.textContent = message;
  statusEl.classList.remove('warning');
  debugLog('[Bookish] status:', message);
}
