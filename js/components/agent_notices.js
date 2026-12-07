// agent_notices.js — Non-blocking notices for agent batches (design §5 step 8,
// §6.2, §6.3). One notice per batch or held key, stacked bottom-center:
//   "Grok is adding 1,487 books · 600 so far   Undo"
//   "12 books added by Grok   Undo"           (fades after a few seconds)
//   "Grok sent 12 books for review   Review"   (stays until handled)

import { escapeHtml } from './book_card.js';

const CONTAINER_ID = 'agentNotices';
const DONE_MS = 8000;
const CONFIRM_UNDO_OVER = 50;

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/**
 * @param {{
 *   agents: object,                      core/agent_service.js
 *   openReview: (grantId: string) => void,
 *   confirm: (o: object) => Promise<boolean>,
 *   countEdited?: (bookIds: string[]) => number,
 *   showToast?: (msg: string) => void,
 *   documentRef?: Document,
 * }} deps
 */
export function initAgentNotices(deps) {
  const doc = deps.documentRef || document;
  const notices = new Map();

  const container = () => {
    let el = doc.getElementById(CONTAINER_ID);
    if (!el) {
      el = doc.createElement('div');
      el.id = CONTAINER_ID;
      el.className = 'agent-notices';
      el.setAttribute('aria-live', 'polite');
      doc.body.appendChild(el);
    }
    return el;
  };

  function remove(key) {
    const n = notices.get(key);
    if (!n) return;
    notices.delete(key);
    clearTimeout(n.timer);
    n.el.classList.add('hiding');
    setTimeout(() => n.el.remove(), 300);
  }

  function upsert(key, { text, action, onAction, ttl }) {
    let n = notices.get(key);
    if (!n) {
      const el = doc.createElement('div');
      el.className = 'agent-notice status-toast status-toast-with-action';
      el.setAttribute('role', 'status');
      container().appendChild(el);
      n = { el, timer: null };
      notices.set(key, n);
    }
    n.el.innerHTML = `<span class="toast-message">${escapeHtml(text)}</span>${action ? `<button type="button" class="toast-undo-btn">${escapeHtml(action)}</button>` : ''}`;
    n.el.querySelector('button')?.addEventListener('click', onAction);
    clearTimeout(n.timer);
    n.timer = ttl ? setTimeout(() => remove(key), ttl) : null;
  }

  // Batches being undone from this device: a run still finishing one must
  // not bring its notice back, and Undo runs once per batch.
  const undone = new Set();
  const asking = new Set();

  async function undo(ev, added) {
    if (undone.has(ev.importId) || asking.has(ev.importId)) return;
    const name = ev.label || 'Your agent';
    const ids = deps.agents.batchLiveBookIds?.(ev.importId) || [];
    const total = Math.max(ids.length, added);
    if (total > CONFIRM_UNDO_OVER) {
      const edited = deps.countEdited?.(ids) || 0;
      asking.add(ev.importId);
      let ok;
      try {
        ok = await deps.confirm({
          title: `Remove ${plural(total, 'book')}?`,
          body: `This removes the books ${name} added${edited ? `, including ${plural(edited, 'book')} you've edited since` : ''}.`,
          confirmLabel: 'Remove',
        });
      } finally {
        asking.delete(ev.importId);
      }
      if (!ok || undone.has(ev.importId)) return;
    }
    undone.add(ev.importId);
    remove(`batch:${ev.importId}`);
    try {
      await deps.agents.undo(ev.importId);
    } catch {
      undone.delete(ev.importId);
      deps.showToast?.('Couldn\'t undo. Try again from Account → Agents.');
    }
  }

  const off = deps.agents.on(ev => {
    const name = ev.label || 'Your agent';
    switch (ev.type) {
      case 'progress':
        if (!ev.added || undone.has(ev.importId)) return;
        upsert(`batch:${ev.importId}`, {
          text: `${name} is adding ${plural(ev.planned, 'book')} · ${ev.added.toLocaleString()} so far`,
          action: 'Undo',
          onAction: () => undo(ev, ev.added),
        });
        return;
      case 'done':
        if (!ev.added || undone.has(ev.importId)) {
          remove(`batch:${ev.importId}`);
          return;
        }
        upsert(`batch:${ev.importId}`, {
          text: `${plural(ev.added, 'book')} added by ${name}`,
          action: 'Undo',
          onAction: () => undo(ev, ev.added),
          ttl: DONE_MS,
        });
        return;
      case 'held':
        upsert(`held:${ev.grantId}`, {
          text: ev.newCount
            ? `${name} sent ${plural(ev.newCount, 'book')} for review`
            : `${name} sent books that are already in your library`,
          action: 'Review',
          onAction: () => deps.openReview(ev.grantId),
        });
        return;
      case 'held-cleared':
        remove(`held:${ev.grantId}`);
        return;
      case 'undo-started':
        undone.add(ev.importId);
        remove(`batch:${ev.importId}`);
        if (ev.count) upsert(`undo:${ev.importId}`, { text: `Removing ${plural(ev.count, 'book')} ${name} added…`, ttl: 4000 });
        return;
      case 'undo-done':
      case 'undo-error':
        remove(`undo:${ev.importId}`);
        return;
      case 'paused':
        if (ev.reason === 'library_full' && !notices.has('full')) {
          upsert('full', { text: `${name} can't add more books: your library is at its 10,000-book limit.`, ttl: DONE_MS });
        }
        return;
      case 'reset':
        undone.clear();
        for (const key of [...notices.keys()]) remove(key);
        return;
      default:
    }
  });

  return { destroy: () => { off(); for (const key of [...notices.keys()]) remove(key); } };
}
