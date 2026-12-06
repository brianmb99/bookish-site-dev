import { permanentArchiveUrl } from './core/forever_config.js';

export function revealPermanentArchiveLink(doc = document, url = permanentArchiveUrl()) {
  if (url == null) return;
  const link = doc.getElementById('permanentArchiveLink');
  if (link) link.href = url;
  const note = doc.getElementById('permanentArchiveNote');
  if (note) note.hidden = false;
}

if (typeof document !== 'undefined') {
  revealPermanentArchiveLink();
}
