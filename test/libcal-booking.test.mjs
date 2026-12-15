// SCRIPT: REUSABLE | Purpose: offline regression for ranking, UI, state/quota, rules and CLI | Run: node --test test/libcal-booking.test.mjs | Rerun: after changes to these modules
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseClock, formatClock, validateRequest, scoreWindows, rankSpaces, spaceKey, summarizeRanking,
  DEFAULT_WEIGHTS, normalizeWeights,
} from '../libcal-rank.mjs';
import {
  POLICY, loadPrefs, savePrefs, addFavorite, removeFavorite, moveFavorite, readLedger, appendLedger,
  deriveReservations, quotaSummary, checkQuota, unresolvedReservations, hasDuplicate, appendResolution,
  acquireLock, getStateDir, StoreError,
} from '../libcal-store.mjs';
import {
  parseWeekdays, parseDateRange, expandDateRange, expandTargetDates, makeRule, buildTaskXml, weekdayOf,
} from '../libcal-auto.mjs';
import { renderHelp, renderHome, renderResults, renderStatus, renderRules, renderFavorites, visibleRows, publicRows, renderFormula } from '../libcal-ui.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, '..', 'libcal.mjs');
const temp = () => mkdtempSync(join(tmpdir(), 'libcal-test-'));

const space = (id, name, windows, extra = {}) => ({ location: 940, kind: 'room', id, name, windows, locationName: 'Philip Robinson Library', ...extra });

test('clock helpers accept 24:00 only as an end and enforce 15-minute aligned 15..240 minute requests', () => {
  assert.equal(parseClock('09:15'), 555);
  assert.equal(parseClock('24:00', { allow24: true }), 1440);
  assert.equal(formatClock(1440), '24:00');
  assert.throws(() => parseClock('24:00'), /out of range/);
  assert.equal(validateRequest({ start: '23:45', end: '24:00' }).duration, 15);
  assert.throws(() => validateRequest({ start: '10:00', end: '10:10' }), /15-minute/);
  assert.throws(() => validateRequest({ start: '10:00', end: '14:15' }), /at most 4 hours/);
  assert.throws(() => validateRequest({ start: '12:00', end: '11:00' }), /later/);
  assert.throws(() => validateRequest({ start: '10:00', end: '12:00' }, { nowMinutes: 615 }), /past/);
});

test('relevance formula rewards contiguous overlap, then total overlap, then proximity', () => {
  const req = { start: 600, end: 720, duration: 120 };
  const contiguous = scoreWindows([[600, 690]], req);
  const fragmented = scoreWindows([[600, 630], [660, 690]], req);
  assert.equal(contiguous.L, 90);
  assert.equal(fragmented.L, 30);
  assert.equal(fragmented.O, 60);
  assert.ok(contiguous.score > fragmented.score);
  assert.ok(Math.abs(contiguous.score - (0.7 * 90 / 120 + 0.2 * 90 / 120 + 0.1)) < 1e-12);
  assert.ok(Math.abs(fragmented.score - (0.7 * 30 / 120 + 0.2 * 60 / 120 + 0.1)) < 1e-12);
  const adjacent = scoreWindows([[720, 780]], req);
  const gap60 = scoreWindows([[780, 840]], req);
  assert.equal(adjacent.P, 1);
  assert.equal(gap60.P, 0.5);
  assert.ok(adjacent.score > gap60.score);
  const none = scoreWindows([], req);
  assert.equal(none.score, 0);
  assert.equal(none.full, false);
  const full = scoreWindows([[540, 780]], req);
  assert.equal(full.full, true);
  assert.equal(full.score, 1);
});

test('custom L/O/P weights change the order, and invalid weights are rejected', () => {
  const req = { start: 600, end: 720, duration: 120 };
  const contiguous = scoreWindows([[600, 660]], req);
  const fragmented = scoreWindows([[600, 640], [650, 690], [700, 720]], req);
  assert.ok(contiguous.score > fragmented.score, 'default weights prefer the longer continuous block');
  const onlyTotal = scoreWindows([[600, 640], [650, 690], [700, 720]], req, { weights: { longest: 0, total: 1, near: 0 } });
  assert.ok(onlyTotal.score > scoreWindows([[600, 660]], req, { weights: { longest: 0, total: 1, near: 0 } }).score);
  const longRoom = space(31, 'Long Block', [[600, 660]]);
  const spreadRoom = space(32, 'Spread Out', [[600, 640], [650, 690], [700, 720]]);
  const byLongest = rankSpaces({ spaces: [spreadRoom, longRoom], request: { start: '10:00', end: '12:00' }, weights: { longest: 1, total: 0, near: 0 } });
  assert.deepEqual(byLongest.map((x) => x.space.name), ['Long Block', 'Spread Out']);
  const byTotal = rankSpaces({ spaces: [longRoom, spreadRoom], request: { start: '10:00', end: '12:00' }, weights: { longest: 0, total: 1, near: 0 } });
  assert.deepEqual(byTotal.map((x) => x.space.name), ['Spread Out', 'Long Block']);
  assert.deepEqual(DEFAULT_WEIGHTS, { longest: 0.7, total: 0.2, near: 0.1 });
  assert.deepEqual(normalizeWeights({ longest: '0.8', total: '0.2', near: '0' }), { longest: 0.8, total: 0.2, near: 0 });
  assert.throws(() => normalizeWeights({ longest: -0.1, total: 0.2, near: 0.1 }), /greater than or equal to 0/);
  assert.throws(() => normalizeWeights({ longest: NaN, total: 0.2, near: 0.1 }), /finite numbers/);
  assert.throws(() => normalizeWeights({ longest: 0, total: 0, near: 0 }), /At least one weight/);
  assert.throws(() => normalizeWeights({ longest: 1, total: 0.2 }), /finite numbers/);
});

test('ranking puts full favorites first in saved order, then other full rooms, then scores every remaining room', () => {
  const favLate = space(1, 'Zeta Favorite', [[600, 720]]);
  const favEarly = space(2, 'Alpha Favorite', [[600, 720]]);
  const otherFull = space(3, 'Beta Open', [[540, 780]]);
  const betterPartial = space(4, 'Gamma Almost', [[600, 690], [700, 720]]);
  const favPartial = space(5, 'Delta Favorite Partial', [[600, 660]]);
  const fragmented = space(6, 'Epsilon Fragmented', [[600, 630], [660, 690]]);
  const adjacent = space(7, 'Eta Adjacent', [[720, 780]]);
  const far = space(8, 'Theta Far', [[780, 840]]);
  const none = space(9, 'Iota Full Everywhere Else', []);
  const favorites = [spaceKey(favLate), spaceKey(favPartial), spaceKey(favEarly)];
  const rows = rankSpaces({ spaces: [otherFull, none, far, favPartial, adjacent, betterPartial, favEarly, favLate, fragmented], favorites, request: { start: '10:00', end: '12:00' } });
  assert.equal(rows.length, 9, 'even unavailable rooms appear exactly once');
  assert.deepEqual(rows.slice(0, 3).map((r) => r.space.name), ['Zeta Favorite', 'Alpha Favorite', 'Beta Open']);
  assert.ok(rows.slice(0, 3).every((r) => r.full && r.index <= 3));
  assert.ok(rows.slice(3).every((r) => !r.full));
  assert.deepEqual(rows.slice(3).map((r) => r.space.name), ['Gamma Almost', 'Delta Favorite Partial', 'Epsilon Fragmented', 'Eta Adjacent', 'Theta Far', 'Iota Full Everywhere Else']);
  assert.ok(rows[3].score > rows[4].score, 'favorite flag does not inflate score');
  assert.ok(rows.every((r, i) => r.index === i + 1 && r.D === 120));
  assert.deepEqual(rows.slice(3).map((r) => r.kind), ['partial', 'partial', 'partial', 'outside', 'outside', 'none']);
  assert.deepEqual(summarizeRanking(rows), { fullMatches: 3, favoriteMatches: 2, others: 6 });
});

test('favorite status only breaks ties among equally relevant unsatisfied rooms; past time cannot be full', () => {
  const a = space(21, 'A room', [[720, 780]]);
  const b = space(22, 'B room', [[720, 780]]);
  const rows = rankSpaces({ spaces: [a, b], favorites: [spaceKey(b)], request: { start: '10:00', end: '12:00' } });
  assert.equal(rows[0].space.id, 22);
  assert.equal(rows[0].score, rows[1].score);
  const old = space(23, 'Old free', [[540, 660]]);
  const past = rankSpaces({ spaces: [old], request: { start: '09:00', end: '11:00' }, nowMinutes: 600 });
  assert.equal(past[0].full, false);
  assert.equal(past[0].kind, 'partial');
});

test('preferences keep favorites and weights across reload and reject invalid moves', () => {
  const dir = temp();
  try {
    let prefs = loadPrefs(dir);
    assert.equal(prefs.version, 2);
    assert.deepEqual(prefs.defaults.locations, ['pr']);
    assert.deepEqual(prefs.weights, { longest: 0.7, total: 0.2, near: 0.1 });
    prefs.weights = { longest: 0.8, total: 0.2, near: 0 };
    let added = addFavorite(prefs, space(5, 'First name', [])); prefs = added.prefs;
    assert.equal(added.added, true);
    added = addFavorite(prefs, space(6, 'Other room', [])); prefs = added.prefs;
    added = addFavorite(prefs, { ...space(5, 'Renamed room', []), location: 940 }); prefs = added.prefs;
    assert.equal(added.added, false);
    assert.equal(prefs.favorites.length, 2, 'same location/kind/id is one favorite even after rename');
    assert.equal(prefs.favorites[0].name, 'Renamed room');
    savePrefs(prefs, dir);
    prefs = loadPrefs(dir);
    assert.deepEqual(prefs.favorites.map((f) => f.id), [5, 6]);
    assert.deepEqual(prefs.weights, { longest: 0.8, total: 0.2, near: 0 });
    prefs = moveFavorite(prefs, 1, 0);
    assert.deepEqual(prefs.favorites.map((f) => f.id), [6, 5]);
    assert.throws(() => moveFavorite(prefs, 5, 0), StoreError);
    prefs = removeFavorite(prefs, 0).prefs;
    assert.deepEqual(prefs.favorites.map((f) => f.id), [5]);
    assert.ok(readFileSync(join(dir, 'preferences.json'), 'utf8').includes('Renamed room'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('old default locations migrate to PR only, while deliberate old locations stay', () => {
  const dir = temp();
  try {
    writeFileSync(join(dir, 'preferences.json'), JSON.stringify({ version: 1, defaults: { locations: ['pr', 'marjorie', 'walton'], kind: 'room', capacity: 'any' }, favorites: [], rules: [] }));
    let prefs = loadPrefs(dir);
    assert.deepEqual(prefs.defaults.locations, ['pr']);
    assert.equal(prefs.version, 2);
    assert.deepEqual(prefs.weights, { longest: 0.7, total: 0.2, near: 0.1 });
    writeFileSync(join(dir, 'preferences.json'), JSON.stringify({ version: 1, defaults: { locations: ['marjorie', 'walton'], kind: 'room', capacity: 'any' }, favorites: [], rules: [] }));
    prefs = loadPrefs(dir);
    assert.deepEqual(prefs.defaults.locations, ['marjorie', 'walton']);
    writeFileSync(join(dir, 'preferences.json'), JSON.stringify({ version: 2, defaults: { locations: ['pr', 'marjorie', 'walton'], kind: 'room', capacity: 'any' }, weights: { longest: 0.7, total: 0.2, near: 0.1 }, favorites: [], rules: [] }));
    prefs = loadPrefs(dir);
    assert.deepEqual(prefs.defaults.locations, ['pr', 'marjorie', 'walton'], 'v2 choices are never migrated again');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ledger events, legacy rows, quota, duplicate checks and manual release compose correctly', () => {
  const dir = temp();
  const d1 = '2030-01-07', d2 = '2030-01-08', d3 = '2030-01-09';
  try {
    appendLedger({ ts: 'old', mode: 'book', ok: true, code: 0, kind: 'room', id: 1, date: d1, start: '09:00', end: '10:00' }, dir);
    appendLedger({ ts: 'old-check', mode: 'check', ok: true, code: 0, id: 9, date: d1, start: '11:00' }, dir);
    appendLedger({ ts: 'old-dry', mode: 'dry-run', ok: true, code: 0, id: 9, date: d1, start: '11:00' }, dir);
    appendLedger({ ts: 'now', attemptId: 'pend-1', state: 'submitting', mode: 'book', origin: 'auto', kind: 'room', location: 940, id: 2, date: d1, start: '10:00', end: '12:00' }, dir);
    appendLedger({ ts: 'now', attemptId: 'conf-1', state: 'confirmed', ok: true, code: 0, mode: 'series', kind: 'room', location: 1378, id: 2, date: d2, start: '10:00', end: '12:00' }, dir);
    appendLedger({ ts: 'now', attemptId: 'review-1', state: 'needs_review', ok: false, code: 6, mode: 'auto', kind: 'room', location: 940, id: 3, date: d2, start: '13:00', end: '14:00' }, dir);
    appendLedger({ ts: 'now', attemptId: 'failed-1', state: 'failed', ok: false, code: 3, mode: 'book', id: 4, date: d2, start: '15:00', end: '16:00' }, dir);
    let records = readLedger(dir);
    let res = deriveReservations(records);
    assert.equal(res.length, 5);
    assert.deepEqual(quotaSummary(res, d1), { date: d1, count: 2, minutes: 180, pending: 1, review: 0, remainingCount: 0, remainingMinutes: 300 });
    assert.equal(checkQuota(res, d1, '12:00', '13:00').ok, false);
    assert.equal(checkQuota(res, d2, '15:00', '16:00').ok, false, 'confirmed + needs_review already use both daily slots');
    assert.equal(checkQuota(res, d2, '15:00', '16:00').quota.count, 2);
    assert.deepEqual(unresolvedReservations(res).map((r) => r.attemptId).sort(), ['pend-1', 'review-1']);
    assert.equal(hasDuplicate(res, { date: d1, id: 1, kind: 'room', location: 940, start: '09:30', end: '10:30' }), true, 'legacy confirmation still blocks overlap');
    assert.equal(hasDuplicate(res, { date: d1, id: 2, kind: 'room', location: 940, start: '11:30', end: '12:30' }), true, 'pending intent blocks overlap');
    assert.equal(hasDuplicate(res, { date: d2, id: 2, kind: 'room', location: 1382, start: '10:00', end: '12:00' }), false, 'same numeric id in another library is different');
    assert.equal(hasDuplicate(res, { date: d2, id: 2, kind: 'room', location: 1378, start: '12:00', end: '13:00' }), false, 'adjacent booking is allowed');
    appendResolution('pend-1', 'not_booked', dir);
    appendResolution('review-1', 'confirmed', dir);
    res = deriveReservations(readLedger(dir));
    assert.equal(quotaSummary(res, d1).count, 1);
    assert.equal(quotaSummary(res, d2).count, 2);
    assert.equal(quotaSummary(res, d2).review, 0);
    appendLedger({ ts: 'now', attemptId: 'long-1', state: 'confirmed', ok: true, mode: 'book', kind: 'room', id: 7, date: d3, start: '09:00', end: '13:00' }, dir);
    appendLedger({ ts: 'now', attemptId: 'long-2', state: 'confirmed', ok: true, mode: 'book', kind: 'room', id: 8, date: d3, start: '14:00', end: '18:00' }, dir);
    const q3 = quotaSummary(deriveReservations(readLedger(dir)), d3);
    assert.equal(q3.count, 2);
    assert.equal(q3.minutes, 480);
    assert.equal(checkQuota(deriveReservations(readLedger(dir)), d3, '18:00', '18:15').ok, false);
    assert.equal(POLICY.maxBookingsPerDay, 2);
    assert.equal(POLICY.maxMinutesPerDay, 480);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('single-writer lock rejects a live holder, reclaims a dead pid and releases cleanly', async () => {
  const dir = temp();
  try {
    const first = await acquireLock(dir);
    await assert.rejects(() => acquireLock(dir), (err) => err instanceof StoreError && err.code === 'busy');
    first.release();
    const second = await acquireLock(dir);
    second.release();
    writeFileSync(join(dir, 'bookings.lock'), JSON.stringify({ pid: 2147483646, token: 'dead', createdAt: 'old' }));
    const third = await acquireLock(dir);
    assert.equal(existsSync(join(dir, 'bookings.lock')), true);
    third.release();
    assert.equal(existsSync(join(dir, 'bookings.lock')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rule builders validate intervals, expand explicit/offset dates and skip excluded weekdays', () => {
  assert.deepEqual(parseWeekdays('mon-fri'), ['mon', 'tue', 'wed', 'thu', 'fri']);
  assert.deepEqual(parseWeekdays('daily'), ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
  assert.deepEqual(parseDateRange('2026-12-15..2026-12-18'), { from: '2026-12-15', to: '2026-12-18' });
  assert.throws(() => parseDateRange('2026-02-30'), /does not exist/);
  assert.equal(weekdayOf('2026-12-14'), 'mon');
  const base = { start: '10:00', end: '12:00', rooms: [{ location: 940, kind: 'room', id: 10999, name: 'SR331' }], trigger: { kind: 'weekly', days: ['mon'], time: '07:00' } };
  const typed = makeRule({ ...base, start: '10:00', end: '12:00', dates: '2026-12-14..2026-12-20', weekdays: ['mon', 'wed'], time: '07:00', triggerDays: ['mon'] });
  assert.equal(typed.target.kind, 'dates');
  assert.deepEqual(expandTargetDates(typed, '2026-12-14'), ['2026-12-14', '2026-12-16']);
  const rolling = makeRule({ ...base, start: '10:00', end: '12:00', offsets: '0-3', weekdays: ['mon', 'tue', 'wed', 'thu', 'fri'], time: '07:00', triggerDays: ['mon'] });
  assert.deepEqual(expandTargetDates(rolling, '2026-12-14'), ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17']);
  assert.deepEqual(expandTargetDates(rolling, '2026-12-14').filter((d) => weekdayOf(d) !== 'sat'), ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17']);
  assert.throws(() => makeRule({ ...base, start: '10:07', end: '12:00', offsets: '1-2' }), /15-minute/);
  assert.throws(() => makeRule({ ...base, start: '10:00', end: '12:00', offsets: '1-2', dates: '2026-12-14..2026-12-15' }), /either dates or offsets/);
  assert.throws(() => makeRule({ ...base, start: '10:00', end: '12:00', offsets: '14-14', rooms: [] }), /favorite/);
  assert.deepEqual(expandDateRange('2026-12-14', '2026-12-16'), ['2026-12-14', '2026-12-15', '2026-12-16']);
});

test('scheduled task XML is pure, local-time based and includes only one exact internal action', () => {
  const rule = makeRule({ id: 'r-test', start: '10:00', end: '12:00', offsets: '14-14', at: '2026-12-15T07:00',
    rooms: [{ location: 940, kind: 'room', id: 10999, name: 'SR331' }] });
  const once = buildTaskXml(rule, { now: new Date('2026-12-14T09:00:00Z'), nodePath: 'D:\\Node\\node.exe', entryPath: 'D:\\repo\\libcal.mjs', launcherPath: 'D:\\repo\\libcal-silent.vbs', userId: 'HOST\\tubigbe' });
  assert.match(once, /<TimeTrigger><StartBoundary>2026-12-15T07:00:00<\/StartBoundary>/);
  assert.doesNotMatch(once, /<StartBoundary>[^<]*Z</, 'boundaries are London wall-clock local time, not UTC Z');
  assert.match(once, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(once, /<StartWhenAvailable>false<\/StartWhenAvailable>/);
  assert.match(once, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(once, /wscript\.exe<\/Command>/);
  assert.match(once, /auto run &quot;r-test&quot;/);
  assert.ok(!once.includes('schtasks'));
  const weeklyRule = makeRule({ id: 'r-week', start: '10:00', end: '12:00', offsets: '14-14', time: '07:00', triggerDays: ['mon', 'fri'],
    rooms: [{ location: 940, kind: 'room', id: 10999, name: 'SR331' }] });
  const before = buildTaskXml(weeklyRule, { now: new Date('2026-12-14T06:00:00Z'), entryPath: 'C:\\repo\\libcal.mjs', launcherPath: 'C:\\repo\\libcal-silent.vbs', userId: 'HOST\\u' });
  assert.match(before, /<StartBoundary>2026-12-14T07:00:00<\/StartBoundary>/);
  const after = buildTaskXml(weeklyRule, { now: new Date('2026-12-14T08:00:00Z'), entryPath: 'C:\\repo\\libcal.mjs', launcherPath: 'C:\\repo\\libcal-silent.vbs', userId: 'HOST\\u' });
  assert.match(after, /<StartBoundary>2026-12-18T07:00:00<\/StartBoundary>/, 'Monday 07:00 already passed, next is Friday');
  assert.match(after, /<Monday \/><Friday \/>/);
});

test('ranking UI is one flat list with status first, no scores or ids, and hides zero-score rooms', () => {
  const fav = space(1, 'Fav Fit', [[600, 720]]);
  const other = space(2, 'Other Fit', [[600, 720]]);
  const partial = space(3, 'Part', [[600, 660]]);
  const adjacent = space(4, 'Adjacent', [[720, 780]]);
  const none = space(5, 'Nothing All Day', []);
  const far = space(6, 'Too Far Away', [[840, 900]]);
  const rows = rankSpaces({ spaces: [other, none, far, adjacent, partial, fav], favorites: [spaceKey(fav)], request: { start: '10:00', end: '12:00' } });
  assert.equal(rows.length, 6, 'the pure ranker still scores the full inventory internally');
  const req = { date: '2026-12-15', start: 600, end: 720, startText: '10:00', endText: '12:00' };
  const text = renderResults(rows, req);
  const lines = text.split('\n');
  assert.equal(lines[0], 'Philip Robinson Library | 2026-12-15 | 10:00-12:00');
  assert.equal(lines[1], '');
  assert.equal(lines.length, 6, 'header, blank line, four visible rooms');
  assert.match(lines[2], /^  1 \[FULL\]\s+\[FAV\] Philip Robinson Library \| Fav Fit \| free 10:00-12:00$/);
  assert.match(lines[3], /^  2 \[FULL\]\s+Philip Robinson Library \| Other Fit \| free 10:00-12:00$/);
  assert.match(lines[4], /^  3 \[PARTIAL\] .*\| Part \| free 10:00-11:00$/);
  assert.match(lines[5], /^  4 \[PARTIAL\] .*\| Adjacent \| free 12:00-13:00$/);
  assert.ok(!text.includes('Nothing All Day'), 'zero score room without availability is hidden');
  assert.ok(!text.includes('Too Far Away'), 'zero proximity room is hidden');
  assert.ok(!text.includes('FULL MATCHES') && !text.includes('NOT A FULL MATCH'));
  assert.ok(!text.includes('score') && !text.includes('usable') && !text.includes('nearest'));
  assert.doesNotMatch(text, /#\d+/);
  assert.doesNotMatch(text, /\[OUTSIDE\]|\[NONE\]/);
  assert.doesNotMatch(text, /[^\x00-\x7F]/, 'terminal output is plain ASCII English');
  assert.equal(visibleRows(rows).length, 4);
  const pub = publicRows(rows);
  assert.equal(pub.length, 4);
  assert.deepEqual(Object.keys(pub[0]), ['index', 'favorite', 'status', 'location', 'name', 'windows']);
  assert.equal(pub[0].status, 'FULL');
  assert.equal(pub[2].status, 'PARTIAL');
  assert.deepEqual(pub[2].windows, ['10:00-11:00']);
  const strict = rankSpaces({ spaces: [other, none, far, adjacent, partial, fav], favorites: [spaceKey(fav)], request: { start: '10:00', end: '12:00' }, weights: { longest: 1, total: 0, near: 0 } });
  assert.deepEqual(visibleRows(strict).map((x) => x.space.name), ['Fav Fit', 'Other Fit', 'Part'], 'with no P weight, outside-only rooms score 0 and disappear');
  assert.match(renderResults(strict, req), /\[PARTIAL\][^\n]*\| Part \|/);
  assert.ok(!renderResults(strict, req).includes('Adjacent'));
  const noRooms = renderResults(rankSpaces({ spaces: [none, far], request: { start: '10:00', end: '12:00' } }), req);
  assert.match(noRooms, /No rooms to show\./);
  const second = space(7, 'Second Venue', [[600, 720]], { location: 1629, locationName: 'Walton Library' });
  const less = renderResults(rankSpaces({ spaces: [second], request: { start: '10:00', end: '12:00' } }), req, { locationLabel: 'Walton Library' });
  assert.match(less, /^Walton Library \|/);
});

test('English help and home menu expose formula control, and formula display has no room scores', () => {
  const help = renderHelp('');
  for (const phrase of ['quick start', 'First time', 'libcal login', 'f 2', 'formula', 'series', 'auto add']) assert.ok(help.includes(phrase), phrase);
  assert.ok(!help.includes('--explain'));
  assert.match(renderHelp('auto'), /--offsets 14-14/);
  assert.match(renderHelp('formula'), /libcal formula set 0\.7 0\.2 0\.1/);
  assert.match(renderHome(), /Login[\s\S]*Book[\s\S]*Formula[\s\S]*Help/);
  assert.match(renderFavorites([]), /No favorites yet/);
  const weights = renderFormula({ longest: 0.8, total: 0.2, near: 0 });
  assert.match(weights, /longest free block.*0\.8/);
  assert.match(weights, /score > 0/);
  assert.doesNotMatch(weights, /[^\x00-\x7F]/);
  const status = renderStatus({ favorites: [{}], rules: [], reservations: [{ attemptId: 'auto-abc', state: 'needs_review', date: '2026-12-15', start: '10:00', end: '12:00', name: 'SR331' }], runs: [] });
  assert.match(status, /NEEDS ATTENTION/);
  assert.match(status, /libcal resolve auto-abc confirmed\|not_booked/);
  assert.match(renderRules([{ id: 'r-1', enabled: true, trigger: { kind: 'weekly', days: ['mon'], time: '07:00' }, target: { kind: 'offsets', from: 14, to: 14 }, start: '10:00', end: '12:00', rooms: [{ name: 'SR331' }] }]), /r-1 \| enabled/);
});

function cli(args, dir, opts = {}) {
  return spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', input: opts.input ?? '', env: { ...process.env, LIBCAL_STATE_DIR: dir }, timeout: 15000 });
}

test('single CLI entry: help/version/status/setup work offline and use only the selected state directory', () => {
  const dir = temp();
  try {
    let r = cli(['--version'], dir);
    assert.equal(r.status, 0); assert.match(r.stdout, /^libcal 1\.1\.0/);
    r = cli(['help'], dir);
    assert.equal(r.status, 0); assert.match(r.stdout, /LibCal quick start/); assert.match(r.stdout, /libcal login/);
    r = cli([], dir);
    assert.equal(r.status, 0); assert.match(r.stdout, /quick start/, 'piped stdin receives help instead of hanging in a menu');
    r = cli(['status'], dir);
    assert.equal(r.status, 0); assert.match(r.stdout, /LibCal status/);
    r = cli(['setup', '--locations', 'pr,walton', '--kind', 'room', '--capacity', '6'], dir);
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /pr,walton/);
    const prefs = JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8'));
    assert.deepEqual(prefs.defaults, { locations: ['pr', 'walton'], kind: 'room', capacity: '6' });
    assert.deepEqual(prefs.weights, { longest: 0.7, total: 0.2, near: 0.1 });
    assert.equal(prefs.version, 2);
    assert.equal(getStateDir(), process.env.LIBCAL_STATE_DIR || join(process.env.USERPROFILE, '.dsh', 'state', 'libcal-book'));
    r = cli(['does-not-exist'], dir);
    assert.equal(r.status, 1); assert.match(r.stderr, /Unknown command/);
    r = cli(['book'], dir);
    assert.equal(r.status, 1); assert.match(r.stderr, /book needs|interactive/i);
    r = cli(['book', '--date', 'tomorrow', '--from', '9:07', '--to', '12:00'], dir);
    assert.equal(r.status, 1); assert.match(r.stderr, /15-minute/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('formula command shows, saves, validates and resets L/O/P weights in isolated state', () => {
  const dir = temp();
  try {
    let r = cli(['formula'], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /longest free block.*0\.7/);
    assert.match(r.stdout, /score > 0/);
    assert.match(r.stdout, /never printed/);
    r = cli(['formula', 'set', '0.8', '0.2', '0'], dir);
    assert.equal(r.status, 0, r.stderr);
    let prefs = JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8'));
    assert.deepEqual(prefs.weights, { longest: 0.8, total: 0.2, near: 0 });
    assert.deepEqual(prefs.defaults.locations, ['pr']);
    r = cli(['weights', 'show'], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /0\.8/);
    for (const bad of [['set', '-0.1', '0.2', '0.1'], ['set', '0', '0', '0'], ['set', '1', '2'], ['set', 'abc', '1', '1']]) {
      r = cli(['formula', ...bad], dir);
      assert.equal(r.status, 1, bad.join(' '));
      assert.match(r.stderr, /Error:/);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8')).weights, { longest: 0.8, total: 0.2, near: 0 }, 'bad input keeps the old weights');
    }
    r = cli(['formula', 'reset'], dir);
    assert.equal(r.status, 0, r.stderr);
    prefs = JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8'));
    assert.deepEqual(prefs.weights, { longest: 0.7, total: 0.2, near: 0.1 });
    r = cli(['book', '--date', 'tomorrow', '--from', '10:00', '--to', '12:00', '--explain'], dir);
    assert.equal(r.status, 1); assert.match(r.stderr, /Unknown book option "--explain"/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('manual account holds affect local quota and can be released through the single CLI entry', () => {
  const dir = temp();
  try {
    let r = cli(['account', 'hold', '--date', '2030-02-01', '--from', '10:00', '--to', '12:00', '--note', 'desk booking'], dir);
    assert.equal(r.status, 0, r.stderr);
    const match = /MANUAL HOLD (m-[a-z0-9-]+)/.exec(r.stdout);
    assert.ok(match, r.stdout);
    const id = match[1];
    let records = readLedger(dir);
    let derived = deriveReservations(records);
    assert.equal(derived.length, 1);
    assert.equal(derived[0].origin, 'manual');
    assert.equal(derived[0].state, 'confirmed');
    assert.equal(quotaSummary(derived, '2030-02-01').minutes, 120);
    r = cli(['account', 'release', id], dir);
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /RESOLVED/);
    derived = deriveReservations(readLedger(dir));
    assert.equal(derived[0].state, 'not_booked');
    assert.equal(quotaSummary(derived, '2030-02-01').count, 0);
    r = cli(['status'], dir);
    assert.equal(r.status, 0); assert.doesNotMatch(r.stdout, /NEEDS ATTENTION/);
    r = cli(['account', 'hold', '--date', '2030-02-01', '--from', '10:07', '--to', '12:00'], dir);
    assert.equal(r.status, 1); assert.match(r.stderr, /15-minute/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('auto list follows saved rules without touching Task Scheduler; auto add without --yes never registers', () => {
  const dir = temp();
  try {
    writeFileSync(join(dir, 'preferences.json'), JSON.stringify({ version: 1, defaults: { locations: ['pr'], kind: 'room', capacity: 'any' }, favorites: [], rules: [{ id: 'r-demo', enabled: false, trigger: { kind: 'weekly', days: ['mon'], time: '07:00' }, target: { kind: 'offsets', from: 14, to: 14 }, start: '10:00', end: '12:00', rooms: [{ name: 'SR331' }] }] }));
    let r = cli(['auto', 'list'], dir);
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /r-demo \| disabled/);
    r = cli(['auto', 'add', '--from', '10:00', '--to', '12:00', '--offsets', '14-14', '--time', '07:00', '--days', 'daily', '--rooms-favorites'], dir);
    assert.equal(r.status, 1); assert.match(r.stderr, /No room favorites saved/);
    writeFileSync(join(dir, 'preferences.json'), JSON.stringify({ version: 1, defaults: { locations: ['pr'], kind: 'room', capacity: 'any' }, favorites: [{ location: 940, locationName: 'Philip Robinson Library', kind: 'room', id: 10999, name: 'SR331' }, { location: 1378, locationName: 'Marjorie Robinson Library Rooms', kind: 'room', id: 9001, name: 'Marjorie Room' }], rules: [] }));
    r = cli(['auto', 'run', 'missing'], dir);
    assert.equal(r.status, 1); assert.match(r.stderr, /not found/);
    const runs = readFileSync(join(dir, 'runs.jsonl'), 'utf8');
    assert.match(runs, /missing_rule/);
    r = cli(['auto', 'add', '--from', '10:00', '--to', '12:00', '--offsets', '14-14', '--time', '07:00', '--days', 'mon-fri', '--rooms-favorites'], dir);
    assert.equal(r.status, 1); assert.match(r.stdout, /Rule preview/); assert.match(r.stdout, /SR331/); assert.match(r.stderr, /--yes/);
    assert.ok(!r.stdout.includes('Marjorie Room'), 'default auto rules only use PR favorites');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8')).rules, [], 'preview without --yes must not save a rule or register a task');
    r = cli(['auto', 'add', '--location', 'marjorie', '--from', '10:00', '--to', '12:00', '--offsets', '14-14', '--time', '07:00', '--days', 'mon-fri', '--rooms-favorites'], dir);
    assert.equal(r.status, 1); assert.match(r.stdout, /Rule preview/); assert.match(r.stdout, /Marjorie Room/); assert.ok(!r.stdout.includes('SR331'));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8')).rules, [], 'explicit location preview still saves nothing without --yes');
    r = cli(['auto', 'add', '--from', '10:00', '--to', '12:00', '--dates', '2026-12-15..2026-12-16', '--at', '2020-01-01T07:00', '--rooms-favorites'], dir);
    assert.equal(r.status, 1); assert.match(r.stderr, /future/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
