// Block page: never reads document.referrer, the destination URL, the tab URL or history entries.
import { getBrowserApi } from '../../core/browser.ts';
import {
  BLOCK_PAGE_CONTEXT_MESSAGE,
  BLOCK_PAGE_VIEW_MESSAGE,
  isTelemetryCategory,
  isTelemetryHost,
  type TelemetryCategory,
} from '../../core/telemetry/blockPageMessage.ts';

const BACK_LOOP_KEY = 'mx.blocked.backAtMs';
const BACK_LOOP_WINDOW_MS = 1500;
const BACK_FALLBACK_MS = 700;

interface BlockedCopy {
  title: string;
  message: string;
}

const GENERIC_COPY: BlockedCopy = {
  title: 'Site blocked',
  message:
    'You tried to open a site that is blocked on this browser by MyExodus. For your safety, access to it is not allowed.',
};

function copyForCategory(category: string | null): BlockedCopy {
  switch (category) {
    case 'adult':
      return {
        title: 'Adult content is blocked',
        message:
          'You tried to open a site in a category you have chosen to block with MyExodus (Adult content). For your safety, access to it is not allowed on this browser.',
      };
    case 'gambling':
      return {
        title: 'Betting is blocked',
        message:
          'You tried to open a site in a category you have chosen to block with MyExodus (Betting). For your safety, access to it is not allowed on this browser.',
      };
    case 'social':
      return {
        title: 'Social media is blocked',
        message:
          'You tried to open a site in a category you have chosen to block with MyExodus (Social media). For your safety, access to it is not allowed on this browser.',
      };
    case 'personal_rule':
      return {
        title: 'This site is blocked',
        message:
          'You chose to block this website with MyExodus. For your safety, access to it is not allowed on this browser.',
      };
    default:
      return GENERIC_COPY;
  }
}

function setText(id: string, text: string): void {
  const element = document.getElementById(id);
  if (element) element.textContent = text;
}

function readBackAt(): number | null {
  try {
    const raw = sessionStorage.getItem(BACK_LOOP_KEY);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function clearBackAt(): void {
  try {
    sessionStorage.removeItem(BACK_LOOP_KEY);
  } catch {
    // storage unavailable: the back-loop guard is best effort in this tab
  }
}

function goBlank(): void {
  try {
    const opened = window.open('about:blank', '_self');
    if (!opened) location.replace('about:blank');
  } catch {
    location.replace('about:blank');
  }
}

function goBack(): void {
  if (history.length <= 1) {
    goBlank();
    return;
  }
  try {
    sessionStorage.setItem(BACK_LOOP_KEY, String(Date.now()));
  } catch {
    // storage unavailable: fall through to the history attempt
  }
  history.back();
  window.setTimeout(() => {
    if (document.visibilityState === 'visible') goBlank();
  }, BACK_FALLBACK_MS);
}

// Approximate display report (plan §4.13, §8.12): the page never supplies a policy
// revision and never reads the original URL. A personal-rule block carries its host from
// the redirect URL (owner directive 2026-12-31). Best effort; failures never touch the UI.
function reportDisplay(category: TelemetryCategory, host: string | null): void {
  void (async () => {
    try {
      const api = getBrowserApi();
      const contextMessage = host === null
        ? { type: BLOCK_PAGE_CONTEXT_MESSAGE, category }
        : { type: BLOCK_PAGE_CONTEXT_MESSAGE, category, host };
      const context: unknown = await api.runtime.sendMessage(contextMessage);
      if (context === null || typeof context !== 'object' || (context as { ok?: unknown }).ok !== true) return;
      const viewMessage = host === null
        ? { type: BLOCK_PAGE_VIEW_MESSAGE, category, clientEventId: crypto.randomUUID() }
        : { type: BLOCK_PAGE_VIEW_MESSAGE, category, clientEventId: crypto.randomUUID(), host };
      await api.runtime.sendMessage(viewMessage);
    } catch {
      // Approximate telemetry is best effort.
    }
  })();
}

function init(): void {
  if (window.top !== window) return;
  const root = document.getElementById('blocked-page');
  if (!root) return;

  const backAt = readBackAt();
  if (backAt !== null) {
    clearBackAt();
    if (Date.now() - backAt <= BACK_LOOP_WINDOW_MS) {
      goBlank();
      return;
    }
  }

  const params = new URLSearchParams(location.search);
  const category = params.get('category');
  const hostParam = params.get('host');
  // The host is display-independent telemetry only: the copy below never shows it.
  const host = category === 'personal_rule' && isTelemetryHost(hostParam) ? hostParam : null;
  const copy = copyForCategory(category);
  setText('blocked-title', copy.title);
  setText('blocked-message', copy.message);
  document.title = `${copy.title} · MyExodus`;
  root.removeAttribute('data-hidden');
  document.getElementById('go-back')?.addEventListener('click', goBack);
  if (category !== null && isTelemetryCategory(category)) reportDisplay(category, host);
}

init();

export {};
