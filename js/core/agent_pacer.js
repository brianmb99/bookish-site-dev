// agent_pacer.js — Keeps agent ingest and batch Undo inside the write budget.
//
// Tarn allows each account 100 write calls an hour (a batch of up to 25
// entries is one call). Agent writes take at most 80 of them, about 2,000
// books an hour, so the user's own edits keep working while a big import
// trickles in. Timestamps persist per account, so a reload doesn't reset the
// budget, and a 429 from Tarn blocks further agent writes until its
// Retry-After passes.

export const AGENT_WRITES_PER_HOUR = 80;
const WINDOW_MS = 60 * 60 * 1000;

/**
 * @param {{ limit?: number, windowMs?: number, now?: () => number,
 *           storage?: { getItem(k: string): string|null, setItem(k: string, v: string): void },
 *           storageKey?: string }} [opts]
 */
export function createWritePacer({
  limit = AGENT_WRITES_PER_HOUR,
  windowMs = WINDOW_MS,
  now = Date.now,
  storage = globalThis.localStorage,
  storageKey = 'bookish.agentWrites',
} = {}) {
  let state = { stamps: [], blockedUntil: 0 };
  try {
    const saved = JSON.parse(storage?.getItem(storageKey) || 'null');
    if (saved && Array.isArray(saved.stamps)) {
      state = { stamps: saved.stamps.filter(Number.isFinite), blockedUntil: Number(saved.blockedUntil) || 0 };
    }
  } catch { /* start empty */ }

  const save = () => {
    try { storage?.setItem(storageKey, JSON.stringify(state)); } catch { /* best effort */ }
  };
  const prune = () => {
    const cutoff = now() - windowMs;
    state.stamps = state.stamps.filter(t => t > cutoff);
  };

  return {
    /** Milliseconds until the next agent write may start (0 = now). */
    waitMs() {
      prune();
      const blocked = Math.max(0, state.blockedUntil - now());
      const full = state.stamps.length >= limit ? state.stamps[0] + windowMs - now() : 0;
      return Math.max(blocked, full, 0);
    },
    /** Count one write call against the budget. */
    record() {
      prune();
      state.stamps.push(now());
      save();
    },
    /** Tarn answered 429: hold agent writes for `ms`. */
    blockFor(ms) {
      state.blockedUntil = Math.max(state.blockedUntil, now() + Math.max(0, ms));
      save();
    },
    used() {
      prune();
      return state.stamps.length;
    },
  };
}
