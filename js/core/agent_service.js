// agent_service.js — App wiring for agent write access.
//
// Binds the DOM-free AgentIngest engine to the signed-in Tarn client, the
// BookRepository, covers and friend sharing; exposes key management for
// Account → Agents. One engine per signed-in account; sign-out drops it.

import { AgentIngest } from './agent_ingest.js';
import { createWritePacer } from './agent_pacer.js';
import { createChunkStore, createUndoStore, pacerStorageKey } from './agent_local_store.js';
import { addedByFor, keyStats, summarizeBatches } from './agent_imports.js';
import { fetchAndValidateCover } from './cover_pipeline.js';
import { coverFitMode } from './search_core.js';
import { resizeImageToBase64 } from './image_utils.js';
import { republishKudos } from './kudos.js';
import { FREE_LIMIT } from './subscription.js';
import * as friends from './friends.js';

export const LABEL_MAX = 64;
// Up to this many books per run share book by book, like manual adds; more
// than that publish whole-shelf snapshots so a big import stays far under
// Tarn's 2,000 share-log publishes an hour.
const PER_BOOK_SHARE_MAX = 20;
const SNAPSHOT_EVERY = 250;
// How long a reconnect waits for books the old key already sent to land
// before revoking it (revoking deletes whatever is still waiting).
const RETIRE_INGEST_WAIT_MS = 20_000;

export function coverUrlFor(coverId) {
  return `https://covers.openlibrary.org/b/id/${coverId}-L.jpg?default=false`;
}

/**
 * @param {{
 *   tarnService: object,
 *   getBookRepo: () => object|null,
 *   getPublicBookIds: () => string[],
 *   onWarn?: (...a: any[]) => void,
 * }} opts
 */
export function createAgentService({ tarnService, getBookRepo, getPublicBookIds, onWarn = console.warn }) {
  const listeners = new Set();
  let session = null; // { dlk, client, engine, active }
  let pending = null;

  const emit = ev => {
    for (const fn of listeners) {
      try { fn(ev); } catch (err) { onWarn('[Bookish:Agents] listener failed:', err); }
    }
  };

  async function snapshotShelf(client) {
    let conns = [];
    try { conns = await client.connections.list(); } catch { return; }
    const ids = getPublicBookIds();
    for (const conn of conns) {
      if (!conn?.share_pub || conn.muted) continue;
      try {
        const kudos = typeof client.reactions?.listSharedWith === 'function'
          ? await client.reactions.listSharedWith(conn) : [];
        await client.books.shareManyTo(conn, ids);
        if (kudos.length) await republishKudos(client, conn, kudos);
      } catch (err) {
        if (err?.name === 'TarnPasskeyOnlyError') return;
        onWarn('[Bookish:Agents] shelf snapshot failed:', conn.share_pub.slice(0, 8), err?.message || err);
      }
    }
    friends.invalidateFriendLibraryCache();
  }

  function createSharer(client) {
    let runIds = [];
    let unflushed = [];
    const perBook = async (ids, op) => {
      for (const id of ids) {
        try {
          if (op === 'share') await client.books.shareWithAll(id);
          else for (const conn of await client.connections.list()) await client.books.unshare(conn, id).catch(() => {});
        } catch (err) {
          if (err?.name === 'TarnPasskeyOnlyError') return;
          onWarn('[Bookish:Agents] share failed:', id, err?.message || err);
        }
      }
      friends.invalidateFriendLibraryCache();
    };
    return {
      async added(ids, { final }) {
        runIds.push(...ids);
        unflushed.push(...ids);
        if (!final && runIds.length > PER_BOOK_SHARE_MAX && unflushed.length >= SNAPSHOT_EVERY) {
          unflushed = [];
          await snapshotShelf(client);
        }
        if (!final) return;
        const todo = unflushed;
        const small = runIds.length <= PER_BOOK_SHARE_MAX;
        runIds = [];
        unflushed = [];
        if (!todo.length) return;
        if (small) await perBook(todo, 'share');
        else await snapshotShelf(client);
      },
      async removed(ids) {
        if (ids.length <= PER_BOOK_SHARE_MAX) await perBook(ids, 'unshare');
        else await snapshotShelf(client);
      },
    };
  }

  async function fetchCover(coverId) {
    const cover = await fetchAndValidateCover(coverUrlFor(coverId), 'openlibrary', { resizeFn: resizeImageToBase64 });
    if (!cover?.base64) return null;
    return { coverImage: cover.base64, mimeType: cover.mime, coverFit: coverFitMode(cover.width, cover.height) };
  }

  async function ensureSession() {
    if (!tarnService.isLoggedIn()) return null;
    const dlk = tarnService.getDataLookupKey();
    if (session?.dlk === dlk && session.active) return session;
    if (session) session.active = false;
    const client = await tarnService.getClient();
    if (!client?.agentGrants || !client.imports || !client['agent-keys']) return null;
    const s = { dlk, client, active: true };
    const repo = () => getBookRepo();
    s.engine = new AgentIngest({
      grants: client.agentGrants,
      books: client.books,
      imports: client.imports,
      keys: client['agent-keys'],
      getLibrary: () => repo()?.getAll() || [],
      roomLeft: () => FREE_LIMIT - (repo()?.getAll().length || 0),
      onBooksWritten: async records => {
        const eids = await Promise.all(records.map(r => client.books.eidFor(r.bookId)));
        await repo()?.applyAgentCreates(records, eids);
      },
      onBooksRemoved: async ids => {
        await repo()?.hideAgentRemoved(ids);
        emit({ type: 'books-removed', bookIds: ids });
      },
      fetchCover,
      pacer: createWritePacer({ storageKey: pacerStorageKey(dlk) }),
      chunkStore: createChunkStore(dlk),
      undoStore: createUndoStore(dlk),
      share: createSharer(client),
      emit,
      isActive: () => s.active && tarnService.isLoggedIn() && tarnService.getDataLookupKey() === dlk,
    });
    session = s;
    return s;
  }

  const service = {
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    /** Run ingest after a completed sync. Single-flight; never throws. */
    runIngest() {
      if (pending) return pending;
      pending = (async () => {
        try {
          const s = await ensureSession();
          if (s) await s.engine.run();
        } catch (err) {
          onWarn('[Bookish:Agents] ingest failed:', err?.message || err);
        } finally {
          pending = null;
        }
      })();
      return pending;
    },

    reset() {
      if (session) session.active = false;
      session = null;
      emit({ type: 'reset' });
    },

    held() {
      return session ? [...session.engine.held.values()] : [];
    },

    async acceptHeld(grantId) {
      const s = await ensureSession();
      return s ? s.engine.acceptHeld(grantId) : { added: 0 };
    },

    async discardHeld(grantId) {
      const s = await ensureSession();
      return s ? s.engine.discardHeld(grantId) : { discarded: 0 };
    },

    async undo(importId) {
      const s = await ensureSession();
      if (!s) throw new Error('Sign in to undo');
      return s.engine.undo(importId);
    },

    batchLiveBookIds(importId) {
      if (!session) return [];
      const live = new Set((getBookRepo()?.getAll() || []).map(e => e.bookId));
      return summarizeBatches(session.engine.importsSnapshot(), live).find(b => b.importId === importId)?.liveBookIds || [];
    },

    /** "Added by" for a book, from the last-loaded imports records. */
    addedBy(bookId) {
      const repo = getBookRepo();
      const live = new Set((repo?.getAll() || []).map(e => e.bookId));
      return session ? addedByFor(session.engine.importsSnapshot(), bookId, live) : null;
    },

    // ============ Keys (Account → Agents) ============

    /** Keys merged from Tarn's grant list and Bookish's agent-keys records. */
    async listKeys() {
      const s = await ensureSession();
      if (!s) return [];
      const [grants, settings, records, connections] = await Promise.all([
        s.client.agentGrants.list(),
        s.client['agent-keys'].list(),
        s.engine._loadImports(true),
        listConnections(s),
      ]);
      const live = new Set((getBookRepo()?.getAll() || []).map(e => e.bookId));
      const byId = new Map(settings.map(k => [k.grantId, k]));
      const out = grants.map(g => {
        const k = byId.get(g.grant_id);
        byId.delete(g.grant_id);
        return {
          grantId: g.grant_id,
          label: k?.label || g.label || 'Agent',
          holdForReview: !!k?.holdForReview,
          // Tarn timestamps are Unix seconds; the app's are milliseconds.
          createdAt: k?.createdAt ?? (g.created_at != null ? g.created_at * 1000 : null),
          revoked: !!g.revoked_at,
          waiting: g.waiting ?? 0,
          itemsToday: g.items_today ?? 0,
          itemsUsed: g.items_used ?? 0,
          lastUsedAt: g.last_used_at != null ? g.last_used_at * 1000 : null,
          hasLocalKey: g.has_local_key !== false,
          ...keyStats(records, live, g.grant_id),
        };
      });
      // Revoked keys drop out of Tarn's list; their batches stay undoable.
      for (const r of records) {
        if (r.grantId && !byId.has(r.grantId) && !out.some(k => k.grantId === r.grantId)) {
          byId.set(r.grantId, { grantId: r.grantId, label: r.label || 'Agent' });
        }
      }
      for (const k of byId.values()) {
        out.push({
          grantId: k.grantId, label: k.label, holdForReview: !!k.holdForReview,
          createdAt: k.createdAt ?? null, revoked: true, waiting: 0, itemsToday: 0, itemsUsed: 0,
          lastUsedAt: null, hasLocalKey: false, ...keyStats(records, live, k.grantId),
        });
      }
      const clientOf = new Map(connections.map(c => [c.grantId, c.clientId]));
      for (const k of out) if (clientOf.has(k.grantId)) k.clientId = clientOf.get(k.grantId);
      return foldReconnects(out).sort((a, b) => (a.revoked - b.revoked) || ((b.createdAt || 0) - (a.createdAt || 0)));
    },

    /** Active keys minted for an assistant connector client (OAuth client_id). */
    async keysForClient(clientId) {
      const s = await ensureSession();
      if (!s || !clientId) return [];
      const [grants, settings, connections] = await Promise.all([
        s.client.agentGrants.list(),
        s.client['agent-keys'].list(),
        listConnections(s),
      ]);
      const mine = new Set(connections.filter(c => c.clientId === clientId).map(c => c.grantId));
      const hold = new Map(settings.map(k => [k.grantId, !!k.holdForReview]));
      return grants
        .filter(g => !g.revoked_at && mine.has(g.grant_id))
        .map(g => ({ grantId: g.grant_id, holdForReview: hold.get(g.grant_id) || false, waiting: g.waiting ?? 0 }));
    },

    /**
     * Revoke keys a reconnecting assistant replaced. Books they already sent
     * are added first unless held for review; held books go with the key.
     * Returns the grant ids it revoked; never throws.
     */
    async retireKeys(keys) {
      if (!keys?.length) return [];
      if (keys.some(k => k.waiting > 0 && !k.holdForReview)) {
        let timer;
        await Promise.race([
          service.runIngest(),
          new Promise(resolve => { timer = setTimeout(resolve, RETIRE_INGEST_WAIT_MS); }),
        ]);
        clearTimeout(timer);
      }
      const revoked = [];
      for (const k of keys) {
        try {
          await service.revokeKey(k.grantId);
          revoked.push(k.grantId);
        } catch (err) {
          onWarn('[Bookish:Agents] revoking a replaced key failed:', err?.message || err);
        }
      }
      return revoked;
    },

    /**
     * Mint a key. Returns the agent key string, which is handed over once and
     * never stored here. `clientId` ties a connector key to its assistant.
     */
    async createKey({ label, holdForReview = false, clientId = null }) {
      const s = await ensureSession();
      if (!s) throw new Error('Sign in to create an agent key');
      const clean = String(label || '').trim().slice(0, LABEL_MAX);
      if (!clean) throw new Error('Give the key a name');
      const grant = await s.client.agentGrants.create({ label: clean });
      const rec = { grantId: grant.grant_id, label: clean, createdAt: Date.now() };
      if (holdForReview) rec.holdForReview = true;
      try {
        await s.client['agent-keys'].create(rec, { idempotencyKey: `agent-key:${grant.grant_id}` });
      } catch (err) {
        onWarn('[Bookish:Agents] saving key settings failed:', err?.message || err);
      }
      if (clientId && s.client['agent-connections']) {
        try {
          await s.client['agent-connections'].create(
            { grantId: grant.grant_id, clientId: String(clientId), connectedAt: rec.createdAt },
            { idempotencyKey: `agent-connection:${grant.grant_id}` },
          );
        } catch (err) {
          onWarn('[Bookish:Agents] saving the assistant connection failed:', err?.message || err);
        }
      }
      return { grantId: grant.grant_id, agentKey: grant.agent_key, label: clean };
    },

    async setHold(grantId, holdForReview, label) {
      const s = await ensureSession();
      if (!s) throw new Error('Sign in first');
      const existing = (await s.client['agent-keys'].list()).find(k => k.grantId === grantId);
      if (existing) await s.client['agent-keys'].update(grantId, { holdForReview: !!holdForReview });
      else await s.client['agent-keys'].create({ grantId, label: label || 'Agent', holdForReview: !!holdForReview });
    },

    async revokeKey(grantId) {
      const s = await ensureSession();
      if (!s) throw new Error('Sign in first');
      const res = await s.client.agentGrants.revoke(grantId);
      const existing = (await s.client['agent-keys'].list()).find(k => k.grantId === grantId);
      try {
        if (existing) await s.client['agent-keys'].update(grantId, { revokedAt: Date.now() });
      } catch (err) {
        onWarn('[Bookish:Agents] marking key revoked failed:', err?.message || err);
      }
      if (s.engine.held.delete(grantId)) emit({ type: 'held-cleared', grantId });
      return res;
    },
  };
  return service;
}

async function listConnections(s) {
  return s.client['agent-connections'] ? s.client['agent-connections'].list() : [];
}

/**
 * One row per connected assistant: an assistant's revoked earlier keys fold
 * into its current key (or its newest, if none is active), keeping their
 * batches undoable. Two active keys for one assistant stay separate rows, so
 * both can still be revoked.
 */
function foldReconnects(keys) {
  const byClient = new Map();
  for (const k of keys) {
    if (!k.clientId) continue;
    if (!byClient.has(k.clientId)) byClient.set(k.clientId, []);
    byClient.get(k.clientId).push(k);
  }
  const folded = new Set();
  for (const group of byClient.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => (a.revoked - b.revoked) || ((b.createdAt || 0) - (a.createdAt || 0)));
    const [head] = group;
    const earlier = group.filter(k => k !== head && k.revoked);
    if (!earlier.length) continue;
    head.batches = [head, ...earlier].flatMap(k => k.batches).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    head.added = [head, ...earlier].reduce((n, k) => n + k.added, 0);
    head.lastAddedAt = head.batches.find(b => b.liveBookIds.length)?.addedAt ?? null;
    head.replacedGrantIds = earlier.map(k => k.grantId);
    for (const k of earlier) folded.add(k);
  }
  return keys.filter(k => !folded.has(k));
}
