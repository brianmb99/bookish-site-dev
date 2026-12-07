// agent_ids.js — Deterministic ids for agent-ingested books and batches.
//
// Every device that ingests the same inbox items must write the same records,
// so a crash-retry or two devices ingesting at once converge on one book (the
// Tarn Eid comes from bookId) and one imports record. Ids are UUIDv8 over a
// namespaced SHA-256, so an agent can't aim one at an existing book's random
// UUID.

const encoder = new TextEncoder();

/** RFC 9562 UUIDv8 from the first 16 bytes of SHA-256(parts joined by '|'). */
export async function uuidV8FromParts(parts) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(parts.join('|'))));
  const b = digest.slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** bookId for an inbox item. Item ids can't contain '|', so parts are unambiguous. */
export function agentBookId(grantId, itemId) {
  return uuidV8FromParts(['bookish-agent-ingest', grantId, itemId]);
}

/**
 * importId for a batch. Includes each item's inbox sequence number so a
 * resubmission after Undo (same item ids, new inbox rows) becomes a new batch
 * instead of reusing the undone batch's record.
 *
 * @param {string} grantId
 * @param {Array<{ item_id: string, seq: number }>} items
 */
export function agentImportId(grantId, items) {
  const keys = items.map(it => `${it.item_id}@${it.seq}`).sort();
  return uuidV8FromParts(['bookish-agent-import', grantId, ...keys]);
}

export function importKeyOf(importId, part) {
  return `${importId}:${part}`;
}
