// SCRIPT: REUSABLE | Purpose: read-only query for bookable study spaces at Newcastle University libraries (single seats and group study rooms) | Use: node "D:/deepseek_harness/tools/libcal-space/libcal-space.mjs" --location pr --date today | Rerun: every availability check; exit codes 2/3 mean LibCal changed, recapture the contract
/**
 * Newcastle University LibCal - bookable study space finder (read-only, never books).
 *
 * All user-facing output is ENGLISH so it renders cleanly in any terminal
 * (no codepage/encoding issues) and is equally readable by a human or an agent.
 *
 * Data path is fully deterministic, no LLM involved:
 *   1) GET  /r/new/availability?...       -> parse resources.push({...}) => id -> name/group/capacity
 *   2) POST /spaces/availability/grid     -> 15-minute slots; a slot WITHOUT className is bookable
 *
 * API contract (measured 2026-12-01; if it breaks see README):
 *   - POST requires a Referer header, otherwise 403 "Invalid Referrer"
 *   - eid must be -1; 0 or a concrete id => 400 "No category found"
 *   - seat=1 -> single seats; seat=0 -> room superset (must intersect with the resource list)
 *   - only the next 14 days are queryable; day 15+ returns slots:[] with windowEnd
 *
 * Run `--help` for usage. Machine-readable output: `--json`.
 */

import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";

const BASE = process.env.LIBCAL_BASE || "https://newcastle-uk.libcal.com";
const TZ = "Europe/London";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) libcal-space/1.1";
const BOOKING_WINDOW_DAYS = 14;
const SLOT_MINUTES = 15;
const PAGE_SIZE = 200;
const VERSION = "1.1.0";

const LOCATIONS = {
  pr: { lid: 940, name: "Philip Robinson Library", short: "Philip Robinson Library" },
  philip: { lid: 940, name: "Philip Robinson Library", short: "Philip Robinson Library" },
  "philip-robinson": { lid: 940, name: "Philip Robinson Library", short: "Philip Robinson Library" },
  marjorie: { lid: 1378, name: "Marjorie Robinson Library Rooms", short: "Marjorie Robinson Library Rooms" },
  walton: { lid: 1629, name: "Walton Library", short: "Walton Library" },
};

// Capacity classes as exposed by the website filter.
const CAPACITY_CLASSES = {
  any: { value: 0, label: "all room sizes" },
  "3": { value: 1, label: "up to 3 people" },
  "4": { value: 2, label: "up to 4 people" },
  "6": { value: 3, label: "up to 6 people" },
  "8": { value: 4, label: "8 people or more" },
};

const GROUP_LABELS = {
  "Study rooms": "Study rooms",
  "Media Room": "Media Room",
  "Accessible Study Room - for students registered with Student Wellbeing only":
    "Accessible Study Room (Student Wellbeing registered students only)",
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export class LibCalError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "LibCalError";
    this.code = code;
    this.extra = extra;
  }
}

// ---------------------------------------------------------------- time helpers

/** YYYY-MM-DD of an instant in Europe/London. */
export function londonDate(at = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Current HH:MM in Europe/London. */
function londonTime(at = new Date()) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(at);
}

/** Calendar-day arithmetic on YYYY-MM-DD (timezone-free). */
export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

function parseHm(hm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hm.trim());
  if (!m) throw new LibCalError("usage", `Time must be HH:MM, got "${hm}"`);
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 24 || mi > 59 || (h === 24 && mi !== 0)) {
    throw new LibCalError("usage", `Time out of range: "${hm}"`);
  }
  return h * 60 + mi;
}

const hmOf = (minutes) =>
  minutes === 1440
    ? "24:00"
    : `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** "2026-12-01 19:15:00" -> {date:'2026-12-01', minutes:1155}. Server times are wall-clock, no TZ shift. */
export function parseSlotStamp(stamp) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/.exec(stamp);
  if (!m) throw new LibCalError("parse", `Cannot parse availability slot "${stamp}"`);
  return { date: m[1], minutes: Number(m[2]) * 60 + Number(m[3]) };
}

/**
 * End minute of a slot. The last slot of the day (start 23:45 / end next day 00:00)
 * must resolve to 1440, otherwise it collapses to 0 minutes and the whole tail is lost.
 */
function slotEndMinutes(start, end) {
  const startStamp = parseSlotStamp(start);
  const endStamp = parseSlotStamp(end);
  return endStamp.date === startStamp.date ? endStamp.minutes : 1440;
}

/** Round "now" up to the next 15-minute mark: a slot already under way cannot be booked. */
export function ceilToSlot(minutes) {
  return Math.ceil(minutes / SLOT_MINUTES) * SLOT_MINUTES;
}

export function resolveDate(input, now = new Date()) {
  const today = londonDate(now);
  if (input === "today" || input === undefined || input === null) return today;
  if (input === "tomorrow") return addDays(today, 1);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    throw new LibCalError("usage", `--date accepts today / tomorrow / YYYY-MM-DD, got "${input}"`);
  }
  const [y, m, d] = input.split("-").map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) {
    throw new LibCalError("usage", `Date does not exist: "${input}"`);
  }
  return input;
}

export function windowEndsOn(now = new Date()) {
  return addDays(londonDate(now), BOOKING_WINDOW_DAYS);
}

// ---------------------------------------------------------------- argument parsing

const HELP = `Newcastle University LibCal - bookable study space finder (read-only, never books)

Usage:
  node libcal-space.mjs [check] [options]

Options:
  --location <pr|philip|marjorie|walton|<lid>>   Library, default: pr (Philip Robinson)
  --date <today|tomorrow|YYYY-MM-DD>             Date, default: today (Europe/London)
  --kind <seat|room>                             seat or group study room, default: seat
  --capacity <any|3|4|6|8>                       Capacity class for --kind room, default: any
  --from <HH:MM> --to <HH:MM>                    Only show free time inside this window
  --min-minutes <N>                              Only list free windows >= N minutes, default: 30
  --json                                         Machine-readable output
  --no-names                                     Skip the resource list (one request less)
  --limit <N>                                    Show at most N rows, 0 = all
  -h, --help                                     Show this help
  -V, --version                                  Show version

Exit codes:
  0 ok | 1 bad arguments | 2 referer rejected | 3 grid parameter changed
  4 network/HTTP/parse failure | 5 date outside the 14-day booking window

Examples:
  node libcal-space.mjs --location pr --date today
  node libcal-space.mjs --location pr --date tomorrow --json
  node libcal-space.mjs --kind room --capacity 6 --date 2026-12-05
  node libcal-space.mjs --from 14:00 --to 18:00 --min-minutes 120
`;

export function parseArgs(argv) {
  const opts = {
    command: "check",
    location: "pr",
    date: "today",
    kind: "seat",
    capacity: "any",
    from: null,
    to: null,
    minMinutes: 30,
    json: false,
    noNames: false,
    limit: 0,
    help: false,
    version: false,
  };
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith("-")) opts.command = rest.shift();
  if (opts.command !== "check") {
    throw new LibCalError("usage", `Unknown command "${opts.command}" (only "check" is supported)`);
  }
  while (rest.length) {
    const flag = rest.shift();
    const need = (name) => {
      if (!rest.length) throw new LibCalError("usage", `${name} requires a value`);
      return rest.shift();
    };
    switch (flag) {
      case "--location":
      case "-l":
        opts.location = need(flag);
        break;
      case "--date":
      case "-d":
        opts.date = need(flag);
        break;
      case "--kind":
        opts.kind = need(flag);
        break;
      case "--capacity":
        opts.capacity = String(need(flag));
        break;
      case "--from":
        opts.from = need(flag);
        break;
      case "--to":
        opts.to = need(flag);
        break;
      case "--min-minutes":
        opts.minMinutes = Number(need(flag));
        break;
      case "--json":
        opts.json = true;
        break;
      case "--no-names":
        opts.noNames = true;
        break;
      case "--limit":
        opts.limit = Number(need(flag));
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-V":
      case "--version":
        opts.version = true;
        break;
      default:
        throw new LibCalError("usage", `Unknown option "${flag}" (see --help)`);
    }
  }
  if (!["seat", "room"].includes(opts.kind)) {
    throw new LibCalError("usage", `--kind accepts only seat / room, got "${opts.kind}"`);
  }
  if (!(opts.capacity in CAPACITY_CLASSES)) {
    throw new LibCalError(
      "usage",
      `--capacity accepts only ${Object.keys(CAPACITY_CLASSES).join(" / ")}, got "${opts.capacity}"`,
    );
  }
  if (!Number.isFinite(opts.minMinutes) || opts.minMinutes < 0) {
    throw new LibCalError("usage", "--min-minutes requires a non-negative number");
  }
  if (!Number.isFinite(opts.limit) || opts.limit < 0) {
    throw new LibCalError("usage", "--limit requires a non-negative number");
  }
  if (opts.from) parseHm(opts.from);
  if (opts.to) parseHm(opts.to);
  if (opts.from && opts.to && parseHm(opts.from) >= parseHm(opts.to)) {
    throw new LibCalError("usage", "--from must be earlier than --to");
  }
  return opts;
}

export function resolveLocation(input) {
  const key = String(input).trim().toLowerCase();
  if (LOCATIONS[key]) return LOCATIONS[key];
  if (/^\d+$/.test(key)) {
    const found = Object.values(LOCATIONS).find((l) => l.lid === Number(key));
    if (found) return found;
    return { lid: Number(key), name: `Location ${key}`, short: `Location ${key}` };
  }
  throw new LibCalError(
    "usage",
    `Unknown location "${input}"; use pr / philip / marjorie / walton, or a numeric lid`,
  );
}

// ---------------------------------------------------------------- HTTP

async function request(url, init, { retries = 2 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, {
        ...init,
        headers: { "User-Agent": UA, ...(init?.headers ?? {}) },
        signal: AbortSignal.timeout(20000),
      });
      const text = await res.text();
      if (res.status === 403) {
        throw new LibCalError(
          "referrer",
          "HTTP 403 Invalid Referrer: LibCal requires the Referer header; the script's request shape may be out of date (see README).",
          { status: 403, body: text.slice(0, 200) },
        );
      }
      if (res.status === 400 && /No category found/i.test(text)) {
        throw new LibCalError(
          "eid",
          'HTTP 400 "No category found": the grid endpoint expects eid=-1 (see README).',
          { status: 400, body: text.slice(0, 200) },
        );
      }
      if (!res.ok) {
        throw new LibCalError("http", `HTTP ${res.status} ${res.statusText} (${url})`, {
          status: res.status,
          body: text.slice(0, 200),
        });
      }
      return text;
    } catch (err) {
      if (err instanceof LibCalError && err.code !== "http") throw err;
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, attempt === 0 ? 500 : 1500));
      }
    }
  }
  throw new LibCalError("network", `Request failed: ${lastErr?.message ?? lastErr} (${url})`);
}

function availabilityUrl(loc, dateStr, capacityValue) {
  return `${BASE}/r/new/availability?lid=${loc.lid}&zone=0&gid=0&capacity=${capacityValue}&date=${dateStr}`;
}

export async function fetchResourceHtml(loc, dateStr, capacityValue) {
  return request(availabilityUrl(loc, dateStr, capacityValue), { method: "GET" });
}

export async function fetchGrid(loc, dateStr, { seat, capacityValue }) {
  const body = new URLSearchParams({
    lid: String(loc.lid),
    gid: "0",
    eid: "-1",
    seat: seat ? "1" : "0",
    seatId: "0",
    zone: "0",
    start: dateStr,
    end: addDays(dateStr, 1),
    pageIndex: "0",
    pageSize: String(PAGE_SIZE),
  });
  const text = await request(`${BASE}/spaces/availability/grid`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      Referer: availabilityUrl(loc, dateStr, capacityValue),
    },
    body: body.toString(),
  });
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new LibCalError("parse", "Grid response is not JSON; LibCal may have changed.");
  }
  if (!Array.isArray(data?.slots)) {
    throw new LibCalError("parse", "Grid response has no slots array; LibCal may have changed.");
  }
  return data;
}

// ---------------------------------------------------------------- resource list parsing

/** Resolve \uXXXX escapes inside JS string literals. */
function unescapeJs(text) {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

/**
 * Parse `resources.push({...})` blocks out of the availability page.
 * Both quote styles must work:
 *   seat: resources.push({ id: 'eid_178276', title: 'YourSpace\u0020SR157', ..., seatId: 178276, ... });
 *   room: resources.push({ id: "eid_30878", title: "Level\u00201\u0020SR155B", ..., eid: 30878, ... });
 * Seats are keyed by seatId, rooms by eid. Mixing them up silently shifts every name.
 */
export function parseResources(html) {
  const out = new Map();
  const re = /resources\.push\(\{([\s\S]*?)\}\);/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const blob = m[1];
    const readString = (key) => {
      const r = new RegExp(`${key}\\s*[:=]\\s*(['"])((?:\\\\.|(?!\\1).)*)\\1`);
      const hit = r.exec(blob);
      return hit ? unescapeJs(hit[2]) : null;
    };
    const readNumber = (key) => {
      const r = new RegExp(`${key}\\s*[:=]\\s*(-?\\d+)`);
      const hit = r.exec(blob);
      return hit ? Number(hit[1]) : null;
    };
    const seatId = readNumber("seatId");
    const eid = readNumber("eid");
    const id = seatId ?? eid;
    if (id === null) continue;
    const title = readString("title");
    if (!title) continue;
    out.set(id, {
      id,
      isSeat: seatId !== null,
      name: title,
      group: readString("grouping") ?? null,
      capacity: readNumber("capacity"),
    });
  }
  return out;
}

// ---------------------------------------------------------------- availability math

/** slots -> Map<itemId, Array<[startMin, endMin]>>; a slot with className is NOT bookable. */
export function collectAvailability(slots, dateStr) {
  const raw = new Map();
  for (const slot of slots) {
    if (!slot?.start || !slot?.end) continue;
    const start = parseSlotStamp(slot.start);
    if (start.date !== dateStr) continue;
    if (slot.className) continue;
    const endMinutes = slotEndMinutes(slot.start, slot.end);
    if (!raw.has(slot.itemId)) raw.set(slot.itemId, []);
    raw.get(slot.itemId).push([start.minutes, endMinutes]);
  }
  const merged = new Map();
  for (const [id, ranges] of raw) merged.set(id, mergeWindows(ranges));
  return merged;
}

/** Merge touching or overlapping ranges. */
export function mergeWindows(ranges) {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [start, end] of sorted) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) {
      if (end > last[1]) last[1] = end;
    } else {
      out.push([start, end]);
    }
  }
  return out;
}

/**
 * Trim windows: drop what already started, clamp to --from/--to, and drop windows
 * shorter than minMinutes. nowMinutes only applies when the date is today.
 */
export function filterWindows(windows, { nowMinutes = null, from = null, to = null, minMinutes = 30 } = {}) {
  const floor = nowMinutes ?? 0;
  const lower = Math.max(floor, from ?? 0);
  const upper = to ?? 1440;
  const out = [];
  for (const [start, end] of windows) {
    const s = Math.max(start, lower);
    const e = Math.min(end, upper);
    if (e - s >= Math.max(minMinutes, SLOT_MINUTES)) out.push({ start: s, end: e, minutes: e - s });
  }
  return out;
}

// ---------------------------------------------------------------- query orchestration

export async function queryAvailability(opts, now = new Date()) {
  const loc = resolveLocation(opts.location);
  const dateStr = resolveDate(opts.date, now);
  const todayStr = londonDate(now);
  const limitDateStr = windowEndsOn(now);
  if (dateStr > limitDateStr) {
    throw new LibCalError(
      "window",
      `Date not bookable yet: ${dateStr} is beyond the ${BOOKING_WINDOW_DAYS}-day booking window (bookable up to ${limitDateStr}).`,
      { date: dateStr, limit: limitDateStr },
    );
  }
  if (dateStr < todayStr) {
    throw new LibCalError("window", `Date is in the past: ${dateStr}`);
  }

  const capacityValue = opts.kind === "seat" ? -1 : CAPACITY_CLASSES[opts.capacity].value;

  // The room grid is a superset (77 spaces for Philip Robinson), so it only narrows to the
  // website's --capacity view when intersected with the resource list. Hence --no-names is
  // ignored for --kind room.
  const withNames = opts.kind === "room" ? true : !opts.noNames;

  const [resources, grid] = await Promise.all([
    withNames ? fetchResourceHtml(loc, dateStr, capacityValue).then(parseResources) : Promise.resolve(new Map()),
    fetchGrid(loc, dateStr, { seat: opts.kind === "seat", capacityValue }),
  ]);

  const availability = collectAvailability(grid.slots, dateStr);
  const isToday = dateStr === todayStr;
  const nowMinutes = isToday ? ceilToSlot(parseHm(londonTime(now))) : null;
  const fromMinutes = opts.from ? parseHm(opts.from) : null;
  const toMinutes = opts.to ? parseHm(opts.to) : null;

  const items = [];
  for (const [id, windows] of availability) {
    const meta = resources.get(id);
    if (opts.kind === "room" && resources.size > 0 && !meta) continue;
    const kept = filterWindows(windows, {
      nowMinutes,
      from: fromMinutes,
      to: toMinutes,
      minMinutes: opts.minMinutes,
    });
    if (!kept.length) continue;
    items.push({
      id,
      name: meta?.name ?? null,
      group: meta?.group ?? null,
      capacity: meta?.capacity ?? null,
      windows: kept,
      totalMinutes: kept.reduce((sum, w) => sum + w.minutes, 0),
    });
  }

  items.sort((a, b) => {
    const ga = a.group ?? "";
    const gb = b.group ?? "";
    if (ga !== gb) return ga.localeCompare(gb);
    const sa = a.windows[0].start;
    const sb = b.windows[0].start;
    if (sa !== sb) return sa - sb;
    return (a.name ?? "").localeCompare(b.name ?? "");
  });

  const observed = observedRange(grid.slots, dateStr);
  return {
    location: loc,
    date: dateStr,
    isToday,
    kind: opts.kind,
    capacity: opts.kind === "room" ? opts.capacity : null,
    generatedAt: new Date(now).toISOString(),
    windowEndsOn: limitDateStr,
    totalItems: resources.size > 0 ? resources.size : availability.size,
    availableItems: items.length,
    observed,
    opens24h: observed.first === 0 || (isToday && observed.last === 1440),
    items: opts.limit > 0 ? items.slice(0, opts.limit) : items,
  };
}

function observedRange(slots, dateStr) {
  let first = null;
  let last = null;
  for (const slot of slots ?? []) {
    if (!slot?.start || !slot?.end) continue;
    const s = parseSlotStamp(slot.start);
    if (s.date !== dateStr) continue;
    const e = slotEndMinutes(slot.start, slot.end);
    if (first === null || s.minutes < first) first = s.minutes;
    if (last === null || e > last) last = e;
  }
  return { first: first ?? 0, last: last ?? 0 };
}

// ---------------------------------------------------------------- rendering

const weekdayOf = (dateStr) => WEEKDAYS[new Date(`${dateStr}T12:00:00Z`).getUTCDay()];

const groupLabel = (group) => (group ? GROUP_LABELS[group] ?? group : "Unclassified");

const fmtWindows = (windows) =>
  windows.map((w) => `${hmOf(w.start)}-${hmOf(w.end)}`).join(", ");

export function renderTable(result) {
  const weekday = weekdayOf(result.date);
  const kindLabel =
    result.kind === "seat" ? "Single seats" : `Group study rooms (${CAPACITY_CLASSES[result.capacity].label})`;
  const lines = [];
  lines.push(`${result.location.short} | ${result.date} (${weekday}) | ${kindLabel}`);

  if (!result.items.length) {
    lines.push("  No space available in the selected window.");
  } else {
    const groups = new Map();
    for (const item of result.items) {
      const key = groupLabel(item.group);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    for (const [group, items] of groups) {
      lines.push(`[${group}] ${items.length} available`);
      const nameWidth = Math.max(...items.map((i) => displayWidth(i.name ?? `#${i.id}`)), 12);
      for (const item of items) {
        const name = item.name ?? `#${item.id}`;
        lines.push(`  ${padEndWidth(name, nameWidth)}  ${fmtWindows(item.windows)}`);
      }
    }
  }

  const total = result.totalItems || result.availableItems;
  const coverage = result.observed.last
    ? ` | service window ${hmOf(result.observed.first)}-${hmOf(result.observed.last)}`
    : "";
  lines.push(
    `Total: ${result.availableItems} available / ${total} bookable${coverage} | bookable up to ${result.windowEndsOn}`,
  );
  if (result.opens24h) lines.push("Note: this library is open 24 hours (service window reaches midnight).");
  return lines.join("\n");
}

function displayWidth(text) {
  let width = 0;
  for (const ch of text) {
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  }
  return width;
}

function padEndWidth(text, width) {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

export function renderJson(result) {
  return JSON.stringify(
    {
      location: { name: result.location.name, lid: result.location.lid },
      date: result.date,
      weekday: weekdayOf(result.date),
      kind: result.kind,
      capacity: result.capacity,
      generatedAt: result.generatedAt,
      availableItems: result.availableItems,
      totalItems: result.totalItems,
      windowEndsOn: result.windowEndsOn,
      opens24h: result.opens24h,
      observed: { first: hmOf(result.observed.first), last: hmOf(result.observed.last) },
      items: result.items.map((i) => ({
        id: i.id,
        name: i.name,
        group: i.group,
        capacity: i.capacity,
        windows: i.windows.map((w) => ({ start: hmOf(w.start), end: hmOf(w.end), minutes: w.minutes })),
      })),
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------- entry point

const EXIT = { usage: 1, referrer: 2, eid: 3, network: 4, http: 4, parse: 4, window: 5 };

/**
 * Keep the window readable when a human double-clicks the .cmd or runs the script
 * with no arguments in a terminal. Never triggers for agents/pipes (stdin is not a TTY)
 * or when arguments are given, so automation cannot hang.
 */
async function pauseIfInteractive() {
  if (process.argv.length > 2) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return;
  if (process.env.LIBCAL_NO_PAUSE === "1") return;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  process.stdout.write("\nPress Enter to close...");
  await new Promise((resolve) => {
    rl.once("line", resolve);
    rl.once("close", resolve);
  });
  rl.close();
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
    if (opts.help) {
      process.stdout.write(HELP);
      return 0;
    }
    if (opts.version) {
      process.stdout.write(`libcal-space ${VERSION}\n`);
      return 0;
    }
    const result = await queryAvailability(opts);
    process.stdout.write((opts.json ? renderJson(result) : renderTable(result)) + "\n");
    return 0;
  } catch (err) {
    if (err instanceof LibCalError) {
      process.stderr.write(`Error: ${err.message}\n`);
      return EXIT[err.code] ?? 1;
    }
    process.stderr.write(`Unexpected error: ${err?.stack ?? err}\n`);
    return 4;
  }
}

const invokePath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === invokePath) {
  const code = await main();
  // Pause on errors too, so a double-click never closes before the message is read.
  await pauseIfInteractive();
  process.exitCode = code;
}
