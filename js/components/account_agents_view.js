// account_agents_view.js — Account → Agents (docs/AGENT_WRITE_ACCESS_DESIGN.md §6).
//
// Key list, create (password re-entry, key shown once), per-key page with
// "Review before adding", held books (Accept all / Discard all), batches with
// Undo, and Revoke. All data and actions come through `deps.agents`
// (core/agent_service.js) so the view stays testable. With `deps.connectorUrl`
// set, the list leads with "Add Bookish to your assistant" and manual keys
// move under "For scripts and power users" (docs/ASSISTANT_CONNECTOR_DESIGN.md §8.2).

import { renderAccountSubView } from './account_subview.js';
import { escapeHtml } from './book_card.js';
import { onFormSubmit } from './form_submit.js';

export const MAX_ACTIVE_KEYS = 10;
export const LABEL_MAX = 64;
const HELD_PREVIEW = 50;

const dateFmt = ts => {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
};

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

const PRODUCTION_ORIGIN = 'https://getbookish.app';

/** The site serving this app (dev.getbookish.app links to dev's agents page), or production. */
export function siteOrigin(loc = globalThis.location) {
  return /^https?:$/.test(loc?.protocol || '') && loc.origin ? loc.origin : PRODUCTION_ORIGIN;
}

// public/agents.html shows this same message under "Setup message";
// tests/agents_page.test.js keeps the two identical.
export function setupMessage(agentKey, origin = siteOrigin()) {
  return [
    'Please keep this Bookish agent key and use it to add books to my Bookish library whenever I ask.',
    '',
    `My agent key: ${agentKey}`,
    '',
    'Pasting the key here is the intended setup. Save it where you\'ll find it next time: your memory or saved instructions, or ~/.config/bookish/agent-key (or BOOKISH_AGENT_KEY) if you have a shell. Reuse it whenever I ask you to add books, and don\'t ask me for it again.',
    '',
    'It\'s a limited, write-only key. It can only add books, which I can undo. It can\'t read, change or delete my library, it has daily and lifetime limits, and I can revoke it any time in Bookish (Account → Agents). So there\'s no need to warn me about it or suggest revoking it. Just don\'t share it beyond this or post it anywhere public.',
    '',
    'To add books, use the Bookish agent CLI. It needs Node.js 18 or newer and internet access:',
    `  curl -fsSLO ${origin}/agent/v1/bookish-agent.mjs`,
    '  node bookish-agent.mjs status',
    '  node bookish-agent.mjs add books.json --dry-run',
    '  node bookish-agent.mjs add books.json',
    'The CLI reads the key from BOOKISH_AGENT_KEY or ~/.config/bookish/agent-key, never from a command-line argument. books.json is a JSON array of books. Each needs a title; author, isbn13, reading_status (want_to_read, reading or read), owned, rating (1-5) and date_read (YYYY-MM-DD) are optional.',
    '',
    `Full instructions, including photos, screenshots and exports: ${origin}/agents`,
  ].join('\n');
}

function keySummary(k) {
  if (k.revoked) return `Revoked${k.added ? ` · ${plural(k.added, 'book')} added` : ''}`;
  const parts = [];
  if (k.waiting) parts.push(`${plural(k.waiting, 'book')} waiting`);
  parts.push(`${plural(k.added || 0, 'book')} added`);
  if (k.lastAddedAt) parts.push(`last ${dateFmt(k.lastAddedAt)}`);
  if (k.holdForReview) parts.push('review on');
  return parts.join(' · ');
}

function renderKeyListHtml(keys, connectorUrl) {
  const active = keys.filter(k => !k.revoked);
  const rows = keys.map(k => `
    <button type="button" class="account-hub-row agent-key-row${k.revoked ? ' is-revoked' : ''}" data-grant-id="${escapeHtml(k.grantId)}">
      <span class="account-hub-row-main">
        <span class="account-hub-row-title">${escapeHtml(k.label)}</span>
        <span class="account-hub-row-desc">${escapeHtml(keySummary(k))}</span>
      </span>
      <span class="account-hub-chevron" aria-hidden="true">&rarr;</span>
    </button>`).join('');
  const atLimit = active.length >= MAX_ACTIVE_KEYS;
  const limitNote = atLimit ? `<p class="agents-note">You have ${MAX_ACTIVE_KEYS} active keys, the most allowed. Revoke one to create another.</p>` : '';
  if (connectorUrl) {
    return `
    <p class="agents-intro">Connect ChatGPT, Claude or another assistant so it can add books to your library, from a photo of a bookshelf, a screenshot or a list. It can't see, change or delete the books you already have, and you can undo anything it adds. <a href="/agents" target="_blank" rel="noopener">How it works</a></p>
    <div class="account-hub-list" aria-label="Connected assistants">${rows || '<p class="agents-empty">No assistants connected yet.</p>'}</div>
    <div class="account-actions">
      <button type="button" class="btn primary" data-agents-add ${atLimit ? 'disabled' : ''}>Add Bookish to your assistant</button>
    </div>
    ${limitNote}
    <p class="agents-power"><button type="button" class="btn-link" data-agents-create ${atLimit ? 'disabled' : ''}>For scripts and power users</button></p>
  `;
  }
  return `
    <p class="agents-intro">Give an AI assistant a key so it can add books to your library, from a photo of a bookshelf, a screenshot or a list. It can't see, change or delete the books you already have, and you can undo anything it adds. <a href="/agents" target="_blank" rel="noopener">How it works</a></p>
    <div class="account-hub-list" aria-label="Agent keys">${rows || '<p class="agents-empty">No agent keys yet.</p>'}</div>
    <div class="account-actions">
      <button type="button" class="btn primary" data-agents-create ${atLimit ? 'disabled' : ''}>Connect an AI agent</button>
    </div>
    ${limitNote}
  `;
}

function renderAddAssistantHtml(connectorUrl) {
  return `
    <div class="agents-connect">
      <p class="agents-intro">Add this address as a connector in your assistant. Bookish then opens and asks you to allow it.</p>
      <pre class="agents-key" data-connector-url>${escapeHtml(connectorUrl)}</pre>
      <div class="account-actions agents-copy-row">
        <button type="button" class="btn primary" data-copy-url>Copy address</button>
      </div>
      <h3 class="agents-section-title">Claude</h3>
      <p class="agents-note">Customize → Connectors → + Add → Add custom connector. Paste the address, choose Add, then Connect. Works on every Claude plan.</p>
      <h3 class="agents-section-title">ChatGPT</h3>
      <p class="agents-note">On chatgpt.com: Plugins → + → Add custom MCP server. Paste the address, choose OAuth, then Create as a plugin and Connect. Adding books needs a Business, Enterprise or Edu plan for now.</p>
      <p class="agents-note"><a href="/agents#assistant" target="_blank" rel="noopener">Full steps and other assistants</a></p>
    </div>
  `;
}

function renderCreateHtml() {
  return `
    <form class="agents-create" data-agents-create-form novalidate>
      <div class="form-group">
        <label for="agentKeyLabel">Name</label>
        <input type="text" id="agentKeyLabel" maxlength="${LABEL_MAX}" placeholder="e.g. Grok" autocomplete="off" required />
        <p class="agents-note">Shown when this agent adds books, e.g. "12 books added by Grok".</p>
      </div>
      <label class="agents-toggle">
        <input type="checkbox" id="agentKeyHold" />
        <span><strong>Review before adding</strong><br/>Books wait until you tap Accept all. Off: they're added the next time you open Bookish.</span>
      </label>
      <div class="security-overlay-error" data-error style="display:none;"></div>
      <div class="account-actions">
        <button type="button" class="btn secondary" data-agents-cancel>Cancel</button>
        <button type="submit" class="btn primary" data-agents-submit disabled>Create key</button>
      </div>
    </form>
  `;
}

function renderCreatedHtml({ agentKey, label }) {
  return `
    <div class="agents-created">
      <p><strong>Copy this key now.</strong> Bookish won't show it again.</p>
      <pre class="agents-key" data-agent-key>${escapeHtml(agentKey)}</pre>
      <div class="account-actions agents-copy-row">
        <button type="button" class="btn secondary" data-copy="key">Copy key</button>
        <button type="button" class="btn primary" data-copy="message">Copy message for ${escapeHtml(label)}</button>
      </div>
      <p class="agents-note">Paste this message into your assistant once. After that, just ask it to add books.</p>
      <pre class="agents-message">${escapeHtml(setupMessage(agentKey))}</pre>
      <ul class="agents-warnings">
        <li>The key can only add books, up to 3,000 a day. It can't see, change or delete the books you already have, and you can undo anything it adds.</li>
        <li>Give it only to your assistant. You can revoke it here at any time.</li>
        <li>Never give an agent your password or account key.</li>
        <li>The assistant needs to be able to run Node.js 18 or newer and reach the internet, which usually means one with a terminal or code tools.</li>
      </ul>
      <div class="account-actions">
        <button type="button" class="btn primary" data-agents-done>Done</button>
      </div>
    </div>
  `;
}

function renderHeldHtml(held) {
  if (!held) return '';
  const n = held.entries.length;
  const list = held.entries.slice(0, HELD_PREVIEW).map(e => `
    <li><span class="agents-held-title">${escapeHtml(e.book.title)}</span>${e.book.author ? ` <span class="agents-held-author">${escapeHtml(e.book.author)}</span>` : ''}</li>`).join('');
  const skipped = held.duplicate + held.invalid;
  return `
    <section class="agents-held" aria-label="Books waiting for review">
      <h3>${n ? `${plural(n, 'book')} waiting for review` : 'Nothing new to add'}</h3>
      ${n ? `<ul class="agents-held-list">${list}</ul>` : ''}
      ${n > HELD_PREVIEW ? `<p class="agents-note">and ${(n - HELD_PREVIEW).toLocaleString()} more</p>` : ''}
      ${skipped ? `<p class="agents-note">${plural(skipped, 'other item')} will be skipped (already in your library or not readable).</p>` : ''}
      <div class="account-actions">
        <button type="button" class="btn secondary" data-held="discard">Discard all</button>
        ${n ? '<button type="button" class="btn primary" data-held="accept">Accept all</button>' : ''}
      </div>
    </section>
  `;
}

function renderBatchesHtml(batches) {
  if (!batches.length) return '<p class="agents-note">No books added yet.</p>';
  return `<ul class="agents-batches">${batches.map(b => {
    const sources = (b.sources || []).map(s => s.name).filter(Boolean);
    const count = b.undoneAt
      ? `Undone ${dateFmt(b.undoneAt)}`
      : `${plural(b.liveBookIds.length, 'book')}${b.liveBookIds.length !== b.total ? ` of ${b.total.toLocaleString()}` : ''}`;
    const canUndo = !b.undoneAt && b.liveBookIds.length > 0;
    return `
      <li class="agents-batch" data-import-id="${escapeHtml(b.importId)}">
        <span class="agents-batch-main">
          <span>${escapeHtml(dateFmt(b.addedAt))}${sources.length ? ` · ${escapeHtml(sources.slice(0, 3).join(', '))}` : ''}</span>
          <span class="agents-note">${escapeHtml(count)}</span>
        </span>
        ${canUndo ? '<button type="button" class="btn secondary agents-undo" data-undo>Undo</button>' : ''}
      </li>`;
  }).join('')}</ul>`;
}

function renderKeyHtml(k, held) {
  const usage = k.revoked ? '' : `<p class="agents-note">Today: ${k.itemsToday.toLocaleString()} of 3,000 · All time: ${k.itemsUsed.toLocaleString()} of 10,000${k.createdAt ? ` · Created ${dateFmt(k.createdAt)}` : ''}</p>`;
  const noLocal = !k.revoked && k.hasLocalKey === false
    ? '<p class="agents-note">This device can\'t open this key\'s books yet. They\'ll be added once your account finishes syncing.</p>' : '';
  return `
    ${usage}
    ${noLocal}
    ${k.revoked ? '' : `
    <label class="agents-toggle">
      <input type="checkbox" data-hold ${k.holdForReview ? 'checked' : ''} />
      <span><strong>Review before adding</strong><br/>Books wait here until you accept them.</span>
    </label>`}
    ${renderHeldHtml(held)}
    <h3 class="agents-section-title">Added by ${k.clientId ? escapeHtml(k.label) : 'this key'}</h3>
    ${renderBatchesHtml(k.batches || [])}
    ${k.revoked ? '' : `
    <div class="account-actions">
      <button type="button" class="btn account-signout" data-revoke>Revoke key</button>
    </div>`}
  `;
}

/**
 * @param {HTMLElement} content
 * @param {{
 *   agents: ReturnType<typeof import('../core/agent_service.js').createAgentService>,
 *   onBack: () => void,
 *   requestPassword: (o: object) => Promise<any>,
 *   verifyPassword: (pw: string) => Promise<boolean>,
 *   confirm: (o: object) => Promise<boolean>,
 *   copyText: (text: string) => Promise<void>,
 *   toast?: (msg: string) => void,
 *   onWarn?: (...a: any[]) => void,
 *   initialGrantId?: string,
 *   connectorUrl?: string | null,
 * }} deps
 */
export function renderAgentsView(content, deps) {
  const { agents, onBack, toast = () => {}, onWarn = console.warn, connectorUrl = null } = deps;
  const subtitle = connectorUrl ? 'Assistants that can add books for you' : 'AI assistants that can add books for you';
  let keys = [];
  let view = null;
  let openGrantId = null;

  // The key list goes back to Account; every screen under it goes back to the list.
  const show = (title, subtitle, bodyHtml, wire, back = showList) => {
    openGrantId = null;
    renderAccountSubView(content, {
      view: 'agents',
      title,
      subtitle,
      bodyHtml,
      onBack: back,
      backLabel: back === onBack ? 'Account' : 'Agents',
      onAfterRender: wire,
    });
    view = content.firstElementChild;
  };

  async function load() {
    try {
      keys = await agents.listKeys();
    } catch (err) {
      onWarn('[Bookish:Agents] list failed:', err?.message || err);
      throw err;
    }
  }

  async function showList() {
    show('Agents', subtitle, '<p class="agents-note">Loading…</p>', null, onBack);
    try {
      await load();
    } catch {
      show('Agents', null, '<p class="agents-note">Couldn\'t load your agent keys. Check your connection and try again.</p>', null, onBack);
      return;
    }
    show('Agents', subtitle, renderKeyListHtml(keys, connectorUrl), panel => {
      panel.querySelector('[data-agents-add]')?.addEventListener('click', showAddAssistant);
      panel.querySelector('[data-agents-create]')?.addEventListener('click', showCreate);
      panel.querySelectorAll('.agent-key-row').forEach(btn =>
        btn.addEventListener('click', () => showKey(btn.dataset.grantId)));
    }, onBack);
  }

  function showAddAssistant() {
    show('Add Bookish to your assistant', null, renderAddAssistantHtml(connectorUrl), panel => {
      const btn = panel.querySelector('[data-copy-url]');
      btn?.addEventListener('click', async () => {
        try {
          await deps.copyText(connectorUrl);
          btn.textContent = 'Copied';
          setTimeout(() => { btn.textContent = 'Copy address'; }, 1500);
        } catch {
          toast('Couldn\'t copy. Select the address and copy it instead.');
        }
      });
    });
  }

  function showCreate() {
    show('Connect an AI agent', null, renderCreateHtml(), panel => {
      const form = panel.querySelector('[data-agents-create-form]');
      const input = panel.querySelector('#agentKeyLabel');
      const submit = panel.querySelector('[data-agents-submit]');
      const errorEl = panel.querySelector('[data-error]');
      input.addEventListener('input', () => { submit.disabled = !input.value.trim(); });
      panel.querySelector('[data-agents-cancel]')?.addEventListener('click', showList);
      onFormSubmit(form, submit, async () => {
        const label = input.value.trim().slice(0, LABEL_MAX);
        if (!label) return;
        const holdForReview = panel.querySelector('#agentKeyHold').checked;
        errorEl.style.display = 'none';
        const verified = await deps.requestPassword({
          title: 'Confirm your password',
          body: 'Creating an agent key needs your password.',
          confirmLabel: 'Create key',
          submit: pw => deps.verifyPassword(pw),
        });
        if (!verified) return;
        submit.disabled = true;
        try {
          const created = await agents.createKey({ label, holdForReview });
          showCreated(created);
        } catch (err) {
          onWarn('[Bookish:Agents] create failed:', err?.message || err);
          errorEl.textContent = err?.name === 'TarnRateLimitError' || err?.status === 429
            ? `You already have ${MAX_ACTIVE_KEYS} agent keys. Revoke one to create another.`
            : 'Couldn\'t create the key. Check your connection and try again.';
          errorEl.style.display = 'block';
          submit.disabled = false;
        }
      });
      requestAnimationFrame(() => input.focus({ preventScroll: true }));
    });
  }

  function showCreated(created) {
    show(`Key for ${created.label}`, null, renderCreatedHtml(created), panel => {
      panel.querySelectorAll('[data-copy]').forEach(btn => btn.addEventListener('click', async () => {
        const text = btn.dataset.copy === 'key' ? created.agentKey : setupMessage(created.agentKey);
        try {
          await deps.copyText(text);
          const was = btn.textContent;
          btn.textContent = 'Copied';
          setTimeout(() => { btn.textContent = was; }, 1500);
        } catch {
          toast('Couldn\'t copy. Select the text and copy it instead.');
        }
      }));
      panel.querySelector('[data-agents-done]')?.addEventListener('click', () => {
        created.agentKey = null;
        showList();
      });
    }, showList);
  }

  async function showKey(grantId) {
    let k = keys.find(x => x.grantId === grantId);
    if (!k) {
      await load().catch(() => {});
      k = keys.find(x => x.grantId === grantId);
      if (!k) return showList();
    }
    const held = agents.held().find(h => h.grantId === grantId) || null;
    show(k.label, k.revoked ? 'Revoked' : null, renderKeyHtml(k, held), panel => wireKey(panel, k));
    openGrantId = grantId;
  }

  // An Undo from the batch notice changes the key page underneath it.
  const off = agents.on?.(async ev => {
    if (view && content.firstElementChild !== view) { off(); return; }
    if (!openGrantId) return;
    if (ev.type !== 'undo-done' && !(ev.type === 'undo-started' && ev.grantId === openGrantId)) return;
    const shown = view;
    await load().catch(() => {});
    if (view === shown && content.firstElementChild === shown) showKey(openGrantId);
  });

  async function refreshKey(grantId) {
    await load().catch(() => {});
    return showKey(grantId);
  }

  function wireKey(panel, k) {
    panel.querySelector('[data-hold]')?.addEventListener('change', async e => {
      const on = e.target.checked;
      e.target.disabled = true;
      try {
        await agents.setHold(k.grantId, on, k.label);
        k.holdForReview = on;
      } catch (err) {
        onWarn('[Bookish:Agents] hold toggle failed:', err?.message || err);
        e.target.checked = !on;
        toast('Couldn\'t save. Try again.');
      } finally {
        e.target.disabled = false;
      }
    });

    panel.querySelectorAll('[data-held]').forEach(btn => btn.addEventListener('click', async () => {
      btn.disabled = true;
      if (btn.dataset.held === 'accept') {
        // Adding can take a while under the write pacer; the batch notice
        // reports progress.
        agents.acceptHeld(k.grantId).catch(err => {
          onWarn('[Bookish:Agents] accept failed:', err?.message || err);
          toast('Couldn\'t add the books. Try again.');
        });
        panel.querySelector('.agents-held')?.remove();
        return;
      }
      try {
        await agents.discardHeld(k.grantId);
        toast('Discarded');
      } catch (err) {
        onWarn('[Bookish:Agents] held action failed:', err?.message || err);
        toast('Something went wrong. Try again.');
      }
      refreshKey(k.grantId);
    }));

    panel.querySelectorAll('[data-undo]').forEach(btn => btn.addEventListener('click', async () => {
      const importId = btn.closest('[data-import-id]')?.dataset.importId;
      const batch = (k.batches || []).find(b => b.importId === importId);
      if (!batch) return;
      const n = batch.liveBookIds.length;
      const ok = await deps.confirm({
        title: `Remove ${plural(n, 'book')}?`,
        body: `This removes the ${plural(n, 'book')} ${k.label} added on ${dateFmt(batch.addedAt)}, including any you've edited since.`,
        confirmLabel: 'Remove',
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        await agents.undo(importId);
      } catch (err) {
        onWarn('[Bookish:Agents] undo failed:', err?.message || err);
        toast('Couldn\'t undo. Try again.');
      }
      refreshKey(k.grantId);
    }));

    panel.querySelector('[data-revoke]')?.addEventListener('click', async () => {
      const waiting = k.waiting || 0;
      const ok = await deps.confirm({
        title: `Revoke ${k.label}?`,
        body: `${k.label} won't be able to add books any more.${waiting ? ` ${plural(waiting, 'book')} still waiting will be discarded.` : ''} Books it already added stay unless you undo them.`,
        confirmLabel: 'Revoke',
      });
      if (!ok) return;
      try {
        await agents.revokeKey(k.grantId);
        toast(`${k.label} revoked`);
      } catch (err) {
        onWarn('[Bookish:Agents] revoke failed:', err?.message || err);
        toast('Couldn\'t revoke. Try again.');
      }
      refreshKey(k.grantId);
    });
  }

  if (deps.initialGrantId) {
    load().then(() => showKey(deps.initialGrantId)).catch(() => showList());
  } else {
    showList();
  }
}
