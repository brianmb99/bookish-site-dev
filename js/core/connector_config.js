// connector_config.js — Where this app's assistant connector lives
// (docs/ASSISTANT_CONNECTOR_DESIGN.md §8.4).
//
// Setting the URL for an origin is the whole switch: Account → Agents and
// /agents lead with "Add Bookish to your assistant", and /connect consent
// works. While it's null, both stay exactly as they were (manual keys + CLI).
// Releases promote dev byte-for-byte, so dev can be enabled alone.

const CONNECTORS = {
  'https://getbookish.app': null, // 'https://mcp.getbookish.app/mcp' once the Worker is live
  'https://dev.getbookish.app': null, // 'https://mcp-dev.getbookish.app/mcp' if a dev Worker exists
};

/** The connector's MCP URL for this app, or null when connecting assistants isn't available. */
export function connectorUrl(win = globalThis.window) {
  const override = win?.BOOKISH_CONNECTOR_URL;
  if (typeof override === 'string' && /^https?:\/\//.test(override)) return override;
  const origin = win?.location?.origin;
  return (origin && Object.hasOwn(CONNECTORS, origin) && CONNECTORS[origin]) || null;
}

export function connectorEnabled(win) {
  return !!connectorUrl(win);
}

/** POST JSON to the connector's app endpoints (/oauth/*). Only ever this app's own connector. */
export async function postToConnector(path, body, { win = globalThis.window, fetchImpl = globalThis.fetch } = {}) {
  const url = connectorUrl(win);
  if (!url) throw Object.assign(new Error('connector not configured'), { code: 'unavailable' });
  let res;
  try {
    res = await fetchImpl(new URL(path, url).href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
  } catch (err) {
    throw Object.assign(new Error(err?.message || 'network error'), { code: 'network' });
  }
  let json = null;
  try { json = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw Object.assign(new Error(json?.error_description || `HTTP ${res.status}`), { code: json?.error || 'server', status: res.status });
  return json;
}
