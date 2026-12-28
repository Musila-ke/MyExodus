// Private-window coverage copy shared by the popup, options and onboarding pages
// (plan §4.8 / FR-20 as amended by Revision 2.2).
import type { BrowserFamily } from '../../core/config.ts';
import type { PrivateWindowCoverage } from '../../core/status/dimensions.ts';

export const PRIVATE_WINDOW_TEXT: Record<PrivateWindowCoverage, string> = {
  covered: 'Covered',
  not_covered: 'Not covered',
  unknown: 'Unknown',
};

const GUIDE: Record<BrowserFamily, Record<PrivateWindowCoverage, string>> = {
  chromium: {
    covered:
      'Private windows are covered. MyExodus blocks matching sites and counts block-page displays there like in normal windows.',
    not_covered:
      'Private windows are not covered and can bypass website blocking. Open your browser\'s extensions page, select Details for MyExodus and turn on the private/incognito access setting (in Chrome it is "Allow in Incognito", in Edge "Allow in InPrivate"), then reload this page.',
    unknown:
      'MyExodus could not confirm private-window coverage. Reload this page, then check this extension\'s private-window access in your browser settings.',
  },
  firefox: {
    covered:
      'Private windows are covered. MyExodus blocks matching sites and counts block-page displays there like in normal windows.',
    not_covered:
      'Private windows are not covered and can bypass website blocking. Open about:addons, select MyExodus, open Permissions and turn on "Run in Private Windows", then reload this page.',
    unknown:
      'MyExodus could not confirm private-window coverage. Reload this page, then check this extension\'s private-window permission in your browser settings.',
  },
};

export function privateWindowGuide(family: BrowserFamily, coverage: PrivateWindowCoverage): string {
  return GUIDE[family][coverage];
}
