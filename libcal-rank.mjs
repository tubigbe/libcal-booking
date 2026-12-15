// SCRIPT: REUSABLE | Purpose: pure time matching/ranking and favorite helpers for libcal.mjs | Run: imported by libcal.mjs and offline tests | Rerun: after ranking/rule changes
/**
 * Pure recommendation logic. No I/O, no browser, no wall-clock reads.
 * A space is { key, location, kind, id, name, windows: [[startMin,endMin], ...] }.
 * windows are merged free periods in Europe/London wall-clock minutes (0..1440).
 */

export const MINUTES_PER_DAY = 1440;

// How much each part of the ranking score matters. Keep these names stable so
// more weights can be added later without rewriting saved preferences.
export const DEFAULT_WEIGHTS = Object.freeze({ longest: 0.7, total: 0.2, near: 0.1 });

export function normalizeWeights(weights = DEFAULT_WEIGHTS) {
  const source = weights ?? DEFAULT_WEIGHTS;
  const out = {};
  for (const name of Object.keys(DEFAULT_WEIGHTS)) {
    const raw = source[name];
    const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error('Weights must be finite numbers greater than or equal to 0.');
    }
    out[name] = value;
  }
  if (out.longest + out.total + out.near <= 0) {
    throw new Error('At least one weight must be greater than 0.');
  }
  return out;
}

export function parseClock(value, { allow24 = false } = {}) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!m) throw new Error(`Time must be HH:MM, got ${JSON.stringify(value)}`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (min > 59 || h > (allow24 ? 24 : 23) || (h === 24 && min !== 0)) {
    throw new Error(`Time is out of range: ${value}`);
  }
  return h * 60 + min;
}

export function formatClock(minutes) {
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > MINUTES_PER_DAY) {
    throw new Error(`Minutes out of range: ${minutes}`);
  }
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export const SPACE_KINDS = ['room', 'seat'];
export function spaceKey({ location, kind, id }) {
  return `${Number(location)}:${kind}:${Number(id)}`;
}

/** Validate the exact interval the user asked for. */
export function validateRequest({ start, end }, { nowMinutes = null } = {}) {
  const a = typeof start === 'number' ? start : parseClock(start);
  const b = typeof end === 'number' ? end : parseClock(end, { allow24: true });
  if (!(b > a)) throw new Error('End time must be later than start time (no overnight requests).');
  if (a % 15 || b % 15) throw new Error('Start and end must be on a 15-minute boundary.');
  const duration = b - a;
  if (duration < 15) throw new Error('A booking must be at least 15 minutes.');
  if (duration > 240) throw new Error('A single booking can be at most 4 hours; split longer requests.');
  if (nowMinutes != null && a < nowMinutes) throw new Error('The requested start time is already in the past.');
  return { start: a, end: b, duration };
}

export function normalizeWindows(windows) {
  return (Array.isArray(windows) ? windows : [])
    .filter((w) => Array.isArray(w) && Number.isFinite(w[0]) && Number.isFinite(w[1]) && w[1] > w[0])
    .map(([s, e]) => [Math.max(0, s), Math.min(MINUTES_PER_DAY, e)])
    .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
}

/**
 * Score how relevant a room is to a request it cannot fully satisfy.
 * S = longest*(L/D) + total*(O/D) + near*P
 * L longest contiguous overlap, O total overlap inside request, P proximity of nearest free block.
 */
export function scoreWindows(windows, request, { nowMinutes = null, weights = DEFAULT_WEIGHTS } = {}) {
  const { start, end, duration: D } = request;
  const w = normalizeWeights(weights);
  const blocks = normalizeWindows(windows);
  const floor = nowMinutes ?? 0;
  const full = start >= floor && blocks.some(([s, e]) => s <= start && e >= end);
  let L = 0;
  let O = 0;
  let P = 0;
  let nearestGap = Infinity;
  let totalFree = 0;
  for (const [rawS, rawE] of blocks) {
    // The server already truncates today's grid; clamp defensively for pure callers.
    const s = Math.max(rawS, floor);
    const e = rawE;
    if (e <= s) continue;
    totalFree += e - s;
    const insideStart = Math.max(s, start);
    const insideEnd = Math.min(e, end);
    const overlap = Math.max(0, insideEnd - insideStart);
    if (overlap > 0) {
      L = Math.max(L, overlap);
      O += overlap;
      P = 1;
      nearestGap = 0;
    } else {
      const gap = Math.max(start - e, s - end, 0);
      nearestGap = Math.min(nearestGap, gap);
      P = Math.max(P, Math.max(0, 1 - gap / D));
    }
  }
  const l = L / D;
  const o = O / D;
  const score = full ? 1 : w.longest * l + w.total * o + w.near * P;
  return {
    full,
    score,
    L,
    O,
    P,
    shortfall: Math.max(0, D - L),
    nearestGap: Number.isFinite(nearestGap) ? nearestGap : null,
    totalFree,
    coverage: l,
    overlap: o,
  };
}

const canonical = (s) => String(s ?? '').trim();
const localeOrder = (a, b) => {
  const x = canonical(a.name).localeCompare(canonical(b.name));
  if (x) return x;
  const y = String(a.location).localeCompare(String(b.location));
  if (y) return y;
  return Number(a.id) - Number(b.id);
};

/**
 * Return every space exactly once: fully bookable first (favorites in saved order),
 * then non-matching spaces by relevance score descending. `index` is 1-based and stable.
 */
export function rankSpaces({ spaces, favorites = [], request, nowMinutes = null, weights = DEFAULT_WEIGHTS }) {
  const req = validateRequest(request);
  const w = normalizeWeights(weights);
  const favoriteIndex = new Map();
  (favorites ?? []).forEach((f, i) => favoriteIndex.set(typeof f === 'string' ? f : f.key ?? spaceKey(f), i));
  const rows = (spaces ?? []).map((space) => {
    const key = space.key ?? spaceKey(space);
    const metrics = scoreWindows(space.windows, req, { nowMinutes, weights: w });
    const favoriteRank = favoriteIndex.has(key) ? favoriteIndex.get(key) : Infinity;
    let kind;
    if (metrics.full) kind = 'full';
    else if (metrics.O > 0) kind = 'partial';
    else if (normalizeWindows(space.windows).some(([s, e]) => e > (nowMinutes ?? 0))) kind = 'outside';
    else kind = 'none';
    return { space: { ...space, key }, kind, favorite: Number.isFinite(favoriteRank), favoriteRank, D: req.duration, ...metrics };
  });
  const fullFav = rows.filter((r) => r.full && r.favorite).sort((a, b) => a.favoriteRank - b.favoriteRank || localeOrder(a.space, b.space));
  const fullOther = rows.filter((r) => r.full && !r.favorite).sort((a, b) => localeOrder(a.space, b.space));
  const rest = rows.filter((r) => !r.full).sort((a, b) =>
    b.score - a.score || a.shortfall - b.shortfall ||
    (a.nearestGap ?? Infinity) - (b.nearestGap ?? Infinity) ||
    b.totalFree - a.totalFree || Number(b.favorite) - Number(a.favorite) || localeOrder(a.space, b.space));
  return [...fullFav, ...fullOther, ...rest].map((row, i) => ({ ...row, index: i + 1 }));
}

export function summarizeRanking(rows) {
  const fullFav = rows.filter((r) => r.full && r.favorite);
  const fullOther = rows.filter((r) => r.full && !r.favorite);
  return { fullMatches: fullFav.length + fullOther.length, favoriteMatches: fullFav.length, others: rows.filter((r) => !r.full).length };
}
