// kudos_ui.js — the two Kudos surfaces in the Friends drawer (#239).
//
//   1. The ♥ tap target beside a friend's recent-finish row. A toggle
//      (aria-pressed); tapping again takes it back. No count, ever.
//   2. The one quiet received-kudos line at the top of the drawer:
//        ♥ Maya appreciated your finish of Piranesi
//
// Pure DOM builders; the data and publishing live in core/kudos.js.

import { displayNameForConnection } from './friend_strip.js';
import { haptic } from '../core/haptic.js';

const HEART_SVG = `
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
    <path d="M12 20.3l-1.2-1.1C6.1 15 3 12.2 3 8.7 3 5.9 5.2 3.8 7.9 3.8c1.6 0 3.1.7 4.1 1.9 1-1.2 2.5-1.9 4.1-1.9 2.7 0 4.9 2.1 4.9 4.9 0 3.5-3.1 6.3-7.8 10.5L12 20.3z"/>
  </svg>`;

/**
 * Build the ♥ toggle for one recent-finish event.
 *
 * @param {{ connection: object, book: object }} event
 * @param {{
 *   pressed?: boolean,
 *   onToggle: (event: object, next: boolean, button: HTMLButtonElement) => void,
 * }} opts
 * @returns {HTMLButtonElement}
 */
export function buildKudosHeart(event, opts = {}) {
  const name = displayNameForConnection(event.connection);
  const title = event.book?.title || 'Untitled';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'kudos-heart';
  btn.dataset.workKey = event.book?.work_key || '';
  btn.dataset.sharePub = event.connection?.share_pub || '';
  btn.setAttribute('aria-label', `Appreciate ${name}'s finish of ${title}`);
  btn.innerHTML = HEART_SVG;
  setKudosHeartPressed(btn, !!opts.pressed);
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const next = btn.getAttribute('aria-pressed') !== 'true';
    setKudosHeartPressed(btn, next);
    if (next) haptic(10);
    if (typeof opts.onToggle === 'function') opts.onToggle(event, next, btn);
  });
  return btn;
}

export function setKudosHeartPressed(btn, pressed) {
  if (!btn) return;
  btn.setAttribute('aria-pressed', pressed ? 'true' : 'false');
}

/** "Maya", "Maya and Sam", "Maya, Sam, and others". */
export function formatKudosNames(connections) {
  const names = (connections || []).map(displayNameForConnection);
  if (names.length <= 1) return names[0] || '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]}, and others`;
}

/**
 * Render the received-kudos line into `container`, or empty it when there
 * is nothing to show (the drawer's `:empty` rule hides the slot).
 *
 * @param {HTMLElement} container
 * @param {{ book: object, connections: object[] } | null} line
 */
export function renderReceivedKudos(container, line) {
  if (!container) return;
  if (!line || !line.book || !line.connections?.length) {
    container.replaceChildren();
    return;
  }
  const who = formatKudosNames(line.connections);
  const title = line.book.title || 'Untitled';
  const el = document.createElement('p');
  el.className = 'kudos-received';

  const heart = document.createElement('span');
  heart.className = 'kudos-received-heart';
  heart.setAttribute('aria-hidden', 'true');
  heart.textContent = '♥';

  const whoEl = document.createElement('span');
  whoEl.className = 'kudos-received-who';
  whoEl.textContent = who;

  const titleEl = document.createElement('span');
  titleEl.className = 'kudos-received-title';
  titleEl.textContent = title;

  el.append(heart, ' ', whoEl, ' appreciated your finish of ', titleEl);
  container.replaceChildren(el);
}
