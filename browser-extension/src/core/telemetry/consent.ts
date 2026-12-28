// Telemetry consent and the live telemetry status dimension (plan §4.7, §4.13, §8.12).
// Firefox telemetry stays off until the optional `websiteActivity` data-collection
// permission is granted; declining never affects filtering or policy synchronization.
import type { PermissionsApiLike } from '../browser.ts';
import type { BrowserFamily } from '../config.ts';
import type { DeviceAuthorization, Telemetry } from '../status/dimensions.ts';

export const FIREFOX_TELEMETRY_CONSENT = 'websiteActivity';

export async function readTelemetryConsent(
  permissions: PermissionsApiLike,
  family: BrowserFamily,
): Promise<boolean> {
  if (family !== 'firefox') return true;
  try {
    const all = await permissions.getAll();
    return all.data_collection?.includes(FIREFOX_TELEMETRY_CONSENT) === true;
  } catch {
    return false;
  }
}

export function deriveTelemetryDimension(input: {
  consentGranted: boolean;
  deviceAuthorization: DeviceAuthorization;
  degraded: boolean;
  pendingOrQueued: boolean;
}): Telemetry {
  if (!input.consentGranted) return 'consent_disabled';
  if (
    input.deviceAuthorization === 'unpaired' ||
    input.deviceAuthorization === 'revoked' ||
    input.deviceAuthorization === 'recovery_required'
  ) {
    return 'consent_disabled';
  }
  if (input.degraded) return 'degraded';
  if (input.deviceAuthorization === 'disconnected' || input.pendingOrQueued) return 'delayed';
  return 'enabled_healthy';
}
