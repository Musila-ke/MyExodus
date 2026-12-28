// D5 SafeSearch rule templates: each provider's search-engine rewrite, compiled only while
// the policy's adult category toggle is on (the phone's SafeSearch gate, ADR #376). The
// mechanisms were verified in real browsers against live search results; see
// app/docs/browser-extension-safesearch-addendum.md for the evidence and edge_sidebar,
// the one phone provider the DNR-only design still cannot mirror.
import type { DnrRedirectTransform } from './ruleModel.ts';

export interface SafeSearchRuleTemplate {
  provider: string;
  requestDomains: readonly string[];
  urlFilter: string | null;
  transform: DnrRedirectTransform;
}

export const SAFESEARCH_RULE_TEMPLATES: readonly SafeSearchRuleTemplate[] = Object.freeze([
  {
    provider: 'google_search',
    requestDomains: ['www.google.com', 'www.google.co.ke'],
    urlFilter: '/search',
    transform: { queryTransform: { addOrReplaceParams: [{ key: 'safe', value: 'active' }] } },
  },
  {
    provider: 'bing_search',
    requestDomains: ['www.bing.com'],
    urlFilter: '/search',
    transform: { queryTransform: { addOrReplaceParams: [{ key: 'adlt', value: 'strict' }] } },
  },
  {
    provider: 'duckduckgo',
    requestDomains: ['duckduckgo.com'],
    urlFilter: null,
    transform: { queryTransform: { addOrReplaceParams: [{ key: 'kp', value: '1' }] } },
  },
  {
    provider: 'yandex_search',
    requestDomains: ['yandex.ru', 'www.yandex.ru', 'yandex.com', 'www.yandex.com'],
    urlFilter: null,
    transform: { host: 'familysearch.yandex.ru' },
  },
]);

export const SAFESEARCH_RULE_COUNT = SAFESEARCH_RULE_TEMPLATES.length;

// YouTube Restricted Mode (ADR #377): the phone's youtube_strict CNAME hosts, enforced here
// with Google's documented YouTube-Restrict request header (DNR modifyHeaders) instead of
// DNS. The 5 hostnames mirror SafeSearchManifest.kt youtube_strict entries.
export const SAFESEARCH_YOUTUBE_HOSTS: readonly string[] = Object.freeze([
  'm.youtube.com',
  'www.youtube-nocookie.com',
  'www.youtube.com',
  'youtube.googleapis.com',
  'youtubei.googleapis.com',
]);
export const SAFESEARCH_YOUTUBE_HEADER = 'YouTube-Restrict';
export const SAFESEARCH_YOUTUBE_HEADER_VALUE = 'Strict';
export const SAFESEARCH_YOUTUBE_RULE_COUNT = 1;
export const SAFESEARCH_MAX_RULE_COUNT = SAFESEARCH_RULE_COUNT + SAFESEARCH_YOUTUBE_RULE_COUNT;
