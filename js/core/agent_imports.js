// agent_imports.js — Pure bookkeeping over `imports` records (agent batches).
//
// A batch is one ingest run for one agent key; its record(s) list the bookIds
// it added. Devices can write overlapping batches (one fetched a few more
// items, or a run stopped and the next session picked up the rest), so every
// count here de-duplicates by bookId: each live book belongs to exactly one
// batch, the earliest one that hasn't been undone. A book re-added after an
// Undo therefore belongs to the newer batch, not the undone one.

import { importKeyOf } from './agent_ids.js';

/** bookIds per record part: ~40 bytes each keeps a part well under 100 KiB. */
export const PART_SIZE = 2000;
const MAX_SOURCES = 20;

/**
 * Build the record parts for a new batch.
 *
 * @param {{ importId: string, grantId: string, label?: string, addedAt: number,
 *           sources?: object[], bookIds: string[] }} batch
 */
export function buildImportRecords({ importId, grantId, label, addedAt, sources = [], bookIds }) {
  const parts = [];
  for (let part = 0; part * PART_SIZE < bookIds.length || part === 0; part++) {
    const rec = {
      importKey: importKeyOf(importId, part),
      importId,
      part,
      grantId,
      addedAt,
      bookIds: bookIds.slice(part * PART_SIZE, (part + 1) * PART_SIZE),
    };
    if (label) rec.label = label;
    if (part === 0 && sources.length) rec.sources = sources.slice(0, MAX_SOURCES);
    parts.push(rec);
  }
  return parts;
}

/** Unique `{ submission_id?, name?, ref? }` entries from item provenance. */
export function collectSources(provenances) {
  const seen = new Set();
  const out = [];
  for (const p of provenances || []) {
    const s = {};
    if (p?.submissionId) s.submission_id = p.submissionId;
    if (p?.source?.name) s.name = p.source.name;
    if (p?.source?.ref) s.ref = p.source.ref;
    if (!Object.keys(s).length) continue;
    const k = JSON.stringify(s);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

/** Merge record parts into batches keyed by importId. */
export function groupBatches(records) {
  const byId = new Map();
  for (const r of records || []) {
    if (!r || typeof r.importId !== 'string' || !Array.isArray(r.bookIds)) continue;
    let b = byId.get(r.importId);
    if (!b) {
      b = { importId: r.importId, grantId: r.grantId, label: r.label || null, addedAt: r.addedAt || 0, sources: [], bookIds: new Set(), undoneAt: null };
      byId.set(r.importId, b);
    }
    for (const id of r.bookIds) if (typeof id === 'string') b.bookIds.add(id);
    if (Array.isArray(r.sources)) b.sources.push(...r.sources);
    if (!b.label && r.label) b.label = r.label;
    if (r.addedAt && r.addedAt < b.addedAt) b.addedAt = r.addedAt;
    if (r.undoneAt) b.undoneAt = Math.max(b.undoneAt || 0, r.undoneAt);
  }
  return byId;
}

function batchOrder(a, b) {
  return (a.addedAt - b.addedAt) || (a.importId < b.importId ? -1 : a.importId > b.importId ? 1 : 0);
}

/**
 * Map each live bookId to the importId it belongs to: the earliest batch
 * that isn't undone, else the earliest undone batch that lists it.
 *
 * @param {Map<string, object>} batches from groupBatches
 * @param {Set<string>} liveBookIds
 */
export function attributeBooks(batches, liveBookIds) {
  const ordered = [...batches.values()].sort(batchOrder);
  const owner = new Map();
  for (const pass of [false, true]) {
    for (const b of ordered) {
      if (!!b.undoneAt !== pass) continue;
      for (const id of b.bookIds) {
        if (liveBookIds.has(id) && !owner.has(id)) owner.set(id, b.importId);
      }
    }
  }
  return owner;
}

/**
 * Batch summaries, newest first, each with the live books attributed to it.
 *
 * @param {object[]} records imports records
 * @param {Iterable<string>} liveBookIds
 * @param {{ grantId?: string }} [opts]
 */
export function summarizeBatches(records, liveBookIds, { grantId } = {}) {
  const live = liveBookIds instanceof Set ? liveBookIds : new Set(liveBookIds);
  const batches = groupBatches(records);
  const owner = attributeBooks(batches, live);
  const liveByBatch = new Map();
  for (const [bookId, importId] of owner) {
    if (!liveByBatch.has(importId)) liveByBatch.set(importId, []);
    liveByBatch.get(importId).push(bookId);
  }
  return [...batches.values()]
    .filter(b => !grantId || b.grantId === grantId)
    .sort((a, b) => batchOrder(b, a))
    .map(b => ({
      importId: b.importId,
      grantId: b.grantId,
      label: b.label,
      addedAt: b.addedAt,
      sources: collectSources(b.sources.map(s => ({ submissionId: s.submission_id, source: { name: s.name, ref: s.ref } }))),
      total: b.bookIds.size,
      liveBookIds: liveByBatch.get(b.importId) || [],
      undoneAt: b.undoneAt,
    }));
}

/** Books added and the last add time for one key. */
export function keyStats(records, liveBookIds, grantId) {
  const batches = summarizeBatches(records, liveBookIds, { grantId });
  return {
    added: batches.reduce((n, b) => n + b.liveBookIds.length, 0),
    lastAddedAt: batches.find(b => b.liveBookIds.length)?.addedAt ?? null,
    batches,
  };
}

/** bookIds listed by any batch that hasn't been undone (accepted or auto-added). */
export function acceptedBookIds(records) {
  const out = new Set();
  for (const b of groupBatches(records).values()) {
    if (b.undoneAt) continue;
    for (const id of b.bookIds) out.add(id);
  }
  return out;
}

/** `{ label, addedAt }` for the "Added by" line, or null for a manual add. */
export function addedByFor(records, bookId, liveBookIds) {
  const batches = groupBatches(records);
  const importId = attributeBooks(batches, liveBookIds || new Set([bookId])).get(bookId);
  if (!importId) return null;
  const b = batches.get(importId);
  return { label: b.label, addedAt: b.addedAt, importId, grantId: b.grantId };
}
