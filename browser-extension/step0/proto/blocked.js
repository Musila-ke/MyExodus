// Step 0 blocked page: category comes only from the fixed enum query (§4.3).
const X = typeof browser !== 'undefined' ? browser : chrome;
const category = new URLSearchParams(location.search).get('category') || 'unknown';
document.getElementById('category').textContent = category;
try {
  X.runtime.sendMessage({ type: 'blocked_page_shown', category });
} catch {}
