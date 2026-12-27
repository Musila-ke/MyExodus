// Second DNR-enabled extension fixture for §12.3 #9 (cross-extension precedence/interference).
const X = typeof browser !== 'undefined' ? browser : chrome;
const RULES = [
  {
    id: 1,
    priority: 10,
    action: { type: 'block' },
    condition: { requestDomains: ['second-ext-block.mxprobe.test'], resourceTypes: ['main_frame'] },
  },
  {
    id: 2,
    priority: 3000,
    action: { type: 'block' },
    condition: { requestDomains: ['second-ext-override.mxprobe.test'], resourceTypes: ['main_frame'] },
  },
];
async function ensure() {
  try {
    const existing = await X.declarativeNetRequest.getDynamicRules();
    if (!existing.some((r) => r.id === 1)) {
      await X.declarativeNetRequest.updateDynamicRules({ addRules: RULES });
    }
  } catch {}
}
ensure();
X.runtime.onInstalled.addListener(ensure);
X.runtime.onStartup.addListener(ensure);
