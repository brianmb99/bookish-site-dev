// account_ui.js — Account management UI (signup, login, account panel)
// Uses tarn_service for all auth operations.

import uiStatusManager from './ui_status_manager.js';
import { stopSync, startSync, markInitialSyncDone } from './sync_manager.js';
import * as tarnService from './core/tarn_service.js';
import * as subscription from './core/subscription.js';
import * as storageProtection from './core/storage_protection.js';
import { pushOverlayState, popOverlayState } from './core/overlay_history.js';
import { attachSwipeDismiss } from './core/swipe_dismiss.js';
import { attachKeyboardHandler } from './core/keyboard_viewport.js';
import { msToDateInputUtc } from './core/id_core.js';
import * as friends from './core/friends.js';
import * as friendsRouter from './core/friends_router.js';
import * as connectRouter from './core/connect_router.js';
import { connectorUrl } from './core/connector_config.js';
import * as accountKeyReminder from './core/account_key_reminder.js';
import { applySignInScopeHygiene, clearLastSyncedDlk, GUEST_SCOPE } from './core/account_scope.js';
import { deleteTarnSdkLocalDbs } from './core/local_db_reset.js';
import { debugLog } from './core/debug_log.js';
import { showStatusToast } from './components/status_helpers.js';
import {
  isFriendsHiddenFromHeader,
  setHideFriendsFromHeader,
  FRIENDS_VISIBILITY_EVENT,
} from './components/friend_glyph_trigger.js';
import { renderAccountHub } from './components/account_hub_view.js';
import { renderAccountSecurityView as renderAccountSecurityAccountView } from './components/account_security_view.js';
import { renderArchiveView as renderArchiveAccountView } from './components/account_archive_view.js';
import { renderFriendsView as renderFriendsAccountView } from './components/account_friends_view.js';
import { renderExportView as renderExportAccountView } from './components/account_export_view.js';
import { renderAgentsView } from './components/account_agents_view.js';
import { clearAgentLocalState } from './core/agent_local_store.js';
import {
  humanizePasskeySigninError,
  promptStalePasskeyRepair,
  renderCreateAccountForm as renderCreateAccountAuthForm,
  renderSignInForm as renderSignInAuthForm,
} from './components/account_auth_flows.js';
import {
  renderAccountKeyView as renderAccountKeyReveal,
  startReplaceAccountKeyFlow as startReplaceAccountKeyFlowModule,
  startViewAccountKeyFlow as startViewAccountKeyFlowModule,
} from './components/account_key_flows.js';
import {
  createPasskeySupportProbe,
  humanizePasskeyDate,
  hydratePasskeysSection as hydratePasskeySettingsSection,
  renderSignupPasskeyPrompt,
  showPasskeyAddedAffirmation,
  suggestDeviceLabel,
  truncateCredentialId,
} from './components/account_passkey_settings.js';
import {
  humanizeCredentialChangeError,
  startChangeCredentialsFlow as startChangeCredentialsFlowModule,
} from './components/account_credentials_flow.js';
import { openPromptDialog } from './components/prompt_dialog.js';
import * as statusHelpers from './components/status_helpers.js';

// Track the swipe-dismiss cleanup so we can detach on close.
let _accountResetSwipe = null;
let _accountDetachKeyboard = null;

// SVG icons for auth forms
const SVG_EYE = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`;
const SVG_EYE_OFF = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;
const passkeySupportProbe = createPasskeySupportProbe({
  isSupported: () => tarnService.passkeys.isSupported(),
  onWarn: (...args) => console.warn(...args),
});

/**
 * Full logout: stop sync, clear Tarn session, clear IndexedDB cache,
 * clear in-memory book entries, refresh UI.
 */
async function performLogout() {
  stopSync();
  window.bookishApp?.agents?.reset();
  await tarnService.logout();
  subscription.resetStatus();

  // Clear the account-key reminder counter + flags so a different user
  // signing in on the same browser is evaluated freshly. The reminder's
  // localStorage state is per-device; the previous user's "saved" flag
  // shouldn't suppress the new user's reminder. (Phase 5)
  try { accountKeyReminder.reset(); } catch {}

  // Clear IndexedDB cache so next user doesn't see stale books
  try {
    if (window.bookishCache?.clearAll) await window.bookishCache.clearAll();
  } catch {}

  // Wipe the Tarn SDK's per-account local stores (tarn-sync-cursors +
  // tarn-blob-cache). As of tarn dev commit 8d7d5b5 the SDK's
  // session.clear() (called inside tarnService.logout() above) wipes
  // these itself, so this is belt-and-suspenders on the logout path —
  // kept because cache and cursor must live and die together on EVERY
  // wipe path (#230), and the boot-path wipe in app.js shares this
  // helper. See core/local_db_reset.js for the failure mode.
  await deleteTarnSdkLocalDbs();
  // Agent ingest's in-flight chunks hold decrypted titles and covers.
  await clearAgentLocalState();

  // #231: this device no longer holds any account's synced books, so the
  // last-synced-account marker is meaningless — clear it, and return the
  // cache to the logged-out (guest) scope.
  clearLastSyncedDlk();
  window.bookishCache?.setActiveScope?.(GUEST_SCOPE);

  // Clear in-memory book entries so the UI redraws immediately
  if (window.bookishApp?.clearBooks) window.bookishApp.clearBooks();

  uiStatusManager.refresh();
}

const BOOKISH_API = window.BOOKISH_API_URL || 'https://bookish-api.bookish.workers.dev';

// Transient state for UI status manager
const transientState = {
  justSignedIn: false,
  signInTime: 0,
  justCreated: false,
  createdTime: 0,
};

export function getAccountStatus() {
  return {
    isLoggedIn: tarnService.isLoggedIn(),
    isPersisted: tarnService.isLoggedIn(), // Always true with Tarn
    justSignedIn: transientState.justSignedIn,
    signInTime: transientState.signInTime,
    justCreated: transientState.justCreated,
    createdTime: transientState.createdTime,
  };
}

async function handleRemoteSignOut() {
  debugLog('[Bookish:AccountUI] Session ended by the server; signing out locally');
  const modal = document.getElementById('accountModal');
  if (modal && modal.style.display && modal.style.display !== 'none') closeAccountModal();
  await performLogout();
  showStatusToast('You were signed out on this device. Sign in to see your books.', { durationMs: 6000 });
}

export async function initAccountUI() {
  debugLog('[Bookish:AccountUI] Initializing...');
  tarnService.onRemoteSignOut(handleRemoteSignOut);
  if (tarnService.isLoggedIn()) {
    localStorage.setItem('bookish.hasHadAccount', 'true');
    hydrateDisplayNameCache().catch(err =>
      console.warn('[Bookish:AccountUI] display name hydrate failed:', err?.message || err)
    );
  }
  setupAccountModalListeners();
}

// ============================================================================
// MODAL MANAGEMENT
// ============================================================================

export function openAccountModal(mode) {
  const modal = document.getElementById('accountModal');
  const content = document.getElementById('accountModalContent');
  if (!modal || !content) return;
  if (modal.style.display === 'flex') {
    if (mode) renderAccountModalContent(content, mode);
    return;
  }

  modal.dataset.allowClose = 'false';
  modal.style.display = 'flex';
  document.body.style.overflow = 'hidden';
  document.body.classList.add('modal-open');

  const modalContent = modal.querySelector('.account-modal');
  if (modalContent) {
    modalContent.style.visibility = 'visible';
    modalContent.style.opacity = '1';
    modalContent.classList.remove('sheet-dismissing');
    // On touch devices: add a drag handle and wire swipe-to-dismiss (#104 followup).
    // Matches the book edit modal pattern for visual consistency.
    if (window.matchMedia('(pointer: coarse)').matches) {
      if (!modalContent.querySelector('.sheet-handle')) {
        const handle = document.createElement('div');
        handle.className = 'sheet-handle';
        modalContent.insertBefore(handle, modalContent.firstChild);
      }
      const handle = modalContent.querySelector('.sheet-handle');
      if (handle && !_accountResetSwipe) {
        _accountResetSwipe = attachSwipeDismiss({
          sheet: modalContent,
          handles: [handle],
          onDismiss: () => closeAccountModal(),
        });
      }
      if (!_accountDetachKeyboard) {
        _accountDetachKeyboard = attachKeyboardHandler({ sheet: modalContent });
      }
    }
  }

  pushOverlayState('account');

  try {
    renderAccountModalContent(content, mode);
  } catch (err) {
    console.error('[Bookish:AccountUI] account modal render failed:', err?.message || err);
    content.innerHTML = '<div class="auth-form"><div class="error-box visible">Account could not load. Close and try again.</div></div>';
  }

  requestAnimationFrame(() => {
    modal.dataset.allowClose = 'true';
    // Auto-focus the first input on desktop only. On mobile, popping the
    // keyboard immediately covers the form before the user has seen it
    // and creates layout churn with the keyboard-aware sheet handler.
    if (!window.matchMedia('(pointer: coarse)').matches) {
      const firstInput = content.querySelector('input:not([type=hidden])');
      if (firstInput) firstInput.focus({ preventScroll: true });
    }
  });
}

export function closeAccountModal(fromPopstate = false) {
  const modal = document.getElementById('accountModal');
  if (!modal) return;
  // Clean up swipe-dismiss listeners and inline transform from the gesture.
  if (_accountResetSwipe) { _accountResetSwipe(); _accountResetSwipe = null; }
  if (_accountDetachKeyboard) { _accountDetachKeyboard(); _accountDetachKeyboard = null; }
  modal.style.display = 'none';
  const modalContent = modal.querySelector('.account-modal');
  if (modalContent) modalContent.classList.remove('sheet-dismissing');
  document.body.style.overflow = '';
  document.body.classList.remove('modal-open');
  if (!fromPopstate) popOverlayState();
}

function setupAccountModalListeners() {
  const modal = document.getElementById('accountModal');
  if (!modal) return;

  const closeBtn = document.getElementById('accountModalClose');
  // Wrapped so the click event isn't taken as `fromPopstate`.
  if (closeBtn) closeBtn.addEventListener('click', () => closeAccountModal());

  modal.addEventListener('click', (e) => {
    if (e.target === modal && modal.dataset.allowClose === 'true') {
      closeAccountModal();
    }
  });

  // Header account button opens modal
  const accountBtn = document.getElementById('accountBtn');
  if (accountBtn) {
    accountBtn.addEventListener('click', () => openAccountModal());
  }
}

// ============================================================================
// CONTENT RENDERING
// ============================================================================

function renderAccountModalContent(content, mode) {
  if (tarnService.isLoggedIn()) {
    renderAccountPanel(content);
    hydrateDisplayNameCache().then(() => {
      const modal = document.getElementById('accountModal');
      if (modal?.style.display !== 'flex') return;
      // Only refresh the hub if the user is still on it; do not disrupt a
      // subview opened before profile hydration finishes.
      if (content.querySelector('.account-hub')) renderAccountPanel(content);
    }).catch(err =>
      console.warn('[Bookish:AccountUI] display name hydrate failed:', err?.message || err)
    );
  } else if (mode === 'signin') {
    renderSignInForm(content);
  } else {
    renderCreateAccountForm(content);
  }
}

// ============================================================================
// CREATE ACCOUNT FORM
// ============================================================================

function renderCreateAccountForm(content) {
  renderCreateAccountAuthForm(content, {
    tarnService,
    bookishApiUrl: BOOKISH_API,
    onCreated: ({ email, displayName, accountKey }) => completePostCreateAccount(content, { email, displayName, accountKey }),
    onSwitchToSignIn: () => renderSignInForm(content),
    onWarn: (...args) => console.warn(...args),
    onError: (...args) => console.error(...args),
  });
}

async function completePostCreateAccount(content, { email, displayName, accountKey }) {
  await saveInitialDisplayName({ email, displayName });
  localStorage.setItem('bookish.hasHadAccount', 'true');

  // #231: same hygiene as sign-in — scope the cache to the new account,
  // prune any other account's leftovers, adopt the guest's local books
  // (they replay-upload to this account on the first sync), update the
  // last-account marker. Must finish before startSync() runs in
  // finishPostCreateAccount().
  try {
    await applySignInScopeHygiene({ dlk: tarnService.getDataLookupKey?.() });
  } catch (err) {
    console.warn('[Bookish:AccountUI] post-signup scope hygiene failed:', err?.message || err);
  }

  transientState.justCreated = true;
  transientState.createdTime = Date.now();
  markInitialSyncDone(); // New account - no books to sync

  subscription.resetStatus();
  subscription.fetchStatus().catch(() => {});

  renderAccountKeyView(content, {
    accountKey,
    onContinue: () => continueAfterAccountKey(content),
  });
}

async function continueAfterAccountKey(content) {
  if (await getPasskeysSupported()) {
    renderSignupPasskeyPrompt(content, {
      passkeys: tarnService.passkeys,
      onDone: finishPostCreateAccount,
      onWarn: (...args) => console.warn(...args),
    });
    return;
  }
  finishPostCreateAccount();
}

function finishPostCreateAccount() {
  closeAccountModal();
  startSync();
  uiStatusManager.refresh();
  // Don't wait for the first sync's 'change' event; it can take seconds.
  storageProtection.refresh();
  if (typeof window.updateBookDots === 'function') window.updateBookDots();
  friendsRouter.maybeOpenPendingAcceptModal().catch(err =>
    console.warn('[Bookish:AccountUI] friends invite handler failed:', err?.message || err)
  );
  connectRouter.maybeOpenPendingConnect({ freshAuth: true }).catch(err =>
    console.warn('[Bookish:AccountUI] connect handler failed:', err?.message || err)
  );
}

// ============================================================================
// ACCOUNT KEY VIEW (post-register)
// ============================================================================

function renderAccountKeyView(content, opts) {
  renderAccountKeyReveal(content, opts);
}

// ============================================================================
// SIGN IN FORM
// ============================================================================

function renderSignInForm(content) {
  renderSignInAuthForm(content, {
    tarnService,
    getPasskeysSupported,
    onSignedIn: () => completePostSignIn(),
    onSwitchToCreate: () => renderCreateAccountForm(content),
    onError: (...args) => console.error(...args),
  });
}

/**
 * Run the post-sign-in handoff used by both the password and passkey
 * paths. Sets transient state, kicks off subscription fetch, and (after
 * a 500ms delay matching the original UX) closes the modal, starts sync,
 * refreshes status, updates book dots, and runs the friends-invite
 * redemption check.
 *
 * The 500ms delay lets the "Signed in!" progress text be visible briefly
 * before the modal closes.
 */
function completePostSignIn() {
  transientState.justSignedIn = true;
  transientState.signInTime = Date.now();

  // Fresh subscription state for the signed-in user (#74).
  subscription.resetStatus();
  subscription.fetchStatus().catch(() => {});

  setTimeout(async () => {
    // #231: sign-in cache hygiene — runs for BOTH the password and the
    // passkey path (both funnel through onSignedIn → here) and MUST
    // complete before startSync() kicks off the first sync. Detects an
    // account switch via the bookish.lastDlk marker; on switch it wipes
    // the SDK cursor/blob DBs (#230 invariant) and prunes the previous
    // account's cached books, while adopting the guest's local books into
    // this account. Failure is logged but doesn't block sign-in — the
    // scope-filtered read path in cache.js still prevents cross-account
    // display on its own.
    try {
      await applySignInScopeHygiene({ dlk: tarnService.getDataLookupKey?.() });
    } catch (err) {
      console.warn('[Bookish:AccountUI] sign-in scope hygiene failed:', err?.message || err);
    }
    closeAccountModal();
    startSync();
    uiStatusManager.refresh();
    storageProtection.refresh();
    if (typeof window.updateBookDots === 'function') window.updateBookDots();
    // Friends invite redemption (#118). If the user signed in to redeem
    // an invite they clicked while logged out, fire the accept modal
    // now that auth is ready.
    friendsRouter.maybeOpenPendingAcceptModal().catch(err =>
      console.warn('[Bookish:AccountUI] friends invite handler failed:', err?.message || err)
    );
    // Connecting an assistant (/connect) that sent the user here to sign in.
    connectRouter.maybeOpenPendingConnect({ freshAuth: true }).catch(err =>
      console.warn('[Bookish:AccountUI] connect handler failed:', err?.message || err)
    );
    // Phase 5: engagement-milestone reminder. init() is idempotent
    // within a page life — the session counter only increments on the
    // first call. Banner is rendered only when shouldShow() returns
    // true (Model B + ≥2 sessions + ≥5 books + not already saved).
    try { accountKeyReminder.init(); } catch (err) {
      console.warn('[Bookish:AccountUI] accountKeyReminder.init failed:', err?.message || err);
    }
  }, 500);
}

// ============================================================================
// ACCOUNT PANEL (logged-in view)
// ============================================================================

function renderAccountPanel(content) {
  renderAccountHub(content, accountHubViewDeps(content));
}

function optionalTarnMethod(name) {
  return Object.prototype.hasOwnProperty.call(tarnService, name) && typeof tarnService[name] === 'function'
    ? tarnService[name]
    : null;
}

async function hydrateDisplayNameCache(fallback) {
  const hydrateDisplayName = optionalTarnMethod('hydrateDisplayName');
  if (hydrateDisplayName) {
    return hydrateDisplayName(fallback ? { fallback } : {});
  }
  return tarnService.displayName() || fallback || tarnService.getEmail()?.split('@')[0] || 'User';
}

async function saveInitialDisplayName({ email, displayName }) {
  const fallback = email.split('@')[0] || 'User';
  const saveDisplayName = optionalTarnMethod('saveDisplayName');
  if (saveDisplayName) {
    try {
      await saveDisplayName(displayName, { fallback });
      return;
    } catch (err) {
      console.warn('[Bookish:AccountUI] display name profile save failed:', err?.message || err);
    }
  }
  tarnService.displayName(displayName || fallback);
}

function getAccountIdentity() {
  const email = tarnService.getEmail() || '';
  const cachedName = tarnService.displayName() || '';
  // Passkey-only sessions are username-less by design (#224): the SDK does
  // not expose the email on passkey auth, and `authenticateWithPasskey()`
  // clears any stale identity cache from a prior password sign-in. Surface
  // that state explicitly so the UI can render a clear placeholder instead
  // of a misleading email or a bare "User".
  const passkeyOnly = !email && !cachedName;
  const displayName = cachedName || email.split('@')[0] || (passkeyOnly ? 'Signed in via passkey' : 'User');
  const initial = passkeyOnly ? '•' : ((displayName[0] || 'U').toUpperCase());
  return { email, displayName, initial, passkeyOnly };
}

function showAccountSecurityView(content) {
  renderAccountSecurityAccountView(content, {
    identity: getAccountIdentity(),
    onBack: () => renderAccountPanel(content),
    onAfterRender: wireAccountSecuritySection,
  });
}

function showArchiveView(content) {
  renderArchiveAccountView(content, {
    onBack: () => renderAccountPanel(content),
  });
}

function showFriendsView(content) {
  renderFriendsAccountView(content, {
    onBack: () => renderAccountPanel(content),
    sectionDeps: accountFriendsSectionDeps(),
  });
}

function showExportView(content) {
  renderExportAccountView(content, {
    onBack: () => renderAccountPanel(content),
    onExportCsv: exportBooksToCSV,
  });
}

// Creating an agent key re-checks the password. accountKey.view runs Tarn's
// password step-up before fetching the stored key, so an account with no
// stored key (Model A) still gets a real password check.
export async function verifyAccountPassword(password) {
  try {
    await tarnService.accountKey.view({ password });
  } catch (err) {
    if (/no_account_key_stored/.test(err?.message || '')) return true;
    throw err;
  }
  return true;
}

function showAgentsView(content, initialGrantId) {
  const agents = window.bookishApp?.agents;
  if (!agents) return;
  renderAgentsView(content, {
    agents,
    initialGrantId,
    onBack: () => renderAccountPanel(content),
    requestPassword: requestPasswordConfirmation,
    verifyPassword: verifyAccountPassword,
    confirm: confirmDialog,
    copyText: text => navigator.clipboard.writeText(text),
    toast: msg => showStatusToast(msg, { durationMs: 3000 }),
    onWarn: (...args) => console.warn(...args),
    connectorUrl: connectorUrl(),
  });
}

/** Open Account → Agents, optionally on one key (the review notice). */
export function openAgentsView(grantId) {
  if (!tarnService.isLoggedIn()) return;
  openAccountModal();
  const content = document.getElementById('accountModalContent');
  if (content) showAgentsView(content, grantId);
}

function accountHubViewDeps(content) {
  return {
    identity: getAccountIdentity(),
    subscription,
    activeEntryCount: window.bookishApp?.getActiveEntryCount?.() || 0,
    onView: view => {
      if (view === 'security') showAccountSecurityView(content);
      else if (view === 'friends') showFriendsView(content);
      else if (view === 'archive') showArchiveView(content);
      else if (view === 'export') showExportView(content);
      else if (view === 'agents') showAgentsView(content);
    },
    onLogout: async () => {
      closeAccountModal();
      await performLogout();
    },
    onError: (...args) => console.error(...args),
    setTimeoutRef: setTimeout,
  }
}

function accountFriendsSectionDeps() {
  return {
    listConnections: () => friends.listConnections(),
    listIssuedInvites: () => friends.listIssuedInvites(),
    revokeInvite: tokenId => friends.revokeInvite(tokenId),
    isFriendsHiddenFromHeader,
    setHideFriendsFromHeader,
    friendsVisibilityEvent: FRIENDS_VISIBILITY_EVENT,
    onWarn: (...args) => console.warn(...args),
    onError: (...args) => console.error(...args),
  };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

// ============================================================================
// ACCOUNT & SECURITY (recovery v2 — phase 2)
// ============================================================================

/**
 * Wire the Account & Security section: View account key, Replace account
 * key, and the passkeys list. Called once after the panel HTML is
 * rendered. The section is statically present in the panel markup; this
 * just attaches handlers and hydrates child blocks.
 *
 * #144: the manual-custody toggle is no longer surfaced in the UI. The
 * SDK wrappers `tarn_service.accountKey.enableKeyStorage` /
 * `disableKeyStorage` remain available for potential future re-exposure
 * as a power-user setting.
 *
 * @param {HTMLElement} content
 */
function wireAccountSecuritySection(content) {
  wireDisplayNameSettings(content);

  const viewBtn = content.querySelector('#viewAccountKeyBtn');
  const replaceBtn = content.querySelector('#replaceAccountKeyBtn');
  if (viewBtn) {
    viewBtn.addEventListener('click', () => startViewAccountKeyFlow());
  }
  if (replaceBtn) {
    replaceBtn.addEventListener('click', () => startReplaceAccountKeyFlow());
  }
  // #145: Unified change-credentials affordance. Single modal handles
  // username (email) and/or password changes — matches the SDK's single
  // `changeCredentials` call and the underlying cryptographic reality
  // (master_key = KDF(username, password); change either input and the DEK
  // chain re-wraps).
  const changeCredsBtn = content.querySelector('#changeCredentialsBtn');
  if (changeCredsBtn) {
    changeCredsBtn.addEventListener('click', () => startChangeCredentialsFlow(content));
  }
  // Registered passkeys block. Async because the support probe + initial
  // list() both touch the SDK.
  hydratePasskeysSection(content).catch(err =>
    console.warn('[AccountUI] passkeys hydrate failed:', err?.message || err)
  );
  content.querySelector('#deleteAccountBtn')?.addEventListener('click', () => startDeleteAccountFlow(content));
}

async function startDeleteAccountFlow(content) {
  const btn = content.querySelector('#deleteAccountBtn');
  const errorEl = content.querySelector('#deleteAccountError');
  const typed = await openPromptDialog({
    title: 'Delete your account?',
    body: "This permanently deletes your account and signs you out on every device. You won't be able to sign in again or restore your library in Bookish. Encrypted copies of your books stay in Arweave's permanent archive: they can't be erased, and no one can read them without your password or account key. Type DELETE to confirm.",
    placeholder: 'DELETE',
    confirmLabel: 'Delete account',
    requiredValue: 'DELETE',
    destructive: true,
  });
  if (typed == null) return;

  if (errorEl) { errorEl.hidden = true; errorEl.textContent = ''; }
  if (btn) { btn.disabled = true; btn.textContent = 'Deleting…'; }
  stopSync();
  let deleted = false;
  try {
    await tarnService.deleteAccount();
    deleted = true;
  } catch (err) {
    console.warn('[Bookish:AccountUI] delete account failed:', err?.message || err);
    if (tarnService.isLoggedIn()) {
      startSync();
      if (btn) { btn.disabled = false; btn.textContent = 'Delete account'; }
      if (errorEl) {
        errorEl.textContent = "Couldn't delete your account. Check your connection and try again.";
        errorEl.hidden = false;
      }
      return;
    }
  }
  closeAccountModal();
  await performLogout();
  statusHelpers.showStatusToast(
    deleted ? 'Your account was deleted.' : 'You were signed out. Sign in to try again.',
    { durationMs: 5000 },
  );
}

function wireDisplayNameSettings(content) {
  const changeBtn = content.querySelector('#changeDisplayNameBtn');
  const summary = content.querySelector('.account-display-name-summary');
  const edit = content.querySelector('#accountDisplayNameEdit');
  const input = content.querySelector('#accountDisplayNameInput');
  const valueEl = content.querySelector('#accountDisplayNameValue');
  const saveBtn = content.querySelector('#saveDisplayNameBtn');
  const cancelBtn = content.querySelector('#cancelDisplayNameBtn');
  const errorEl = content.querySelector('#accountDisplayNameError');
  if (!changeBtn || !edit || !input || !valueEl || !saveBtn || !cancelBtn) return;

  const hideError = () => {
    if (!errorEl) return;
    errorEl.hidden = true;
    errorEl.textContent = '';
  };

  const closeEditor = () => {
    hideError();
    edit.hidden = true;
    summary?.classList.remove('is-editing');
    changeBtn.hidden = false;
    input.value = valueEl.textContent.trim();
  };

  const openEditor = () => {
    hideError();
    edit.hidden = false;
    summary?.classList.add('is-editing');
    changeBtn.hidden = true;
    input.value = valueEl.textContent.trim();
    if (shouldAutoFocusInlineAccountInput()) {
      input.focus({ preventScroll: true });
      try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
    }
  };

  const save = async () => {
    hideError();
    saveBtn.disabled = true;
    cancelBtn.disabled = true;
    try {
      const fallback = tarnService.getEmail()?.split('@')[0] || 'User';
      const saveDisplayName = optionalTarnMethod('saveDisplayName');
      const next = saveDisplayName
        ? await saveDisplayName(input.value, { fallback })
        : tarnService.displayName(input.value || fallback);
      valueEl.textContent = next;
      closeEditor();
    } catch (err) {
      if (errorEl) {
        errorEl.hidden = false;
        errorEl.textContent = 'Display name could not be saved. Try again.';
      }
      console.warn('[Bookish:AccountUI] display name save failed:', err?.message || err);
    } finally {
      saveBtn.disabled = false;
      cancelBtn.disabled = false;
    }
  };

  changeBtn.addEventListener('click', openEditor);
  cancelBtn.addEventListener('click', closeEditor);
  saveBtn.addEventListener('click', save);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      save();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeEditor();
    }
  });
}

// ----------------------------------------------------------------------------
// Passkeys (recovery v2 — phase 3)
// ----------------------------------------------------------------------------

async function getPasskeysSupported() {
  return passkeySupportProbe.getPasskeysSupported();
}

function passkeySettingsDeps() {
  return {
    passkeys: tarnService.passkeys,
    getPasskeysSupported,
    createOverlay,
    confirmDialog,
    requestPasswordConfirmation,
    humanizeAccountKeyError,
    onDismissTransientUi: () => window.bookishApp?.dismissTransientUi?.(),
    onWarn: (...args) => console.warn(...args),
  };
}

async function hydratePasskeysSection(content) {
  return hydratePasskeySettingsSection(content, passkeySettingsDeps());
}

/**
 * Translate an SDK error into a user-facing string for the Account &
 * Security section. `phraseFlow=true` means the error came from the
 * enable-storage path where the user typed a phrase, so a pinning failure
 * gets a phrase-specific message.
 */
function humanizeAccountKeyError(err, { phraseFlow }) {
  const msg = err?.message || '';
  // AccountKeyPinningError is detectable by name OR by the message text
  // when subclassing trips up the bundler. Be defensive.
  if (err?.name === 'AccountKeyPinningError' || /pinning|pin check|does not match/i.test(msg)) {
    return phraseFlow
      ? "That doesn't look like your account key. Check the spelling and try again."
      : 'Account-key check failed. Please try again.';
  }
  if (err?.name === 'TarnPasskeyOnlyError') {
    return 'This needs your password. Sign out, then sign in with your username and password.';
  }
  if (/no_account_key_stored/i.test(msg)) {
    return "No account key is stored on our servers right now. Contact support if you need to restore access.";
  }
  if (/step-up|challenge|wrong password|invalid password|credential/i.test(msg)) {
    return 'Wrong password. Please try again.';
  }
  if (/network|fetch|timeout|offline/i.test(msg)) {
    return "Couldn't reach our servers. Check your connection and try again.";
  }
  return 'Something went wrong. Please try again.';
}

function accountKeyFlowDeps() {
  return {
    tarnService,
    confirmDialog,
    createOverlay,
    requestPasswordConfirmation,
    onDismissTransientUi: () => window.bookishApp?.dismissTransientUi?.(),
    onWarn: (...args) => console.warn(...args),
  };
}

export async function startViewAccountKeyFlow(opts = {}) {
  return startViewAccountKeyFlowModule(opts, accountKeyFlowDeps());
}

async function startReplaceAccountKeyFlow() {
  return startReplaceAccountKeyFlowModule(accountKeyFlowDeps());
}

// ============================================================================
// CHANGE CREDENTIALS (issue #145 — unified username/password change)
// ============================================================================
//
// The SDK exposes a single `changeCredentials(newUsername, newPassword, opts)`
// call that re-wraps the DEK chain — there's no separate "change email" or
// "change password" path because the master key derives from BOTH inputs. The
// UI mirrors that: one modal, one flow, either or both fields editable.
//
// Step-up: the current password is verified app-side via `accountKey.view`,
// which (a) proves possession of the password and (b) returns the 24-word
// phrase the SDK needs to extend the recovery wrapping to the new gen.
//
// Passkey re-tap: if the account has registered passkeys, the SDK calls our
// per-credential handler during the change. Cancel from the handler surfaces
// as a "couldn't confirm all your passkeys" inline error.
//
// Forbidden: `acceptRecoveryGap: true`. Silently breaking recovery on a
// cancel is contra Bookish's product stance.

async function startChangeCredentialsFlow(content) {
  return startChangeCredentialsFlowModule(content, {
    getCurrentEmail: () => tarnService.getEmail() || '',
    changeCredentials: args => tarnService.changeCredentials(args),
    createOverlay,
    renderAccountPanel: panelContent => showAccountSecurityView(panelContent),
    onWarn: (...args) => console.warn(...args),
  });
}

// ----------------------------------------------------------------------------
// Inline modal helpers — password prompt, confirm/alert dialog, enable-storage
// inputs. Each renders a card on top of an overlay sibling to the account
// modal so the panel stays mounted and visible underneath.
//
// Password handling: the input value is captured into a local variable on
// submit and the input element is cleared (`.value = ''`) before the
// promise resolves. Never logged, never persisted.
// ----------------------------------------------------------------------------

function createOverlay(extraClass = '') {
  const overlay = document.createElement('div');
  overlay.className = 'security-overlay';
  if (extraClass) overlay.classList.add(extraClass);
  return overlay;
}

function shouldAutoFocusSecurityInput(autoFocusInput) {
  if (autoFocusInput === false) return false;
  if (autoFocusInput === true) return true;
  const coarse = window.matchMedia?.('(pointer: coarse)')?.matches === true;
  return !coarse;
}

function shouldAutoFocusInlineAccountInput() {
  const coarse = window.matchMedia?.('(pointer: coarse)')?.matches === true;
  return !coarse;
}

/**
 * Show a password-prompt modal.
 *
 * Two shapes:
 *   1. With `submit`: the dialog stays open across submit failures. On
 *      success the dialog closes and the promise resolves with whatever
 *      `submit(password)` resolved to. On failure an inline error appears
 *      inside the dialog and the user can edit + retry. Cancel / backdrop
 *      dismiss resolves `null`.
 *   2. Without `submit`: classic prompt — resolves with the password
 *      string on confirm, `null` on cancel.
 *
 * Password handling: the input value is captured into a local on confirm,
 * the input element is cleared before resolving. Never logged, never
 * persisted.
 *
 * @template T
 * @param {{
 *   title: string,
 *   body: string,
 *   confirmLabel?: string,
 *   autoFocusInput?: boolean | 'desktop',
 *   submit?: (password: string) => Promise<T>,
 * }} opts
 * @returns {Promise<string | T | null>}
 */
export function requestPasswordConfirmation({ title, body, confirmLabel = 'Continue', autoFocusInput = 'desktop', submit }) {
  return new Promise((resolve) => {
    const overlay = createOverlay('security-password-overlay');
    overlay.innerHTML = `
      <div class="security-overlay-card" role="dialog" aria-modal="true" tabindex="-1">
        <h2 class="security-overlay-title">${escapeHtml(title)}</h2>
        <p class="security-overlay-body">${escapeHtml(body)}</p>
        <div class="form-group">
          <label for="securityPasswordInput">Password</label>
          <div class="password-field">
            <input type="password" id="securityPasswordInput" autocomplete="current-password" placeholder="Your password" />
            <button type="button" class="password-toggle" tabindex="-1">${SVG_EYE}</button>
          </div>
        </div>
        <div class="security-overlay-error" data-error style="display:none;"></div>
        <div class="security-overlay-actions">
          <button type="button" class="btn secondary" data-cancel>Cancel</button>
          <button type="button" class="btn primary" data-confirm disabled>${escapeHtml(confirmLabel)}</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const card = overlay.querySelector('.security-overlay-card');
    const input = overlay.querySelector('#securityPasswordInput');
    const confirmBtn = overlay.querySelector('[data-confirm]');
    const cancelBtn = overlay.querySelector('[data-cancel]');
    const toggleBtn = overlay.querySelector('.password-toggle');
    const errorEl = overlay.querySelector('[data-error]');

    const cleanupAndResolve = (value) => {
      // Clear the input before resolving so the password doesn't sit in
      // the DOM after the overlay is removed.
      if (input) {
        input.blur();
        input.value = '';
      }
      overlay.remove();
      resolve(value);
    };

    input.addEventListener('input', () => {
      confirmBtn.disabled = input.value.length === 0;
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !confirmBtn.disabled) {
        e.preventDefault();
        confirmBtn.click();
      }
    });

    confirmBtn.addEventListener('click', async () => {
      const pw = input.value;
      if (!submit) {
        cleanupAndResolve(pw);
        return;
      }
      // Run the submit handler with the dialog still open. On error,
      // show inline error and keep the dialog mounted so the user can
      // edit and retry without re-opening.
      confirmBtn.disabled = true;
      errorEl.style.display = 'none';
      errorEl.textContent = '';
      try {
        const result = await submit(pw);
        cleanupAndResolve(result);
      } catch (err) {
        console.warn('[AccountUI] password-prompt submit failed:', err?.message || err);
        errorEl.textContent = humanizeAccountKeyError(err, { phraseFlow: false });
        errorEl.style.display = 'block';
        confirmBtn.disabled = input.value.length === 0;
      }
    });
    cancelBtn.addEventListener('click', () => cleanupAndResolve(null));

    toggleBtn.addEventListener('click', () => {
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      toggleBtn.innerHTML = showing ? SVG_EYE : SVG_EYE_OFF;
    });

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) cleanupAndResolve(null);
    });
    // Click on card stops bubbling so the backdrop handler doesn't fire.
    card.addEventListener('click', (e) => e.stopPropagation());

    // On touch devices, opening the keyboard immediately can hide the
    // security prompt. Focus the card instead; the user taps the password
    // field when ready.
    requestAnimationFrame(() => {
      if (shouldAutoFocusSecurityInput(autoFocusInput)) input.focus({ preventScroll: true });
      else card.focus({ preventScroll: true });
    });
  });
}

/**
 * Confirm dialog (yes/no). Resolves true on confirm, false on cancel.
 *
 * @param {{ title: string, body: string, confirmLabel?: string, cancelLabel?: string }} opts
 * @returns {Promise<boolean>}
 */
function confirmDialog({ title, body, confirmLabel = 'Continue', cancelLabel = 'Cancel' }) {
  return new Promise((resolve) => {
    const overlay = createOverlay();
    overlay.innerHTML = `
      <div class="security-overlay-card" role="dialog" aria-modal="true">
        <h2 class="security-overlay-title">${escapeHtml(title)}</h2>
        <p class="security-overlay-body">${escapeHtml(body)}</p>
        <div class="security-overlay-actions">
          <button type="button" class="btn secondary" data-cancel>${escapeHtml(cancelLabel)}</button>
          <button type="button" class="btn primary" data-confirm>${escapeHtml(confirmLabel)}</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    const confirmBtn = overlay.querySelector('[data-confirm]');
    const cancelBtn = overlay.querySelector('[data-cancel]');
    const card = overlay.querySelector('.security-overlay-card');
    const cleanup = (val) => { overlay.remove(); resolve(val); };
    confirmBtn.addEventListener('click', () => cleanup(true));
    cancelBtn.addEventListener('click', () => cleanup(false));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(false); });
    card.addEventListener('click', (e) => e.stopPropagation());
    requestAnimationFrame(() => confirmBtn.focus({ preventScroll: true }));
  });
}

/**
 * Normalize a pasted 24-word phrase. Tolerates:
 *   - Leading/trailing whitespace
 *   - Newlines / mixed whitespace between words
 *   - Numbered prefixes per line ("1. word", "01) word", "(1) word")
 *   - Mixed case
 *
 * Result: lowercase words separated by single spaces. The SDK's own
 * `validateAccountKey` runs a stricter NFKD/lowercase normalization
 * afterwards, so this is purely a friendliness layer for paste UX.
 */
function normalizePastedPhrase(raw) {
  if (!raw || typeof raw !== 'string') return '';
  // Strip numbered list prefixes (e.g. "1.", "01)", "(1)") at the start of
  // each whitespace-separated chunk.
  return raw
    .replace(/[ \t]+/g, ' ')                 // tabs / nbsp → space
    .split(/\s+/)
    .map(tok => tok.replace(/^[\(\[]?\d{1,2}[\)\.\]:\-]?$/i, ''))  // pure number tokens → drop
    .map(tok => tok.replace(/^[\(\[]?\d{1,2}[\)\.\]:\-]/, ''))     // "1." / "(1)" prefix → strip
    .filter(Boolean)
    .join(' ')
    .trim()
    .toLowerCase();
}

// ============================================================================
// CSV EXPORT
// ============================================================================

function exportBooksToCSV() {
  const books = window.bookishCache?.getAllActive?.();
  if (!books || typeof books.then !== 'function') {
    alert('No books to export');
    return;
  }

  books.then(entries => {
    if (!entries.length) { alert('No books to export'); return; }

    const headers = ['Title', 'Author', 'Date Read', 'Rating', 'Format', 'Notes'];
    const rows = entries.map(e => [
      csvEscape(e.title || ''),
      csvEscape(e.author || ''),
      csvEscape(msToDateInputUtc(e.dateRead)),
      e.rating || '',
      csvEscape(e.format || ''),
      csvEscape(e.notes || ''),
    ]);

    const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'bookish-export.csv';
    a.click();
    URL.revokeObjectURL(url);
  });
}

function csvEscape(str) {
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

// Expose for app.js
window.accountUI = {
  openAccountModal,
  handleSignIn: () => {
    openAccountModal('signin');
  },
};

// Testing seam — exposed for unit tests of pure helpers. Not part of the
// public surface; do NOT import from app code.
export const __test__ = {
  humanizePasskeyDate,
  suggestDeviceLabel,
  truncateCredentialId,
  normalizePastedPhrase,
  humanizePasskeySigninError,
  humanizeCredentialChangeError,
  promptStalePasskeyRepair,
  showPasskeyAddedAffirmation,
  resetPasskeysSupportedCache: () => passkeySupportProbe.resetPasskeysSupportedCache(),
  getAccountIdentity,
};
