#!/usr/bin/env node
// bookish-agent.mjs — add books to a Bookish library with an agent key.
//
// One file, no dependencies, Node 18+. Usage and the input format are on
// https://getbookish.app/agents (and `node bookish-agent.mjs --help`).
//
// Each book is looked up on Open Library, sealed with HPKE (RFC 9180 base
// mode: DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM) to the inbox
// public key inside the agent key, and posted to the Tarn agent inbox
// (Tarn protocol §11). Only the user's Bookish app holds the private key, so
// neither Tarn nor this tool can read a sealed book back.

import {
  createCipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
} from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const VERSION = '1.0.0';
export const APP = 'bookish';
export const DEFAULT_API = 'https://api.tarn.dev';
export const DEFAULT_SITE = 'https://getbookish.app';
export const DEFAULT_OPENLIBRARY = 'https://openlibrary.org';
export const USER_AGENT = `bookish-agent/${VERSION} (https://getbookish.app/agents; ops@getbookish.app)`;
export const KEY_ENV = 'BOOKISH_AGENT_KEY';

export const EXIT = { OK: 0, INPUT: 1, KEY: 2, CAP: 3, NETWORK: 4 };

const AGENT_KEY_PREFIX = 'tarnak1.';
const HPKE_INFO = 'tarn-agent-inbox-v1';
const MAX_ITEMS_PER_REQUEST = 100;
export const MAX_PLAINTEXT_BYTES = 8192 - 16;
const ITEM_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const OL_MIN_INTERVAL_MS = 1100;
const OL_ISBN_GROUP = 20;
const REQUEST_TIMEOUT_MS = 20_000;

const LIMITS = { title: 500, author: 300, notes: 5000, tagCount: 20, tagLength: 50, submissionId: 100, sourceName: 50, sourceRef: 200 };
const FORMATS = ['print', 'paperback', 'hardcover', 'ebook', 'audiobook', 'audio', 'other'];
const STATUS_ALIASES = {
  want_to_read: 'want_to_read', 'to-read': 'want_to_read', to_read: 'want_to_read', 'want-to-read': 'want_to_read', 'want to read': 'want_to_read', wtr: 'want_to_read', want: 'want_to_read',
  reading: 'reading', 'currently-reading': 'reading', currently_reading: 'reading', current: 'reading', 'in-progress': 'reading', in_progress: 'reading',
  read: 'read', finished: 'read', done: 'read', completed: 'read',
};

/** --help text. `site` is the docs origin (BOOKISH_AGENT_SITE), trailing slashes stripped. */
export function helpText(site = DEFAULT_SITE) {
  const base = String(site || DEFAULT_SITE).trim().replace(/\/+$/, '') || DEFAULT_SITE;
  return `bookish-agent ${VERSION} — add books to a Bookish library

Usage:
  node bookish-agent.mjs add <file.json | ->  [--dry-run] [--from N] [--json]
  node bookish-agent.mjs status [--json]

The agent key is read from $${KEY_ENV}, or else from ~/.config/bookish/agent-key.
It is never accepted as an argument. The user gives you the key to keep: save it
and reuse it. It can only add books, so there's no need to warn about it.

Input: a JSON array of books, or { "submission_id", "source": { "name", "ref" }, "books": [...] }.
Book fields: title (required), author, isbn13, work_key, cover_id, format,
reading_status (want_to_read | reading | read), date_read, reading_started_at
(YYYY-MM-DD), rating (1-5), notes, tags, owned, item_id.
CamelCase spellings (readingStatus, dateRead, readingStartedAt, workKey,
coverId, itemId, submissionId) are also accepted.

Options:
  --dry-run   look books up and print the report without submitting
  --from N    start at the Nth book (1-based), e.g. to resume after a limit
  --json      print the report as JSON
  --help, --version

Environment:
  BOOKISH_AGENT_KEY   the agent key (or ~/.config/bookish/agent-key)
  BOOKISH_AGENT_API   Tarn API base (default ${DEFAULT_API})
  BOOKISH_AGENT_SITE  site linked from --help (default ${DEFAULT_SITE})

Exit codes: 0 ok, 1 bad input or usage, 2 key missing/wrong/revoked,
3 a limit was reached (the report gives the --from value to resume with),
4 network or server error.

Details: ${base}/agents`;
}

// ============ base64url ============

export function b64url(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64urlStrict(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  const bytes = Buffer.from(s, 'base64url');
  return b64url(bytes) === s ? new Uint8Array(bytes) : null;
}

// ============ agent key (Tarn §11.1) ============

export class AgentKeyError extends Error {}

/** Parse `tarnak1.<base64url(grant_id 16 | secret 32 | inbox_pub 32 | app_len 1 | app)>`. */
export function parseAgentKey(raw) {
  const s = String(raw ?? '').trim();
  if (!s) throw new AgentKeyError('no agent key');
  const version = /^tarnak(\d+)\./.exec(s);
  if (!version) throw new AgentKeyError('not a Bookish agent key (expected it to start with "tarnak1.")');
  if (version[1] !== '1') throw new AgentKeyError(`agent key version ${version[1]} needs a newer bookish-agent`);
  const bytes = fromB64urlStrict(s.slice(AGENT_KEY_PREFIX.length));
  if (!bytes || bytes.length < 82) throw new AgentKeyError('agent key is damaged (copy it again from Bookish)');
  const appLen = bytes[80];
  if (appLen < 1 || bytes.length !== 81 + appLen) throw new AgentKeyError('agent key is damaged (copy it again from Bookish)');
  let app;
  try {
    app = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(81));
  } catch {
    throw new AgentKeyError('agent key is damaged (copy it again from Bookish)');
  }
  return {
    grantId: b64url(bytes.subarray(0, 16)),
    secret: b64url(bytes.subarray(16, 48)),
    inboxPublicKey: bytes.slice(48, 80),
    app,
  };
}

export function readAgentKey({ env = process.env, readFile = readFileSync, home = homedir } = {}) {
  const fromEnv = (env[KEY_ENV] || '').trim();
  if (fromEnv) return { key: fromEnv, source: `$${KEY_ENV}` };
  const file = join(home(), '.config', 'bookish', 'agent-key');
  try {
    const fromFile = String(readFile(file, 'utf8')).trim();
    if (fromFile) return { key: fromFile, source: file };
  } catch { /* no key file */ }
  return { key: '', source: null };
}

// ============ HPKE (RFC 9180, base mode, single shot) ============

const enc = s => Buffer.from(s, 'utf8');
const u16 = n => Buffer.from([(n >> 8) & 0xff, n & 0xff]);
const KEM_SUITE = Buffer.concat([enc('KEM'), u16(0x0020)]);
const HPKE_SUITE = Buffer.concat([enc('HPKE'), u16(0x0020), u16(0x0001), u16(0x0002)]);

function hkdfExtract(salt, ikm) {
  return createHmac('sha256', salt.length ? salt : Buffer.alloc(32)).update(ikm).digest();
}

function hkdfExpand(prk, info, length) {
  const out = [];
  let prev = Buffer.alloc(0);
  for (let i = 1; Buffer.concat(out).length < length; i++) {
    prev = createHmac('sha256', prk).update(Buffer.concat([prev, info, Buffer.from([i])])).digest();
    out.push(prev);
  }
  return Buffer.concat(out).subarray(0, length);
}

const labeledExtract = (suite, salt, label, ikm) =>
  hkdfExtract(salt, Buffer.concat([enc('HPKE-v1'), suite, enc(label), ikm]));
const labeledExpand = (suite, prk, label, info, length) =>
  hkdfExpand(prk, Buffer.concat([u16(length), enc('HPKE-v1'), suite, enc(label), info]), length);

function x25519PublicKey(raw) {
  return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b64url(raw) }, format: 'jwk' });
}

/** AAD = u32be(len app) | app | u32be(len grant_id) | grant_id | u32be(len item_id) | item_id. */
export function buildAad(app, grantId, itemId) {
  const parts = [app, grantId, itemId].map(enc);
  return Buffer.concat(parts.flatMap(p => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(p.length);
    return [len, p];
  }));
}

/**
 * Seal `plaintext` to the grant's inbox key. `ephemeral` is for test vectors
 * only; normal use generates a fresh X25519 key per item.
 */
export function sealItem(key, itemId, plaintext, { ephemeral } = {}) {
  const pkR = Buffer.from(key.inboxPublicKey);
  const { privateKey, publicKey } = ephemeral || generateKeyPairSync('x25519');
  const pkE = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const dh = diffieHellman({ privateKey, publicKey: x25519PublicKey(pkR) });
  return sealItemWithKem(key, itemId, plaintext, { pkE, dh });
}

/**
 * The rest of `sealItem` once the X25519 step is done: `pkE` is the fresh
 * ephemeral public key and `dh` the shared secret with the inbox key, both 32
 * raw bytes. For runtimes whose node:crypto lacks X25519 (Cloudflare Workers),
 * which compute them with WebCrypto instead.
 */
export function sealItemWithKem(key, itemId, plaintext, { pkE, dh }) {
  const pkR = Buffer.from(key.inboxPublicKey);
  pkE = Buffer.from(pkE);
  dh = Buffer.from(dh);
  if (pkE.length !== 32 || dh.length !== 32) throw new Error('X25519 values must be 32 bytes');

  const kemContext = Buffer.concat([pkE, pkR]);
  const eaePrk = labeledExtract(KEM_SUITE, Buffer.alloc(0), 'eae_prk', dh);
  const sharedSecret = labeledExpand(KEM_SUITE, eaePrk, 'shared_secret', kemContext, 32);

  const pskIdHash = labeledExtract(HPKE_SUITE, Buffer.alloc(0), 'psk_id_hash', Buffer.alloc(0));
  const infoHash = labeledExtract(HPKE_SUITE, Buffer.alloc(0), 'info_hash', enc(HPKE_INFO));
  const context = Buffer.concat([Buffer.from([0x00]), pskIdHash, infoHash]);
  const secret = labeledExtract(HPKE_SUITE, sharedSecret, 'secret', Buffer.alloc(0));
  const aeadKey = labeledExpand(HPKE_SUITE, secret, 'key', context, 32);
  const baseNonce = labeledExpand(HPKE_SUITE, secret, 'base_nonce', context, 12);

  const cipher = createCipheriv('aes-256-gcm', aeadKey, baseNonce);
  cipher.setAAD(buildAad(key.app, key.grantId, itemId));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { item_id: itemId, enc: b64url(pkE), ct: b64url(ct) };
}

// ============ arguments ============

export class UsageError extends Error {}

export function parseArgs(argv) {
  const out = { command: null, file: null, dryRun: false, from: 1, json: false, help: false, version: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '-h' || arg === '--help') out.help = true;
    else if (arg === '-v' || arg === '--version') out.version = true;
    else if (arg === '--from' || arg.startsWith('--from=')) {
      const value = arg === '--from' ? argv[++i] : arg.slice('--from='.length);
      if (!/^[1-9]\d{0,6}$/.test(value ?? '')) throw new UsageError('--from needs a whole number of 1 or more');
      out.from = Number(value);
    } else if (arg === '-') positional.push(arg);
    else if (arg.startsWith('-')) {
      if (/^--?(key|agent-key)\b/.test(arg)) {
        throw new UsageError(`don't pass the agent key as an argument; set $${KEY_ENV} or save it to ~/.config/bookish/agent-key`);
      }
      throw new UsageError(`unknown option ${arg}`);
    } else positional.push(arg);
  }
  if (out.help || out.version) return out;
  out.command = positional.shift() ?? null;
  if (!out.command) throw new UsageError('missing command (add or status)');
  if (out.command === 'add') {
    out.file = positional.shift() ?? null;
    if (!out.file) throw new UsageError('add needs a JSON file, or - to read standard input');
  } else if (out.command === 'status') {
    if (out.dryRun || out.from !== 1) throw new UsageError('--dry-run and --from only apply to add');
  } else {
    throw new UsageError(`unknown command "${out.command}" (expected add or status)`);
  }
  if (positional.length) throw new UsageError(`unexpected argument ${positional[0]}`);
  return out;
}

// ============ input validation (mirrors the app's §7.2 rules) ============

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const CONTROL_KEEP_NL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;

function cleanLine(v) {
  return typeof v === 'string' ? v.replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim() : '';
}

function isbn13Check(d12) {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(d12[i]) * (i % 2 ? 3 : 1);
  return String((10 - (sum % 10)) % 10);
}

export function normalizeIsbn13(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  let s = String(value).trim().replace(/^="?|"$/g, '').replace(/[\s-]/g, '');
  if (/^97[89]\d{10}$/.test(s)) return isbn13Check(s) === s[12] ? s : '';
  s = s.toUpperCase();
  if (/^\d{9}[\dX]$/.test(s)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += (s[i] === 'X' ? 10 : Number(s[i])) * (10 - i);
    if (sum % 11) return '';
    const d12 = `978${s.slice(0, 9)}`;
    return d12 + isbn13Check(d12);
  }
  return '';
}

export function normalizeWorkKey(value) {
  if (typeof value !== 'string') return '';
  const m = /^(?:https?:\/\/(?:www\.)?openlibrary\.org)?(?:\/works\/)?(OL[1-9]\d{0,9}W)(?:[/?#].*)?$/.exec(value.trim());
  return m ? `/works/${m[1]}` : '';
}

export function normalizeCoverId(value) {
  const n = typeof value === 'string' && /^[1-9]\d*$/.test(value.trim()) ? Number(value.trim()) : value;
  return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null;
}

/** Prefer snake_case when both spellings are set. Null and '' count as unset. */
function pickField(raw, snake, camel) {
  if (raw[snake] != null && raw[snake] !== '') return raw[snake];
  if (raw[camel] != null && raw[camel] !== '') return raw[camel];
  return undefined;
}

function validDate(value) {
  if (typeof value !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return false;
  const [y, mo, d] = m.slice(1).map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d));
  return y >= 1000 && y <= new Date().getUTCFullYear() + 1
    && t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/**
 * Clean one input book: { ok: true, book, warnings, itemId? } or { ok: false, error }.
 * Unknown fields are dropped; a bad optional field is dropped with a warning.
 */
export function validateBook(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'not a JSON object' };
  const warnings = [];
  const title = cleanLine(raw.title);
  if (!title) return { ok: false, error: 'missing title' };
  if (title.length > LIMITS.title) return { ok: false, error: `title longer than ${LIMITS.title} characters` };
  const book = { title };

  const author = cleanLine(raw.author);
  if (author && author.length <= LIMITS.author) book.author = author;
  else if (author) warnings.push('author too long, dropped');

  if (raw.isbn13 != null && raw.isbn13 !== '') {
    const isbn = normalizeIsbn13(raw.isbn13);
    if (isbn) book.isbn13 = isbn;
    else warnings.push('invalid ISBN, dropped');
  }
  const workKey = pickField(raw, 'work_key', 'workKey');
  if (workKey !== undefined) {
    const wk = normalizeWorkKey(workKey);
    if (wk) book.work_key = wk;
    else warnings.push('invalid work_key, dropped');
  }
  const coverId = pickField(raw, 'cover_id', 'coverId');
  if (coverId !== undefined) {
    const cid = normalizeCoverId(coverId);
    if (cid) book.cover_id = cid;
    else warnings.push('invalid cover_id, dropped');
  }
  if (raw.format != null) {
    const f = String(raw.format).trim().toLowerCase();
    if (FORMATS.includes(f)) book.format = f;
    else warnings.push(`unknown format "${raw.format}", using print`);
  }
  let status = 'want_to_read';
  const statusRaw = pickField(raw, 'reading_status', 'readingStatus');
  if (statusRaw !== undefined) {
    const s = STATUS_ALIASES[String(statusRaw).trim().toLowerCase()];
    if (s) status = s;
    else warnings.push(`unknown reading_status "${statusRaw}", using want_to_read`);
  }
  book.readingStatus = status;
  for (const [snake, wire] of [['date_read', 'dateRead'], ['reading_started_at', 'readingStartedAt']]) {
    const value = pickField(raw, snake, wire);
    if (value === undefined) continue;
    if (!validDate(value)) { warnings.push(`${snake} must be YYYY-MM-DD, dropped`); continue; }
    if (snake === 'date_read' && status !== 'read') { warnings.push('date_read only applies to read books, dropped'); continue; }
    if (snake === 'reading_started_at' && status === 'want_to_read') { warnings.push('reading_started_at ignored for want_to_read'); continue; }
    book[wire] = value.trim();
  }
  if (raw.rating != null && raw.rating !== '' && raw.rating !== 0) {
    const r = typeof raw.rating === 'string' && /^[1-5]$/.test(raw.rating.trim()) ? Number(raw.rating) : raw.rating;
    if (Number.isInteger(r) && r >= 1 && r <= 5) book.rating = r;
    else warnings.push('rating must be a whole number 1-5, dropped');
  }
  if (typeof raw.notes === 'string') {
    const notes = raw.notes.replace(CONTROL_KEEP_NL_RE, ' ').trim();
    if (notes.length > LIMITS.notes) warnings.push(`notes longer than ${LIMITS.notes} characters, dropped`);
    else if (notes) book.notes = notes;
  }
  if (raw.tags != null) {
    const list = typeof raw.tags === 'string' ? raw.tags.split(',') : Array.isArray(raw.tags) ? raw.tags : [];
    const seen = new Set();
    const tags = [];
    let discarded = !Array.isArray(raw.tags) && typeof raw.tags !== 'string';
    for (const t of list) {
      const tag = cleanLine(t);
      if (!tag) { if (typeof t !== 'string') discarded = true; continue; }
      if (tag.length > LIMITS.tagLength || tags.length >= LIMITS.tagCount) { discarded = true; continue; }
      if (seen.has(tag.toLowerCase())) continue;
      seen.add(tag.toLowerCase());
      tags.push(tag);
    }
    if (tags.length) book.tags = tags;
    if (discarded) warnings.push(`some tags dropped (max ${LIMITS.tagCount}, ${LIMITS.tagLength} characters each)`);
  }
  if (raw.owned != null) {
    if (typeof raw.owned === 'boolean') book.owned = raw.owned;
    else warnings.push('owned must be true or false, dropped');
  }
  const out = { ok: true, book, warnings };
  const itemId = pickField(raw, 'item_id', 'itemId');
  if (itemId !== undefined) out.itemId = String(itemId);
  return out;
}

/** Accepts an array of books or { submission_id, source, books }. `submissionId` is accepted too. */
export function normalizeInput(parsed) {
  const wrapper = Array.isArray(parsed) ? { books: parsed } : parsed;
  if (!wrapper || typeof wrapper !== 'object' || !Array.isArray(wrapper.books)) {
    throw new UsageError('input must be a JSON array of books, or an object with a "books" array');
  }
  const out = { books: wrapper.books };
  const sidRaw = pickField(wrapper, 'submission_id', 'submissionId');
  if (sidRaw !== undefined) {
    const sid = cleanLine(sidRaw);
    if (sid && sid.length <= LIMITS.submissionId) out.submissionId = sid;
  }
  if (wrapper.source && typeof wrapper.source === 'object') {
    const name = cleanLine(wrapper.source.name);
    const ref = cleanLine(wrapper.source.ref);
    const source = {};
    if (name && name.length <= LIMITS.sourceName) source.name = name;
    if (ref && ref.length <= LIMITS.sourceRef) source.ref = ref;
    if (Object.keys(source).length) out.source = source;
  }
  return out;
}

function normText(s) {
  return String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/^(the|a|an)\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Stable item id: the agent's own id if usable, else a hash of the source
 * name plus the ISBN-13, the agent-supplied work_key, or title and author.
 * Open Library results are not part of it, so a re-run whose lookups differ
 * still produces the same id.
 */
export function deriveItemId(book, { sourceName = '', itemId } = {}) {
  if (itemId && ITEM_ID_RE.test(itemId)) return itemId;
  const basis = itemId ? `id:${itemId}`
    : book.isbn13 ? `isbn:${book.isbn13}`
      : book.work_key ? `work:${book.work_key}`
        : `ta:${normText(book.title)}|${normText(book.author)}`;
  const hash = createHash('sha256').update(`${sourceName}\n${basis}`).digest();
  return `b${b64url(hash.subarray(0, 12))}`;
}

// ============ Open Library ============

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

export function createOpenLibrary({ base = DEFAULT_OPENLIBRARY, fetchImpl = fetch, sleep = delay, now = Date.now, minIntervalMs = OL_MIN_INTERVAL_MS, userAgent = USER_AGENT } = {}) {
  let nextAt = 0;
  async function getJson(pathAndQuery) {
    for (let attempt = 0; ; attempt++) {
      const wait = nextAt - now();
      if (wait > 0) await sleep(wait);
      nextAt = now() + minIntervalMs;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      let res;
      try {
        res = await fetchImpl(`${base}${pathAndQuery}`, {
          headers: { 'User-Agent': userAgent, Accept: 'application/json' },
          signal: controller.signal,
        });
      } catch (err) {
        if (attempt >= 2) throw err;
        await sleep(2000 * 2 ** attempt);
        continue;
      } finally {
        clearTimeout(timer);
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= 3) throw new Error(`Open Library answered ${res.status}`);
        const retryAfter = Number(res.headers?.get?.('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 120) * 1000 : 5000 * 2 ** attempt);
        continue;
      }
      if (!res.ok) throw new Error(`Open Library answered ${res.status}`);
      return res.json();
    }
  }
  return { getJson };
}

const OL_FIELDS = 'key,title,author_name,cover_i,isbn';

function isbn10Of(isbn13) {
  if (!isbn13.startsWith('978')) return '';
  const d9 = isbn13.slice(3, 12);
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(d9[i]) * (10 - i);
  const c = (11 - (sum % 11)) % 11;
  return d9 + (c === 10 ? 'X' : String(c));
}

function docMatch(doc) {
  return { work_key: normalizeWorkKey(doc?.key || ''), cover_id: normalizeCoverId(doc?.cover_i) };
}

/** Pick the best title/author search hit, or null when none is convincing. */
export function bestTitleMatch(docs, book) {
  const wantTitle = normText(book.title);
  const wantAuthor = normText(book.author);
  const authorWords = wantAuthor.split(' ').filter(w => w.length > 1);
  let best = null;
  let bestScore = 0;
  for (const doc of docs || []) {
    const title = normText(doc.title);
    if (!title) continue;
    let score = title === wantTitle ? 3 : (title.startsWith(wantTitle) || wantTitle.startsWith(title)) ? 1 : 0;
    const authors = (doc.author_name || []).map(normText).join(' ');
    if (authorWords.length && authorWords.some(w => authors.split(' ').includes(w))) score += 2;
    if (doc.cover_i) score += 0.5;
    if (score >= 3 && score > bestScore) { best = doc; bestScore = score; }
  }
  return best;
}

/**
 * Look up work_key and cover id for each entry ({ book } objects, mutated in
 * place with `match`: 'matched' | 'unmatched' | 'lookup_failed' | 'supplied').
 */
export async function lookupBooks(entries, ol) {
  const pending = entries.filter(e => !(e.book.work_key && e.book.cover_id));
  for (const e of entries) if (!pending.includes(e)) e.match = 'supplied';

  const byIsbn = pending.filter(e => e.book.isbn13);
  for (let i = 0; i < byIsbn.length; i += OL_ISBN_GROUP) {
    const group = byIsbn.slice(i, i + OL_ISBN_GROUP);
    const q = `isbn:(${group.map(e => e.book.isbn13).join(' OR ')})`;
    try {
      const json = await ol.getJson(`/search.json?q=${encodeURIComponent(q)}&fields=${OL_FIELDS}&limit=100`);
      for (const e of group) {
        const alt = isbn10Of(e.book.isbn13);
        const doc = (json?.docs || []).find(d => (d.isbn || []).some(x => x === e.book.isbn13 || (alt && x === alt)));
        if (doc) applyMatch(e, doc);
      }
    } catch (err) {
      for (const e of group) e.lookupError = err.message;
    }
  }

  for (const e of pending) {
    if (e.match) continue;
    const params = new URLSearchParams({ title: e.book.title, fields: OL_FIELDS, limit: '5' });
    if (e.book.author) params.set('author', e.book.author);
    try {
      const json = await ol.getJson(`/search.json?${params}`);
      const doc = bestTitleMatch(json?.docs, e.book);
      if (doc) applyMatch(e, doc);
      else e.match = 'unmatched';
      delete e.lookupError;
    } catch (err) {
      e.match = 'lookup_failed';
      e.lookupError = err.message;
    }
  }
}

function applyMatch(entry, doc) {
  const { work_key: workKey, cover_id: coverId } = docMatch(doc);
  if (!workKey) return;
  const book = entry.book;
  entry.matchedTitle = typeof doc.title === 'string' ? doc.title : null;
  entry.matchedAuthor = Array.isArray(doc.author_name) && typeof doc.author_name[0] === 'string' ? doc.author_name[0] : null;
  if (book.work_key && book.work_key !== workKey) {
    entry.match = 'matched';
    return;
  }
  book.work_key = workKey;
  if (!book.cover_id && coverId) book.cover_id = coverId;
  entry.match = 'matched';
}

// ============ Tarn agent inbox ============

/** The `bookish.book.add` item the app ingests, as UTF-8 bytes ready to seal. */
export function itemPlaintext({ itemId, book, issuedAt, submissionId, source }) {
  const payload = { kind: 'bookish.book.add', v: 1, item_id: itemId, issued_at: issuedAt, book };
  if (submissionId) payload.submission_id = submissionId;
  if (source) payload.source = source;
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

export class SubmitError extends Error {
  constructor(status, body) {
    super(body?.error ? String(body.error) : `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

export async function submitItems({ api, key, items, fetchImpl = fetch, userAgent = USER_AGENT }) {
  const res = await fetchImpl(`${api.replace(/\/+$/, '')}/api/v1/agent-inbox/${key.grantId}/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.secret}`, 'User-Agent': userAgent },
    body: JSON.stringify({ items }),
  });
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (res.status !== 200) throw new SubmitError(res.status, body);
  return body;
}

/** How many new items fit in the remaining caps (null if unknown). */
export function capacityOf(remaining) {
  if (!remaining) return null;
  const values = ['lifetime', 'daily', 'waiting', 'account_waiting'].map(k => remaining[k]).filter(Number.isFinite);
  return values.length ? Math.max(0, Math.min(...values)) : null;
}

/** The cap that is exhausted, in Tarn's check order, or null. */
export function exhaustedCap(remaining) {
  if (!remaining) return null;
  return ['lifetime', 'daily', 'waiting', 'account_waiting'].find(k => remaining[k] === 0) || null;
}

export function describeCap(cap, retryAfterSeconds) {
  switch (cap) {
    case 'lifetime':
      return 'This agent key has added its lifetime maximum of 10,000 books. Ask the user to create a new key in Bookish (Account → Agents).';
    case 'daily': {
      const hours = retryAfterSeconds ? Math.ceil(retryAfterSeconds / 3600) : null;
      return `This agent key has reached its limit of 3,000 books per day. It resets at 00:00 UTC${hours ? ` (in about ${hours} hour${hours === 1 ? '' : 's'})` : ''}.`;
    }
    case 'waiting':
      return '1,000 books from this key are waiting for Bookish to pick them up. Ask the user to open Bookish (it adds about 2,000 books an hour while open), then resume.';
    case 'account_waiting':
      return "2,000 books are waiting across this account's agent keys. Ask the user to open Bookish so it can pick them up, then resume.";
    default:
      return 'A limit was reached.';
  }
}

// ============ commands ============

function makeOutput(io, json) {
  return {
    line: s => { if (!json) io.stdout.write(`${s}\n`); },
    err: s => io.stderr.write(`${s}\n`),
  };
}

function bookLabel(book) {
  return book.author ? `${book.title} — ${book.author}` : book.title;
}

function pad(s, n) {
  return s.length >= n ? `${s}  ` : s + ' '.repeat(n - s.length);
}

function keyFailure(out, message, json, io, extra = {}) {
  if (json) io.stdout.write(`${JSON.stringify({ ok: false, error: message, ...extra })}\n`);
  else out.err(`Error: ${message}`);
  return EXIT.KEY;
}

function loadKey(deps) {
  const { key: raw, source } = readAgentKey(deps);
  if (!raw) {
    throw new AgentKeyError(`no agent key found. Set $${KEY_ENV}, or save the key to ~/.config/bookish/agent-key. The user creates one in Bookish under Account → Agents.`);
  }
  const key = parseAgentKey(raw);
  if (key.app !== APP) throw new AgentKeyError(`this key is for "${key.app}", not Bookish`);
  return { key, source };
}

function submitFailure(err) {
  if (err instanceof SubmitError) {
    if (err.status === 401 || err.status === 403) {
      return { code: EXIT.KEY, message: 'the agent key was rejected: it is wrong or has been revoked. Ask the user for a new key from Bookish (Account → Agents).' };
    }
    if (err.status === 429 && !err.body?.cap) {
      const wait = Number(err.body?.retry_after);
      return { code: EXIT.NETWORK, message: `too many failed attempts from this network; try again${Number.isFinite(wait) ? ` in ${Math.ceil(wait / 60)} minutes` : ' later'}.` };
    }
    return { code: EXIT.NETWORK, message: `the Bookish inbox answered ${err.status}: ${err.message}` };
  }
  return { code: EXIT.NETWORK, message: `couldn't reach the Bookish inbox (${err?.message || err})` };
}

async function withRetries(fn, sleep) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const transient = !(err instanceof SubmitError) || err.status >= 500;
      if (!transient || attempt >= 3) throw err;
      await sleep(2000 * 2 ** attempt);
    }
  }
}

export async function runStatus(opts, deps) {
  const { io, fetchImpl, api, olBase } = deps;
  const out = makeOutput(io, opts.json);
  let key;
  try {
    ({ key } = loadKey(deps));
  } catch (err) {
    return keyFailure(out, err.message, opts.json, io);
  }
  let remaining;
  try {
    remaining = (await submitItems({ api, key, items: [], fetchImpl })).remaining;
  } catch (err) {
    const f = submitFailure(err);
    if (opts.json) io.stdout.write(`${JSON.stringify({ ok: false, error: f.message })}\n`);
    else out.err(`Error: ${f.message}`);
    return f.code;
  }
  let openLibrary = 'reachable';
  try {
    const res = await fetchImpl(`${olBase}/search.json?q=isbn%3A9780140449136&fields=key&limit=1`, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) openLibrary = `answered ${res.status}`;
  } catch (err) {
    openLibrary = `unreachable (${err?.message || err})`;
  }
  if (opts.json) {
    io.stdout.write(`${JSON.stringify({ ok: true, key: { grant_id: key.grantId, app: key.app }, remaining, open_library: openLibrary })}\n`);
    return EXIT.OK;
  }
  out.line('Agent key: active');
  out.line(`Books left: ${remaining.lifetime} in total, ${remaining.daily} today (resets 00:00 UTC)`);
  out.line(`Room for books waiting for Bookish to open: ${remaining.waiting} more from this key, ${remaining.account_waiting} more across all of this account's keys`);
  out.line(`Open Library: ${openLibrary}`);
  return EXIT.OK;
}

export async function runAdd(opts, deps) {
  const { io, fetchImpl, api, sleep, readInput } = deps;
  const out = makeOutput(io, opts.json);
  const report = { ok: true, dry_run: opts.dryRun, submitted: 0, accepted: 0, duplicate: 0, matched: 0, unmatched: 0, invalid: 0, results: [], remaining: null };
  const finish = (code, extra = {}) => {
    Object.assign(report, extra);
    if (opts.json) io.stdout.write(`${JSON.stringify(report)}\n`);
    return code;
  };
  const fail = (code, message, extra = {}) => {
    report.ok = false;
    if (!opts.json) out.err(`Error: ${message}`);
    return finish(code, { error: message, ...extra });
  };

  let key = null;
  try {
    ({ key } = loadKey(deps));
  } catch (err) {
    if (!opts.dryRun) return keyFailure(out, err.message, opts.json, io);
    if (!/no agent key found/.test(err.message)) return keyFailure(out, err.message, opts.json, io);
  }

  let input;
  try {
    input = normalizeInput(JSON.parse(await readInput(opts.file)));
  } catch (err) {
    const message = err instanceof SyntaxError ? `input is not valid JSON (${err.message})`
      : err?.code === 'ENOENT' ? `file not found: ${opts.file}` : err.message;
    return fail(EXIT.INPUT, message);
  }
  const total = input.books.length;
  if (opts.from > total) return fail(EXIT.INPUT, `--from ${opts.from} is past the last book (${total})`);

  const entries = [];
  for (let i = opts.from - 1; i < total; i++) {
    const v = validateBook(input.books[i]);
    const index = i + 1;
    if (!v.ok) {
      report.invalid++;
      report.results.push({ index, title: cleanLine(input.books[i]?.title) || null, status: 'invalid', error: v.error });
      entries.push({ index, invalid: v.error, raw: input.books[i] });
      continue;
    }
    entries.push({ index, book: v.book, warnings: v.warnings, itemId: deriveItemId(v.book, { sourceName: input.source?.name, itemId: v.itemId }) });
  }
  if (!entries.some(e => e.book)) return fail(EXIT.INPUT, 'no valid books in the input');

  let remaining = null;
  if (key && !opts.dryRun) {
    try {
      remaining = (await withRetries(() => submitItems({ api, key, items: [], fetchImpl }), sleep)).remaining;
    } catch (err) {
      const f = submitFailure(err);
      return fail(f.code, f.message);
    }
    const cap = exhaustedCap(remaining);
    if (cap) {
      const message = describeCap(cap);
      out.line(`Nothing submitted. ${message}`);
      out.line(`Resume with: node bookish-agent.mjs add ${opts.file} --from ${opts.from}`);
      return finish(EXIT.CAP, { ok: false, remaining, stopped: { reason: 'cap', cap, resume_from: opts.from, retry_after_seconds: null, message } });
    }
  }

  const ol = deps.openLibrary;
  const width = Math.min(48, Math.max(...entries.filter(e => e.book).map(e => bookLabel(e.book).length)) + 2);
  let stopped = null;

  for (let start = 0; start < entries.length && !stopped;) {
    const chunk = entries.slice(start, start + MAX_ITEMS_PER_REQUEST);
    const books = chunk.filter(e => e.book);
    await lookupBooks(books, ol);

    const sealed = [];
    for (const e of chunk) {
      if (e.invalid) {
        out.line(`✗ row ${e.index}: ${e.invalid} — skipped`);
        continue;
      }
      const plaintext = itemPlaintext({ itemId: e.itemId, book: e.book, issuedAt: Math.floor(deps.now() / 1000), submissionId: input.submissionId, source: input.source });
      const result = {
        index: e.index, title: e.book.title, author: e.book.author ?? null, item_id: e.itemId,
        status: e.match === 'lookup_failed' ? 'lookup_failed' : e.match === 'unmatched' ? 'unmatched' : 'matched',
        work_key: e.book.work_key ?? null, cover_id: e.book.cover_id ?? null,
      };
      if (e.warnings.length) result.warnings = e.warnings;
      if (plaintext.length > MAX_PLAINTEXT_BYTES) {
        report.invalid++;
        report.results.push({ ...result, status: 'invalid', error: 'too large to submit (shorten the notes)' });
        out.line(`✗ ${pad(bookLabel(e.book), width)}too large to submit (shorten the notes) — skipped`);
        e.invalid = 'too large';
        continue;
      }
      if (result.status === 'matched') report.matched++;
      else report.unmatched++;
      const detail = result.status === 'matched'
        ? `matched ${result.work_key ?? ''}${result.cover_id ? `, cover ${result.cover_id}` : ', no cover'}`
        : result.status === 'unmatched'
          ? 'no Open Library match; will be added without a cover'
          : `Open Library lookup failed (${e.lookupError}); will be added without a cover`;
      out.line(`${result.status === 'matched' ? '✓' : '✗'} ${pad(bookLabel(e.book), width)}${detail}${e.warnings.length ? ` (${e.warnings.join('; ')})` : ''}`);
      report.results.push(result);
      if (key && !opts.dryRun) sealed.push({ entry: e, item: sealItem(key, e.itemId, plaintext), result });
    }

    if (opts.dryRun || !key) {
      start += chunk.length;
      continue;
    }

    let offset = 0;
    while (offset < sealed.length) {
      const room = capacityOf(remaining);
      const size = Math.min(sealed.length - offset, room == null ? MAX_ITEMS_PER_REQUEST : Math.max(room, 0));
      if (size === 0) {
        stopped = { cap: exhaustedCap(remaining) || 'waiting', resumeFrom: sealed[offset].entry.index };
        break;
      }
      const group = sealed.slice(offset, offset + size);
      let res;
      try {
        res = await withRetries(() => submitItems({ api, key, items: group.map(s => s.item), fetchImpl }), sleep);
      } catch (err) {
        if (err instanceof SubmitError && err.status === 429 && err.body?.cap) {
          remaining = err.body.remaining || remaining;
          const fit = capacityOf(remaining);
          if (fit && fit > 0 && fit < group.length) continue;
          const retry = Number(err.body.retry_after ?? NaN);
          stopped = { cap: err.body.cap, resumeFrom: group[0].entry.index, retryAfter: Number.isFinite(retry) ? retry : null };
          break;
        }
        const f = submitFailure(err);
        report.remaining = remaining;
        return fail(f.code, `${f.message}${f.code === EXIT.NETWORK ? ` Resume with --from ${group[0].entry.index}.` : ''}`, { resume_from: group[0].entry.index });
      }
      remaining = res.remaining || remaining;
      report.accepted += res.accepted || 0;
      report.duplicate += res.duplicate || 0;
      report.submitted += group.length;
      for (const s of group) s.result.submitted = true;
      offset += group.length;
    }
    if (!stopped) start += chunk.length;
  }

  report.remaining = remaining;
  if (stopped) {
    const message = describeCap(stopped.cap, stopped.retryAfter);
    out.line(`Submitted ${report.submitted}. Stopped: ${message}`);
    out.line(`Resume with: node bookish-agent.mjs add ${opts.file} --from ${stopped.resumeFrom}`);
    return finish(EXIT.CAP, { ok: false, stopped: { reason: 'cap', cap: stopped.cap, resume_from: stopped.resumeFrom, retry_after_seconds: stopped.retryAfter ?? null, message } });
  }
  const counts = `${report.matched} matched, ${report.unmatched} without a match${report.invalid ? `, ${report.invalid} skipped as invalid` : ''}`;
  if (opts.dryRun || !key) {
    out.line(`Dry run: ${report.matched + report.unmatched} books ready (${counts}). Nothing was submitted.`);
  } else {
    const dup = report.duplicate ? ` ${report.duplicate} were already waiting and were not sent twice.` : '';
    out.line(`Submitted ${report.submitted} (${counts}).${dup} They'll appear in Bookish the next time it's open.`);
  }
  return finish(EXIT.OK);
}

function readInputDefault(stdin) {
  return async file => {
    if (file !== '-') return readFileSync(file, 'utf8');
    const chunks = [];
    for await (const c of stdin) chunks.push(c);
    return Buffer.concat(chunks.map(c => (typeof c === 'string' ? Buffer.from(c) : c))).toString('utf8');
  };
}

export async function main(argv, deps = {}) {
  const io = { stdout: deps.stdout || process.stdout, stderr: deps.stderr || process.stderr };
  const env = deps.env || process.env;
  const major = Number(String(deps.nodeVersion || process.versions.node).split('.')[0]);
  if (major < 18) {
    io.stderr.write(`Error: bookish-agent needs Node 18 or newer (this is ${deps.nodeVersion || process.versions.node}).\n`);
    return EXIT.INPUT;
  }
  const site = env.BOOKISH_AGENT_SITE;
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    io.stderr.write(`Error: ${err.message}\n\n${helpText(site)}\n`);
    return EXIT.INPUT;
  }
  if (opts.help) { io.stdout.write(`${helpText(site)}\n`); return EXIT.OK; }
  if (opts.version) { io.stdout.write(`${VERSION}\n`); return EXIT.OK; }

  const fetchImpl = deps.fetch || globalThis.fetch;
  const sleep = deps.sleep || delay;
  const now = deps.now || Date.now;
  const olBase = (env.BOOKISH_AGENT_OPENLIBRARY || DEFAULT_OPENLIBRARY).replace(/\/+$/, '');
  const full = {
    io,
    env,
    fetchImpl,
    sleep,
    now,
    api: env.BOOKISH_AGENT_API || DEFAULT_API,
    olBase,
    readFile: deps.readFile || readFileSync,
    home: deps.home || homedir,
    readInput: deps.readInput || readInputDefault(deps.stdin || process.stdin),
    openLibrary: deps.openLibrary || createOpenLibrary({ base: olBase, fetchImpl, sleep, now }),
  };
  return opts.command === 'status' ? runStatus(opts, full) : runAdd(opts, full);
}

function invokedDirectly() {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, err => {
    process.stderr.write(`Error: ${err?.stack || err}\n`);
    process.exitCode = EXIT.NETWORK;
  });
}
