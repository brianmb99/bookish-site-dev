import { renderAccountSubView } from './account_subview.js';
import { escapeHtml } from './book_card.js';
import { permanentArchiveUrl } from '../core/forever_config.js';

function archiveLinkLabel(url) {
  return String(url).replace(/^https:\/\//, '');
}

export function renderArchiveView(content, {
  onBack,
  archiveUrl = permanentArchiveUrl(),
  windowRef = window,
} = {}) {
  const bodyHtml = archiveUrl
    ? `
      <div class="account-panel-archive account-subview-section">
        <div class="account-panel-sub-label">Your permanent recovery page</div>
        <a class="account-panel-archive-url" href="#" target="_blank" rel="noopener noreferrer" data-archive-link>${escapeHtml(archiveLinkLabel(archiveUrl))}</a>
        <div class="account-panel-archive-note">Lives on Arweave, not on Bookish's servers. Open it, sign in with your email and password (or your account key), and your books are decrypted right in your browser.</div>
        <button type="button" id="accountArchiveBtn" class="account-panel-sub-btn account-panel-sub-btn-secondary">Open recovery page <span aria-hidden="true" class="external-link-icon">\u2197</span></button>
      </div>
    `
    : `<div class="account-panel-archive-note">The permanent recovery page hasn't been published yet.</div>`;

  renderAccountSubView(content, {
    view: 'archive',
    title: 'Permanent Archive',
    subtitle: 'Recover your library even if Bookish disappears.',
    bodyHtml,
    onBack,
    onAfterRender: panel => wireArchiveSection(panel, { archiveUrl, windowRef }),
  });
}

export function wireArchiveSection(content, {
  archiveUrl = permanentArchiveUrl(),
  windowRef = window,
} = {}) {
  if (archiveUrl == null) return;
  const archiveLink = content.querySelector('[data-archive-link]');
  if (archiveLink) archiveLink.href = archiveUrl;
  const archiveBtn = content.querySelector('#accountArchiveBtn');
  if (archiveBtn) {
    archiveBtn.addEventListener('click', () => {
      windowRef.open(archiveUrl, '_blank', 'noopener,noreferrer');
    });
  }
}
