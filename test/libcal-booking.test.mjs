// SCRIPT: REUSABLE | Purpose: offline regression for ranking, UI, state/quota, rules and CLI | Run: node --test test/libcal-booking.test.mjs | Rerun: after changes to these modules
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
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
import {
  SLIDER_STEP, SLIDER_MAX_MINUTES, sliderBlocks, createSliderState, adjustSlider, renderSlider, sliderKeyAction, formatDuration, runTerminalSlider,
} from '../libcal-slider.mjs';
import { VERSION, BOOK_QUIT, runInteractiveBook } from '../libcal.mjs';
import { parseArgs as parseBookArgs, bookingEndStamp } from '../libcal-book.mjs';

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
  for (const phrase of ['quick start', 'First time', 'libcal login', 'f 2', 'formula', 'auto add', 'time slider', 'Esc or b', 'one layer']) assert.ok(help.includes(phrase), phrase);
  assert.ok(!help.includes('--explain'));
  assert.ok(!help.includes('series') && !renderHelp('book').includes('series'), 'hidden series is not advertised');
  assert.match(renderHelp('auto'), /--offsets 14-14/);
  assert.match(renderHelp('formula'), /libcal formula set 0\.7 0\.2 0\.1/);
  const home = renderHome();
  assert.match(home, /Login[\s\S]*Book[\s\S]*Formula[\s\S]*Help/);
  assert.ok(!home.includes('Series'), 'hidden series has no home menu row');
  assert.match(home, /5  Auto[\s\S]*6  Status[\s\S]*7  Help/);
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
    assert.equal(r.status, 0); assert.match(r.stdout, /^libcal 1\.3\.0/);
    assert.equal(VERSION, '1.3.0');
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

// ---------------------------------------------------------------- partial-room time slider

const FIXED_NOW = new Date('2026-12-15T12:00:00Z');

function scriptedAsk(answers) {
  const calls = [];
  const fn = async (question, fallback = '') => {
    calls.push({ question, fallback });
    if (!answers.length) throw new Error('Unexpected prompt: ' + question);
    const next = answers.shift();
    const raw = typeof next === 'function' ? next(question, fallback) : next;
    const text = String(raw ?? '').trim();
    return text === '' ? fallback : text;
  };
  fn.calls = calls;
  fn.left = () => answers.length;
  return fn;
}

function scriptedPrint() {
  const chunks = [];
  const fn = (text = '') => { chunks.push(String(text)); };
  fn.text = () => chunks.join('\n');
  return fn;
}

function flowResult(time, spacesSpec) {
  const start = parseClock(time.from), end = parseClock(time.to);
  const rows = rankSpaces({ spaces: spacesSpec, request: { start, end } });
  return {
    rows, stale: [],
    req: { date: time.date, start, end, duration: end - start, startText: time.from, endText: time.to, locationLabel: 'Philip Robinson Library' },
  };
}

function partialInventory() {
  return [
    space(101, 'Part A', [[540, 690]]),
    space(102, 'Split B', [[600, 630], [660, 690]]),
    space(103, 'Late C', [[720, 780]]),
    space(104, 'Nothing D', []),
  ];
}

test('slider blocks follow real day availability, drop the past, merge touching gaps and ignore short fragments', () => {
  assert.equal(SLIDER_STEP, 15);
  assert.equal(SLIDER_MAX_MINUTES, 240);
  assert.deepEqual(sliderBlocks([[600, 630], [690, 720], [540, 570]], {}), [
    { start: 540, end: 570 }, { start: 600, end: 630 }, { start: 690, end: 720 },
  ]);
  assert.deepEqual(sliderBlocks([[540, 600], [600, 660], [660, 690]], {}), [{ start: 540, end: 690 }], 'touching windows are one continuous block');
  assert.deepEqual(sliderBlocks([[540, 690]], { nowMinutes: 627 }), [{ start: 630, end: 690 }], 'today is clipped to the next usable 15-minute slot');
  assert.deepEqual(sliderBlocks([[540, 555], [600, 609]], { nowMinutes: 700 }), [], 'past time and fragments under 15 minutes vanish');
  assert.deepEqual(sliderBlocks([], {}), []);
});

test('slider starts from the most relevant overlap in that room and caps the initial range at 4 hours', () => {
  const request = { start: 1200, end: 1320 }; // 20:00-22:00
  const fav = createSliderState([[540, 660], [720, 840], [1200, 1380]], request);
  assert.deepEqual(fav.blocks.map((b) => [b.start, b.end]), [[540, 660], [720, 840], [1200, 1380]]);
  assert.equal(fav.blockIndex, 2);
  assert.equal(fav.start, 1200);
  assert.equal(fav.end, 1320);
  assert.equal(fav.active, 'start');
  assert.equal(fav.maxMinutes, 240);
  const twoOverlaps = createSliderState([[540, 630], [660, 780]], request);
  assert.equal(twoOverlaps.blockIndex, 1, 'longer overlap wins even if another block starts earlier');
  const outsideNear = createSliderState([[1080, 1200]], request);
  assert.deepEqual({ start: outsideNear.start, end: outsideNear.end }, { start: 1080, end: 1200 }, 'no overlap: show nearest block, here the side before the request');
  const longOutside = createSliderState([[480, 1140]], request);
  assert.deepEqual({ start: longOutside.start, end: longOutside.end }, { start: 900, end: 1140 }, 'nearest 4 hours of a long block before the request');
  const after = createSliderState([[600, 900]], { start: 480, end: 540 });
  assert.deepEqual({ start: after.start, end: after.end }, { start: 600, end: 840 }, 'a long block after the request starts from its nearest 4 hours');
  assert.deepEqual(sliderBlocks([[0, 1440]], { nowMinutes: 1440 }), []);
  assert.equal(createSliderState([], request), null);
});

test('slider handles move in 15-minute steps and enforce both the 4-hour ceiling and a 15-minute minimum', () => {
  const request = { start: 780, end: 840 }; // 13:00-14:00 inside 08:00-14:00
  const block = [[480, 840]];
  let s = createSliderState(block, request);
  assert.deepEqual({ start: s.start, end: s.end, active: s.active }, { start: 780, end: 840, active: 'start' });
  for (let i = 0; i < 20; i += 1) s = adjustSlider(s, 'left');
  assert.deepEqual({ start: s.start, end: s.end }, { start: 600, end: 840 }, 'start stops when the range reaches 240 minutes');
  assert.equal(s.end - s.start, 240);
  assert.equal(adjustSlider(s, 'left'), s, 'further left is a no-op at the 4-hour ceiling');
  for (let i = 0; i < 20; i += 1) s = adjustSlider(s, 'right');
  assert.deepEqual({ start: s.start, end: s.end }, { start: 825, end: 840 }, 'start can approach end but keeps at least 15 minutes');
  assert.equal(adjustSlider(s, 'right'), s);
  s = adjustSlider(s, 'tab');
  assert.equal(s.active, 'end');
  for (let i = 0; i < 20; i += 1) s = adjustSlider(s, 'left');
  assert.deepEqual({ start: s.start, end: s.end }, { start: 825, end: 840 });
  s = createSliderState(block, { start: 480, end: 540 });
  s = adjustSlider(s, 'tab');
  for (let i = 0; i < 30; i += 1) s = adjustSlider(s, 'right');
  assert.deepEqual({ start: s.start, end: s.end }, { start: 480, end: 720 }, 'end stops at start + 240 minutes');
  for (let i = 0; i < 30; i += 1) s = adjustSlider(s, 'left');
  assert.deepEqual({ start: s.start, end: s.end }, { start: 480, end: 495 }, 'end cannot meet or pass start');
  assert.equal(formatDuration(15), '15m');
  assert.equal(formatDuration(90), '1h 30m');
  assert.equal(formatDuration(240), '4h 00m');
});

test('slider range never crosses a gap, switching blocks selects only one side, and all reachable ranges stay valid', () => {
  const request = { start: 540, end: 600 }; // 09:00-10:00
  const windows = [[480, 660], [780, 840]];
  let s = createSliderState(windows, request);
  assert.equal(s.blockIndex, 0);
  assert.deepEqual({ start: s.start, end: s.end }, { start: 540, end: 600 });
  const seen = [];
  const actions = ['right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'left', 'tab', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'left', 'left', 'left', 'left', 'left', 'left', 'left', 'left', 'left'];
  for (const action of actions) {
    s = adjustSlider(s, action);
    const block = s.blocks[s.blockIndex];
    assert.ok(s.start >= block.start && s.end <= block.end, 'stays inside the chosen free block');
    assert.ok(s.start % 15 === 0 && s.end % 15 === 0, 'stays on 15-minute boundaries');
    assert.ok(s.end - s.start >= 15 && s.end - s.start <= 240, 'duration stays 15..240 minutes');
    seen.push([s.start, s.end]);
  }
  assert.ok(seen.every(([a, b]) => b <= 660), 'never steps into the gap or the other block');
  const beforeSwitch = s;
  const switched = adjustSlider(s, 'next-block');
  assert.equal(switched.blockIndex, 1);
  assert.ok(switched.start >= 780 && switched.end <= 840);
  assert.equal(adjustSlider(switched, 'next-block'), switched, 'last block has no next block');
  assert.deepEqual({ start: switched.start, end: switched.end }, { start: 780, end: 840 });
  const onlyOneSide = [beforeSwitch, switched];
  for (const cur of onlyOneSide) {
    const b = cur.blocks[cur.blockIndex];
    assert.ok(!(cur.start < 660 && cur.end > 780), 'a confirmed range can never include both disconnected sides');
    assert.ok(cur.start >= b.start && cur.end <= b.end);
  }
  const back = adjustSlider(switched, 'prev-block');
  assert.equal(back.blockIndex, 0);
  assert.equal(adjustSlider(createSliderState(windows, request), 'prev-block').blockIndex, 0);
  assert.equal(adjustSlider(null, 'right'), null);
});

test('slider screen is plain ASCII English with both handles, active side, free blocks and controls', () => {
  const room = space(301, 'Level 4 SR425', [[540, 750], [780, 900]], { locationName: 'Philip Robinson Library' });
  let s = createSliderState(room.windows, { start: 600, end: 720 });
  let text = renderSlider(s, { space: room, date: '2026-12-15' });
  assert.match(text, /^Adjust your booking time/);
  assert.match(text, /Philip Robinson Library \| Level 4 SR425 \| 2026-12-15/);
  assert.match(text, /Your original request: 10:00-12:00/);
  assert.match(text, /Free blocks that day \(choose one; one booking cannot cross a gap\):/);
  assert.match(text, /^  > 1  09:00-12:30   current block$/m);
  assert.match(text, /^    2  13:00-15:00$/m);
  assert.match(text, /start: 10:00 \[active\]\s+end: 12:00\s+length: 2h 00m \(max 4h\)/);
  assert.ok(text.includes('[') && text.includes(']') && text.includes('='), 'draws both handles and the selected span');
  assert.match(text, /Left\/Right: move the active handle by 15 min/);
  assert.match(text, /Up\/Down: choose another free block/);
  assert.match(text, /Enter: book this time/);
  assert.match(text, /Esc or b: back to the room list \(nothing booked\)/);
  assert.doesNotMatch(text, /[^\x00-\x7F]/);
  s = adjustSlider(s, 'right');
  s = adjustSlider(s, 'tab');
  s = adjustSlider(s, 'right');
  text = renderSlider(s, { space: room, date: '2026-12-15' });
  assert.match(text, /start: 10:15\s+end: 12:15 \[active\]\s+length: 2h 00m/);
  s = adjustSlider(s, 'next-block');
  text = renderSlider(s, { space: room, date: '2026-12-15' });
  assert.match(text, /^    1  09:00-12:30$/m);
  assert.match(text, /^  > 2  13:00-15:00   current block$/m);
  assert.match(text, /start: 13:00 \[active\]/);
  assert.equal(sliderKeyAction('', { name: 'left' }), 'left');
  assert.equal(sliderKeyAction('', { name: 'right' }), 'right');
  assert.equal(sliderKeyAction('\t', { name: 'tab' }), 'tab');
  assert.equal(sliderKeyAction('', { name: 'up' }), 'prev-block');
  assert.equal(sliderKeyAction('', { name: 'down' }), 'next-block');
  assert.equal(sliderKeyAction('\r', { name: 'return' }), 'confirm');
  assert.equal(sliderKeyAction('', { name: 'escape' }), 'back');
  assert.equal(sliderKeyAction('b', { name: 'b' }), 'back');
  assert.equal(sliderKeyAction('\u0003', { name: 'c', ctrl: true }), 'exit');
  assert.equal(sliderKeyAction('x', { name: 'x' }), null);
});

test('only-partial results: picking a row opens the slider, nothing books before confirmation, and the adjusted time is booked', async () => {
  const queryCalls = [];
  const sliderCalls = [];
  const booked = [];
  const print = scriptedPrint();
  const ask = scriptedAsk(['1']);
  const runSlider = async (ctx) => {
    sliderCalls.push(ctx);
    assert.equal(booked.length, 0, 'selecting a PARTIAL row is not a booking');
    assert.equal(ctx.space.name, 'Part A');
    assert.equal(ctx.date, '2026-12-16');
    assert.deepEqual(ctx.request, { start: 600, end: 720 });
    assert.equal(ctx.nowMinutes, null);
    assert.equal(ctx.locationName, 'Philip Robinson Library');
    let s = createSliderState(ctx.space.windows, ctx.request, { nowMinutes: ctx.nowMinutes });
    assert.deepEqual({ start: s.start, end: s.end }, { start: 600, end: 690 }, 'initial slider preview uses real free overlap');
    s = adjustSlider(s, 'left');
    return { action: 'confirm', start: s.start, end: s.end };
  };
  const rc = await runInteractiveBook(
    { date: '2026-12-16', from: '10:00', to: '12:00' },
    { favorites: [] },
    {
      ask, print, now: () => FIXED_NOW,
      query: async (time) => { queryCalls.push(time); return flowResult(time, partialInventory()); },
      runSlider, book: async (choice) => { booked.push(choice); },
    },
  );
  assert.equal(rc, 0);
  assert.equal(ask.left(), 0);
  assert.equal(queryCalls.length, 1);
  assert.deepEqual(queryCalls[0], { date: '2026-12-16', from: '10:00', to: '12:00', floor: null });
  assert.equal(sliderCalls.length, 1);
  assert.equal(booked.length, 1);
  assert.equal(booked[0].space.name, 'Part A');
  assert.equal(booked[0].date, '2026-12-16');
  assert.deepEqual({ start: booked[0].start, end: booked[0].end }, { start: '09:45', end: '11:30' }, 'books the user-adjusted real range, not the original request');
  assert.match(print.text(), /\[PARTIAL\][^\n]*Part A/);
  assert.ok(!print.text().includes('BOOKING CONFIRMED'), 'flow only hands confirmed range to the booking function');
});

test('one back pops one layer: slider -> same room list -> prefilled time -> new query; bad input re-prompts in place', async () => {
  const queryCalls = [];
  const sliderCalls = [];
  const booked = [];
  const print = scriptedPrint();
  const ask = scriptedAsk([
    '2026-12-16', '10:00', '10:10', '12:00',
    '1', 'b',
    '', '11:00', '12:30',
    '1',
  ]);
  const runSlider = async (ctx) => {
    sliderCalls.push(ctx);
    assert.equal(booked.length, 0, 'back from the slider must not book');
    if (sliderCalls.length === 1) return { action: 'back' };
    const s = createSliderState(ctx.space.windows, ctx.request, { nowMinutes: ctx.nowMinutes });
    return { action: 'confirm', start: s.start, end: s.end };
  };
  const rc = await runInteractiveBook({}, { favorites: [] }, {
    ask, print, now: () => FIXED_NOW,
    query: async (time) => { queryCalls.push(time); return flowResult(time, partialInventory()); },
    runSlider, book: async (choice) => { booked.push(choice); },
  });
  assert.equal(rc, 0);
  assert.equal(ask.left(), 0);
  assert.equal(sliderCalls.length, 2, 'first partial selection opened slider, back returned to the same list, second selection opened it again');
  assert.deepEqual(sliderCalls[0].request, { start: 600, end: 720 });
  assert.deepEqual(sliderCalls[1].request, { start: 660, end: 750 });
  assert.equal(queryCalls.length, 2);
  assert.deepEqual(queryCalls[0], { date: '2026-12-16', from: '10:00', to: '12:00', floor: null });
  assert.deepEqual(queryCalls[1], { date: '2026-12-16', from: '11:00', to: '12:30', floor: null });
  assert.equal(ask.calls[0].fallback, 'today');
  assert.deepEqual([ask.calls[3].fallback, ask.calls[6].fallback, ask.calls[7].fallback, ask.calls[8].fallback], ['', '2026-12-16', '10:00', '12:00'], 'after back, the old date and times are prefilled; invalid end is re-asked');
  assert.equal(booked.length, 1, 'only the final slider confirmation books');
  assert.equal(booked[0].space.name, 'Part A');
  assert.deepEqual({ start: booked[0].start, end: booked[0].end }, { start: '11:00', end: '11:30' }, 'second query uses the re-entered time and its actual slider range');
  assert.match(print.text(), /Error: Start and end must be on a 15-minute boundary\./);
  assert.match(print.text(), /Back to the room list\. Nothing booked\./);
});

test('empty results stay interactive: user can retry or exit, and back returns only to prefilled time input', async () => {
  const queryCalls = [];
  const booked = [];
  const print = scriptedPrint();
  const ask = scriptedAsk(['', 'maybe', 'b', '', '', '', 'q']);
  const rc = await runInteractiveBook(
    { date: '2026-12-16', from: '10:00', to: '11:00' },
    { favorites: [] },
    {
      ask, print, now: () => FIXED_NOW,
      query: async (time) => { queryCalls.push(time); return flowResult(time, []); },
      runSlider: async () => { throw new Error('empty results must not open the slider'); },
      book: async (choice) => { booked.push(choice); },
    },
  );
  assert.equal(rc, BOOK_QUIT, 'explicit q asks the menu to exit too; it is not treated as a back or an error');
  assert.equal(ask.left(), 0);
  assert.equal(queryCalls.length, 2, 'blank/invalid choices keep the empty page open; b re-enters time and queries again');
  assert.deepEqual(queryCalls[0], { date: '2026-12-16', from: '10:00', to: '11:00', floor: null });
  assert.deepEqual(queryCalls[1], queryCalls[0]);
  assert.deepEqual([ask.calls[3].fallback, ask.calls[4].fallback, ask.calls[5].fallback], ['2026-12-16', '10:00', '11:00']);
  assert.equal(booked.length, 0);
  assert.match(print.text(), /No rooms to show\./);
  assert.equal((print.text().match(/Type b to change time or q to exit\./g) || []).length, 2);
  assert.equal(ask.calls[6].question.includes('q = exit'), true);
});

test('back from the first time layer returns without querying; FULL stays direct and mixed-list PARTIAL opens the slider', async () => {
  let queryCalls = 0;
  const print = scriptedPrint();
  const ask = scriptedAsk(['b']);
  const rc = await runInteractiveBook({}, { favorites: [] }, {
    ask, print, now: () => FIXED_NOW,
    query: async () => { queryCalls += 1; throw new Error('must not query after backing out of time input'); },
    runSlider: async () => { throw new Error('must not open slider'); },
    book: async () => { throw new Error('must not book'); },
  });
  assert.equal(rc, 0);
  assert.equal(queryCalls, 0);
  assert.equal(ask.calls.length, 1);
  assert.equal(ask.left(), 0);

  const mixed = [space(201, 'Full F', [[540, 780]]), space(202, 'Part P', [[600, 660]]), space(203, 'Near N', [[720, 780]])];

  // Mixed list: row 2 is PARTIAL. It opens the slider (not a booking), and Back returns to the same list.
  const sliderCalls = [];
  const booked = [];
  const print2 = scriptedPrint();
  const ask2 = scriptedAsk(['2', '1']);
  const rc2 = await runInteractiveBook({ date: '2026-12-16', from: '10:00', to: '12:00' }, { favorites: [] }, {
    ask: ask2, print: print2, now: () => FIXED_NOW,
    query: async (time) => flowResult(time, mixed),
    runSlider: async (ctx) => { sliderCalls.push(ctx); return { action: 'back' }; },
    book: async (choice) => { booked.push(choice); },
  });
  assert.equal(rc2, 0);
  assert.equal(sliderCalls.length, 1, 'a mixed list also lets a PARTIAL row open the slider');
  assert.equal(sliderCalls[0].space.name, 'Part P');
  assert.deepEqual(sliderCalls[0].request, { start: 600, end: 720 });
  assert.equal(booked.length, 1, 'Back from that slider must not book');
  assert.equal(booked[0].space.name, 'Full F', 'choosing the FULL row still books directly');
  assert.deepEqual({ start: booked[0].start, end: booked[0].end }, { start: '10:00', end: '12:00' });
  assert.match(print2.text(), /Back to the room list\. Nothing booked\./);
  assert.ok(!print2.text().includes('That room is [PARTIAL]'));

  // Mixed list: confirming the slider for PARTIAL books only the adjusted range; FULL rows are not auto-booked.
  const bookedPartial = [];
  const print3 = scriptedPrint();
  const ask3 = scriptedAsk(['2']);
  const rc3 = await runInteractiveBook({ date: '2026-12-16', from: '10:00', to: '12:00' }, { favorites: [] }, {
    ask: ask3, print: print3, now: () => FIXED_NOW,
    query: async (time) => flowResult(time, mixed),
    runSlider: async (ctx) => {
      let s = createSliderState(ctx.space.windows, ctx.request, { nowMinutes: ctx.nowMinutes });
      s = adjustSlider(s, 'right');
      return { action: 'confirm', start: s.start, end: s.end };
    },
    book: async (choice) => { bookedPartial.push(choice); },
  });
  assert.equal(rc3, 0);
  assert.equal(bookedPartial.length, 1);
  assert.equal(bookedPartial[0].space.name, 'Part P');
  assert.deepEqual({ start: bookedPartial[0].start, end: bookedPartial[0].end }, { start: '10:15', end: '11:00' });
});

class FakeTty extends PassThrough {
  constructor() { super(); this.isTTY = true; this.isRaw = false; }
  setRawMode(value) { this.isRaw = value; return this; }
}

test('terminal slider driver redraws on raw keys, restores the terminal, and returns confirm/back without writing anything', async () => {
  const room = space(401, 'Driver Room', [[540, 750], [780, 900]]);
  const input = new FakeTty();
  let out = '';
  const output = { write(chunk) { out += String(chunk); return true; } };
  const pending = runTerminalSlider({ space: room, date: '2026-12-15', request: { start: 600, end: 720 }, nowMinutes: null, input, output });
  assert.equal(input.isRaw, true, 'raw mode is on while the slider is open');
  assert.ok(out.includes('\x1b[?25l') && out.includes('Adjust your booking time'));
  input.emit('keypress', '', { name: 'right' });
  input.emit('keypress', '\t', { name: 'tab' });
  input.emit('keypress', '', { name: 'right' });
  input.emit('keypress', '\r', { name: 'return' });
  const confirmed = await pending;
  assert.deepEqual(confirmed, { action: 'confirm', start: 615, end: 735 });
  assert.equal(input.isRaw, false, 'raw mode is restored after confirmation');
  assert.equal(input.isPaused(), true, 'stdin is paused so a finished session can exit; the next prompt must resume it');
  assert.ok(out.includes('\x1b[?25h'), 'cursor is shown again');
  assert.match(out, /start: 10:15\s+end: 12:15/);
  input.destroy();

  const input2 = new FakeTty();
  let out2 = '';
  const output2 = { write(chunk) { out2 += String(chunk); return true; } };
  const pending2 = runTerminalSlider({ space: room, date: '2026-12-15', request: { start: 600, end: 720 }, nowMinutes: null, input: input2, output: output2 });
  input2.emit('keypress', 'b', { name: 'b' });
  assert.deepEqual(await pending2, { action: 'back' });
  assert.equal(input2.isRaw, false);
  assert.equal(input2.isPaused(), true, 'after returning to the list, the next ask() layer must resume the paused input');
  assert.ok(out2.includes('\x1b[?25h'));
  input2.destroy();

  const none = await runTerminalSlider({ space: space(402, 'Past only', [[540, 600]]), request: { start: 600, end: 720 }, nowMinutes: 700, input: new FakeTty(), output: { write() { return true; } } });
  assert.deepEqual(none, { action: 'no-free' });
});

test('booking engine accepts a 24:00 end and maps it to next-day midnight for the LibCal dropdown', () => {
  const o = parseBookArgs(['--id', '10999', '--date', '2026-12-15', '--start', '23:00', '--end', '24:00']);
  assert.equal(o.start, '23:00');
  assert.equal(o.end, '24:00');
  assert.equal(bookingEndStamp('2026-12-15', '24:00'), '2026-12-16 00:00:00');
  assert.equal(bookingEndStamp('2026-12-15', '23:45'), '2026-12-15 23:45:00');
  assert.throws(() => parseBookArgs(['--id', '1', '--start', '24:00', '--end', '24:00']), /out of range/);
  assert.throws(() => parseBookArgs(['--id', '1', '--start', '23:00', '--end', '24:15']), /out of range/);
});
test('a slider state that reaches midnight formats end as 24:00', () => {
  const room = space(410, 'Midnight Room', [[1320, 1440]]);
  let s = createSliderState(room.windows, { start: 1320, end: 1380 });
  assert.deepEqual({ start: s.start, end: s.end }, { start: 1320, end: 1380 });
  s = adjustSlider(s, 'tab');
  for (let i = 0; i < 10; i += 1) s = adjustSlider(s, 'right');
  assert.deepEqual({ start: s.start, end: s.end }, { start: 1320, end: 1440 });
  assert.equal(formatClock(s.end), '24:00');
  const text = renderSlider(s, { space: room, date: '2026-12-15' });
  assert.ok(text.includes('end: 24:00 [active]'));
});

test('series is hidden from the CLI and menu while its implementation remains in source; help advertises the new flow', () => {
  const dir = temp();
  try {
    let r = cli(['series'], dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Unknown command "series"/);
    r = cli(['series', '--help'], dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Unknown command "series"/);
    r = cli(['help', 'book'], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /any \[PARTIAL\] row opens the time slider instead of booking, whether or not \[FULL\] rows are listed/);
    assert.match(r.stdout, /cannot be longer than 4 hours/);
    assert.match(r.stdout, /b also goes back one layer/);
    assert.ok(!r.stdout.includes('series'));
    const source = readFileSync(entry, 'utf8');
    assert.match(source, /async function cmdSeries\(argv\)/);
    assert.match(source, /async function executePlan\(/);
    const menu = readFileSync(entry, 'utf8');
    assert.ok(!/choice === 'series'/.test(menu), 'home router no longer reaches series');
    assert.ok(!/case 'series':/.test(menu), 'CLI router no longer reaches series');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
