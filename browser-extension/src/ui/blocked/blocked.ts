// Block page: never reads document.referrer, the destination URL, the tab URL or history entries.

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

  const category = new URLSearchParams(location.search).get('category');
  const copy = copyForCategory(category);
  setText('blocked-title', copy.title);
  setText('blocked-message', copy.message);
  document.title = `${copy.title} · MyExodus`;
  root.removeAttribute('data-hidden');
  document.getElementById('go-back')?.addEventListener('click', goBack);
}

init();

export {};
