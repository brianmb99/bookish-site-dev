// connect_assistant_modal.js — "Let ChatGPT add books to your library?"
// (docs/ASSISTANT_CONNECTOR_DESIGN.md §8.1). The invite-prompt pattern
// (accept_invite_modal.js): a compact card on desktop, a bottom sheet on
// touch. Allow mints an ordinary agent key named after the assistant and
// hands it to this app's connector, which sends the user back to the
// assistant. Cancel goes back with access_denied; closing (X, backdrop,
// back, the logo) just stays in Bookish.

import { pushOverlayState, popOverlayState } from '../core/overlay_history.js';
import { connectorEnabled, postToConnector } from '../core/connector_config.js';
import { clearPendingConnect } from '../core/connect_router.js';

const MODAL_ID = 'connectAssistantModal';
const CONTENT_ID = 'connectAssistantModalContent';
const FRESH_AUTH_MS = 5 * 60 * 1000;
const MAX_ACTIVE_KEYS = 10;

let _isOpen = false;
let _busy = false;

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function ensureMarkup() {
  if (document.getElementById(MODAL_ID)) return;
  const root = document.createElement('div');
  root.id = MODAL_ID;
  root.className = 'modal-overlay';
  root.style.display = 'none';
  root.innerHTML = `
    <div class="modal-backdrop" data-connect-backdrop></div>
    <div class="accept-invite-modal" role="dialog" aria-modal="true" aria-labelledby="connectAssistantTitle">
      <button class="modal-close-btn" data-connect-close aria-label="Close">
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
          <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"/>
        </svg>
      </button>
      <div id="${CONTENT_ID}"></div>
    </div>
  `;
  document.body.appendChild(root);
  root.querySelector('[data-connect-close]').addEventListener('click', () => closeConnectAssistantModal());
  root.querySelector('[data-connect-backdrop]').addEventListener('click', () => closeConnectAssistantModal());
}

function renderLoading(content, title = 'Connecting an assistant…') {
  content.innerHTML = `
    <div class="invite-pane invite-pane-loading">
      <h2 id="connectAssistantTitle">${escapeHtml(title)}</h2>
      <div class="invite-spinner" aria-hidden="true"></div>
    </div>
  `;
}

const MESSAGES = {
  unavailable: { title: "Connecting assistants isn't available yet", body: 'You can still give an assistant an agent key in Account → Agents.' },
  invalid: { title: "This link isn't valid", body: 'Start connecting again from your assistant.' },
  expired: { title: 'This request has expired', body: 'Start connecting again from your assistant.' },
  framed: { title: 'Open Bookish directly', body: "For your safety, Bookish won't connect an assistant inside another site." },
  limit: { title: `You already have ${MAX_ACTIVE_KEYS} agent keys`, body: 'Revoke one in Account → Agents, then try again.' },
  network: { title: "Couldn't connect", body: 'Check your connection, then start again from your assistant.' },
};

function renderMessage(content, kind) {
  const m = MESSAGES[kind] || MESSAGES.network;
  content.innerHTML = `
    <div class="invite-pane invite-pane-error">
      <h2 id="connectAssistantTitle">${escapeHtml(m.title)}</h2>
      <p class="invite-pane-helper">${escapeHtml(m.body)}</p>
      <div class="invite-actions">
        <button type="button" class="btn primary" data-connect-dismiss>Close</button>
      </div>
    </div>
  `;
  content.querySelector('[data-connect-dismiss]').addEventListener('click', () => closeConnectAssistantModal());
}

function returnsTo(client) {
  if (client.host) return `Returns you to ${client.host}.`;
  if (client.loopback) return 'Returns you to an app on this device.';
  if (client.scheme) return `Returns you to the ${client.scheme} app.`;
  return '';
}

function renderConsent(content, client, { onAllow, onCancel }) {
  const who = client.verified ? client.name : `“${client.name}”`;
  content.innerHTML = `
    <div class="invite-pane">
      <h2 id="connectAssistantTitle">Let ${escapeHtml(who)} add books to your library?</h2>
      <p class="invite-pane-helper">
        ${escapeHtml(who)} will be able to add books for you, from a photo, a screenshot or a list.
        It can't see, change or delete the books you already have, and you can undo anything it adds.
      </p>
      ${client.verified ? '' : `<p class="invite-pane-helper connect-unverified">Bookish can't confirm who made this app. Only allow it if you just added Bookish there.</p>`}
      <div class="security-overlay-error" data-error style="display:none;"></div>
      <div class="invite-actions invite-actions-split">
        <button type="button" class="btn secondary" data-connect-cancel>Cancel</button>
        <button type="button" class="btn primary" data-connect-allow>Allow</button>
      </div>
      <p class="invite-meta">${escapeHtml(returnsTo(client))} You can disconnect it anytime in Account → Agents.</p>
    </div>
  `;
  content.querySelector('[data-connect-cancel]').addEventListener('click', onCancel);
  content.querySelector('[data-connect-allow]').addEventListener('click', onAllow);
}

function setBusy(content, busy, label) {
  _busy = busy;
  const allow = content.querySelector('[data-connect-allow]');
  const cancel = content.querySelector('[data-connect-cancel]');
  if (allow) {
    allow.disabled = busy;
    if (label) allow.textContent = label;
  }
  if (cancel) cancel.disabled = busy;
}

function showInlineError(content, text) {
  const el = content.querySelector('[data-error]');
  if (!el) return;
  el.textContent = text;
  el.style.display = text ? 'block' : 'none';
}

function freshlySignedIn(pending) {
  return !!(pending.promptedAt && pending.freshAuthAt && Date.now() - pending.freshAuthAt < FRESH_AUTH_MS);
}

function errorKind(err) {
  if (err?.code === 'expired') return 'expired';
  if (err?.code === 'invalid_request') return 'invalid';
  if (err?.code === 'unavailable') return 'unavailable';
  return 'network';
}

function leaveTo(url, deps) {
  clearPendingConnect();
  (deps.navigate || (u => window.location.assign(u)))(url);
}

/**
 * @param {{ request: string, promptedAt?: number, freshAuthAt?: number }} pending
 * @param {{
 *   agents?: { createKey: Function, revokeKey: Function },
 *   requestPassword?: Function,
 *   verifyPassword?: Function,
 *   navigate?: (url: string) => void,
 * }} [deps] defaults come from window.bookishApp and account_ui.js
 */
export async function openConnectAssistantModal(pending, deps = {}) {
  if (!pending?.request || _isOpen) return;
  ensureMarkup();
  const modal = document.getElementById(MODAL_ID);
  const content = document.getElementById(CONTENT_ID);
  modal.style.display = 'flex';
  document.body.classList.add('modal-open');
  _isOpen = true;
  _busy = false;
  pushOverlayState('connect-assistant');

  if (window.top !== window.self) return renderMessage(content, 'framed');
  if (!connectorEnabled()) {
    clearPendingConnect();
    return renderMessage(content, 'unavailable');
  }

  renderLoading(content);
  let described;
  try {
    described = await postToConnector('/oauth/request', { request: pending.request });
  } catch (err) {
    if (!_isOpen) return;
    clearPendingConnect();
    return renderMessage(content, errorKind(err));
  }
  if (!_isOpen) return;
  const { client } = described;

  const onCancel = async () => {
    if (_busy) return;
    setBusy(content, true);
    try {
      const { redirect_to: to } = await postToConnector('/oauth/deny', { request: pending.request });
      renderLoading(content, `Returning to ${client.name}…`);
      leaveTo(to, deps);
    } catch {
      closeConnectAssistantModal();
    }
  };

  const onAllow = async () => {
    if (_busy) return;
    showInlineError(content, '');
    const ui = deps.requestPassword && deps.verifyPassword ? null : await import('../account_ui.js');
    const requestPassword = deps.requestPassword || ui.requestPasswordConfirmation;
    const verifyPassword = deps.verifyPassword || ui.verifyAccountPassword;
    const agents = deps.agents || window.bookishApp?.agents;
    if (!agents) return showInlineError(content, "Bookish isn't ready yet. Try again in a moment.");

    if (!freshlySignedIn(pending)) {
      // The password card replaces the consent card rather than stacking on
      // it (on phones the consent sheet would show beneath the centred card).
      const card = modal.querySelector('.accept-invite-modal');
      card.style.visibility = 'hidden';
      let ok;
      try {
        ok = await requestPassword({
          title: 'Confirm your password',
          body: `Connecting ${client.name} creates an agent key for it, which needs your password.`,
          confirmLabel: 'Allow',
          submit: pw => verifyPassword(pw),
        });
      } finally {
        card.style.visibility = '';
      }
      if (!ok || !_isOpen) return;
    }

    setBusy(content, true, 'Connecting…');
    let created;
    try {
      created = await agents.createKey({ label: client.name });
    } catch (err) {
      setBusy(content, false, 'Allow');
      if (err?.name === 'TarnRateLimitError' || err?.status === 429) return renderMessage(content, 'limit');
      return showInlineError(content, "Couldn't create the connection. Check your connection and try again.");
    }
    if (!_isOpen) {
      agents.revokeKey(created.grantId).catch(() => {});
      return;
    }
    try {
      const { redirect_to: to } = await postToConnector('/oauth/approve', { request: pending.request, agent_key: created.agentKey });
      created.agentKey = null;
      renderLoading(content, `Returning to ${client.name}…`);
      leaveTo(to, deps);
    } catch (err) {
      created.agentKey = null;
      agents.revokeKey(created.grantId).catch(() => {});
      setBusy(content, false, 'Allow');
      clearPendingConnect();
      renderMessage(content, errorKind(err));
    }
  };

  renderConsent(content, client, { onAllow, onCancel });
}

/** Close without answering the assistant (X, backdrop, back, the logo). */
export function closeConnectAssistantModal(fromPopstate = false) {
  const modal = document.getElementById(MODAL_ID);
  if (modal) {
    modal.style.display = 'none';
    const content = document.getElementById(CONTENT_ID);
    if (content) content.innerHTML = '';
  }
  document.body.classList.remove('modal-open');
  clearPendingConnect();
  if (_isOpen && !fromPopstate) popOverlayState();
  _isOpen = false;
  _busy = false;
}

export function isConnectAssistantModalOpen() { return _isOpen; }
