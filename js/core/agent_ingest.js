// agent_ingest.js — Turns agent inbox items into books (design §5 Design A).
//
// No DOM and no globals: every side effect comes in through `deps`, so the
// whole flow runs under unit tests with fakes. app wiring lives in
// agent_service.js.
//
// One run, per agent key (grant):
//   1. Fetch every waiting item (the SDK opens each and checks its AAD).
//   2. Validate (agent_payload.js) and de-duplicate against the library and
//      within the run. Invalid items and duplicates are acked and dropped.
//   3. Keys with "Review before adding" on stop here and nothing is acked, so
//      every device shows the same held set until Accept all / Discard all.
//   4. Write the batch's `imports` record first, then the books in chunks of
//      25: re-check which items are still waiting, skip books already live,
//      fetch covers, store the exact entries with an idempotency key, write,
//      ack. A crash resends the stored chunk verbatim on the next run.
// Writes go through the pacer (agent_pacer.js); a Tarn 429 pauses the run
// and the next sync tick resumes it.

import { parseAgentPayload } from './agent_payload.js';
import { agentBookId, agentImportId } from './agent_ids.js';
import { acceptedBookIds, buildImportRecords, collectSources, groupBatches, summarizeBatches } from './agent_imports.js';
import { findShelfMatch, isSameBook } from './quick_add.js';

export const CHUNK_SIZE = 25;
const FETCH_PAGE = 200;
const ACK_MAX = 500;
const COVER_CONCURRENCY = 4;
const PACER_SLICE_MS = 15_000;

export function isRateLimitError(err) {
  return err?.name === 'TarnRateLimitError' || err?.status === 429;
}

function refOf(grantId, itemId) {
  return { grant_id: grantId, item_id: itemId };
}

function chunked(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * @typedef {object} IngestDeps
 * @property {{ fetchPending(o?: object): Promise<any>, ack(items: object[]): Promise<number> }} grants
 * @property {{ batchCreate(records: object[], o?: object): Promise<any>, batchDelete(ids: string[]): Promise<number> }} books
 * @property {{ list(): Promise<object[]>, create(r: object, o?: object): Promise<any>, update(pk: string, patch: object): Promise<any> }} imports
 * @property {{ list(): Promise<object[]> }} keys            agent-keys records
 * @property {() => object[]} getLibrary                     live library entries
 * @property {(records: object[]) => Promise<void>} onBooksWritten
 * @property {(bookIds: string[]) => Promise<void>} onBooksRemoved
 * @property {(coverId: number) => Promise<{ coverImage: string, mimeType?: string, coverFit?: string }|null>} fetchCover
 * @property {{ waitMs(): number, record(): void, blockFor(ms: number): void }} pacer
 * @property {{ list(): Promise<object[]>, put(v: object): Promise<void>, delete(key: string): Promise<void> }} chunkStore
 * @property {{ list(): object[], put(v: object): void, delete(importId: string): void }} undoStore
 * @property {{ added?(ids: string[], o: { final: boolean }): Promise<void>, removed?(ids: string[]): Promise<void> }} [share]
 * @property {(event: object) => void} [emit]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => boolean} [isActive]                   false after sign-out
 * @property {() => number} [now]
 * @property {() => string} [randomId]
 */

export class AgentIngest {
  /** @param {IngestDeps} deps */
  constructor(deps) {
    this.d = {
      emit: () => {},
      sleep: ms => new Promise(r => setTimeout(r, ms)),
      isActive: () => true,
      now: Date.now,
      randomId: () => crypto.randomUUID(),
      share: {},
      ...deps,
    };
    this.held = new Map();
    this._stops = new Set();
    this._undoing = new Set();
    this._imports = null;
    this._queue = Promise.resolve();
  }

  /** Serialize runs, Accept/Discard and Undo: they share the inbox and the pacer. */
  _exclusive(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.catch(() => {});
    return run;
  }

  async _loadImports(fresh = false) {
    if (!this._imports || fresh) this._imports = await this.d.imports.list();
    return this._imports;
  }

  importsSnapshot() {
    return this._imports || [];
  }

  _liveIds() {
    return new Set(this.d.getLibrary().filter(e => e && e.status !== 'tombstoned' && e.bookId).map(e => e.bookId));
  }

  async _waitForPacer() {
    for (;;) {
      if (!this.d.isActive()) return false;
      const wait = this.d.pacer.waitMs();
      if (wait <= 0) return true;
      this.d.emit({ type: 'paused', reason: 'pacing', waitMs: wait });
      await this.d.sleep(Math.min(wait, PACER_SLICE_MS));
    }
  }

  async _write(fn) {
    if (!(await this._waitForPacer())) return { ok: false, reason: 'inactive' };
    this.d.pacer.record();
    try {
      return { ok: true, value: await fn() };
    } catch (err) {
      if (isRateLimitError(err)) {
        this.d.pacer.blockFor(((err.retryAfterSeconds ?? 300) + 1) * 1000);
        this.d.emit({ type: 'paused', reason: 'rate_limited', waitMs: this.d.pacer.waitMs() });
        return { ok: false, reason: 'rate_limited', err };
      }
      return { ok: false, reason: 'error', err };
    }
  }

  async _ack(refs) {
    for (const group of chunked(refs, ACK_MAX)) {
      if (group.length) await this.d.grants.ack(group);
    }
  }

  async _fetchAll(opts = {}) {
    const items = [];
    const rejected = [];
    let after;
    for (;;) {
      const page = await this.d.grants.fetchPending({ ...opts, limit: opts.limit ?? FETCH_PAGE, ...(after != null ? { after } : {}) });
      items.push(...(page.items || []));
      rejected.push(...(page.rejected || []));
      if (page.next_cursor == null || opts.once) break;
      after = page.next_cursor;
    }
    return { items, rejected };
  }

  /** item_ids of `grantId` still waiting with seq in [minSeq, maxSeq]. */
  async _stillWaiting(grantId, minSeq, maxSeq) {
    const ids = new Set();
    let after = minSeq - 1;
    for (;;) {
      const page = await this.d.grants.fetchPending({ grantId, after, limit: FETCH_PAGE });
      const rows = [...(page.items || []), ...(page.rejected || [])];
      for (const r of rows) if (r.seq <= maxSeq) ids.add(r.item_id);
      const last = rows.reduce((m, r) => Math.max(m, r.seq), -Infinity);
      if (page.next_cursor == null || last >= maxSeq) break;
      after = page.next_cursor;
    }
    return ids;
  }

  /** Fetch, validate, and add (or hold) everything waiting. */
  run() {
    return this._exclusive(() => this._run());
  }

  async _run() {
    if (!this.d.isActive()) return { added: 0 };
    await this._resumeUndos({ selfHeal: !this._healed });
    this._healed = true;
    await this._resendStoredChunks();

    const { items, rejected } = await this._fetchAll();
    await this._ack(rejected.filter(r => r.reason === 'open_failed').map(r => refOf(r.grant_id, r.item_id)));

    const byGrant = new Map();
    for (const it of items.sort((a, b) => a.seq - b.seq)) {
      if (!byGrant.has(it.grant_id)) byGrant.set(it.grant_id, []);
      byGrant.get(it.grant_id).push(it);
    }
    for (const grantId of [...this.held.keys()]) {
      if (!byGrant.has(grantId)) {
        this.held.delete(grantId);
        this.d.emit({ type: 'held-cleared', grantId });
      }
    }
    if (!byGrant.size) return { added: 0 };

    await this._loadImports(true);
    const keys = new Map((await this.d.keys.list()).map(k => [k.grantId, k]));
    let added = 0;
    for (const [grantId, grantItems] of byGrant) {
      if (!this.d.isActive()) break;
      added += await this._processGrant(grantId, grantItems, keys.get(grantId));
    }
    return { added };
  }

  async _classify(grantId, items) {
    const library = this.d.getLibrary().filter(e => e && e.status !== 'tombstoned');
    const live = this._liveIds();
    const fresh = [];
    const dropped = [];
    let invalid = 0;
    let duplicate = 0;
    for (const item of items) {
      const p = parseAgentPayload(item.plaintext, { itemId: item.item_id });
      if (!p.ok) {
        invalid++;
        dropped.push(item);
        continue;
      }
      const bookId = await agentBookId(grantId, item.item_id);
      if (live.has(bookId) || findShelfMatch(p.book, library) || fresh.some(f => isSameBook(f.book, p.book))) {
        duplicate++;
        dropped.push(item);
        continue;
      }
      fresh.push({ item, bookId, book: p.book, coverId: p.coverId, provenance: p.provenance });
    }
    return { fresh, dropped, invalid, duplicate };
  }

  async _processGrant(grantId, items, settings) {
    const label = settings?.label || null;
    const { fresh, dropped, invalid, duplicate } = await this._classify(grantId, items);

    if (settings?.holdForReview) {
      const accepted = acceptedBookIds(this.importsSnapshot());
      const go = fresh.filter(f => accepted.has(f.bookId));
      const wait = fresh.filter(f => !accepted.has(f.bookId));
      let added = 0;
      if (go.length) {
        const importId = this._importIdContaining(go[0].bookId);
        added = await this._writeBatch(grantId, label, go, { importId, writeRecord: false });
      }
      if (wait.length || (!go.length && dropped.length)) {
        this.held.set(grantId, { grantId, label, entries: wait, dropped, invalid, duplicate });
        this.d.emit({ type: 'held', grantId, label, newCount: wait.length, duplicateCount: duplicate, invalidCount: invalid });
      } else if (this.held.delete(grantId)) {
        this.d.emit({ type: 'held-cleared', grantId });
      }
      return added;
    }

    await this._ack(dropped.map(it => refOf(grantId, it.item_id)));
    if (!fresh.length) return 0;
    const importId = await agentImportId(grantId, fresh.map(f => f.item));
    return this._writeBatch(grantId, label, fresh, { importId, writeRecord: true });
  }

  _importIdContaining(bookId) {
    for (const b of groupBatches(this.importsSnapshot()).values()) {
      if (!b.undoneAt && b.bookIds.has(bookId)) return b.importId;
    }
    return null;
  }

  /** Accept all held books for a key: record the decision, then add them. */
  acceptHeld(grantId) {
    return this._exclusive(async () => {
      const h = this.held.get(grantId);
      if (!h) return { added: 0 };
      this.held.delete(grantId);
      this.d.emit({ type: 'held-cleared', grantId });
      await this._ack(h.dropped.map(it => refOf(grantId, it.item_id)));
      if (!h.entries.length) return { added: 0 };
      const importId = await agentImportId(grantId, h.entries.map(f => f.item));
      return { added: await this._writeBatch(grantId, h.label, h.entries, { importId, writeRecord: true }) };
    });
  }

  /** Discard all held items for a key (acks them; nothing is written). */
  discardHeld(grantId) {
    return this._exclusive(async () => {
      const h = this.held.get(grantId);
      if (!h) return { discarded: 0 };
      this.held.delete(grantId);
      this.d.emit({ type: 'held-cleared', grantId });
      const refs = [...h.entries.map(f => f.item), ...h.dropped].map(it => refOf(grantId, it.item_id));
      await this._ack(refs);
      return { discarded: refs.length };
    });
  }

  async _writeImportRecords(importId, grantId, label, entries) {
    const existing = new Set(this.importsSnapshot().filter(r => r.importId === importId).map(r => r.importKey));
    const records = buildImportRecords({
      importId,
      grantId,
      label,
      addedAt: this.d.now(),
      sources: collectSources(entries.map(e => e.provenance)),
      bookIds: entries.map(e => e.bookId),
    });
    for (const rec of records) {
      if (existing.has(rec.importKey)) continue;
      const res = await this._write(() => this.d.imports.create(rec, { idempotencyKey: `agent-import:${rec.importKey}` }));
      if (!res.ok) return res;
      this._imports = [...this.importsSnapshot(), rec];
    }
    return { ok: true };
  }

  async _buildRecords(entries) {
    const now = this.d.now();
    return mapLimit(entries, COVER_CONCURRENCY, async e => {
      const rec = { bookId: e.bookId, ...e.book, createdAt: now, modifiedAt: now };
      if (e.coverId) {
        let cover = null;
        try { cover = await this.d.fetchCover(e.coverId); } catch { cover = null; }
        if (cover?.coverImage) {
          rec.coverImage = cover.coverImage;
          if (cover.mimeType) rec.mimeType = cover.mimeType;
          if (cover.coverFit) rec.coverFit = cover.coverFit;
        }
      }
      return rec;
    });
  }

  async _writeBatch(grantId, label, entries, { importId, writeRecord }) {
    if (writeRecord) {
      const res = await this._writeImportRecords(importId, grantId, label, entries);
      if (!res.ok) return 0;
    }
    const planned = entries.length;
    let added = 0;
    const progress = type => this.d.emit({ type, grantId, label, importId, planned, added });
    progress('progress');

    const chunks = chunked(entries, CHUNK_SIZE);
    for (let i = 0; i < chunks.length; i++) {
      if (this._stops.has(importId)) {
        await this._ack(chunks.slice(i).flat().map(e => refOf(grantId, e.item.item_id)));
        break;
      }
      if (!this.d.isActive()) return added;
      const chunk = chunks[i];
      const seqs = chunk.map(e => e.item.seq);
      const waiting = await this._stillWaiting(grantId, Math.min(...seqs), Math.max(...seqs));
      const live = this._liveIds();
      const keep = chunk.filter(e => waiting.has(e.item.item_id));
      const toWrite = keep.filter(e => !live.has(e.bookId));
      if (toWrite.length && this.d.roomLeft && this.d.roomLeft() < toWrite.length) {
        this.d.emit({ type: 'paused', reason: 'library_full', grantId, label, importId });
        return added;
      }
      if (toWrite.length) {
        const records = await this._buildRecords(toWrite);
        const stored = {
          key: `${importId}:${i}`,
          grantId,
          importId,
          records,
          idempotencyKey: `agent-ingest:${importId}:${i}:${this.d.randomId()}`,
          refs: keep.map(e => refOf(grantId, e.item.item_id)),
          seqs: [Math.min(...seqs), Math.max(...seqs)],
        };
        await this.d.chunkStore.put(stored);
        const ok = await this._sendStoredChunk(stored);
        if (!ok) return added;
        added += records.length;
      } else if (keep.length) {
        await this._ack(keep.map(e => refOf(grantId, e.item.item_id)));
      }
      progress('progress');
    }
    this._stops.delete(importId);
    await this.d.share.added?.([], { final: true });
    progress('done');
    return added;
  }

  async _sendStoredChunk(stored) {
    const res = await this._write(() => this.d.books.batchCreate(stored.records, { idempotencyKey: stored.idempotencyKey }));
    if (!res.ok) return false;
    await this.d.onBooksWritten(stored.records);
    await this._ack(stored.refs);
    await this.d.chunkStore.delete(stored.key);
    await this.d.share.added?.(stored.records.filter(r => r.is_private !== true).map(r => r.bookId), { final: false });
    return true;
  }

  /** Resend chunks a crash left behind, verbatim, if their items still wait. */
  async _resendStoredChunks() {
    const stored0 = await this.d.chunkStore.list();
    if (!stored0.length) return;
    const undone = new Set(this.d.undoStore.list().map(j => j.importId));
    for (const r of await this._loadImports(true)) if (r.undoneAt) undone.add(r.importId);
    for (const stored of stored0) {
      if (!this.d.isActive()) return;
      if (undone.has(stored.importId)) {
        await this.d.chunkStore.delete(stored.key);
        continue;
      }
      const waiting = await this._stillWaiting(stored.grantId, stored.seqs[0], stored.seqs[1]);
      if (!stored.refs.some(r => waiting.has(r.item_id))) {
        await this.d.chunkStore.delete(stored.key);
        continue;
      }
      if (!(await this._sendStoredChunk(stored))) return;
    }
  }

  // ============ Undo ============

  /**
   * Undo a batch: hide its live books at once, mark the batch undone, stop a
   * run that is still adding it (its remaining items are discarded), then
   * delete the books 25 per call in the background.
   */
  async undo(importId) {
    this._stops.add(importId);
    // A repeat while the first is pending would overwrite its job with an
    // empty list (its books are already hidden) and leave them on Tarn.
    if (this._undoing.has(importId) || this.d.undoStore.list().some(j => j.importId === importId)) return { removed: 0 };
    this._undoing.add(importId);
    try {
      const records = await this._loadImports(true);
      const batch = summarizeBatches(records, this._liveIds()).find(b => b.importId === importId);
      if (!batch) return { removed: 0 };
      const bookIds = batch.liveBookIds;
      this.d.undoStore.put({ importId, bookIds, startedAt: this.d.now() });
      if (bookIds.length) await this.d.onBooksRemoved(bookIds);
      this.d.emit({ type: 'undo-started', importId, grantId: batch.grantId, label: batch.label, count: bookIds.length });
      this._exclusive(() => this._finishUndo(importId)).catch(err =>
        this.d.emit({ type: 'undo-error', importId, error: err?.message || String(err) }));
      return { removed: bookIds.length };
    } finally {
      this._undoing.delete(importId);
    }
  }

  async _finishUndo(importId) {
    let job = this.d.undoStore.list().find(j => j.importId === importId);
    if (!job) return;
    const records = await this._loadImports();
    const batch = groupBatches(records).get(importId);
    if (batch) {
      // A chunk that was in flight when Undo was clicked has landed since.
      const keep = acceptedBookIds(records.filter(r => r.importId !== importId));
      const late = [...this._liveIds()].filter(id =>
        batch.bookIds.has(id) && !keep.has(id) && !job.bookIds.includes(id));
      if (late.length) {
        await this.d.onBooksRemoved(late);
        job = { ...job, bookIds: [...job.bookIds, ...late] };
        this.d.undoStore.put(job);
      }
      await this._discardWaiting(batch.grantId, batch.bookIds);
    }
    for (const rec of records.filter(r => r.importId === importId && !r.undoneAt)) {
      const res = await this._write(() => this.d.imports.update(rec.importKey, { undoneAt: job.startedAt }));
      if (!res.ok) return;
      rec.undoneAt = job.startedAt;
    }
    let remaining = [...job.bookIds];
    while (remaining.length) {
      const group = remaining.slice(0, CHUNK_SIZE);
      const res = await this._write(() => this.d.books.batchDelete(group));
      if (!res.ok) return;
      remaining = remaining.slice(group.length);
      this.d.undoStore.put({ ...job, bookIds: remaining });
    }
    this.d.undoStore.delete(importId);
    this._stops.delete(importId);
    await this.d.share.removed?.(job.bookIds);
    this.d.emit({ type: 'undo-done', importId, count: job.bookIds.length });
  }

  /** Ack this key's waiting items that belong to an undone batch. */
  async _discardWaiting(grantId, bookIds) {
    const { items, rejected } = await this._fetchAll({ grantId });
    const refs = [];
    for (const it of [...items, ...rejected]) {
      if (bookIds.has(await agentBookId(grantId, it.item_id))) refs.push(refOf(grantId, it.item_id));
    }
    await this._ack(refs);
    const h = this.held.get(grantId);
    if (h) {
      h.entries = h.entries.filter(e => !bookIds.has(e.bookId));
    }
  }

  /**
   * Finish Undos a restart or sign-out interrupted. Pending jobs live in
   * undoStore; once per session we also rebuild them from the records: a
   * live book listed only by undone batches is one whose delete never landed.
   */
  async _resumeUndos({ selfHeal }) {
    if (selfHeal) {
      const records = await this._loadImports(true);
      const live = this._liveIds();
      const keep = acceptedBookIds(records);
      const jobs = new Set(this.d.undoStore.list().map(j => j.importId));
      for (const b of groupBatches(records).values()) {
        if (!b.undoneAt || jobs.has(b.importId)) continue;
        const orphans = [...b.bookIds].filter(id => live.has(id) && !keep.has(id));
        if (!orphans.length) continue;
        await this.d.onBooksRemoved(orphans);
        this.d.undoStore.put({ importId: b.importId, bookIds: orphans, startedAt: b.undoneAt });
      }
    }
    for (const job of this.d.undoStore.list()) {
      if (!this.d.isActive()) return;
      if (job.bookIds.length) await this.d.onBooksRemoved(job.bookIds);
      await this._finishUndo(job.importId);
    }
  }
}
