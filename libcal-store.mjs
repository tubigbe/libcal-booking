// SCRIPT: REUSABLE | Purpose: preferences, reservation ledger, quota checks and single-writer lock | Run: imported by libcal.mjs/libcal-book.mjs and tests | Rerun: after state schema changes
import {
  openSync, closeSync, writeSync, fsyncSync, readFileSync, existsSync, mkdirSync,
  writeFileSync, renameSync, unlinkSync, statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DEFAULT_WEIGHTS, normalizeWeights } from './libcal-rank.mjs';

export const STATE_VERSION = 2;
const OLD_DEFAULT_LOCATIONS = ['pr', 'marjorie', 'walton'];
export const POLICY = Object.freeze({
  verifiedOn: '2026-12-14',
  source: 'https://www.ncl.ac.uk/library/visiting-the-library/philip-robinson-library/book-a-study-space/',
  slotMinutes: 15,
  minMinutes: 15,
  maxMinutesPerBooking: 240,
  maxBookingsPerDay: 2,
  maxMinutesPerDay: 480,
  advanceDays: 14,
});

export class StoreError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.extra = extra;
  }
}

export function getStateDir() {
  return process.env.LIBCAL_STATE_DIR || join(homedir(), '.dsh', 'state', 'libcal-book');
}

export function defaultPrefs() {
  return {
    version: STATE_VERSION,
    defaults: { locations: ['pr'], kind: 'room', capacity: 'any' },
    weights: { ...DEFAULT_WEIGHTS },
    favorites: [],
    rules: [],
  };
}

export function newId(prefix = 'a') {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
}

export function preferencesPath(dir = getStateDir()) { return join(dir, 'preferences.json'); }
export function ledgerPath(dir = getStateDir()) { return join(dir, 'bookings.jsonl'); }
export function runsPath(dir = getStateDir()) { return join(dir, 'runs.jsonl'); }

export function loadPrefs(dir = getStateDir()) {
  const file = preferencesPath(dir);
  if (!existsSync(file)) return defaultPrefs();
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); }
  catch (err) { throw new StoreError('state', `Cannot read preferences: ${err.message}`); }
  const base = defaultPrefs();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new StoreError('state', 'preferences.json is not an object');
  const savedDefaults = { ...(raw.defaults ?? {}) };
  if (Number(raw.version ?? 1) < 2 && Array.isArray(savedDefaults.locations)
      && savedDefaults.locations.length === OLD_DEFAULT_LOCATIONS.length
      && savedDefaults.locations.every((loc, i) => loc === OLD_DEFAULT_LOCATIONS[i])) {
    // Version 1 showed all three libraries by default. Only that untouched default is migrated.
    savedDefaults.locations = [...base.defaults.locations];
  }
  let weights;
  try { weights = normalizeWeights(raw.weights ?? base.weights); }
  catch (err) { throw new StoreError('state', `Invalid saved formula weights: ${err.message}`); }
  return {
    version: STATE_VERSION,
    defaults: { ...base.defaults, ...savedDefaults },
    weights,
    favorites: Array.isArray(raw.favorites) ? raw.favorites : [],
    rules: Array.isArray(raw.rules) ? raw.rules : [],
  };
}

export function savePrefs(prefs, dir = getStateDir()) {
  mkdirSync(dir, { recursive: true });
  const file = preferencesPath(dir);
  const temp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  const body = JSON.stringify({ ...prefs, version: STATE_VERSION }, null, 2) + '\n';
  try {
    writeFileSync(temp, body, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, file);
  } catch (err) {
    try { unlinkSync(temp); } catch { /* best effort */ }
    throw new StoreError('state', `Cannot save preferences: ${err.message}`);
  }
  return prefs;
}

export function favoriteFromSpace(space, now = new Date()) {
  return {
    location: Number(space.location), locationName: space.locationName ?? '', kind: space.kind,
    id: Number(space.id), name: space.name ?? `#${space.id}`, order: Math.floor(now.getTime() / 1000),
  };
}

export function addFavorite(prefs, space) {
  const next = { ...prefs, favorites: [...(prefs.favorites ?? [])] };
  const exists = next.favorites.findIndex((f) => Number(f.location) === Number(space.location) && f.kind === space.kind && Number(f.id) === Number(space.id));
  if (exists >= 0) {
    next.favorites[exists] = { ...next.favorites[exists], ...favoriteFromSpace(space), order: next.favorites[exists].order ?? exists };
    return { prefs: next, added: false, index: exists };
  }
  const order = next.favorites.length ? Math.max(...next.favorites.map((f, i) => Number.isFinite(f.order) ? f.order : i)) + 1 : 0;
  next.favorites.push({ ...favoriteFromSpace(space), order });
  return { prefs: next, added: true, index: next.favorites.length - 1 };
}

export function removeFavorite(prefs, index) {
  if (!Number.isInteger(index) || index < 0 || index >= prefs.favorites.length) throw new StoreError('usage', 'Favorite index is out of range.');
  const favorites = [...prefs.favorites];
  const [removed] = favorites.splice(index, 1);
  return { prefs: { ...prefs, favorites }, removed };
}

export function moveFavorite(prefs, from, to) {
  const favs = [...prefs.favorites];
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= favs.length || to < 0 || to >= favs.length) throw new StoreError('usage', 'Favorite move indexes are out of range.');
  const [item] = favs.splice(from, 1);
  favs.splice(to, 0, item);
  return { ...prefs, favorites: favs.map((f, i) => ({ ...f, order: i })) };
}

function readJsonLines(file) {
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const parsed = JSON.parse(line); if (parsed && typeof parsed === 'object') out.push(parsed); } catch { /* preserve tolerance for a partial last line */ }
  }
  return out;
}

export function readLedger(dir = getStateDir()) { return readJsonLines(ledgerPath(dir)); }

function appendDurable(file, rec) {
  mkdirSync(join(file, '..'), { recursive: true });
  const fd = openSync(file, 'a', 0o600);
  try {
    writeSync(fd, JSON.stringify(rec) + '\n', null, 'utf8');
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export function appendLedger(rec, dir = getStateDir()) { appendDurable(ledgerPath(dir), rec); return rec; }
export function appendRun(rec, dir = getStateDir()) { appendDurable(runsPath(dir), rec); return rec; }
export function readRuns(dir = getStateDir(), limit = 20) { return readJsonLines(runsPath(dir)).slice(-limit); }

export const OCCUPYING = new Set(['submitting', 'confirmed', 'needs_review']);

/** Collapse append-only events into one record per attempt. Legacy successful bookings count too. */
export function deriveReservations(records) {
  const attempts = new Map();
  records.forEach((rec, i) => {
    if (!rec || typeof rec !== 'object') return;
    if (rec.attemptId) {
      const prev = attempts.get(rec.attemptId) ?? { attemptId: rec.attemptId };
      attempts.set(rec.attemptId, { ...prev, ...rec });
      return;
    }
    const isReal = rec.ok === true && rec.mode && !['check', 'dry-run'].includes(rec.mode);
    if (isReal) {
      const id = `legacy-${i}`;
      attempts.set(id, { attemptId: id, legacy: true, state: 'confirmed', origin: rec.mode === 'book' ? 'legacy' : rec.mode, ...rec });
    }
  });
  return [...attempts.values()];
}

export function minutesOf(hm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm ?? ''));
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function reservationState(r) {
  if (r.state === 'confirmed') return 'confirmed';
  if (r.state === 'needs_review') return 'needs_review';
  if (r.state === 'submitting') return 'submitting';
  return 'not_booked';
}

export function quotaSummary(reservations, date) {
  let count = 0;
  let minutes = 0;
  let pending = 0;
  let review = 0;
  for (const r of reservations) {
    if (r.date !== date || !OCCUPYING.has(reservationState(r))) continue;
    const duration = minutesOf(r.end) - minutesOf(r.start);
    if (!(duration > 0)) continue;
    count += 1;
    minutes += duration;
    if (reservationState(r) === 'needs_review' || reservationState(r) === 'submitting') pending += 1;
    if (reservationState(r) === 'needs_review') review += 1;
  }
  return { date, count, minutes, pending, review, remainingCount: Math.max(0, POLICY.maxBookingsPerDay - count), remainingMinutes: Math.max(0, POLICY.maxMinutesPerDay - minutes) };
}

export function unresolvedReservations(reservations) {
  return reservations.filter((r) => ['submitting', 'needs_review'].includes(reservationState(r)));
}

export function checkQuota(reservations, date, start, end) {
  const duration = minutesOf(end) - minutesOf(start);
  const q = quotaSummary(reservations, date);
  const reasons = [];
  if (!(duration >= POLICY.minMinutes && duration <= POLICY.maxMinutesPerBooking)) reasons.push(`booking length must be ${POLICY.minMinutes}-${POLICY.maxMinutesPerBooking} minutes`);
  if (q.count + 1 > POLICY.maxBookingsPerDay) reasons.push(`daily booking count limit (${POLICY.maxBookingsPerDay}) reached`);
  if (q.minutes + duration > POLICY.maxMinutesPerDay) reasons.push(`daily minutes limit (${POLICY.maxMinutesPerDay}) would be exceeded`);
  return { ok: reasons.length === 0, reasons, quota: q, duration };
}

export function hasDuplicate(reservations, target) {
  const s = minutesOf(target.start), e = minutesOf(target.end);
  return reservations.some((r) => {
    if (!OCCUPYING.has(reservationState(r)) || r.origin === 'manual') return false;
    if (r.date !== target.date || String(r.id) !== String(target.id)) return false;
    if (r.kind && target.kind && r.kind !== target.kind) return false;
    if (r.location != null && target.location != null && Number(r.location) !== Number(target.location)) return false;
    const rs = minutesOf(r.start), re = Number.isFinite(minutesOf(r.end)) ? minutesOf(r.end) : rs;
    return rs < e && s < re;
  });
}

export function appendResolution(attemptId, outcome, dir = getStateDir(), note = '') {
  if (!['confirmed', 'not_booked'].includes(outcome)) throw new StoreError('usage', 'Resolution must be confirmed or not_booked.');
  return appendLedger({ ts: new Date().toISOString(), type: 'resolution', attemptId, state: outcome, note }, dir);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code === 'EPERM'; }
}

/** Single writer lock. Waits a bounded time for another legitimate holder; reclaims only a dead PID. */
export async function acquireLock(dir = getStateDir(), { waitMs = 0, pollMs = 150 } = {}) {
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'bookings.lock');
  const token = randomBytes(6).toString('hex');
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() }));
      closeSync(fd);
      let released = false;
      return {
        path: lock,
        release() {
          if (released) return;
          released = true;
          try {
            const cur = JSON.parse(readFileSync(lock, 'utf8'));
            if (cur.token === token) unlinkSync(lock);
          } catch { /* lock already gone or replaced */ }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let holder = null;
      try { holder = JSON.parse(readFileSync(lock, 'utf8')); } catch { /* inspect mtime below */ }
      let stale = false;
      if (holder && Number.isInteger(holder.pid)) stale = !pidAlive(holder.pid);
      else { try { stale = Date.now() - statSync(lock).mtimeMs > 60000; } catch { stale = true; } }
      if (stale) { try { unlinkSync(lock); } catch { /* another waiter reclaimed it */ } continue; }
      if (Date.now() >= deadline) throw new StoreError('busy', 'Another LibCal booking is in progress. Wait for it to finish and retry.');
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
}
