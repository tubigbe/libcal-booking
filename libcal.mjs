// SCRIPT: REUSABLE | Purpose: single entry for Newcastle LibCal booking, favorites, formula and scheduled rules | Run: libcal.cmd or node libcal.mjs help | Rerun: each booking/setup; safe for daily use
import { createInterface } from 'node:readline/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stdin as input, stdout as output } from 'node:process';
import {
  fetchResourceHtml, fetchGrid, parseResources, collectAvailability, resolveLocation, resolveDate,
  londonDate, addDays, windowEndsOn, ceilToSlot, LibCalError,
} from './libcal-space.mjs';
import { parseClock, formatClock, validateRequest, rankSpaces, spaceKey, DEFAULT_WEIGHTS, normalizeWeights } from './libcal-rank.mjs';
import {
  POLICY, StoreError, getStateDir, newId, loadPrefs, savePrefs, addFavorite, removeFavorite, moveFavorite,
  readLedger, readRuns, appendLedger, appendRun, deriveReservations, reservationState, quotaSummary,
  unresolvedReservations, checkQuota, appendResolution, acquireLock,
} from './libcal-store.mjs';
import { renderHome, renderHelp, renderResults, visibleRows, publicRows, renderFormula, renderFavorites, renderStatus, renderRules } from './libcal-ui.mjs';
import { parseArgs as parseBookArgs, withBrowser, runWithPort, BookError, login, bootstrap } from './libcal-book.mjs';
import { runTerminalSlider } from './libcal-slider.mjs';
import {
  parseWeekdays, parseDateRange, expandDateRange, weekdayOf, londonNowParts, expandTargetDates, makeRule,
  registerRuleTask, changeRuleTask,
} from './libcal-auto.mjs';

export const VERSION = '1.2.1';
export const BOOK_QUIT = Symbol('book-quit');
const CAPACITY_VALUES = { any: 0, '3': 1, '4': 2, '6': 3, '8': 4 };
const WEEKDAY_LABEL = { sun: 'Sun', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat' };

class CliError extends Error {
  constructor(code, message) { super(message); this.name = 'CliError'; this.code = code; }
}
const usage = (message) => { throw new CliError('usage', message); };
const print = (text = '') => { process.stdout.write(String(text) + '\n'); };
const printErr = (text) => { process.stderr.write(String(text) + '\n'); };

let activeRl = null;
let inputClosed = false;
function getRL() {
  if (activeRl?.closed) activeRl = null;
  if (!activeRl) {
    activeRl = createInterface({ input, output });
    // The raw time slider pauses stdin on exit; the next prompt layer must explicitly resume it.
    if (typeof input.resume === 'function') input.resume();
  }
  return activeRl;
}
function closeRL() { if (activeRl) { activeRl.close(); activeRl = null; } }
async function ask(question, fallback = '') {
  if (inputClosed || input.readableEnded || input.destroyed) { inputClosed = true; return fallback; }
  const rl = getRL();
  let answer;
  try {
    answer = await new Promise((resolve) => {
      let done = false;
      const finish = (value) => { if (done) return; done = true; rl.removeListener('close', onClose); resolve(value); };
      const onClose = () => { inputClosed = true; finish(fallback); };
      rl.once('close', onClose);
      rl.question(question).then(
        (value) => { if (!done) { done = true; rl.removeListener('close', onClose); resolve(value); } },
        () => { inputClosed = true; finish(fallback); },
      );
    });
  } catch { inputClosed = true; return fallback; }
  answer = String(answer ?? '').trim();
  return answer === '' ? fallback : answer;
}
const isInteractive = () => !!process.stdin.isTTY;

function londonNowMinutes(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (t) => Number(parts.find((x) => x.type === t)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}
function londonNowString(now = new Date()) {
  const p = londonNowParts(now);
  return londonDate(now) + 'T' + String(p.hour).padStart(2, '0') + ':' + String(p.minute).padStart(2, '0');
}
function ensureDate(value, now = new Date()) {
  const date = resolveDate(value ?? 'today', now);
  try { parseDateRange(date); } catch (err) { usage(err.message); }
  const today = londonDate(now), last = windowEndsOn(now);
  if (date < today) throw new LibCalError('window', 'Date is in the past: ' + date);
  if (date > last) throw new LibCalError('window', 'Date is outside the 14-day booking window (bookable up to ' + last + ').');
  return date;
}

// ---------------------------------------------------------------- read-only ranking

function makeScope(opts, prefs) {
  const kind = opts.kind ?? prefs.defaults.kind ?? 'room';
  if (!['room', 'seat'].includes(kind)) usage('--kind accepts room or seat.');
  const capacity = kind === 'seat' ? 'any' : (opts.capacity ?? prefs.defaults.capacity ?? 'any');
  if (!(capacity in CAPACITY_VALUES)) usage('--capacity accepts any / 3 / 4 / 6 / 8.');
  let raw = opts.location ?? opts.locations ?? prefs.defaults.locations ?? ['pr'];
  if (!Array.isArray(raw)) raw = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  if (raw.length === 1 && ['all', 'everywhere'].includes(String(raw[0]).toLowerCase())) raw = ['pr', 'marjorie', 'walton'];
  const locations = [], seen = new Set();
  for (const token of raw) {
    let loc;
    try { loc = resolveLocation(String(token)); } catch (err) { usage(err.message); }
    if (!seen.has(loc.lid)) { seen.add(loc.lid); locations.push(loc); }
  }
  if (!locations.length) usage('Choose at least one library with --location.');
  return { kind, capacity, locations };
}

async function loadDay({ date, scope }) {
  const capValue = scope.kind === 'seat' ? -1 : CAPACITY_VALUES[scope.capacity];
  const groups = await Promise.all(scope.locations.map(async (loc) => {
    const [html, grid] = await Promise.all([
      fetchResourceHtml(loc, date, capValue),
      fetchGrid(loc, date, { seat: scope.kind === 'seat', capacityValue: capValue }),
    ]);
    const resources = parseResources(html);
    const availability = collectAvailability(grid.slots, date);
    const spaces = [];
    if (resources.size > 0) {
      for (const [rawId, meta] of resources) {
        const id = Number(rawId);
        spaces.push({
          key: spaceKey({ location: loc.lid, kind: scope.kind, id }), location: loc.lid,
          locationName: loc.short || loc.name, kind: scope.kind, id, name: meta.name || ('#' + id),
          group: meta.group ?? null, capacity: meta.capacity ?? null, windows: availability.get(id) ?? [],
        });
      }
    } else {
      // Defensive fallback if the resources block is unavailable: still show observed free spaces.
      for (const [id, windows] of availability) spaces.push({
        key: spaceKey({ location: loc.lid, kind: scope.kind, id: Number(id) }), location: loc.lid,
        locationName: loc.short || loc.name, kind: scope.kind, id: Number(id), name: '#' + id,
        group: null, capacity: null, windows,
      });
    }
    return spaces;
  }));
  return groups.flat();
}

async function rankFor({ date, start, end, scope, prefs, now = new Date() }) {
  const today = londonDate(now), last = windowEndsOn(now);
  if (date < today) throw new LibCalError('window', 'Date is in the past: ' + date);
  if (date > last) throw new LibCalError('window', 'Date is outside the 14-day booking window (bookable up to ' + last + ').');
  let startMin, endMin, validated;
  try {
    startMin = parseClock(start);
    endMin = parseClock(end, { allow24: true });
    const floor = date === today ? ceilToSlot(londonNowMinutes(now)) : null;
    validated = validateRequest({ start: startMin, end: endMin }, { nowMinutes: floor });
  } catch (err) { usage(err.message); }
  const floor = date === today ? ceilToSlot(londonNowMinutes(now)) : null;
  const spaces = await loadDay({ date, scope });
  const favorites = prefs.favorites.map((f) => spaceKey(f));
  const rows = rankSpaces({ spaces, favorites, request: { start: startMin, end: endMin }, nowMinutes: floor, weights: prefs.weights });
  const known = new Set(spaces.map((s) => s.key));
  const lids = new Set(scope.locations.map((l) => l.lid));
  const stale = prefs.favorites.filter((f) => f.kind === scope.kind && lids.has(Number(f.location)) && !known.has(spaceKey(f)));
  const locationLabel = scope.locations.length === 1 ? (scope.locations[0].short || scope.locations[0].name) : scope.locations.map((l) => l.short || l.name).join(', ');
  const req = { date, start: startMin, end: endMin, duration: endMin - startMin, startText: formatClock(startMin), endText: formatClock(endMin), locationLabel };
  return { date, req, rows, spaces, scope, stale };
}

// ---------------------------------------------------------------- booking helpers

function baseBrowserOptions(headed = false) {
  return { profile: join(getStateDir(), 'profile'), port: 0, keepAlive: false, userProfile: false, headed };
}

async function bookChosen(space, date, startText, endText, { dryRun = false, source = 'interactive', waitMs = 60000 } = {}) {
  const args = ['--id', String(space.id), '--date', date, '--start', startText, '--end', endText,
    '--kind', space.kind, '--location', String(space.location)];
  if (dryRun) args.push('--dry-run');
  const o = parseBookArgs(args);
  o.source = source;
  let lock;
  try {
    lock = await acquireLock(getStateDir(), { waitMs });
    return await withBrowser(o, async ({ port }) => runWithPort(o, { port }));
  } catch (err) {
    if (err?.name === 'StoreError') throw new CliError('browser', err.message);
    throw err;
  } finally { if (lock) lock.release(); }
}

function renderBookingResult(result, dryRun = false) {
  if (dryRun || result.dryRun) {
    return ['DRY RUN OK', '  ' + result.name, '  ' + result.date + ' ' + result.start + '-' + result.end,
      '  (hold created and removed; nothing booked)'].join('\n');
  }
  if (result.checkedOnly) return 'CHECK OK\n  ' + result.name + '\n  ' + result.date + ' ' + result.start + ' is bookable';
  const c = result.confirmation ?? {};
  return ['BOOKING CONFIRMED',
    '  Location : ' + (c.location ?? '-'),
    '  Floor    : ' + (c.floor ?? '-'),
    '  Space    : ' + (c.space ?? result.name ?? '-'),
    '  Date     : ' + (c.date ?? result.date),
    '  Time     : ' + (c.time ?? (result.start + '-' + result.end)),
    '  Reference: ' + result.attemptId,
    '',
    'Scan the QR code on arrival; cancel from the link in the confirmation email.'].join('\n');
}
function exitForBookError(err) {
  const map = { usage: 1, auth: 2, slot: 3, dup: 3, browser: 4, server: 5, timeout: 6, review: 6 };
  return map[err.code] ?? 1;
}

// ---------------------------------------------------------------- book

function parseBookCli(argv) {
  const o = { date: null, from: null, to: null, kind: null, capacity: null, location: null, json: false, select: null, dryRun: false };
  const rest = [...argv];
  const need = (f) => { if (!rest.length) usage(f + ' needs a value.'); return rest.shift(); };
  while (rest.length) {
    const f = rest.shift();
    switch (f) {
      case '--date': case '-d': o.date = need(f); break;
      case '--from': o.from = need(f); break;
      case '--to': o.to = need(f); break;
      case '--kind': o.kind = need(f); break;
      case '--capacity': o.capacity = need(f); break;
      case '--location': case '-l': o.location = need(f); break;
      case '--select': o.select = need(f); break;
      case '--json': o.json = true; break;
      case '--dry-run': o.dryRun = true; break;
      case '-h': case '--help': o.help = true; break;
      default: usage('Unknown book option "' + f + '". Try: libcal help book');
    }
  }
  return o;
}

async function favoriteFromRow(prefsToUse, row) {
  const added = addFavorite(prefsToUse, row.space);
  return { prefs: added.prefs, added: added.added, index: added.index };
}

function isBackAnswer(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return text === 'b' || text === 'back';
}

function normalizeInteractiveDate(value, now) {
  let date;
  try { date = resolveDate(String(value ?? '').trim() || 'today', now); }
  catch { throw new Error('Date must be today, tomorrow, or YYYY-MM-DD.'); }
  const today = londonDate(now), last = windowEndsOn(now);
  if (date < today) throw new Error('Date is in the past: ' + date);
  if (date > last) throw new Error('Date is outside the 14-day booking window (bookable up to ' + last + ').');
  return date;
}

function normalizeInteractiveStart(value, { date, now }) {
  const start = parseClock(value);
  if (start % 15) throw new Error('Start and end must be on a 15-minute boundary.');
  const floor = date === londonDate(now) ? ceilToSlot(londonNowMinutes(now)) : null;
  if (floor != null && start < floor) throw new Error('The requested start time is already in the past.');
  return start;
}

function normalizeInteractiveEnd(value, { start }) {
  const end = parseClock(value, { allow24: true });
  validateRequest({ start, end });
  return end;
}

function sliderNowMinutes(date, now) {
  return date === londonDate(now) ? ceilToSlot(londonNowMinutes(now)) : null;
}

/** Layered time-input prompt. Returns { back: true } to pop one layer, or a validated time. */
async function readInteractiveTime(defaults, { promptAll = false, askFn, printFn, nowFn }) {
  let dateRaw = defaults.date ?? null;
  let fromRaw = defaults.from ?? null;
  let toRaw = defaults.to ?? null;
  let dateHint = /^(today|tomorrow|\d{4}-\d{2}-\d{2})$/.test(String(defaults.date ?? '')) ? defaults.date : 'today';
  let fromHint = defaults.from ?? '';
  let toHint = defaults.to ?? '';
  let askDate = promptAll || !dateRaw;
  let askFrom = promptAll || !fromRaw;
  let askTo = promptAll || !toRaw;
  let date, startMin, endMin;
  for (;;) {
    for (;;) {
      if (askDate) {
        const ans = await askFn('Date [today/tomorrow/YYYY-MM-DD] (Enter = ' + dateHint + ', b = back): ', dateHint);
        if (inputClosed) return { back: true };
        if (isBackAnswer(ans)) return { back: true };
        dateRaw = ans;
      }
      try { date = normalizeInteractiveDate(dateRaw, nowFn()); askDate = false; break; }
      catch (err) { printFn('Error: ' + err.message); askDate = true; }
    }
    for (;;) {
      if (askFrom) {
        const question = fromHint ? 'Start time HH:MM (Enter = ' + fromHint + ', b = back): ' : 'Start time HH:MM (b = back): ';
        const ans = await askFn(question, fromHint);
        if (inputClosed) return { back: true };
        if (isBackAnswer(ans)) return { back: true };
        fromRaw = ans;
      }
      try { startMin = normalizeInteractiveStart(fromRaw, { date, now: nowFn() }); askFrom = false; break; }
      catch (err) { printFn('Error: ' + err.message); askFrom = true; fromHint = ''; fromRaw = null; }
    }
    for (;;) {
      if (askTo) {
        const question = toHint ? 'End time HH:MM (Enter = ' + toHint + ', b = back): ' : 'End time HH:MM (b = back): ';
        const ans = await askFn(question, toHint);
        if (inputClosed) return { back: true };
        if (isBackAnswer(ans)) return { back: true };
        toRaw = ans;
      }
      try { endMin = normalizeInteractiveEnd(toRaw, { start: startMin }); askTo = false; break; }
      catch (err) { printFn('Error: ' + err.message); askTo = true; toHint = ''; toRaw = null; }
    }
    const now = nowFn();
    const floor = date === londonDate(now) ? ceilToSlot(londonNowMinutes(now)) : null;
    try { validateRequest({ start: startMin, end: endMin }, { nowMinutes: floor }); }
    catch (err) {
      printFn('Error: ' + err.message);
      askFrom = true; askTo = true; fromHint = ''; toHint = ''; fromRaw = null; toRaw = null;
      continue;
    }
    return { time: { date, from: formatClock(startMin), to: formatClock(endMin), floor } };
  }
}

/**
 * Interactive single-booking session. Row selection only recommends rooms. A FULL row is booked for
 * the requested interval; when every listed row is PARTIAL, picking one opens the time slider and
 * only its confirmed [start,end] is booked. Back pops exactly one layer: slider -> list -> time -> caller.
 */
export async function runInteractiveBook(o, prefs, deps = {}) {
  const askFn = deps.ask ?? ask;
  const printFn = deps.print ?? print;
  const nowFn = deps.now ?? (() => new Date());
  const queryFn = deps.query ?? (async (time) => rankFor({ date: time.date, start: time.from, end: time.to, scope: makeScope(o, prefs), prefs, now: nowFn() }));
  const bookFn = deps.book ?? (async ({ space, date, start, end }) => {
    const booking = await bookChosen(space, date, start, end, { dryRun: o.dryRun, source: 'interactive' });
    printFn(renderBookingResult(booking, o.dryRun));
    return booking;
  });
  const sliderFn = deps.runSlider ?? (async (context) => {
    closeRL();
    return await runTerminalSlider({ ...context, input, output });
  });
  let current = { date: o.date ?? null, from: o.from ?? null, to: o.to ?? null };
  let firstTime = true;
  for (;;) {
    const prompted = await readInteractiveTime(current, { promptAll: !firstTime, askFn, printFn, nowFn });
    firstTime = false;
    if (prompted.back) return inputClosed ? BOOK_QUIT : 0;
    const time = prompted.time;
    current = { date: time.date, from: time.from, to: time.to };
    const result = await queryFn(time);
    printFn(renderResults(result.rows, result.req, { locationLabel: result.req.locationLabel }));
    if (result.stale?.length) printFn('\nNote: ' + result.stale.length + ' saved favorite(s) were not found in this scope/date; they were ignored (use libcal favorites).');
    const listed = visibleRows(result.rows);
    if (!listed.length) {
      for (;;) {
        const answer = String(await askFn('\nb = change time, q = exit: ', '') ?? '').trim().toLowerCase();
        if (inputClosed) return BOOK_QUIT;
        if (answer === 'b' || answer === 'back') break;
        if (answer === 'q' || answer === 'quit' || answer === 'exit') return BOOK_QUIT;
        printFn('Type b to change time or q to exit.');
      }
      continue;
    }
    const onlyPartial = listed.every((row) => !row.full);
    let chosen = null;
    let backToTime = false;
    for (;;) {
      const raw = String(await askFn('\nRow number to book, f N = favorite, r N = unfavorite, m A B = reorder, b = change time, q = quit: ', '') ?? '').trim();
      if (inputClosed) return BOOK_QUIT;
      const answer = raw.toLowerCase();
      if (!answer) { printFn('Enter a row number, or f N / r N / m A B / b / q.'); continue; }
      if (answer === 'q' || answer === 'quit' || answer === 'exit') return BOOK_QUIT;
      if (answer === 'b' || answer === 'back') { backToTime = true; break; }
      const parts = answer.split(/\s+/);
      if (parts[0] === 'f') {
        const n = Number(parts[1]);
        if (!Number.isInteger(n) || n < 1 || n > listed.length) { printFn('Pick a row number shown above.'); continue; }
        const saved = await favoriteFromRow(prefs, listed[n - 1]); prefs = saved.prefs; savePrefs(prefs);
        printFn((saved.added ? 'Saved favorite: ' : 'Already a favorite, refreshed: ') + listed[n - 1].space.name);
        continue;
      }
      if (parts[0] === 'r') {
        const n = Number(parts[1]);
        try { const removed = removeFavorite(prefs, n - 1); prefs = removed.prefs; savePrefs(prefs); printFn('Removed favorite: ' + removed.removed.name); }
        catch (err) { printFn(err.message); }
        continue;
      }
      if (parts[0] === 'm') {
        try { prefs = moveFavorite(prefs, Number(parts[1]) - 1, Number(parts[2]) - 1); savePrefs(prefs); printFn(renderFavorites(prefs.favorites)); }
        catch (err) { printFn(err.message || 'Use m FROM TO with saved favorite numbers.'); }
        continue;
      }
      const n = Number(answer);
      if (!Number.isInteger(n) || n < 1 || n > listed.length) { printFn('Enter a row number, or f N / r N / m A B / b / q.'); continue; }
      const row = listed[n - 1];
      if (row.full) {
        chosen = { space: row.space, date: time.date, start: time.from, end: time.to };
        break;
      }
      if (!onlyPartial) {
        printFn('That room is [PARTIAL]. Pick a [FULL] row here, or type b to change your time.');
        continue;
      }
      const picked = await sliderFn({
        space: row.space, date: time.date, request: { start: result.req.start, end: result.req.end },
        nowMinutes: sliderNowMinutes(time.date, nowFn()), locationName: result.req.locationLabel,
      });
      if (picked?.action === 'confirm' && Number.isFinite(picked.start) && Number.isFinite(picked.end)) {
        chosen = { space: row.space, date: time.date, start: formatClock(picked.start), end: formatClock(picked.end) };
        break;
      }
      if (picked?.action === 'back') { printFn('\nBack to the room list. Nothing booked.'); continue; }
      if (picked?.action === 'exit') return BOOK_QUIT;
      if (picked?.action === 'no-free') printFn('That room has no free time left to adjust. Pick another row or type b to change your time.');
      else printFn('No time was chosen. Pick another row or type b to change your time.');
    }
    if (backToTime) continue;
    if (chosen) { await bookFn(chosen); return 0; }
  }
}

async function cmdBook(argv) {
  const o = parseBookCli(argv);
  if (o.help) { print(renderHelp('book')); return 0; }
  let prefs = loadPrefs();
  if (isInteractive() && o.select == null && !o.json) return await runInteractiveBook(o, prefs);
  if (!o.from || !o.to) {
    if (!isInteractive()) usage('book needs --from HH:MM --to HH:MM (or run libcal.cmd in a terminal for prompts).');
    if (!o.date) o.date = await ask('Date [today/tomorrow/YYYY-MM-DD] (Enter = today): ', 'today');
    if (!o.from) o.from = await ask('Start time HH:MM: ');
    if (!o.to) o.to = await ask('End time HH:MM: ');
  }
  const now = new Date();
  const date = ensureDate(o.date ?? 'today', now);
  const scope = makeScope(o, prefs);
  let result;
  try { result = await rankFor({ date, start: o.from, end: o.to, scope, prefs, now }); }
  catch (err) { if (err instanceof LibCalError || err instanceof CliError) throw err; usage(err.message); }
  const { rows, req } = result;
  const listed = visibleRows(rows);
  if (o.json && o.select == null) {
    print(JSON.stringify({ request: { date: req.date, location: req.locationLabel, start: req.startText, end: req.endText }, rooms: publicRows(rows) }, null, 2));
    return 0;
  }
  if (!o.json) {
    print(renderResults(rows, req, { locationLabel: req.locationLabel }));
    if (result.stale.length) print('\nNote: ' + result.stale.length + ' saved favorite(s) were not found in this scope/date; they were ignored (use libcal favorites).');
  }
  if (!listed.length) return 3;
  if (o.select == null) return 0;
  const n = Number(o.select);
  if (!Number.isInteger(n) || n < 1 || n > listed.length) usage('--select must be a listed row number.');
  if (!listed[n - 1].full) usage('Row ' + n + ' is [PARTIAL]. --select only books a [FULL] row; run libcal book interactively to adjust that room\'s time.');
  const chosen = listed[n - 1];
  const booking = await bookChosen(chosen.space, date, req.startText, req.endText, { dryRun: o.dryRun, source: 'interactive' });
  print(o.json ? JSON.stringify(booking, null, 2) : renderBookingResult(booking, o.dryRun));
  return 0;
}

// ---------------------------------------------------------------- login, favorites, setup, status

async function cmdLogin(argv) {
  let fromEdge = false;
  for (const a of argv) {
    if (a === '--from-edge' || a === '--copy-from-user-profile') fromEdge = true;
    else if (a === '-h' || a === '--help') { print(renderHelp('login')); return 0; }
    else usage('Unknown login option "' + a + '".');
  }
  const o = parseBookArgs(fromEdge ? ['--copy-from-user-profile'] : ['--login']);
  let lock;
  try {
    lock = await acquireLock(getStateDir(), { waitMs: 60000 });
    if (fromEdge) {
      const r = await bootstrap(o);
      print('LOGIN IMPORTED\n  profile: ' + r.profile + '\n  account: ' + r.patron);
    } else {
      const r = await login(o);
      print(r.alreadyLoggedIn ? 'ALREADY SIGNED IN (' + r.patron + ')' : 'LOGIN SAVED (' + r.patron + ')');
    }
    return 0;
  } catch (err) {
    if (err?.name === 'StoreError') throw new CliError('browser', err.message);
    throw err;
  } finally { if (lock) lock.release(); }
}

function favoriteAction(prefs, text) {
  const parts = text.trim().toLowerCase().split(/\s+/);
  if (parts[0] === 'r' || parts[0] === 'remove') {
    const removed = removeFavorite(prefs, Number(parts[1]) - 1); savePrefs(removed.prefs);
    print('Removed favorite: ' + removed.removed.name); return removed.prefs;
  }
  if (parts[0] === 'm' || parts[0] === 'move') {
    const next = moveFavorite(prefs, Number(parts[1]) - 1, Number(parts[2]) - 1); savePrefs(next);
    print(renderFavorites(next.favorites)); return next;
  }
  if (parts[0] === 'f') { print('Use f N in book results to save a room.'); return prefs; }
  print('Use r N to remove or m FROM TO to reorder saved favorites.'); return prefs;
}

async function cmdFavorites(argv) {
  let prefs = loadPrefs();
  const args = [...argv];
  if (!args.length || args[0] === 'list') {
    print(renderFavorites(prefs.favorites));
    if (isInteractive() && !args.length) {
      for (;;) {
        const answer = await ask('\nSaved favorites: r N remove, m A B move, Enter = back: ', '');
        if (!answer) break;
        try { prefs = favoriteAction(prefs, answer); } catch (err) { print(err.message || 'Invalid favorite operation.'); }
      }
    }
    return 0;
  }
  if (args[0] === '-h' || args[0] === '--help') { print(renderHelp('favorites')); return 0; }
  let next;
  if (args[0] === 'remove' && args.length === 2) next = removeFavorite(prefs, Number(args[1]) - 1).prefs;
  else if (args[0] === 'move' && args.length === 3) next = moveFavorite(prefs, Number(args[1]) - 1, Number(args[2]) - 1);
  else usage('Usage: libcal favorites [list | remove N | move FROM TO]');
  savePrefs(next);
  print(renderFavorites(next.favorites));
  return 0;
}

async function cmdSetup(argv) {
  let prefs = loadPrefs();
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const f = argv[i];
    if (f === '-h' || f === '--help') { print(renderHelp('setup')); return 0; }
    if (!['--locations', '--location', '--kind', '--capacity'].includes(f)) usage('Unknown setup option "' + f + '".');
    if (i + 1 >= argv.length) usage(f + ' needs a value.');
    opts[f === '--locations' ? 'location' : f.slice(2)] = argv[++i];
  }
  if (!Object.keys(opts).length) {
    print('Current defaults: ' + prefs.defaults.locations.join(',') + ' | ' + prefs.defaults.kind + ' | capacity ' + prefs.defaults.capacity);
    print('Change them with: libcal setup --locations pr,walton --kind room --capacity any');
    return 0;
  }
  const scope = makeScope({ ...prefs.defaults, ...opts, locations: opts.location ?? prefs.defaults.locations }, prefs);
  const alias = { 940: 'pr', 1378: 'marjorie', 1629: 'walton' };
  prefs.defaults = { locations: scope.locations.map((l) => alias[l.lid] ?? String(l.lid)), kind: scope.kind, capacity: scope.capacity };
  savePrefs(prefs);
  print('Defaults saved: ' + prefs.defaults.locations.join(',') + ' | ' + prefs.defaults.kind + ' | capacity ' + prefs.defaults.capacity);
  return 0;
}

async function cmdFormula(argv = []) {
  let prefs = loadPrefs();
  const action = String(argv[0] ?? 'show').toLowerCase();
  if (action === '-h' || action === '--help') { print(renderHelp('formula')); return 0; }
  if (action === 'show' || action === 'list') { print(renderFormula(prefs.weights)); return 0; }
  if (action === 'reset') {
    prefs.weights = { ...DEFAULT_WEIGHTS };
    savePrefs(prefs);
    print('Formula reset to defaults.\n\n' + renderFormula(prefs.weights));
    return 0;
  }
  if (action === 'set') {
    const parts = argv.slice(1).flatMap((x) => String(x).split(/[,\s]+/)).filter(Boolean);
    if (parts.length !== 3) usage('Usage: libcal formula set LONGEST TOTAL NEAR   (three weights, e.g. 0.7 0.2 0.1)');
    let weights;
    try { weights = normalizeWeights({ longest: parts[0], total: parts[1], near: parts[2] }); }
    catch (err) { usage(err.message); }
    prefs.weights = weights;
    savePrefs(prefs);
    print('Formula updated.\n\n' + renderFormula(weights));
    return 0;
  }
  usage('Unknown formula action "' + action + '". Try: libcal formula [show | set L O P | reset]');
}

async function cmdStatus(argv) {
  if (argv.includes('-h') || argv.includes('--help')) { print(renderHelp('status')); return 0; }
  const prefs = loadPrefs();
  const reservations = deriveReservations(readLedger()).map((r) => ({ ...r, state: reservationState(r) }));
  print(renderStatus({ favorites: prefs.favorites, rules: prefs.rules, reservations, runs: readRuns(undefined, 30) }));
  return 0;
}

async function cmdResolve(argv) {
  if (!argv.length || argv.includes('-h') || argv.includes('--help')) { print(renderHelp('status')); return argv.length ? 0 : 1; }
  if (argv.length !== 2 || !['confirmed', 'not_booked'].includes(argv[1])) usage('Usage: libcal resolve ATTEMPT_ID confirmed|not_booked');
  const [attemptId, outcome] = argv;
  const reservations = deriveReservations(readLedger());
  const rec = reservations.find((r) => r.attemptId === attemptId);
  if (!rec) usage('No local booking attempt with id ' + attemptId + '.');
  const state = reservationState(rec);
  if (state === 'confirmed' && outcome === 'confirmed') { print('Already confirmed: ' + attemptId); return 0; }
  if (state === 'confirmed' && outcome === 'not_booked' && rec.origin !== 'manual') usage('A server-confirmed booking cannot be released here. Cancel it from the confirmation email if needed.');
  if (state !== 'confirmed' && state !== 'submitting' && state !== 'needs_review' && rec.origin !== 'manual') usage('Attempt ' + attemptId + ' is not awaiting resolution.');
  let lock;
  try { lock = await acquireLock(getStateDir(), { waitMs: 15000 }); appendResolution(attemptId, outcome); }
  finally { if (lock) lock.release(); }
  print('RESOLVED ' + attemptId + ' -> ' + outcome + (outcome === 'confirmed' ? ' (now counts toward quota)' : ' (quota released)'));
  return 0;
}

async function cmdAccount(argv) {
  const action = argv[0];
  if (!action || action === '-h' || action === '--help') { print(renderHelp('account')); return action ? 0 : 1; }
  if (action === 'release') {
    if (argv.length !== 2) usage('Usage: libcal account release ATTEMPT_ID');
    return await cmdResolve([argv[1], 'not_booked']);
  }
  if (action !== 'hold') usage('Usage: libcal account hold --date YYYY-MM-DD --from HH:MM --to HH:MM [--note TEXT]');
  const opts = {};
  for (let i = 1; i < argv.length; i += 1) {
    const f = argv[i];
    if (!['--date', '--from', '--to', '--note'].includes(f) || i + 1 >= argv.length) usage('Usage: libcal account hold --date YYYY-MM-DD --from HH:MM --to HH:MM [--note TEXT]');
    opts[f.slice(2)] = argv[++i];
  }
  if (!opts.date || !opts.from || !opts.to) usage('account hold needs --date, --from and --to.');
  try { parseDateRange(opts.date); validateRequest({ start: opts.from, end: opts.to }); } catch (err) { usage(err.message); }
  const attemptId = newId('m');
  let lock;
  try {
    lock = await acquireLock(getStateDir(), { waitMs: 15000 });
    appendLedger({ ts: new Date().toISOString(), attemptId, mode: 'manual', origin: 'manual', kind: 'manual', id: attemptId,
      state: 'confirmed', ok: true, code: 0, date: opts.date, start: opts.from, end: opts.to, name: 'Manual booking', note: opts.note ?? '' });
  } finally { if (lock) lock.release(); }
  print('MANUAL HOLD ' + attemptId + ' | ' + opts.date + ' ' + opts.from + '-' + opts.to + ' (release with: libcal account release ' + attemptId + ')');
  return 0;
}

// ---------------------------------------------------------------- shared multi-day execution

function renderPlan(outcomes) {
  const lines = ['Plan results:'];
  for (const o of outcomes) {
    let detail = '';
    if (o.name) detail = o.name + (o.attemptId ? ' | ' + o.attemptId : '');
    else if (o.detail) detail = o.detail;
    lines.push('  ' + o.date + '  ' + String(o.status).padEnd(14) + (detail ? '  ' + detail : ''));
  }
  return lines.join('\n');
}

function planExitCode(outcomes) {
  const good = outcomes.filter((o) => o.status === 'confirmed' || o.status === 'dry_run').length;
  if (!good) return 3;
  return good === outcomes.length ? 0 : 7;
}

/**
 * One booking session for many target dates. Desired rooms are an ordered allow-list:
 * only a full match of the exact requested interval is tried; unavailable days are skipped.
 * Rooms/list come from the same rankFor and runWithPort used by single bookings.
 */
async function executePlan({ dates, start, end, rooms, prefs, scope, source, dryRun = false, waitMs = 120000 }) {
  const outcomes = [];
  const duration = end - start;
  const wantOrder = [];
  const seen = new Set();
  for (const room of rooms) {
    const key = spaceKey(room);
    if (!seen.has(key)) { seen.add(key); wantOrder.push(key); }
  }
  let lock;
  try {
    lock = await acquireLock(getStateDir(), { waitMs });
    if (!dryRun) {
      const unresolved = unresolvedReservations(deriveReservations(readLedger()));
      if (unresolved.length) throw new BookError('review', 'An earlier submission is unresolved (' + unresolved[0].attemptId + '). Check its confirmation email and run: libcal resolve ' + unresolved[0].attemptId + ' confirmed|not_booked');
    }
    return await withBrowser(baseBrowserOptions(false), async ({ port }) => {
      for (const date of dates) {
        const now = new Date();
        const today = londonDate(now), last = windowEndsOn(now);
        if (date < today) { outcomes.push({ date, status: 'skipped_past' }); continue; }
        if (date > last) { outcomes.push({ date, status: 'skipped_window', detail: 'bookable up to ' + last }); continue; }
        if (date === today && start < ceilToSlot(londonNowMinutes(now))) { outcomes.push({ date, status: 'skipped_past', detail: 'interval has started' }); continue; }
        const q = quotaSummary(deriveReservations(readLedger()), date);
        if (q.remainingCount < 1 || q.remainingMinutes < duration) {
          outcomes.push({ date, status: 'skipped_quota', detail: 'local daily allowance is used' });
          continue;
        }
        let ranked;
        try { ranked = await rankFor({ date, start: formatClock(start), end: formatClock(end), scope, prefs, now }); }
        catch (err) {
          if (err instanceof LibCalError) throw err;
          if (err instanceof CliError) throw err;
          throw new CliError('usage', err.message);
        }
        const full = new Map(ranked.rows.filter((r) => r.full).map((r) => [r.space.key, r.space]));
        const candidates = wantOrder.map((key) => full.get(key)).filter(Boolean);
        if (!candidates.length) { outcomes.push({ date, status: 'no_match' }); continue; }
        const tried = [];
        let recorded = false;
        for (const space of candidates) {
          const opts = { dryRun, source };
          try {
            const r = await bookChosenInPort(space, date, formatClock(start), formatClock(end), port, opts);
            outcomes.push({ date, status: dryRun ? 'dry_run' : 'confirmed', name: r.name, id: r.id ?? space.id, attemptId: r.attemptId });
            recorded = true;
            break;
          } catch (err) {
            const preSubmitUnavailable = err instanceof BookError && (err.code === 'slot' || err.extra?.unavailable);
            if (preSubmitUnavailable) { tried.push(space.name); continue; }
            outcomes.push({ date, status: 'failed', detail: err.message || String(err), error: err.code || 'error' });
            err.outcomes = outcomes;
            throw err;
          }
        }
        if (!recorded) outcomes.push({ date, status: 'unavailable', detail: 'tried: ' + tried.join(' > ') });
      }
      return outcomes;
    });
  } finally { if (lock) lock.release(); }
}

async function bookChosenInPort(space, date, startText, endText, port, { dryRun = false, source = 'series' } = {}) {
  const args = ['--id', String(space.id), '--date', date, '--start', startText, '--end', endText,
    '--kind', space.kind, '--location', String(space.location)];
  if (dryRun) args.push('--dry-run');
  const o = parseBookArgs(args);
  o.source = source;
  return await runWithPort(o, { port });
}

// ---------------------------------------------------------------- series

function parseSeriesCli(argv) {
  const o = { from: null, to: null, dates: null, days: null, startDate: null, weekdays: null, rooms: null, favorites: false, dryRun: false, kind: null, capacity: null, location: null };
  const rest = [...argv];
  const need = (f) => { if (!rest.length) usage(f + ' needs a value.'); return rest.shift(); };
  while (rest.length) {
    const f = rest.shift();
    switch (f) {
      case '--from': o.from = need(f); break;
      case '--to': o.to = need(f); break;
      case '--dates': o.dates = need(f); break;
      case '--days': o.days = need(f); break;
      case '--start-date': o.startDate = need(f); break;
      case '--weekdays': o.weekdays = need(f); break;
      case '--rooms': o.rooms = need(f); break;
      case '--favorites': o.favorites = true; break;
      case '--dry-run': o.dryRun = true; break;
      case '--kind': o.kind = need(f); break;
      case '--capacity': o.capacity = need(f); break;
      case '--location': case '-l': o.location = need(f); break;
      case '-h': case '--help': o.help = true; break;
      default: usage('Unknown series option "' + f + '". Try: libcal help series');
    }
  }
  return o;
}

async function cmdSeries(argv) {
  const o = parseSeriesCli(argv);
  if (o.help) { print(renderHelp('series')); return 0; }
  const guided = isInteractive() && (argv.length === 0 || !o.from || !o.to);
  if (guided) {
    if (!o.from) o.from = await ask('Start time HH:MM: ');
    if (!o.to) o.to = await ask('End time HH:MM: ');
    if (!o.dates && !o.days) {
      const spec = await ask('Date range YYYY-MM-DD..YYYY-MM-DD (Enter = use next N days): ', '');
      if (spec) o.dates = spec;
      else {
        o.days = await ask('How many days from today? ', '5');
        o.startDate = await ask('First date YYYY-MM-DD (Enter = today): ', londonDate(new Date()));
      }
    }
    if (o.weekdays == null) o.weekdays = await ask('Weekdays (Enter = all; e.g. mon-fri): ', '');
  }
  if (!o.from || !o.to) usage('series needs --from HH:MM --to HH:MM.');
  if (!o.dates && !o.days) usage('series needs --dates YYYY-MM-DD..YYYY-MM-DD or --days N.');
  let startMin, endMin;
  try { startMin = parseClock(o.from); endMin = parseClock(o.to, { allow24: true }); validateRequest({ start: startMin, end: endMin }); }
  catch (err) { usage(err.message); }
  const now = new Date();
  let from, to;
  try {
    if (o.dates) { const parsed = parseDateRange(o.dates); from = parsed.from; to = parsed.to; }
    else {
      const n = Number(o.days);
      if (!Number.isInteger(n) || n < 1 || n > 62) usage('--days must be an integer from 1 to 62.');
      from = parseDateRange(o.startDate ?? londonDate(now)).from;
      to = addDays(from, n - 1);
    }
    const weekdays = parseWeekdays(o.weekdays);
    var allDates = expandDateRange(from, to).filter((d) => !weekdays.length || weekdays.includes(weekdayOf(d)));
  } catch (err) { usage(err.message); }
  if (!allDates.length) usage('No dates match that range and weekday filter.');
  const last = windowEndsOn(now), today = londonDate(now);
  const firstBookable = allDates.find((d) => d >= today && d <= last);
  if (!firstBookable) usage('No target date is inside the 14-day booking window (bookable up to ' + last + ').');
  const prefs = loadPrefs();
  const scope = makeScope(o, prefs);
  const ranked = await rankFor({ date: firstBookable, start: formatClock(startMin), end: formatClock(endMin), scope, prefs, now });
  print(renderResults(ranked.rows, ranked.req, { locationLabel: ranked.req.locationLabel }));
  const listed = visibleRows(ranked.rows);
  let raw = o.rooms;
  if (raw == null && isInteractive() && !o.favorites) {
    raw = await ask('\nRooms to try each day, in priority order (row numbers, e.g. 1,3; Enter = fitting saved favorites): ', '');
  }
  let selected;
  if (o.favorites || raw === '') {
    selected = ranked.rows.filter((r) => r.full && r.favorite);
    if (!selected.length) usage('No saved favorite room fits this interval on ' + firstBookable + '. Enter [FULL] row numbers or save favorites first.');
  } else {
    if (raw == null) usage('series needs --rooms 1,3 (rows from the first date list) or --favorites.');
    const nums = String(raw).split(',').map((x) => Number(x.trim()));
    if (!nums.length || nums.some((n) => !Number.isInteger(n) || n < 1 || n > listed.length)) usage('--rooms expects comma-separated row numbers from the list above.');
    selected = nums.map((n) => listed[n - 1]);
    if (selected.some((r) => !r.full)) usage('Every selected row must be a [FULL] room on the first target date.');
    selected = [...new Map(selected.map((r) => [r.space.key, r])).values()];
  }
  if (selected.length) {
    // Preserve user-entered order for numeric selections (Map above already does); --favorites is already saved order.
    print('\nSelected order: ' + selected.map((r) => r.space.name).join(' > '));
  }
  let outcomes;
  try {
    outcomes = await executePlan({ dates: allDates, start: startMin, end: endMin, rooms: selected.map((r) => r.space), prefs, scope, source: 'series', dryRun: o.dryRun });
  } catch (err) {
    if (err.outcomes) print(renderPlan(err.outcomes));
    throw err;
  }
  print(renderPlan(outcomes));
  return planExitCode(outcomes);
}

// ---------------------------------------------------------------- automatic rules

function autoRooms(prefs, kind, locationLids) {
  return prefs.favorites
    .filter((f) => f.kind === kind && locationLids.has(Number(f.location)))
    .map((f) => ({ location: Number(f.location), locationName: f.locationName ?? '', kind: f.kind, id: Number(f.id), name: f.name ?? ('#' + f.id) }));
}

function taskErrorMessage(err) {
  const bits = [err?.stderr, err?.stdout, err?.message].map((x) => x == null ? '' : String(x).trim()).filter(Boolean);
  return bits.join(' | ').slice(0, 1200);
}

function resolveRule(prefs, selector) {
  let rule = prefs.rules.find((r) => r.id === selector);
  if (!rule && /^\d+$/.test(String(selector))) rule = prefs.rules[Number(selector) - 1];
  if (!rule) usage('No automatic rule matches ' + JSON.stringify(selector) + '. Run: libcal auto list');
  return rule;
}

function parseAutoAdd(argv, prefs) {
  const o = { roomsFavorites: false, yes: false, kind: null, location: null };
  const rest = [...argv];
  const need = (f) => { if (!rest.length) usage(f + ' needs a value.'); return rest.shift(); };
  while (rest.length) {
    const f = rest.shift();
    switch (f) {
      case '--from': o.start = need(f); break;
      case '--to': o.end = need(f); break;
      case '--dates': o.dates = need(f); break;
      case '--offsets': o.offsets = need(f); break;
      case '--weekdays': o.weekdaysRaw = need(f); break;
      case '--at': o.at = need(f); break;
      case '--time': o.time = need(f); break;
      case '--days': o.triggerDaysRaw = need(f); break;
      case '--rooms-favorites': o.roomsFavorites = true; break;
      case '--yes': case '-y': o.yes = true; break;
      case '--kind': o.kind = need(f); break;
      case '--location': case '-l': o.location = need(f); break;
      case '-h': case '--help': o.help = true; break;
      default: usage('Unknown auto add option "' + f + '". Try: libcal help auto');
    }
  }
  return o;
}

async function cmdAutoAdd(argv) {
  const opts = parseAutoAdd(argv, loadPrefs());
  if (opts.help) { print(renderHelp('auto')); return 0; }
  const prefs = loadPrefs();
  const now = new Date();
  let guided = false;
  if (isInteractive() && !argv.length) {
    guided = true;
    print('Automatic rules only book saved favorite rooms. Current favorites:\n' + renderFavorites(prefs.favorites));
    opts.start = await ask('Booking start time HH:MM: ');
    opts.end = await ask('Booking end time HH:MM: ');
    const target = await ask('Target dates YYYY-MM-DD..YYYY-MM-DD, or offsets from run date like 14 or 7-14: ');
    if (/^\d{4}-\d{2}-\d{2}/.test(target)) opts.dates = target; else opts.offsets = target;
    opts.weekdaysRaw = await ask('Only on weekdays (Enter = any; e.g. mon-fri): ', '');
    const mode = (await ask('Run once or weekly? [once/weekly] (Enter = weekly): ', 'weekly')).toLowerCase();
    if (mode.startsWith('o')) opts.at = await ask('Run once at local time YYYY-MM-DDTHH:MM: ');
    else {
      opts.time = await ask('Run at local time HH:MM: ');
      opts.triggerDaysRaw = await ask('On which weekdays? e.g. mon-fri or daily (Enter = daily): ', 'daily');
    }
    opts.roomsFavorites = true;
    opts.yes = false;
  }
  if (!opts.roomsFavorites) usage('automatic rules only use saved favorites; pass --rooms-favorites (or run libcal auto add interactively).');
  const chosenScope = makeScope({ kind: opts.kind ?? prefs.defaults.kind ?? 'room', ...(opts.location ? { location: opts.location } : {}) }, prefs);
  const kind = chosenScope.kind;
  const rooms = autoRooms(prefs, kind, new Set(chosenScope.locations.map((l) => l.lid)));
  if (!rooms.length) usage('No ' + kind + ' favorites saved in ' + chosenScope.locations.map((l) => l.short || l.name).join(', ') + ' yet. Run book, type f N to save rooms, or pass --location to choose another library.');
  let rule;
  try {
    const weekdays = opts.weekdaysRaw ? parseWeekdays(opts.weekdaysRaw) : [];
    const triggerDays = opts.triggerDaysRaw ? parseWeekdays(opts.triggerDaysRaw) : [];
    rule = makeRule({ start: opts.start, end: opts.end, dates: opts.dates, offsets: opts.offsets, weekdays,
      at: opts.at, time: opts.time, triggerDays, rooms, createdAt: now.toISOString() });
    if (opts.at && opts.at <= londonNowString(now)) usage('--at must be in the future (Europe/London local time).');
    if (opts.dates) {
      const dates = expandTargetDates(rule, londonDate(now));
      if (!dates.length) usage('Those dates/weekdays do not produce any future target date. Use --offsets for a rolling schedule.');
    }
  } catch (err) { if (err instanceof CliError) throw err; usage(err.message); }
  rule.kind = kind;
  print('\nRule preview:\n' + renderRules([rule]));
  if (!opts.yes) {
    if (!isInteractive()) usage('Review the rule above, then re-run the same command with --yes to create the scheduled task.');
    const confirm = (await ask('\nCreate this Windows scheduled rule? [y/N]: ', 'n')).toLowerCase();
    if (!confirm.startsWith('y')) { print('Cancelled; nothing saved.'); return 0; }
  }
  const oldRules = prefs.rules;
  prefs.rules = [...oldRules, rule];
  savePrefs(prefs);
  try { registerRuleTask(rule, { dir: getStateDir(), now }); }
  catch (err) { prefs.rules = oldRules; savePrefs(prefs); throw new CliError('task', 'Could not register the Windows task; rule was not saved. ' + taskErrorMessage(err)); }
  print('AUTO RULE CREATED ' + rule.id + ' | Windows task: LibCal-' + rule.id);
  return 0;
}

async function cmdAutoList(argv) {
  const prefs = loadPrefs();
  print(renderRules(prefs.rules));
  return 0;
}

async function cmdAutoChange(action, argv) {
  if (!argv.length) usage('auto ' + action + ' needs a rule id or list number (see libcal auto list).');
  if (argv.includes('-h') || argv.includes('--help')) { print(renderHelp('auto')); return 0; }
  const prefs = loadPrefs();
  const rule = resolveRule(prefs, argv[0]);
  const oldRules = prefs.rules;
  if (action === 'enable') {
    rule.enabled = true; savePrefs(prefs);
    try { registerRuleTask(rule, { dir: getStateDir() }); }
    catch (err) { rule.enabled = false; savePrefs(prefs); throw new CliError('task', 'Could not enable the Windows task. ' + taskErrorMessage(err)); }
    print('ENABLED ' + rule.id);
  } else if (action === 'disable') {
    try { changeRuleTask(rule.id, 'disable'); }
    catch (err) { throw new CliError('task', 'Could not disable the Windows task. ' + taskErrorMessage(err)); }
    rule.enabled = false; savePrefs(prefs); print('DISABLED ' + rule.id);
  } else if (action === 'remove') {
    try { changeRuleTask(rule.id, 'remove'); }
    catch (err) { throw new CliError('task', 'Could not remove the Windows task; rule kept. ' + taskErrorMessage(err)); }
    prefs.rules = oldRules.filter((r) => r.id !== rule.id); savePrefs(prefs); print('REMOVED ' + rule.id);
  }
  return 0;
}

async function cmdAutoRun(ruleId) {
  const at = new Date().toISOString();
  const prefs = loadPrefs();
  const rule = prefs.rules.find((r) => r.id === ruleId);
  const log = (status, detail = '') => appendRun({ at, ruleId, status, detail }, getStateDir());
  if (!rule) { log('missing_rule'); printErr('Error: automatic rule not found: ' + ruleId); return 1; }
  if (!rule.enabled) { log('disabled'); print('Rule is disabled; nothing to do.'); return 0; }
  let outcomes = [];
  try {
    const now = new Date();
    const runDate = londonDate(now);
    const dates = expandTargetDates(rule, runDate);
    if (!dates.length) { log('no_targets'); print('RUN ' + rule.id + ' | no future targets for this occurrence.'); return 0; }
    const start = parseClock(rule.start), end = parseClock(rule.end, { allow24: true });
    const kind = rule.kind ?? rule.rooms[0]?.kind ?? 'room';
    const scope = { kind, capacity: 'any', locations: [...new Map(rule.rooms.filter((r) => (r.kind ?? 'room') === kind).map((r) => [Number(r.location), resolveLocation(String(r.location))])).values()] };
    outcomes = await executePlan({ dates, start, end, rooms: rule.rooms, prefs, scope, source: 'auto', dryRun: false, waitMs: 180000 });
    const confirmed = outcomes.filter((o) => o.status === 'confirmed').length;
    const failed = outcomes.find((o) => o.status === 'failed');
    if (failed) { log('partial_or_failed', outcomes.map((o) => o.date + ':' + o.status).join('; ')); print(renderPlan(outcomes)); return 7; }
    const status = confirmed ? (confirmed === outcomes.length ? 'completed' : 'partial') : outcomes.every((o) => o.status === 'no_match' || o.status === 'unavailable') ? 'no_availability' : 'not_booked';
    log(status, outcomes.map((o) => o.date + ':' + o.status).join('; '));
    print('RUN ' + rule.id + ' | ' + status); print(renderPlan(outcomes));
    return confirmed ? 0 : 3;
  } catch (err) {
    outcomes = err.outcomes ?? outcomes;
    const status = err instanceof BookError && err.code === 'auth' ? 'auth_required' : err instanceof BookError && err.code === 'review' ? 'needs_review' : err instanceof LibCalError ? 'query_failed' : 'failed';
    log(status, ((err.message || String(err)) + (outcomes.length ? ' | ' + outcomes.map((o) => o.date + ':' + o.status).join('; ') : '')).slice(0, 1500));
    printErr('Error: ' + (err.message || String(err)));
    if (outcomes.length) print(renderPlan(outcomes));
    return err instanceof BookError ? exitForBookError(err) : err instanceof LibCalError ? libcalExit(err) : 4;
  }
}

async function cmdAuto(argv) {
  if (!argv.length || ['-h', '--help'].includes(argv[0])) { print(argv.length ? renderHelp('auto') : renderRules(loadPrefs().rules)); return 0; }
  const action = argv[0], rest = argv.slice(1);
  if (action === 'list') return await cmdAutoList(rest);
  if (action === 'add') return await cmdAutoAdd(rest);
  if (['enable', 'disable', 'remove'].includes(action)) return await cmdAutoChange(action, rest);
  if (action === 'run') {
    if (rest.length !== 1) usage('Internal command: libcal.mjs auto run <ruleId>');
    return await cmdAutoRun(rest[0]);
  }
  usage('Unknown auto action "' + action + '". Try: libcal help auto');
}

// ---------------------------------------------------------------- home and entry

async function homeMenu() {
  for (;;) {
    print('\n' + renderHome());
    const choice = (await ask('\nChoose: ', 'q')).toLowerCase();
    let rc = 0;
    if (choice === '1' || choice === 'login') rc = await cmdLogin([]);
    else if (choice === '2' || choice === 'book') { rc = await cmdBook([]); if (rc === BOOK_QUIT) return 0; }
    else if (choice === '3' || choice === 'favorites' || choice === 'fav') rc = await cmdFavorites([]);
    else if (choice === '4' || choice === 'formula' || choice === 'weights') rc = await cmdFormula([]);
    else if (choice === '5' || choice === 'auto') { print(renderRules(loadPrefs().rules)); print('Create one with: libcal auto add'); }
    else if (choice === '6' || choice === 'status') rc = await cmdStatus([]);
    else if (choice === '7' || choice === 'help') print(renderHelp(''));
    else if (choice === 'q' || choice === 'quit' || choice === 'exit') return 0;
    else print('Unknown choice. Enter a number from the menu or q to quit.');
    if (rc === BOOK_QUIT) return 0;
    if (rc !== 0) print('(Command exited with code ' + rc + ')');
  }
}

function libcalExit(err) {
  const map = { usage: 1, referrer: 2, eid: 3, parse: 4, http: 4, network: 4, window: 5 };
  return map[err.code] ?? 4;
}

export async function main(argv = process.argv.slice(2)) {
  try {
    if (!argv.length) {
      if (isInteractive()) return await homeMenu();
      print(renderHelp(''));
      return 0;
    }
    let args = [...argv];
    if (args[0] === 'help' || args[0] === '--help' || args[0] === '-h') { print(renderHelp(args[1] ?? '')); return 0; }
    if (args[0] === 'version' || args[0] === '--version' || args[0] === '-V') { print('libcal ' + VERSION); return 0; }
    if (args[0].startsWith('-')) { const rc = await cmdBook(args); return rc === BOOK_QUIT ? 0 : rc; }
    const cmd = args.shift();
    switch (cmd) {
      case 'book': { const rc = await cmdBook(args); return rc === BOOK_QUIT ? 0 : rc; }
      case 'login': return await cmdLogin(args);
      case 'favorites': case 'favourite': case 'favourites': case 'fav': return await cmdFavorites(args);
      case 'setup': return await cmdSetup(args);
      case 'formula': case 'weights': return await cmdFormula(args);
      // Multi-day series remains in this file but its entry points are intentionally hidden.
      case 'auto': return await cmdAuto(args);
      case 'status': return await cmdStatus(args);
      case 'resolve': return await cmdResolve(args);
      case 'account': return await cmdAccount(args);
      default: usage('Unknown command "' + cmd + '". Run: libcal help');
    }
  } catch (err) {
    if (err instanceof BookError) { printErr('Error: ' + err.message); return exitForBookError(err); }
    if (err instanceof LibCalError) { printErr('Error: ' + err.message); return libcalExit(err); }
    if (err instanceof CliError) { printErr('Error: ' + err.message); return err.code === 'task' || err.code === 'browser' ? 4 : 1; }
    if (err instanceof StoreError) { printErr('Error: ' + err.message); return err.code === 'busy' ? 4 : 1; }
    printErr('Unexpected error: ' + (err?.stack || err));
    return 4;
  } finally { closeRL(); }
}

const invokePath = process.argv[1] ? new URL('file:///' + process.argv[1].replace(/\\/g, '/')).href : '';
if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()) {
  process.exitCode = await main();
}
