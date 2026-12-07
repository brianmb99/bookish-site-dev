// agent_payload.js — Validate an untrusted book submitted by a user's AI agent.
//
// The inbox decrypts to a bookish.book.add v1 payload (§7.2). Nothing in it
// is trusted: this module allowlists fields, drops the rest, and returns a
// books-collection record (see bookish_schema.js) plus an Open Library cover
// id. Pure logic: no DOM, no fetch.

import { dateStringToMsNoonUtc } from './id_core.js';

/** Payload `kind` this module accepts. */
export const AGENT_PAYLOAD_KIND = 'bookish.book.add';

/** Payload `v` this module accepts. */
export const AGENT_PAYLOAD_VERSION = 1;

/** Length caps applied after text cleanup. Counts are UTF-16 code units. */
export const LIMITS = {
  title: 500,
  author: 300,
  notes: 5000,
  tagCount: 20,
  tagLength: 50,
  submissionId: 100,
  sourceName: 50,
  sourceRef: 200,
};

/** `books.format` enum, also the values an agent may send. */
export const BOOK_FORMATS = ['print', 'paperback', 'hardcover', 'ebook', 'audiobook', 'audio', 'other'];

const MAX_COVER_ID = 2147483647;

// C0 is U+0000–U+001F, C1 is U+0080–U+009F. Notes keep TAB and LF.
const STRIP_CONTROLS = /[\u0000-\u001F\u0080-\u009F\u2028\u2029]/g;
const STRIP_CONTROLS_NOTES = /[\u0000-\u0008\u000B-\u001F\u0080-\u009F\u2028\u2029]/g;

const STATUS_ALIASES = new Map([
  ['want_to_read', 'want_to_read'],
  ['to-read', 'want_to_read'],
  ['to_read', 'want_to_read'],
  ['want-to-read', 'want_to_read'],
  ['want to read', 'want_to_read'],
  ['wtr', 'want_to_read'],
  ['want', 'want_to_read'],
  ['reading', 'reading'],
  ['currently-reading', 'reading'],
  ['currently_reading', 'reading'],
  ['current', 'reading'],
  ['in-progress', 'reading'],
  ['in_progress', 'reading'],
  ['read', 'read'],
  ['finished', 'read'],
  ['done', 'read'],
  ['completed', 'read'],
]);

const WORK_HOST_RE = /^(https?:\/\/(?:www\.)?openlibrary\.org)(\/.*)$/i;
const WORK_PATH_RE = /^\/works\/(OL[1-9]\d{0,9}W)(?:[/?#].*)?$/;
const WORK_BARE_RE = /^(OL[1-9]\d{0,9}W)$/;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function own(obj, key) {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
  return obj[key];
}

function present(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] != null;
}

/** Strip C0/C1 and line/paragraph separators, collapse whitespace, trim. */
function cleanLine(value) {
  return value.replace(STRIP_CONTROLS, '').replace(/\s+/g, ' ').trim();
}

/** Like cleanLine, but notes keep newline and tab and do not collapse. */
function cleanNotes(value) {
  return value.replace(STRIP_CONTROLS_NOTES, '').trim();
}

function cleanEnum(value) {
  if (typeof value !== 'string') return '';
  return value.replace(STRIP_CONTROLS, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function isbn13CheckDigit(first12) {
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += (first12.charCodeAt(i) - 48) * (i % 2 === 0 ? 1 : 3);
  }
  return String((10 - (sum % 10)) % 10);
}

function isbn13IsValid(s) {
  return isbn13CheckDigit(s.slice(0, 12)) === s[12];
}

function isbn10IsValid(s) {
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    const n = s[i] === 'X' ? 10 : s.charCodeAt(i) - 48;
    sum += n * (10 - i);
  }
  return sum % 11 === 0;
}

/**
 * Normalize an ISBN-10 or ISBN-13 to 13 digits.
 * Spaces, hyphens, and a Goodreads `="…"` wrapper are removed first.
 * ISBN-10 (including a trailing X) is converted with the 978 prefix.
 * @param {unknown} value
 * @returns {string} 13-digit ISBN, or '' if it is not valid
 */
export function normalizeIsbn13(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return '';
  } else if (typeof value !== 'string') {
    return '';
  }
  let s = String(value).trim();
  if (s.startsWith('=')) s = s.slice(1).trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).trim();
  s = s.replace(/[\s-]/g, '').toUpperCase();
  if (/^97[89]\d{10}$/.test(s) && isbn13IsValid(s)) return s;
  if (/^\d{9}[\dX]$/.test(s) && isbn10IsValid(s)) {
    const body = `978${s.slice(0, 9)}`;
    return body + isbn13CheckDigit(body);
  }
  return '';
}

/**
 * Normalize an Open Library work key to `/works/OL<digits>W`.
 * Accepts the bare key, the `/works/` path, or an openlibrary.org URL
 * (http or https, optional www, any host case) with an optional slug, query,
 * or fragment. Edition keys (`/books/OL…M`) and author keys are rejected.
 * Digits are 1–10 with no leading zero.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeWorkKey(value) {
  if (typeof value !== 'string') return '';
  let s = value.trim();
  const url = WORK_HOST_RE.exec(s);
  if (url) s = url[2];
  const path = WORK_PATH_RE.exec(s);
  if (path) return `/works/${path[1]}`;
  const bare = WORK_BARE_RE.exec(s);
  return bare ? `/works/${bare[1]}` : '';
}

/**
 * Normalize an Open Library cover id.
 * Accepts a positive safe integer, or a digit string with no leading zero,
 * at most 2147483647. Floats, zero, negatives, and non-numeric strings are rejected.
 * @param {unknown} value
 * @returns {number|null}
 */
export function normalizeCoverId(value) {
  let n = value;
  if (typeof value === 'string') {
    if (!/^[1-9]\d*$/.test(value)) return null;
    n = Number(value);
  }
  if (!Number.isSafeInteger(n) || n <= 0 || n > MAX_COVER_ID) return null;
  return n;
}

/**
 * Real calendar date in range, as noon-UTC milliseconds.
 * `dateStringToMsNoonUtc` overflows impossible days (2023-02-30), so the
 * UTC components have to round-trip before the value is kept.
 * @param {unknown} value
 * @returns {number|null}
 */
function parseDateMs(value) {
  if (typeof value !== 'string') return null;
  const s = value.replace(STRIP_CONTROLS, '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const maxYear = new Date().getUTCFullYear() + 1;
  if (y < 1000 || y > maxYear) return null;
  const ms = dateStringToMsNoonUtc(s);
  if (typeof ms !== 'number') return null;
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return ms;
}

function normalizeTags(value) {
  let list;
  let discarded = false;
  if (typeof value === 'string') {
    list = value.split(',');
  } else if (Array.isArray(value)) {
    list = value;
  } else {
    return { tags: null, discarded: true };
  }
  const seen = new Set();
  const tags = [];
  for (const element of list) {
    if (typeof element !== 'string') {
      discarded = true;
      continue;
    }
    const tag = cleanLine(element);
    if (!tag) continue;
    if (tag.length > LIMITS.tagLength) {
      discarded = true;
      continue;
    }
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    if (tags.length >= LIMITS.tagCount) {
      discarded = true;
      continue;
    }
    seen.add(key);
    tags.push(tag);
  }
  return { tags: tags.length ? tags : null, discarded };
}

/**
 * Normalize one agent book object into a books-collection record.
 * Invalid required fields reject the item. Invalid optional fields are
 * omitted and named in `dropped`. Unknown keys are ignored.
 * `coverId` is returned beside `book` because it is not a schema field.
 * @param {unknown} raw
 * @returns {{ok: true, book: object, coverId: number|null, dropped: string[]} | {ok: false, reason: string}}
 */
export function normalizeAgentBook(raw) {
  if (!isPlainObject(raw)) return { ok: false, reason: 'missing_title' };

  const titleRaw = own(raw, 'title');
  if (typeof titleRaw !== 'string') return { ok: false, reason: 'missing_title' };
  const title = cleanLine(titleRaw);
  if (!title) return { ok: false, reason: 'missing_title' };
  if (title.length > LIMITS.title) return { ok: false, reason: 'title_too_long' };

  const dropped = [];
  const book = {};
  book.title = title;

  if (present(raw, 'author')) {
    const authorRaw = own(raw, 'author');
    if (typeof authorRaw !== 'string') {
      dropped.push('author');
    } else {
      const author = cleanLine(authorRaw);
      if (author.length > LIMITS.author) dropped.push('author');
      else if (author) book.author = author;
    }
  }

  const isbnRaw = own(raw, 'isbn13');
  if (present(raw, 'isbn13') && isbnRaw !== '') {
    const isbn = normalizeIsbn13(isbnRaw);
    if (isbn) book.isbn13 = isbn;
    else dropped.push('isbn13');
  }

  const workRaw = own(raw, 'work_key');
  if (present(raw, 'work_key') && workRaw !== '') {
    const workKey = normalizeWorkKey(workRaw);
    if (workKey) book.work_key = workKey;
    else dropped.push('work_key');
  }

  let coverId = null;
  const coverRaw = own(raw, 'cover_id');
  if (present(raw, 'cover_id') && coverRaw !== '') {
    const id = normalizeCoverId(coverRaw);
    if (id == null) dropped.push('cover_id');
    else coverId = id;
  }

  let format = 'print';
  if (present(raw, 'format')) {
    const f = cleanEnum(own(raw, 'format'));
    if (BOOK_FORMATS.includes(f)) format = f;
    else dropped.push('format');
  }
  book.format = format;

  let readingStatus = 'want_to_read';
  if (present(raw, 'readingStatus')) {
    const mapped = STATUS_ALIASES.get(cleanEnum(own(raw, 'readingStatus')));
    if (mapped) readingStatus = mapped;
    else dropped.push('readingStatus');
  }
  book.readingStatus = readingStatus;

  if (present(raw, 'dateRead')) {
    const value = own(raw, 'dateRead');
    if (!(typeof value === 'string' && value.replace(STRIP_CONTROLS, '').trim() === '')) {
      const ms = parseDateMs(value);
      if (ms == null) dropped.push('dateRead');
      else if (readingStatus === 'read') book.dateRead = ms;
    }
  }

  if (present(raw, 'readingStartedAt')) {
    const value = own(raw, 'readingStartedAt');
    if (!(typeof value === 'string' && value.replace(STRIP_CONTROLS, '').trim() === '')) {
      const ms = parseDateMs(value);
      if (ms == null) dropped.push('readingStartedAt');
      else if (readingStatus === 'reading' || readingStatus === 'read') book.readingStartedAt = ms;
    }
  }

  if (present(raw, 'rating')) {
    const value = own(raw, 'rating');
    if (value !== 0 && value !== '') {
      if (typeof value === 'string') {
        const t = value.replace(STRIP_CONTROLS, '').trim();
        if (/^[1-5]$/.test(t)) book.rating = Number(t);
        else if (t !== '') dropped.push('rating');
      } else if (Number.isInteger(value) && value >= 1 && value <= 5) {
        book.rating = value;
      } else {
        dropped.push('rating');
      }
    }
  }

  if (present(raw, 'notes')) {
    const notesRaw = own(raw, 'notes');
    if (typeof notesRaw !== 'string') {
      dropped.push('notes');
    } else {
      const notes = cleanNotes(notesRaw);
      if (notes.length > LIMITS.notes) dropped.push('notes');
      else if (notes) book.notes = notes;
    }
  }

  if (present(raw, 'tags')) {
    const { tags, discarded } = normalizeTags(own(raw, 'tags'));
    if (tags) book.tags = tags;
    if (discarded) dropped.push('tags');
  }

  if (present(raw, 'owned')) {
    const owned = own(raw, 'owned');
    if (typeof owned === 'boolean') book.owned = owned;
    else dropped.push('owned');
  }

  return { ok: true, book, coverId, dropped };
}

function readProvenance(payload) {
  const provenance = {};
  const submission = own(payload, 'submission_id');
  if (typeof submission === 'string') {
    const id = submission.trim();
    if (id.length >= 1 && id.length <= LIMITS.submissionId) provenance.submissionId = id;
  }
  const sourceRaw = own(payload, 'source');
  if (isPlainObject(sourceRaw)) {
    const source = {};
    const name = own(sourceRaw, 'name');
    const ref = own(sourceRaw, 'ref');
    if (typeof name === 'string') {
      const n = name.trim();
      if (n.length >= 1 && n.length <= LIMITS.sourceName) source.name = n;
    }
    if (typeof ref === 'string') {
      const r = ref.trim();
      if (r.length >= 1 && r.length <= LIMITS.sourceRef) source.ref = r;
    }
    if (source.name !== undefined || source.ref !== undefined) provenance.source = source;
  }
  return provenance;
}

/**
 * Parse a decrypted inbox item into a book record.
 * `plaintext` is a UTF-8 `Uint8Array` or an already-decoded string.
 * `itemId` must equal the payload's `item_id` (the id bound into the seal).
 * @param {Uint8Array|string} plaintext
 * @param {{itemId?: string}} [options]
 * @returns {{ok: true, book: object, coverId: number|null, provenance: object, dropped: string[]} | {ok: false, reason: string}}
 */
export function parseAgentPayload(plaintext, options = {}) {
  const itemId = options && options.itemId;
  let text;
  if (typeof plaintext === 'string') {
    text = plaintext;
  } else if (plaintext instanceof Uint8Array) {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
    } catch {
      return { ok: false, reason: 'bad_utf8' };
    }
  } else {
    return { ok: false, reason: 'bad_json' };
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'bad_json' };
  }
  if (!isPlainObject(data)) return { ok: false, reason: 'not_object' };
  if (own(data, 'kind') !== AGENT_PAYLOAD_KIND) return { ok: false, reason: 'wrong_kind' };
  if (own(data, 'v') !== AGENT_PAYLOAD_VERSION) return { ok: false, reason: 'unsupported_version' };
  const item = own(data, 'item_id');
  if (typeof item !== 'string' || item !== itemId) return { ok: false, reason: 'item_id_mismatch' };
  if (!isPlainObject(own(data, 'book'))) return { ok: false, reason: 'missing_book' };

  const normalized = normalizeAgentBook(own(data, 'book'));
  if (!normalized.ok) return { ok: false, reason: normalized.reason };
  return {
    ok: true,
    book: normalized.book,
    coverId: normalized.coverId,
    provenance: readProvenance(data),
    dropped: normalized.dropped,
  };
}
