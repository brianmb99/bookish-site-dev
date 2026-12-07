// agents_page.js — /agents connector-first layout
// (docs/ASSISTANT_CONNECTOR_DESIGN.md §8.3).
//
// While connectorUrl() is null the page stays as shipped. A URL reveals the
// assistant section, retitles the key sections, and puts capabilities next.

import { connectorUrl } from './core/connector_config.js';

/** Reveal the connector layout. Returns whether it applied. */
export function applyConnectorLayout(doc = document, url = connectorUrl()) {
  if (!url) return false;

  doc.querySelectorAll('[data-connector]').forEach(el => {
    el.removeAttribute('hidden');
  });
  doc.querySelectorAll('[data-connector-url]').forEach(el => {
    el.textContent = url;
  });
  doc.querySelectorAll('[data-connector-text]').forEach(el => {
    el.textContent = el.getAttribute('data-connector-text');
  });

  const assistant = doc.getElementById('assistant')?.closest('section');
  const capabilities = doc.getElementById('capabilities')?.closest('section');
  if (assistant && capabilities && assistant.parentNode) {
    assistant.parentNode.insertBefore(capabilities, assistant.nextSibling);
  }

  const assistantItem = doc.querySelector('.toc a[href="#assistant"]')?.closest('li');
  const capabilitiesItem = doc.querySelector('.toc a[href="#capabilities"]')?.closest('li');
  if (assistantItem && capabilitiesItem && assistantItem.parentNode) {
    assistantItem.parentNode.insertBefore(capabilitiesItem, assistantItem.nextSibling);
  }

  return true;
}

if (typeof document !== 'undefined') applyConnectorLayout();
