// kudos.js — single-heart reactions on friends' finishes (#239).
//
// Wire format. A kudos is one entry in the REACTOR's existing per-pair
// share-log to the book owner — never a fan-out:
//
//   content_id = `reactions:<work_key>:heart`
//
// published with the generic share-log API (`tarn.advanced.shareLog.share` /
// `.unshare`). The content_id is deterministic, so re-hearting is idempotent
// and un-hearting is a plain OP_REMOVE (final-state semantics). Share-log ops
// are encrypted under the pair key, so the server never sees the work_key.
// Older clients never see kudos at all: `tarn.books.listShared` keeps only
// `books:` content_ids.
//
// The carrier. A share-log op must point at a stored blob (tx_id + content
// key). Every heart from this account points at the same tiny record in the
// `reactions` collection (`{ reactionId: 'heart', kind: 'heart' }`), created
// once and reused. Its primary key is a constant, so its plaintext Eid tag
// identifies no book, and hearting never writes a new entry per book. The
// recipient never fetches it: the content_id alone says what was hearted.
//
// Reading. Received kudos come from each non-muted friend's share-log state
// to us (`tarn.advanced.shareLog.read`, served from the SDK cache that
// `books.listShared` just synced), matched against our own finished, public
// books. Given kudos come from our outbound state
// (`tarn.reactions.listSharedWith`), so the filled ♥ agrees across devices.
//
// Failure posture (no error theater for a heart):
//   - TarnPasskeyOnlyError (unmigrated passkey session, tarn#73): kudos are
//     switched off for the session and the UI drops every ♥.
//   - Anything else (rate limit, offline): the intent is kept and persisted,
//     the ♥ stays as tapped, and flushPendingKudos() retries it later.

import * as tarnService from './tarn_service.js';
import * as friends from './friends.js';
import { READING_STATUS, normalizeReadingStatus } from './reading_status.js';

export const KUDOS_KIND = 'heart';
const COLLECTION = 'reactions';
const CONTENT_PREFIX = `${COLLECTION}:`;
const KIND_SUFFIX = `:${KUDOS_KIND}`;
const CARRIER_ID = 'heart';

// Both keys are cleared on sign-out by tarn_service's clearLocalMetadata().
// { dlk, txid } of this account's carrier record.
const CARRIER_KEY = 'bookish.kudos.carrier';
// { dlk, items: { [share_pub|work_key]: { share_pub, work_key, on } } } —
// taps that have not reached the share-log yet.
const PENDING_KEY = 'bookish.kudos.pending';

export const KUDOS_UNAVAILABLE_EVENT = 'bookish:kudos-unavailable';

// ============ Content ids ============

export function kudosContentId(workKey) {
  return `${CONTENT_PREFIX}${workKey}${KIND_SUFFIX}`;
}

/** work_key for a `reactions:<work_key>:heart` content_id, else null. */
export function parseKudosContentId(contentId) {
  if (typeof contentId !== 'string') return null;
  if (!contentId.startsWith(CONTENT_PREFIX) || !contentId.endsWith(KIND_SUFFIX)) return null;
  const workKey = contentId.slice(CONTENT_PREFIX.length, contentId.length - KIND_SUFFIX.length);
  return workKey || null;
}

/** `listSharedWith` strips the collection prefix; this undoes the rest. */
function parseKudosPrimaryKey(primaryKey) {
  return parseKudosContentId(`${CONTENT_PREFIX}${primaryKey}`);
}

/**
 * Whether a recent-finish event can carry a ♥: the friend shared it (private
 * books never reach us, but check anyway) and it has a work_key to address.
 */
export function isReactable(event) {
  const conn = event?.connection;
  const book = event?.book;
  if (!conn || typeof conn.share_pub !== 'string' || !conn.share_pub) return false;
  if (typeof conn.signing_pub !== 'string' || !conn.signing_pub) return false;
  if (!book || book.is_private === true) return false;
  return typeof book.work_key === 'string' && book.work_key.length > 0;
}

// ============ Session state (scoped to the signed-in account) ============

let _scope = null;
let _unavailable = false;
let _carrier = null;                  // Promise<{ txid, shareKey }>
let _retryNotBefore = 0;
const _given = new Map();             // share_pub -> Set<work_key>, from outbound state
const _givenLoads = new Map();        // share_pub -> Promise<Set<work_key>>
const _confirmed = new Map();         // key -> boolean, published this session
const _desired = new Map();           // key -> boolean, tapped but not yet published
const _workers = new Map();           // key -> Promise
let _ownLibraryProvider = () => [];

function keyFor(sharePub, workKey) {
  return `${sharePub}|${workKey}`;
}

function resetSession() {
  _unavailable = false;
  _carrier = null;
  _retryNotBefore = 0;
  _given.clear();
  _givenLoads.clear();
  _confirmed.clear();
  _desired.clear();
  _workers.clear();
}

function currentDlk() {
  try { return tarnService.getDataLookupKey() || null; } catch { return null; }
}

function ensureScope() {
  const scope = tarnService.isLoggedIn() ? (currentDlk() || '') : null;
  if (scope !== _scope) {
    _scope = scope;
    resetSession();
  }
  return scope;
}

function isPasskeyOnlyError(err) {
  return err?.name === 'TarnPasskeyOnlyError';
}

function markUnavailable() {
  if (_unavailable) return;
  _unavailable = true;
  _desired.clear();
  writePending({});
  try {
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent(KUDOS_UNAVAILABLE_EVENT));
    }
  } catch { /* ignore */ }
}

/** False when signed out or when this session can't publish to share-logs. */
export function isKudosAvailable() {
  ensureScope();
  return tarnService.isLoggedIn() && !_unavailable;
}

/** Supplies the user's own library (BookRepository entries) for matching. */
export function setOwnLibraryProvider(fn) {
  _ownLibraryProvider = typeof fn === 'function' ? fn : () => [];
}

// ============ Persisted pending taps ============

function readPending() {
  const scope = _scope;
  if (!scope) return {};
  try {
    const parsed = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
    if (!parsed || parsed.dlk !== scope || !parsed.items || typeof parsed.items !== 'object') return {};
    return parsed.items;
  } catch {
    return {};
  }
}

function writePending(items) {
  try {
    if (!_scope || Object.keys(items).length === 0) {
      localStorage.removeItem(PENDING_KEY);
      return;
    }
    localStorage.setItem(PENDING_KEY, JSON.stringify({ dlk: _scope, items }));
  } catch { /* best-effort */ }
}

function recordPending(sharePub, workKey, on) {
  const items = readPending();
  items[keyFor(sharePub, workKey)] = { share_pub: sharePub, work_key: workKey, on: !!on };
  writePending(items);
}

function clearPending(key) {
  const items = readPending();
  if (!(key in items)) return;
  delete items[key];
  writePending(items);
}

// ============ Given kudos (our outbound state) ============

/**
 * Whether we have hearted this friend's finish. Synchronous: an unconfirmed
 * tap wins, then anything published this session, then the outbound state
 * loaded by loadGivenKudos().
 */
export function isKudosGiven(connection, workKey) {
  ensureScope();
  const sharePub = connection?.share_pub;
  if (!sharePub || !workKey) return false;
  const key = keyFor(sharePub, workKey);
  if (_desired.has(key)) return _desired.get(key);
  const pending = readPending()[key];
  if (pending) return !!pending.on;
  if (_confirmed.has(key)) return _confirmed.get(key);
  return !!_given.get(sharePub)?.has(workKey);
}

/**
 * Load which works we've hearted for one friend, from the SDK's view of our
 * outbound share-log to them. Cached per session; fail-soft (empty set).
 */
export async function loadGivenKudos(connection) {
  ensureScope();
  const sharePub = connection?.share_pub;
  if (!sharePub || _unavailable) return new Set();
  if (_given.has(sharePub)) return _given.get(sharePub);
  if (_givenLoads.has(sharePub)) return _givenLoads.get(sharePub);
  const load = (async () => {
    try {
      const client = await tarnService.getClient();
      if (typeof client?.reactions?.listSharedWith !== 'function') return new Set();
      const keys = await client.reactions.listSharedWith(connection);
      const set = new Set();
      for (const pk of keys || []) {
        const workKey = parseKudosPrimaryKey(pk);
        if (workKey) set.add(workKey);
      }
      _given.set(sharePub, set);
      return set;
    } catch (err) {
      if (isPasskeyOnlyError(err)) markUnavailable();
      else console.warn('[Bookish:Kudos] given-kudos load failed:', err?.message || err);
      return new Set();
    } finally {
      _givenLoads.delete(sharePub);
    }
  })();
  _givenLoads.set(sharePub, load);
  return load;
}

// ============ Publishing ============

async function resolveCarrier(client) {
  const dlk = currentDlk();
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem(CARRIER_KEY) || 'null'); } catch { stored = null; }
  if (dlk && stored && stored.dlk === dlk && typeof stored.txid === 'string') {
    try {
      const shareKey = await client.advanced.entries.getShareKey(stored.txid);
      if (shareKey) return { txid: stored.txid, shareKey };
    } catch { /* fall through and mint a fresh carrier */ }
  }
  const created = await client.advanced.entries.create(COLLECTION, {
    reactionId: CARRIER_ID,
    kind: KUDOS_KIND,
  });
  if (!created?.txid || !created?.shareKey) {
    throw new Error('kudos: carrier record came back without a share key');
  }
  if (dlk) {
    try { localStorage.setItem(CARRIER_KEY, JSON.stringify({ dlk, txid: created.txid })); } catch { /* ignore */ }
  }
  return { txid: created.txid, shareKey: created.shareKey };
}

function getCarrier(client) {
  if (!_carrier) {
    _carrier = resolveCarrier(client).catch(err => {
      _carrier = null;
      throw err;
    });
  }
  return _carrier;
}

async function publish(client, connection, workKey, on) {
  const contentId = kudosContentId(workKey);
  if (on) {
    const { txid, shareKey } = await getCarrier(client);
    await client.advanced.shareLog.share(connection, contentId, txid, shareKey);
  } else {
    await client.advanced.shareLog.unshare(connection, contentId);
  }
}

function knownState(sharePub, workKey) {
  const key = keyFor(sharePub, workKey);
  if (_confirmed.has(key)) return _confirmed.get(key);
  const given = _given.get(sharePub);
  return given ? given.has(workKey) : undefined;
}

// Publish until the share-log matches the latest tap. Taps that land while a
// publish is in flight just move the target; the loop picks them up.
async function drive(connection, workKey) {
  const sharePub = connection.share_pub;
  const key = keyFor(sharePub, workKey);
  let client;
  try {
    client = await tarnService.getClient();
  } catch (err) {
    return { ok: false, reason: 'deferred', error: err };
  }
  for (;;) {
    if (!_desired.has(key)) return { ok: true, on: knownState(sharePub, workKey) === true };
    const want = _desired.get(key);
    if (knownState(sharePub, workKey) !== want) {
      try {
        await publish(client, connection, workKey, want);
      } catch (err) {
        if (isPasskeyOnlyError(err)) {
          markUnavailable();
          return { ok: false, reason: 'unavailable' };
        }
        if (err?.name === 'TarnRateLimitError' && Number.isFinite(err.retryAfterSeconds)) {
          _retryNotBefore = Date.now() + err.retryAfterSeconds * 1000;
        }
        console.warn('[Bookish:Kudos] publish deferred:', err?.message || err);
        return { ok: false, reason: 'deferred', error: err };
      }
      _confirmed.set(key, want);
      _given.get(sharePub)?.[want ? 'add' : 'delete'](workKey);
    }
    if (_desired.get(key) === want) {
      _desired.delete(key);
      clearPending(key);
      return { ok: true, on: want };
    }
  }
}

/**
 * Set (on=true) or clear (on=false) our ♥ on a friend's finish. Publishes to
 * that one connection only. Never throws; resolves with
 * `{ ok, on?, reason? }` where reason is 'invalid' | 'unavailable' |
 * 'deferred' (kept and retried by flushPendingKudos).
 */
export function setKudos(connection, workKey, on) {
  ensureScope();
  if (!isReactable({ connection, book: { work_key: workKey } })) {
    return Promise.resolve({ ok: false, reason: 'invalid' });
  }
  if (!tarnService.isLoggedIn() || _unavailable) {
    return Promise.resolve({ ok: false, reason: 'unavailable' });
  }
  const key = keyFor(connection.share_pub, workKey);
  _desired.set(key, !!on);
  recordPending(connection.share_pub, workKey, on);
  if (_workers.has(key)) return _workers.get(key);
  const worker = drive(connection, workKey).finally(() => _workers.delete(key));
  _workers.set(key, worker);
  return worker;
}

/**
 * Retry taps that didn't reach the share-log (rate limit, offline, reload
 * mid-flight). Safe to call often: respects Retry-After and does nothing
 * when there is nothing pending.
 */
export async function flushPendingKudos() {
  ensureScope();
  if (!tarnService.isLoggedIn() || _unavailable) return { attempted: 0 };
  if (Date.now() < _retryNotBefore) return { attempted: 0 };
  const items = Object.entries(readPending());
  if (items.length === 0) return { attempted: 0 };
  let connections = [];
  try {
    connections = await friends.listConnections();
  } catch {
    return { attempted: 0 };
  }
  const bySharePub = new Map(connections.filter(c => c?.share_pub).map(c => [c.share_pub, c]));
  let attempted = 0;
  for (const [key, item] of items) {
    const connection = bySharePub.get(item.share_pub);
    if (!connection) {
      clearPending(key); // friend removed — nothing left to publish to
      continue;
    }
    attempted++;
    const result = await setKudos(connection, item.work_key, item.on);
    if (!result.ok) break; // still throttled/offline; try again next cycle
  }
  return { attempted };
}

/**
 * Re-publish hearts after a share-log snapshot replaced our outbound state
 * to `connection` (the friends backfill). `primaryKeys` are the
 * `reactions.listSharedWith` values captured before the snapshot.
 */
export async function republishKudos(client, connection, primaryKeys) {
  const workKeys = (primaryKeys || []).map(parseKudosPrimaryKey).filter(Boolean);
  if (workKeys.length === 0) return { republished: 0 };
  const { txid, shareKey } = await getCarrier(client);
  let republished = 0;
  for (const workKey of workKeys) {
    await client.advanced.shareLog.share(connection, kudosContentId(workKey), txid, shareKey);
    republished++;
  }
  return { republished };
}

// ============ Received kudos ============

/**
 * Kudos friends have published to us: `[{ connection, workKey }]`. Muted
 * friends are skipped. Reads each friend's share-log state from the SDK
 * cache (warm after `books.listShared`); a friend whose read fails is
 * skipped.
 */
export async function getReceivedKudos() {
  ensureScope();
  if (!tarnService.isLoggedIn()) return [];
  let client;
  try { client = await tarnService.getClient(); } catch { return []; }
  if (typeof client?.advanced?.shareLog?.read !== 'function') return [];

  let connections = [];
  try {
    connections = await friends.listConnections();
  } catch {
    return [];
  }
  const visible = [];
  for (const conn of connections || []) {
    if (!conn?.share_pub || !conn.signing_pub) continue;
    if (conn.muted === true) continue;
    if (conn.muted === undefined && await friends.isMuted(conn)) continue;
    visible.push(conn);
  }

  const results = await Promise.allSettled(visible.map(conn => client.advanced.shareLog.read(conn)));
  const out = [];
  results.forEach((r, idx) => {
    if (r.status !== 'fulfilled') {
      if (isPasskeyOnlyError(r.reason)) markUnavailable();
      return;
    }
    for (const contentId of Object.keys(r.value || {})) {
      const workKey = parseKudosContentId(contentId);
      if (workKey) out.push({ connection: visible[idx], workKey });
    }
  });
  return out;
}

/**
 * Pick the one received-kudos line to show: the user's most recently
 * finished book that friends have hearted, plus who hearted it. Only books
 * the user still shares (public) and still has as finished count — a book
 * made private or moved back to Reading drops its kudos from view.
 *
 * @returns {{ book: object, connections: object[] } | null}
 */
export function pickReceivedKudosLine(received, ownBooks) {
  const finishedByWork = new Map();
  for (const book of ownBooks || []) {
    if (!book || typeof book.work_key !== 'string' || !book.work_key) continue;
    if (book.is_private === true) continue;
    if (normalizeReadingStatus(book) !== READING_STATUS.READ) continue;
    const prev = finishedByWork.get(book.work_key);
    if (!prev || (book.dateRead || 0) > (prev.dateRead || 0)) finishedByWork.set(book.work_key, book);
  }

  const groups = new Map();
  for (const { connection, workKey } of received || []) {
    const book = finishedByWork.get(workKey);
    if (!book || !connection?.share_pub) continue;
    const group = groups.get(workKey) || { book, connections: [] };
    if (!group.connections.some(c => c.share_pub === connection.share_pub)) group.connections.push(connection);
    groups.set(workKey, group);
  }

  let best = null;
  for (const group of groups.values()) {
    if (!best) { best = group; continue; }
    const a = group.book.dateRead || 0;
    const b = best.book.dateRead || 0;
    if (a > b || (a === b && String(group.book.title || '').localeCompare(String(best.book.title || '')) < 0)) {
      best = group;
    }
  }
  if (!best) return null;
  best.connections.sort((x, y) => {
    const ex = x.established_at || 0;
    const ey = y.established_at || 0;
    if (ex !== ey) return ey - ex;
    return x.share_pub.localeCompare(y.share_pub);
  });
  return best;
}

/** getReceivedKudos() matched against the user's own library. */
export async function getReceivedKudosLine() {
  const received = await getReceivedKudos();
  if (received.length === 0) return null;
  let ownBooks = [];
  try { ownBooks = _ownLibraryProvider() || []; } catch { ownBooks = []; }
  return pickReceivedKudosLine(received, ownBooks);
}

/** Test hook: drop all module state. */
export function _resetKudosForTests() {
  _scope = null;
  resetSession();
  _ownLibraryProvider = () => [];
}

export const STORAGE_KEYS = {
  CARRIER: CARRIER_KEY,
  PENDING: PENDING_KEY,
};
