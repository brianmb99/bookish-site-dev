// quick_add.js - Pure logic for one-tap omnibox quick-add (#45).
//
// Shared by the omnibox controller (which button state to show) and app.js
// (what to save). No DOM, fetch, or app state here.

import { READING_STATUS } from './reading_status.js';
import { cleanTitle } from './search_core.js';
import { omniboxDedupeKey } from './omnibox_merge.js';

function isbn13Of(value) {
  if (typeof value !== 'string') return '';
  const digits = value.replace(/[^0-9]/g, '');
  return digits.length === 13 ? digits : '';
}

/** Strong identifiers for an omnibox result or a shelf entry. */
export function bookIdentity(book) {
  const b = book || {};
  return {
    workKey: typeof b.work_key === 'string' ? b.work_key : '',
    isbn13: isbn13Of(b.isbn13) || isbn13Of(b.isbn),
    titleAuthor: (b.title || '').trim() ? omniboxDedupeKey(b) : '',
  };
}

/**
 * Whether two books are the same work for the "already on your shelf" check.
 *
 * Mirrors the repository's dedup rule (cache_core.js, BOOKISH-5): when both
 * sides carry a work_key it decides, so distinct works that share a generic
 * title/author are never merged. A shared ISBN-13 is a positive match; a
 * differing ISBN is not a negative one (editions of one work differ), so it
 * falls through to the normalized title + author key.
 */
export function isSameBook(a, b) {
  const ia = bookIdentity(a);
  const ib = bookIdentity(b);
  if (ia.workKey && ib.workKey) return ia.workKey === ib.workKey;
  if (ia.isbn13 && ib.isbn13 && ia.isbn13 === ib.isbn13) return true;
  return !!ia.titleAuthor && ia.titleAuthor === ib.titleAuthor;
}

export function findShelfMatch(result, entries = []) {
  return (entries || []).find(entry =>
    entry && entry.status !== 'tombstoned' && isSameBook(result, entry)
  ) || null;
}

/** Largest cover the result's source offers (the row thumbnail is small). */
export function quickAddCoverUrl(result) {
  const r = result || {};
  if (r.source === 'itunes') {
    const art = r.artwork || r.coverUrl || '';
    return art.replace(/100x100/, '600x600');
  }
  return (r.coverUrl || '').replace(/-M\.jpg$/, '-L.jpg');
}

/**
 * Audio only for an iTunes-only hit. When OpenLibrary found the same book the
 * merge keeps the iTunes row but attaches the OL work_key, and that row reads
 * as a plain book result, so it gets the modal's default (print).
 */
export function quickAddFormat(result) {
  const r = result || {};
  return r.source === 'itunes' && !r.work_key ? 'audio' : 'print';
}

/**
 * The create payload for a quick-added result: the same shape the add-book
 * modal submits for a Want to Read book with untouched optional fields.
 * No wtrPosition, so sortWtrList places it above the drag-ordered list.
 *
 * @param {object} result normalized omnibox result
 * @param {{base64: string, mime?: string, fit?: string}|null} cover
 */
export function buildQuickAddPayload(result, cover = null) {
  const r = result || {};
  const { workKey, isbn13 } = bookIdentity(r);
  const payload = {
    title: cleanTitle(r.title || '').trim(),
    author: (r.author || '').trim(),
    format: quickAddFormat(r),
    readingStatus: READING_STATUS.WANT_TO_READ,
  };
  if (cover?.base64) {
    payload.coverImage = cover.base64;
    if (cover.mime) payload.mimeType = cover.mime;
    if (cover.fit) payload.coverFit = cover.fit;
  }
  if (workKey) payload.work_key = workKey;
  if (isbn13) payload.isbn13 = isbn13;
  return payload;
}
