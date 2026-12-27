// Options page exists so a real user gesture can call permissions.request in Chromium (§4.8).
const X = typeof browser !== 'undefined' ? browser : chrome;
const out = document.getElementById('out');
function post(name, data) {
  fetch(globalThis.MX_CONFIG.server + '/event', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, data, t: Date.now() }),
  }).catch(() => {});
}
document.getElementById('grant').addEventListener('click', async () => {
  try {
    const granted = await X.permissions.request({ origins: ['<all_urls>'] });
    out.textContent = 'request granted=' + granted;
    post('permission_request_result', { granted });
  } catch (e) {
    out.textContent = 'request error ' + e;
    post('permission_request_result', { error: String(e) });
  }
});
document.getElementById('revoke').addEventListener('click', async () => {
  try {
    const removed = await X.permissions.remove({ origins: ['<all_urls>'] });
    out.textContent = 'remove removed=' + removed;
    post('permission_remove_result', { removed });
  } catch (e) {
    out.textContent = 'remove error ' + e;
    post('permission_remove_result', { error: String(e) });
  }
});
document.getElementById('check').addEventListener('click', async () => {
  const all = await X.permissions.getAll();
  const has = await X.permissions.contains({ origins: ['<all_urls>'] });
  out.textContent = JSON.stringify({ all, has }, null, 2);
});
