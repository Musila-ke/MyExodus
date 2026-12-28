// Host-access classification (plan §4.8, §8.11; Revision 2.1 §2.3).
// Step 0 measured that permissions.contains({origins:["<all_urls>"]}) returns false on
// Chromium when site access is set to "on click" or selected sites, so contains() is the
// positive signal; partial optional grants classify as restricted rather than missing.
import type { BrowserApiLike, PermissionsApiLike } from '../browser.ts';
import type { HostAccess } from './dimensions.ts';

export interface PermissionSnapshot {
  containsAllUrls: boolean | null;
  grantedOrigins: string[] | null;
  requiredOrigins: readonly string[];
}

export function classifyHostAccess(snapshot: PermissionSnapshot): HostAccess {
  if (snapshot.containsAllUrls === null || snapshot.grantedOrigins === null) return 'unknown';
  if (snapshot.containsAllUrls) return 'all_sites';
  const optionalGranted = snapshot.grantedOrigins.filter((origin) => !snapshot.requiredOrigins.includes(origin));
  return optionalGranted.length > 0 ? 'restricted' : 'missing';
}

export async function readHostAccess(
  permissions: PermissionsApiLike,
  requiredOrigins: readonly string[],
): Promise<HostAccess> {
  let containsAllUrls: boolean | null;
  try {
    containsAllUrls = await permissions.contains({ origins: ['<all_urls>'] });
  } catch {
    return 'unknown';
  }
  if (containsAllUrls) return 'all_sites';
  let grantedOrigins: string[] | null;
  try {
    grantedOrigins = (await permissions.getAll()).origins ?? [];
  } catch {
    grantedOrigins = null;
  }
  return classifyHostAccess({ containsAllUrls, grantedOrigins, requiredOrigins });
}

// Plan §4.8 / FR-20 as amended by Revision 2.2: read the user-controlled private-window toggle
// (Chromium "Allow in Incognito", Firefox "Run in Private Windows"); null when check absent/throws.
export async function readPrivateWindowAccess(api: BrowserApiLike): Promise<boolean | null> {
  const check = api.extension?.isAllowedIncognitoAccess;
  if (typeof check !== 'function') return null;
  try {
    return (await check.call(api.extension)) === true;
  } catch {
    return null;
  }
}
