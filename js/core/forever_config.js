// forever_config.js - Location of the permanent forever-bootstrap recovery page.
// FOREVER_BOOTSTRAP_TXID stays empty until the owner publishes the bootstrap
// with `npm run forever:publish`. docs/FOREVER_PAGE_RUNBOOK.md describes flipping it on.

export const FOREVER_BOOTSTRAP_TXID = 'fYPVNcXP1d5d5n107J_XzL5sH3R1NJc4puuB6oJY_vc';

export const FOREVER_GATEWAY = 'https://arweave.net';

const TXID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function isValidTxid(s) {
  return typeof s === 'string' && TXID_PATTERN.test(s);
}

export function permanentArchiveUrl(txid = FOREVER_BOOTSTRAP_TXID, gateway = FOREVER_GATEWAY) {
  if (!isValidTxid(txid)) return null;
  return `${gateway}/${txid}`;
}
