'use strict';
// Partner approximate browser summary (plan §4.13, §8.7; Decision 12 amendment 2026-12-31):
// server-received account-local day counts for one active pairing, plus — personal-rule
// blocks only — blocked site hosts with counts and last-received time. Never URLs, paths,
// titles, referrers, individual event timestamps or client-asserted relapse status.

const { authenticateAndroid } = require('./auth');
const { ApiError } = require('./errors');
const { COL, dayKeyAt, accountTimeZone, telemetryAccountDayDocId, blockSitesDocId } = require('./store');
const { isSafeString } = require('./validators');

const CATEGORY_ORDER = ['adult', 'gambling', 'social', 'personal_rule'];
const MAX_PAIRINGS_PER_USER = 50;
const MAX_SUMMARY_SITES = 20;

function activeSubjectOf(data, uid) {
  if (!data || data.status !== 'active' || !Array.isArray(data.members) || !data.members.includes(uid)) {
    return null;
  }
  const other = data.members.find((member) => member !== uid);
  return typeof other === 'string' && other.length > 0 ? other : null;
}

async function partnerSummary(ctx) {
  const auth = await authenticateAndroid({ db: ctx.db, headers: ctx.headers, authAdmin: ctx.deps.authAdmin });
  const uid = auth.uid;
  const rawPairId = ctx.query.pairId;
  let subjectUid;
  if (rawPairId !== undefined) {
    if (typeof rawPairId !== 'string' || !isSafeString(rawPairId, 128)) {
      throw new ApiError('VALIDATION_FAILED');
    }
    const snap = await ctx.db.doc(`pairings/${rawPairId}`).get();
    subjectUid = activeSubjectOf(snap.exists ? snap.data() : null, uid);
    if (!subjectUid) throw new ApiError('FORBIDDEN');
  } else {
    const pairsSnap = await ctx.db.collection('pairings')
      .where('members', 'array-contains', uid)
      .limit(MAX_PAIRINGS_PER_USER)
      .get();
    const subjects = [];
    for (const doc of pairsSnap.docs) {
      const subject = activeSubjectOf(doc.data(), uid);
      if (subject) subjects.push(subject);
    }
    if (subjects.length === 0) throw new ApiError('FORBIDDEN');
    if (subjects.length > 1) throw new ApiError('VALIDATION_FAILED');
    subjectUid = subjects[0];
  }

  const accountSnap = await ctx.db.doc(`${COL.accounts}/${subjectUid}`).get();
  const timeZone = accountTimeZone(accountSnap.exists ? accountSnap.data() : null);
  const receivedDay = dayKeyAt(ctx.nowMs, timeZone);
  const daySnap = await ctx.db.doc(`${COL.telemetryAccountDaily}/${telemetryAccountDayDocId(subjectUid, receivedDay)}`).get();
  const sitesSnap = await ctx.db.doc(`${COL.blockSites}/${blockSitesDocId(subjectUid, receivedDay)}`).get();
  const rawCounts = daySnap.exists ? daySnap.get('counts') : null;
  const counts = rawCounts && typeof rawCounts === 'object' ? rawCounts : {};
  const categories = CATEGORY_ORDER.map((categoryId) => ({
    categoryId,
    count: Number(counts[categoryId]) || 0,
  }));
  const rawSites = sitesSnap.exists ? sitesSnap.get('sites') : null;
  const sites = [];
  if (rawSites && typeof rawSites === 'object') {
    for (const [host, entry] of Object.entries(rawSites)) {
      if (!entry || typeof entry !== 'object') continue;
      const count = Number(entry.count) || 0;
      if (count <= 0) continue;
      sites.push({ host, count, lastReceivedAtMs: Number(entry.lastReceivedAtServerMs) || 0 });
    }
  }
  sites.sort((a, b) => b.lastReceivedAtMs - a.lastReceivedAtMs || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
  return {
    status: 200,
    json: {
      timeZone,
      receivedDay,
      metric: 'reported_block_page_displays',
      approximate: true,
      categories,
      sites: sites.slice(0, MAX_SUMMARY_SITES),
      telemetryIncomplete: daySnap.exists && daySnap.get('telemetryIncomplete') === true,
    },
  };
}

module.exports = { partnerSummary };
