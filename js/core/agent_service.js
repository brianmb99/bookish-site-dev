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

  return {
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
      const [grants, settings, records] = await Promise.all([
        s.client.agentGrants.list(),
        s.client['agent-keys'].list(),
        s.engine._loadImports(true),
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
      return out.sort((a, b) => (a.revoked - b.revoked) || ((b.createdAt || 0) - (a.createdAt || 0)));
    },

    /**
     * Mint a key. The caller has already re-checked the account password.
     * Returns the agent key string, which is shown once and never stored here.
     */
    async createKey({ label, holdForReview = false }) {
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
}
