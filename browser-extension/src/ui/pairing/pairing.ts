import qrcode from 'qrcode-generator';
import { getBrowserApi } from '../../core/browser.ts';
import {
  MESSAGE_PAIRING_CANCEL,
  MESSAGE_PAIRING_CONFIRM,
  MESSAGE_PAIRING_POLL,
  MESSAGE_PAIRING_START,
  MESSAGE_PAIRING_STATE,
} from '../../core/messages.ts';
import type { PairingPhase, PairingSnapshot } from '../../core/pairing/flow.ts';
import { readHostAccess } from '../../core/status/permissionHealth.ts';
import type { SyncStatus } from '../../core/sync/coordinator.ts';

const api = getBrowserApi();
const POLL_INTERVAL_MS = 2000;

// Labels page a non-ASCII browser label needs UTF-8 bytes, not the library's Latin-1 default.
qrcode.stringToBytes = (data: string): number[] => Array.from(new TextEncoder().encode(data));

const ERROR_TEXT: Record<string, string> = {
  browser_label_invalid: 'The browser name is empty or too long. Enter a name of up to 80 characters and try again.',
  key_generation_failed: 'This browser could not create its pairing keys. Update the browser or close other private windows, then try again.',
  time_proof_invalid: 'MyExodus could not verify the server response. Check that this computer clock is correct, then try again.',
  session_mismatch: 'The server answered for a different pairing session than this page started. Nothing was saved. Start again.',
  sas_mismatch: 'The pairing transcript does not match this browser own keys. Nothing was saved. Start again, and do not approve on the phone if this repeats.',
  completion_signing_failed: 'This browser could not sign the pairing confirmation. Nothing was saved. Try again.',
  completion_mismatch: 'The server confirmed a different policy than your phone approved. Nothing was saved. Start again.',
  storage_unavailable: 'This browser could not save the pairing. Free some disk space or close private windows, then try again.',
  NETWORK_FAILURE: 'This browser could not reach MyExodus. Check the connection, then try again.',
  TIMEOUT: 'MyExodus did not answer in time. Check the connection, then try again.',
  INVALID_RESPONSE: 'The server answered unexpectedly. Nothing was saved. Try again in a few minutes.',
  INVALID_REQUEST: 'The pairing request could not be sent. Reload this page and try again.',
  VALIDATION_FAILED: 'The server rejected the pairing request. Update the extension if this repeats.',
  SAS_NOT_CONFIRMED: 'The server did not accept the confirmation. Start again.',
  DEVICE_PROOF_INVALID: 'The server rejected this browser confirmation signature. Nothing was saved. Start again.',
  PAIRING_CAPABILITY_INVALID: 'The server did not recognise this pairing session. Start again to get a new code.',
  NOT_FOUND: 'This pairing session no longer exists. Start again to get a new code.',
  PAIRING_CONSUMED: 'This pairing session was already used or cancelled. Start again to get a new code.',
  PAIRING_EXPIRED: 'The pairing session expired. Start again to get a new code.',
  PAIRING_STATE_INVALID: 'The server says this pairing session cannot be completed right now. Start again.',
  RATE_LIMITED: 'Too many attempts in a short time. Wait a minute, then start again.',
  SERVICE_UNAVAILABLE: 'The MyExodus service is temporarily unavailable. Try again in a few minutes.',
  envelope_malformed: 'The initial policy from your phone is unreadable. Nothing was saved. Start again.',
  enrollment_mismatch: 'The initial policy does not match this pairing session. Nothing was saved. Start again.',
  decrypt_failed: 'The initial policy could not be decrypted with this browser key. Nothing was saved. Start again.',
  plaintext_invalid: 'The initial policy from your phone is malformed. Nothing was saved. Start again.',
  signature_invalid: 'The initial policy signature could not be verified. Nothing was saved. Start again.',
  policy_binding_mismatch: 'The initial policy is bound to a different account or device. Nothing was saved. Start again.',
  initial_policy_mismatch: 'The initial policy does not match what your phone approved. Nothing was saved. Start again.',
  revision_lower_rejected: 'The initial policy revision is older than this browser expects. Nothing was saved. Start again.',
  revision_integrity_failure: 'The policy revision could not be verified. Nothing was saved. Start again.',
  already_paired: 'This browser is already paired. Use "Pair again (replaces this pairing)" only if you mean to replace it.',
  UNEXPECTED: 'Pairing stopped unexpectedly. Nothing was saved. Try again.',
};
const FALLBACK_ERROR_TEXT = 'Pairing stopped with an unrecognised error. Nothing was saved. Start again.';

const SYNC_TEXT: Record<SyncStatus, string> = {
  synced: 'This browser synced with your account.',
  not_paired: 'The first sync will run shortly.',
  recovery_required: 'Open settings for details about the next step.',
  revoked: 'Open settings for details about the next step.',
  time_proof_invalid: 'Sync could not verify server time and will retry automatically.',
  retryable_failure: 'MyExodus is unreachable right now; sync will retry automatically.',
  permanent_failure: 'The server rejected the first sync. Open settings for details.',
};

const PHASE_TITLE: Record<PairingPhase, string> = {
  idle: 'Pair this browser',
  already_paired: 'This browser is already paired',
  awaiting_scan: 'Scan with your phone',
  approved: 'Compare and confirm',
  completed: 'This browser is paired',
  cancelled: 'Pairing cancelled',
  expired: 'Pairing session expired',
  failed: 'Pairing failed',
};

const PHASE_DETAIL: Record<PairingPhase, string> = {
  idle: 'Pairing starts in the exact browser profile you want protected. This page shows a QR code for your MyExodus Android app to scan directly from this computer screen.',
  already_paired: 'This browser profile is linked to your MyExodus account. Pairing again replaces this pairing in this browser; your phone keeps the old device entry listed until you remove it there.',
  awaiting_scan: 'On your phone, open MyExodus and scan the QR code. Keep this page open until your phone approves this browser.',
  approved: 'Your phone approved this browser. Check that the eight-digit code below matches the one on your phone, then confirm here.',
  completed: 'This browser profile is linked to your account.',
  cancelled: 'Pairing was cancelled and nothing was saved on this browser.',
  expired: 'The pairing session expired before it was confirmed. Nothing was saved.',
  failed: 'The pairing did not complete and nothing was saved on this browser.',
};

const BLOCK_BY_PHASE: Record<PairingPhase, string> = {
  idle: 'phase-idle',
  already_paired: 'phase-already_paired',
  awaiting_scan: 'phase-awaiting_scan',
  approved: 'phase-approved',
  completed: 'phase-completed',
  cancelled: 'phase-terminal',
  expired: 'phase-terminal',
  failed: 'phase-terminal',
};
const PHASE_BLOCKS = [
  'phase-idle',
  'phase-already_paired',
  'phase-awaiting_scan',
  'phase-approved',
  'phase-completed',
  'phase-terminal',
];

let currentPhase: PairingPhase = 'idle';
let currentSnapshot: PairingSnapshot | null = null;
let remainingBase: number | null = null;
let remainingBaseAtMs = 0;
let lastQrPayload: string | null = null;
let pollTimer: number | null = null;
let pollInFlight = false;
let startInFlight = false;
let confirmInFlight = false;
let sendChain: Promise<unknown> = Promise.resolve();

function element<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function setText(id: string, text: string): void {
  const target = element(id);
  if (target) target.textContent = text;
}

function setHidden(id: string, hidden: boolean): void {
  const target = element(id);
  if (target) target.setAttribute('data-hidden', hidden ? 'true' : 'false');
}

function chunk4(value: string): string {
  return value.replace(/(.{4})/g, '$1 ').trim();
}

function errorText(code: string | null): string {
  if (code === null) return '';
  return ERROR_TEXT[code] ?? FALLBACK_ERROR_TEXT;
}

function formatRemaining(seconds: number): string {
  const safe = Math.max(0, seconds);
  const minutes = Math.floor(safe / 60);
  const rest = safe % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function renderQr(payload: string): void {
  if (payload === lastQrPayload) return;
  const canvas = element<HTMLCanvasElement>('qr');
  const context = canvas?.getContext('2d') ?? null;
  if (!canvas || !context) return;
  const qr = qrcode(0, 'M');
  qr.addData(payload);
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 4;
  const size = canvas.width;
  const cell = Math.max(1, Math.floor(size / (count + quiet * 2)));
  const offset = Math.floor((size - cell * (count + quiet * 2)) / 2);
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, size, size);
  context.fillStyle = '#000000';
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (qr.isDark(row, col)) {
        context.fillRect(offset + (col + quiet) * cell, offset + (row + quiet) * cell, cell, cell);
      }
    }
  }
  lastQrPayload = payload;
}

function renderCountdown(): void {
  if (remainingBase === null || !(currentPhase === 'awaiting_scan' || currentPhase === 'approved')) return;
  const elapsedSeconds = Math.floor((performance.now() - remainingBaseAtMs) / 1000);
  const text = formatRemaining(remainingBase - elapsedSeconds);
  setText('countdown-scan', text);
  setText('countdown-approved', text);
}

function render(snapshot: PairingSnapshot): void {
  currentSnapshot = snapshot;
  const phase = snapshot.phase;
  const phaseChanged = phase !== currentPhase;
  currentPhase = phase;

  const card = element('pairing-card');
  if (card) card.dataset.phase = phase;
  setText('pairing-title', PHASE_TITLE[phase]);
  setText('pairing-detail', PHASE_DETAIL[phase]);
  for (const block of PHASE_BLOCKS) setHidden(block, block !== BLOCK_BY_PHASE[phase]);
  if (phase !== 'idle') setText('idle-status', '');
  if (phase !== 'already_paired') setText('paired-status', '');
  if (phase !== 'awaiting_scan') setText('scan-status', '');
  if (phase !== 'approved') setText('confirm-status', '');

  if (phase === 'idle') {
    setText('idle-status', errorText(snapshot.errorCode));
    const startButton = element<HTMLButtonElement>('start');
    if (startButton) startButton.disabled = startInFlight;
    setHidden('phase-idle', false);
  }
  if (phase === 'already_paired') {
    setText('paired-label', snapshot.pairedBrowserLabel ?? 'Not recorded');
    setText(
      'paired-device',
      snapshot.pairedDeviceId === null ? '—' : `${snapshot.pairedDeviceId.slice(0, 8)}…`,
    );
    setText('paired-status', errorText(snapshot.errorCode));
    const againButton = element<HTMLButtonElement>('pair-again');
    if (againButton) againButton.disabled = startInFlight;
  }
  if (phase === 'awaiting_scan') {
    if (snapshot.qrPayload !== null) renderQr(snapshot.qrPayload);
    setText('fingerprint', snapshot.signingKeyFingerprintHex === null ? '—' : chunk4(snapshot.signingKeyFingerprintHex));
    setText('scan-status', errorText(snapshot.errorCode));
  }
  if (phase === 'approved') {
    setText('sas-code', snapshot.sasCode === null ? '—' : chunk4(snapshot.sasCode));
    const confirmButton = element<HTMLButtonElement>('confirm');
    if (confirmButton) confirmButton.disabled = confirmInFlight;
    const status = confirmInFlight ? 'Confirming…' : errorText(snapshot.errorCode);
    setText('confirm-status', status);
  }
  if ((phase === 'awaiting_scan' || phase === 'approved') && snapshot.remainingSeconds !== null) {
    remainingBase = snapshot.remainingSeconds;
    remainingBaseAtMs = performance.now();
  }
  if (phase === 'completed') {
    const syncText =
      snapshot.syncStatus === null
        ? 'The policy will sync now.'
        : SYNC_TEXT[snapshot.syncStatus];
    setText('completed-detail', syncText);
    void renderCompletedNextStep();
  }
  if (phase === 'cancelled' || phase === 'expired' || phase === 'failed') {
    setText('terminal-detail', phase === 'failed' ? errorText(snapshot.errorCode) : PHASE_DETAIL[phase]);
  }

  renderCountdown();
  if (phase === 'awaiting_scan' || phase === 'approved') schedulePoll();
}

async function renderCompletedNextStep(): Promise<void> {
  const hostAccess = await readHostAccess(
    api.permissions,
    api.runtime.getManifest().host_permissions ?? [],
  );
  if (currentPhase !== 'completed') return;
  setText(
    'completed-next',
    hostAccess === 'missing'
      ? 'Next step: open settings and allow site access so MyExodus can block sites.'
      : hostAccess === 'restricted'
        ? 'Next step: open settings and set site access to all sites.'
        : '',
  );
}

function schedulePoll(): void {
  if (pollTimer !== null) return;
  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    void pollTick();
  }, POLL_INTERVAL_MS);
}

async function pollTick(): Promise<void> {
  if (currentPhase !== 'awaiting_scan' && currentPhase !== 'approved') return;
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    await send({ type: MESSAGE_PAIRING_POLL });
  } finally {
    pollInFlight = false;
  }
  if (currentPhase === 'awaiting_scan' || currentPhase === 'approved') schedulePoll();
}

function handleOffline(): void {
  setText('idle-status', 'The MyExodus background did not respond. Reload this page and try again.');
  setText('scan-status', 'The MyExodus background did not respond. Reload this page and try again.');
  setText('confirm-status', 'The MyExodus background did not respond. Reload this page and try again.');
}

function send(message: unknown): Promise<PairingSnapshot | null> {
  const next = sendChain.then(async () => {
    try {
      const snapshot = (await api.runtime.sendMessage(message)) as PairingSnapshot | null;
      if (snapshot !== null && typeof snapshot === 'object' && typeof snapshot.phase === 'string') {
        render(snapshot);
        return snapshot;
      }
      handleOffline();
      return null;
    } catch {
      handleOffline();
      return null;
    }
  });
  sendChain = next.catch(() => undefined);
  return next;
}

function defaultBrowserLabel(): string {
  const ua = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  let browser = 'Browser';
  if (/Firefox\//.test(ua)) browser = 'Firefox';
  else if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/OPR\//.test(ua)) browser = 'Opera';
  else if (/Chrome\//.test(ua)) browser = 'Chrome';
  let os = '';
  if (/Windows/.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/.test(ua)) os = 'macOS';
  else if (/CrOS/.test(ua)) os = 'ChromeOS';
  else if (/Linux/.test(ua)) os = 'Linux';
  return os.length > 0 ? `${browser} on ${os}` : browser;
}

async function startPairing(rePair: boolean): Promise<void> {
  if (startInFlight) return;
  const input = element<HTMLInputElement>('browser-label');
  const typedLabel = input ? input.value.trim() : '';
  const label = rePair
    ? (currentSnapshot?.pairedBrowserLabel ?? (typedLabel.length > 0 ? typedLabel : defaultBrowserLabel()))
    : typedLabel;
  startInFlight = true;
  const startButton = element<HTMLButtonElement>('start');
  if (startButton) startButton.disabled = true;
  const againButton = element<HTMLButtonElement>('pair-again');
  if (againButton) againButton.disabled = true;
  setText(currentPhase === 'already_paired' ? 'paired-status' : 'idle-status', 'Starting the pairing session…');
  try {
    await send(
      rePair
        ? { type: MESSAGE_PAIRING_START, browserLabel: label, rePair: true }
        : { type: MESSAGE_PAIRING_START, browserLabel: label },
    );
  } finally {
    startInFlight = false;
    if (currentPhase === 'idle') {
      const button = element<HTMLButtonElement>('start');
      if (button) button.disabled = false;
    }
    if (currentPhase === 'already_paired') {
      const button = element<HTMLButtonElement>('pair-again');
      if (button) button.disabled = false;
    }
  }
}

async function confirmPairing(): Promise<void> {
  if (confirmInFlight) return;
  confirmInFlight = true;
  const button = element<HTMLButtonElement>('confirm');
  if (button) button.disabled = true;
  setText('confirm-status', 'Confirming…');
  try {
    await send({ type: MESSAGE_PAIRING_CONFIRM });
  } finally {
    confirmInFlight = false;
    const current = element<HTMLButtonElement>('confirm');
    if (current) current.disabled = false;
  }
}

function cancelPairing(): void {
  void send({ type: MESSAGE_PAIRING_CANCEL });
}

function restartPairing(): void {
  const input = element<HTMLInputElement>('browser-label');
  if (input && input.value.trim().length === 0) {
    input.value = currentSnapshot?.browserLabel ?? defaultBrowserLabel();
  }
  void startPairing(false);
}

element('start')?.addEventListener('click', () => {
  void startPairing(false);
});
element('pair-again')?.addEventListener('click', () => {
  void startPairing(true);
});
element('browser-label')?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') void startPairing(false);
});
element('confirm')?.addEventListener('click', () => {
  void confirmPairing();
});
element('cancel-scan')?.addEventListener('click', cancelPairing);
element('cancel-approved')?.addEventListener('click', cancelPairing);
element('restart')?.addEventListener('click', restartPairing);

const labelInput = element<HTMLInputElement>('browser-label');
if (labelInput && labelInput.value.trim().length === 0) {
  labelInput.value = defaultBrowserLabel();
}

window.setInterval(renderCountdown, 1000);
void send({ type: MESSAGE_PAIRING_STATE });
