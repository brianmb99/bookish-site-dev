// header_home.js — The header's Bookish logo returns to the library from
// anywhere. Sheets, drawers and dialogs dim the header behind a scrim, so a tap
// on the logo usually lands on that scrim; a tap there inside the logo's box
// counts as a tap on the logo. Scrims of one-off flows (invites, the friend
// overflow menu) keep their own dismiss behaviour, and a security dialog with
// no Cancel (the account key reveal) has to be finished first.

export const HOME_SCRIM_SELECTOR = [
  '#modal',
  '.modal-backdrop',
  '.notes-overlay-backdrop',
  '.wtr-backdrop',
  '.friends-backdrop',
  '.friend-book-detail-backdrop',
  '.confirm-dialog-backdrop',
  '.omnibox-backdrop',
].join(', ');

function within(rect, x, y) {
  return rect.width > 0 && rect.height > 0
    && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

function isHomeScrim(el) {
  if (el.matches(HOME_SCRIM_SELECTOR)) return true;
  return el.matches('.security-overlay') && !!el.querySelector('[data-cancel]');
}

/** True when a click on a scrim falls on the (dimmed) logo underneath it. */
export function isLogoTapThroughScrim(event, logoEl) {
  const target = event?.target;
  if (!logoEl || !target || typeof target.matches !== 'function') return false;
  if (!isHomeScrim(target)) return false;
  // The title collapses to zero width while search takes over the header.
  const box = logoEl.closest('.header-title') || logoEl;
  return within(box.getBoundingClientRect(), event.clientX, event.clientY);
}

/**
 * @param {{ logoEl: HTMLElement | null, goHome: () => void, documentRef?: Document }} deps
 * @returns {() => void} detach
 */
export function wireHeaderHome({ logoEl, goHome, documentRef = document }) {
  if (!logoEl) return () => {};
  const onLogoClick = e => {
    // Let modified clicks open the app in a new tab as a normal link.
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    goHome();
  };
  const onScrimClick = e => {
    if (!isLogoTapThroughScrim(e, logoEl)) return;
    e.preventDefault();
    e.stopPropagation();
    goHome();
  };
  logoEl.addEventListener('click', onLogoClick);
  documentRef.addEventListener('click', onScrimClick, true);
  return () => {
    logoEl.removeEventListener('click', onLogoClick);
    documentRef.removeEventListener('click', onScrimClick, true);
  };
}
