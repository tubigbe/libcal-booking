// SCRIPT: REUSABLE | Purpose: real LibCal bookings through local Edge; an agent call submits the booking | Use: node "D:/deepseek_harness/tools/libcal-space/libcal-book.mjs" --id 10999 --date today --start 22:00 --end 22:15 | Rerun: every booking; see --help for exit codes 2/3/5
/**
 * LibCal auto-book (writes a real reservation) - Newcastle University Library.
 *
 * Why a real browser: LibCal booking needs an authenticated NCL SAML SSO session
 * plus one-shot tokens/checksums, so plain HTTP replay is impossible. This script
 * drives the local Edge over CDP (Node 24 has a built-in WebSocket, zero npm deps).
 *
 * Why the booking step is done with page-context fetch instead of clicking:
 *   - the availability grid is colour-rendered, cells carry no text
 *   - rendered FullCalendar events hold checksums that go stale
 *     ("Sorry, the selected times have become unavailable.")
 *   - a freshly fetched /spaces/availability/grid always yields a valid checksum
 * So: fetch grid -> POST /spaces/availability/booking/add -> (optional) update end
 *     -> page's own submitPendingTimes() -> SSO / Booking Details -> Submit my Booking.
 *
 * IMPORTANT: the form page /r/new must be visited before /r/new/availability,
 * otherwise booking/add rejects the checksum even for anonymous visitors.
 *
 * Exit codes:
 *   0 ok | 1 usage | 2 login required | 3 slot unavailable / duplicate
 *   4 browser or CDP failure | 5 server rejected | 6 timeout
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, existsSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { findEdge, freePort, launchEdge, waitForDevtools, connectTab, killBrowser, sleep } from "./cdp.mjs";
import {
  acquireLock, appendLedger, readLedger, deriveReservations, hasDuplicate, checkQuota,
  unresolvedReservations, reservationState, newId, POLICY,
} from "./libcal-store.mjs";

const VERSION = "2.0.0";
const BASE = "https://newcastle-uk.libcal.com";
const TZ = "Europe/London";
const STATE_DIR = process.env.LIBCAL_STATE_DIR || join(homedir(), ".dsh", "state", "libcal-book");
const DEFAULT_PROFILE = join(STATE_DIR, "profile");
const LEDGER = join(STATE_DIR, "bookings.jsonl");
const USER_EDGE_DATA = join(process.env.LOCALAPPDATA || "", "Microsoft", "Edge", "User Data");

const LOCATIONS = { pr: 940, philip: 940, "philip-robinson": 940, marjorie: 1378, walton: 1629 };
const CAPACITY = { any: 0, "3": 1, "4": 2, "6": 3, "8": 4 };

export class BookError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "BookError";
    this.code = code;
    this.extra = extra;
  }
}

// ---------------------------------------------------------------- time

function londonDate(at = new Date()) {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const g = (t) => p.find((x) => x.type === t)?.value;
  return `${g("year")}-${g("month")}-${g("day")}`;
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function resolveDate(input, now = new Date()) {
  const today = londonDate(now);
  if (!input || input === "today") return today;
  if (input === "tomorrow") return addDays(today, 1);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) throw new BookError("usage", `--date accepts today / tomorrow / YYYY-MM-DD, got "${input}"`);
  return input;
}

function parseHm(v, label, { allow24 = false } = {}) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(v ?? ""));
  if (!m) throw new BookError("usage", `${label} must be HH:MM, got "${v}"`);
  const h = Number(m[1]), mi = Number(m[2]);
  if (mi > 59 || h > (allow24 ? 24 : 23) || (h === 24 && mi !== 0)) throw new BookError("usage", `${label} out of range: "${v}"`);
  return h * 60 + mi;
}

/** LibCal's duration dropdown uses the next calendar day's 00:00 for a booking that ends at midnight. */
export function bookingEndStamp(date, end) {
  return end === "24:00" ? `${addDays(date, 1)} 00:00:00` : `${date} ${end}:00`;
}

// ---------------------------------------------------------------- args

const HELP = `LibCal auto-book (real reservation) - drives the local Microsoft Edge over CDP.

Usage:
  # one-time: bring your Edge login state into the dedicated profile
  node libcal-book.mjs --copy-from-user-profile        (close EVERY Edge window first)

  # fallback: sign in inside a script-controlled window (opens the NCL SSO page)
  node libcal-book.mjs --login

  # verify without mutating anything
  node libcal-book.mjs --check --id <id> --date <today|tomorrow|YYYY-MM-DD> --start HH:MM

  # real booking (what the agent runs after the human picked a slot)
  node libcal-book.mjs --id <id> --date <d> --start HH:MM --end HH:MM [--json]

Options:
  --id <n>            room id (eid) or seat id from libcal-space.mjs --json items[].id
  --room <name>       alternative: exact room name, e.g. "Level 3 SR331"
  --kind <room|seat>  default room
  --location <pr|marjorie|walton|<lid>>   default pr
  --capacity <any|3|4|6|8>  page filter used to reach the room (default any)
  --json              machine-readable result
  --headed            show the browser
  --keep-alive        leave the browser running (debug)
  --profile <dir>     override dedicated profile
  --port <n>          fix the DevTools port
  -h, --help / -V, --version

Exit codes: 0 ok | 1 usage | 2 login required | 3 unavailable or duplicate
            4 browser/CDP failure | 5 server rejected | 6 timeout
`;

export function parseArgs(argv) {
  const o = {
    mode: "book", kind: "room", id: null, roomName: null, location: "pr", capacity: "any",
    date: "today", start: null, end: null, json: false, headed: false, keepAlive: false,
    profile: DEFAULT_PROFILE, port: 0, userProfile: false, help: false, version: false,
  };
  const rest = [...argv];
  while (rest.length) {
    const f = rest.shift();
    const need = (n) => { if (!rest.length) throw new BookError("usage", `${n} requires a value`); return rest.shift(); };
    switch (f) {
      case "--login": o.mode = "login"; o.headed = true; break;
      case "--copy-from-user-profile":
      case "--bootstrap-profile": o.mode = "bootstrap"; break;
      case "--use-user-profile": o.userProfile = true; break;
      case "--check": o.mode = "check"; break;
      case "--dry-run": o.mode = "dry-run"; break;
      case "--kind": o.kind = need(f); break;
      case "--id": o.id = need(f); break;
      case "--room": o.roomName = need(f); break;
      case "--location": case "-l": o.location = need(f); break;
      case "--capacity": o.capacity = String(need(f)); break;
      case "--date": case "-d": o.date = need(f); break;
      case "--start": o.start = need(f); break;
      case "--end": o.end = need(f); break;
      case "--json": o.json = true; break;
      case "--headed": o.headed = true; break;
      case "--keep-alive": o.keepAlive = true; break;
      case "--profile": o.profile = need(f); break;
      case "--port": o.port = Number(need(f)); break;
      case "-h": case "--help": o.help = true; break;
      case "-V": case "--version": o.version = true; break;
      default: throw new BookError("usage", `Unknown option "${f}" (see --help)`);
    }
  }
  if (o.help || o.version) return o;
  if (!["room", "seat"].includes(o.kind)) throw new BookError("usage", `--kind accepts room / seat, got "${o.kind}"`);
  if (!(o.capacity in CAPACITY)) throw new BookError("usage", `--capacity accepts ${Object.keys(CAPACITY).join(" / ")}`);
  const lid = LOCATIONS[String(o.location).toLowerCase()] ?? (Number.isFinite(Number(o.location)) ? Number(o.location) : null);
  if (!lid) throw new BookError("usage", `Unknown location "${o.location}"`);
  o.lid = lid;
  if (!["login", "bootstrap"].includes(o.mode)) {
    if (!o.id && !o.roomName) throw new BookError("usage", "booking needs --id <n> (or --room <name>)");
    if (o.start === null) throw new BookError("usage", "booking needs --start HH:MM");
    parseHm(o.start, "--start");
    if (o.mode !== "check") {
      if (o.end === null) throw new BookError("usage", "booking needs --end HH:MM");
      parseHm(o.end, "--end", { allow24: true });
      if (parseHm(o.end, "--end", { allow24: true }) <= parseHm(o.start, "--start")) throw new BookError("usage", "--end must be later than --start");
    }
  }
  return o;
}

// ---------------------------------------------------------------- URLs

const capValue = (o) => (o.kind === "seat" ? -1 : CAPACITY[o.capacity]);

const formUrl = (o, date) =>
  `${BASE}/r/new?lid=${o.lid}&gid=0&zone=0&capacity=${capValue(o)}&date=${date}&start=&end=`;
const availUrl = (o, date) =>
  `${BASE}/r/new/availability?lid=${o.lid}&zone=0&gid=0&capacity=${capValue(o)}&date=${date}`;

// ---------------------------------------------------------------- page scripts

const AUTH_JS = `(() => {
  const s = window.springySpaces || {};
  const logout = !!document.querySelector('a[href*="logout"]');
  const nose = /sign in|log in/i.test((document.body ? document.body.innerText : '').slice(0, 4000));
  return { patron: s.patron ?? null, hasHash: !!s.patronHash, logout, signInPrompt: nose };
})()`;
const isAuthed = (a) => !!(a && (a.patron || a.logout));

/** Runs in the page: find the resource details (room id, seat id, gid, lid) for the target slot. */
function locateJs(o, date, start) {
  return `(() => {
  const LID = ${o.lid}, KIND = ${JSON.stringify(o.kind)}, ID = ${JSON.stringify(String(o.id ?? ""))},
        NAME = ${JSON.stringify(o.roomName ?? "")}, DATE = ${JSON.stringify(date)}, START = ${JSON.stringify(start)};
  const pad = n => String(n).padStart(2, '0');
  const key = d => { const x = new Date(d); return x.getFullYear()+'-'+pad(x.getMonth()+1)+'-'+pad(x.getDate())+' '+pad(x.getHours())+':'+pad(x.getMinutes()); };
  const fc = getCurrentTimelineInstance(LID);
  if (!fc || !fc.getEvents) return { error: 'no-timeline' };
  const evs = fc.getEvents();
  for (const e of evs) {
    const k = key(e.start);
    if (k !== DATE + ' ' + START) continue;
    let r = null;
    try { r = (e.getResources ? e.getResources() : [])[0]; } catch {}
    if (!r) continue;
    const ext = r.extendedProps || {};
    const rid = KIND === 'seat' ? ext.seatId : ext.eid;
    if (ID && String(rid) !== ID) continue;
    if (!ID && NAME && String(r.title || '').trim() !== NAME) continue;
    return { ok: true, name: r.title, eid: ext.eid ?? null, seatId: ext.seatId ?? null,
             gid: ext.gid ?? null, lid: ext.lid ?? LID, start: k };
  }
  const rooms = [...new Set(evs.flatMap(e => { try { const r = e.getResources()[0]; return r ? [r.title] : []; } catch { return []; } }))];
  return { error: 'not-found', rooms: rooms.slice(0, 30) };
})()`;
}

/** End times offered by the dropdown. Used only to give a better error. */
function optionsJs() {
  return `(() => (window.pendingRoomBookings||[]).map(x => ({ id: x.id, start: String(x.start), end: String(x.end),
    options: (x.options||[]).map(o => String(o)) })))()`;
}

/**
 * Core flow: fetch a fresh grid for a new checksum, then add the slot, then optionally update its end time.
 * Every request runs inside the page, so the browser sends cookies and session state.
 */
function prepareJs(o, date, start, end, res) {
  return `(async () => {
  const LID = ${JSON.stringify(o.lid)}, KIND = ${JSON.stringify(o.kind)},
        DATE = ${JSON.stringify(date)}, START = ${JSON.stringify(start)}, END = ${JSON.stringify(end)},
        EID = ${JSON.stringify(res.eid)}, SEAT = ${JSON.stringify(res.seatId)}, GID = ${JSON.stringify(res.gid)};
  const XHR = { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' };
  const fmt = (v) => (v && typeof v.format === 'function') ? v.format('YYYY-MM-DD HH:mm:ss') : String(v);
  const post = async (url, pairs) => {
    const body = new URLSearchParams();
    for (const [k, v] of pairs) body.append(k, v);
    const r = await fetch(url, { method: 'POST', credentials: 'include', headers: XHR, body: body.toString() });
    const t = await r.text();
    try { return JSON.parse(t); } catch { return { __status: r.status, __text: t.slice(0, 240) }; }
  };

  // 1) Fetch a fresh grid.
  const grid = await post('/spaces/availability/grid', [
    ['lid', String(LID)], ['gid', '0'], ['eid', '-1'],
    ['seat', KIND === 'seat' ? '1' : '0'], ['seatId', '0'], ['zone', '0'], ['filters', ''],
    ['start', DATE], ['end', ${JSON.stringify(addDays(date, 1))}], ['bookings', '[]'],
    ['pageIndex', '0'], ['pageSize', '200'],
  ]);
  if (!Array.isArray(grid.slots)) return { error: 'grid-failed', detail: grid };

  const wantId = KIND === 'seat' ? String(SEAT) : String(EID);
  const wantStart = DATE + ' ' + START + ':00';
  const slot = grid.slots.find(s => String(s.itemId) === wantId && s.start === wantStart && !s.className);
  if (!slot) {
    const near = grid.slots.filter(s => String(s.itemId) === wantId).slice(0, 6).map(s => s.start);
    return { error: 'slot-unavailable', wanted: { id: wantId, start: wantStart }, available: near };
  }

  // 2) Add the slot to the pending cart.
  const addReq = [
    ['add[eid]', String(EID ?? '')], ['add[seat_id]', String(SEAT ?? '')], ['add[gid]', String(GID ?? '')],
    ['add[lid]', String(LID)], ['add[start]', slot.start.replace(':00:00', ':00').replace(/(:\\d\\d):00$/, '$1')],
    ['add[checksum]', slot.checksum],
    ['lid', String(LID)], ['gid', '0'], ['start', DATE], ['end', ${JSON.stringify(addDays(date, 1))}], ['bookings', '[]'],
  ];
  const add = await post('/spaces/availability/booking/add', addReq);
  if (!add || add.error || !Array.isArray(add.bookings) || !add.bookings.length) {
    return { error: 'add-rejected', detail: add };
  }
  let booking = add.bookings[0];

  // 3) If needed, change the end time through the page dropdown (updatePendingBookingDuration).
  const wantEnd = ${JSON.stringify(bookingEndStamp(date, end))};
  if (booking.end !== wantEnd) {
    try {
      if (typeof updatePendingBookingsFromData === 'function') updatePendingBookingsFromData([booking]);
      if (typeof renderPendingRoomBookings === 'function') renderPendingRoomBookings();
    } catch (err) { return { error: 'page-state-failed', detail: String(err) }; }

    const sel = [...document.querySelectorAll('select')].find(s =>
      String(s.getAttribute('data-booking')) === String(booking.id));
    if (!sel) {
      return { error: 'no-duration-select', bookingId: booking.id,
               selects: [...document.querySelectorAll('select')].map(s => ({ id: s.id, db: s.getAttribute('data-booking') })).slice(0, 8) };
    }
    const has = [...sel.options].some(o => o.value === wantEnd);
    if (!has) {
      return { error: 'end-not-offered', wanted: wantEnd,
               options: [...sel.options].map(o => o.value).slice(0, 30) };
    }
    sel.value = wantEnd;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 2500));
    const after = (window.pendingRoomBookings || [])[0] || booking;

    booking = after;
    if (fmt(after.end) !== wantEnd) {
      return { error: 'end-not-applied', wanted: wantEnd, got: fmt(after.end), bookingId: after.id };
    }
  }

  return { ok: true, booking: { id: booking.id, start: fmt(booking.start), end: fmt(booking.end),
    eid: booking.eid, seat_id: booking.seat_id } };
})()`;
}

const PICK_ANY_JS = (lid) => `(() => {
  const fc = getCurrentTimelineInstance(${lid});
  if (!fc || !fc.getEvents) return null;
  const min = Date.now() + 30 * 60 * 1000;
  for (const e of fc.getEvents()) {
    if (new Date(e.start).getTime() < min) continue;
    if (!(e.extendedProps || {}).checksum) continue;
    let r = null; try { r = (e.getResources ? e.getResources() : [])[0]; } catch {}
    if (!r || !r.extendedProps) continue;
    const ext = r.extendedProps, pad = n => String(n).padStart(2, '0'), d = new Date(e.start);
    return { eid: ext.eid ?? null, seatId: ext.seatId ?? null, gid: ext.gid ?? null,
             date: d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate()),
             start: pad(d.getHours())+':'+pad(d.getMinutes()), name: r.title };
  }
  return null;
})()`;

/**
 * Login helper: pick the first free slot from a freshly fetched grid (not cached page events, which can have stale checksums).
 * Fill gid from the page resource with the same itemId; default to Study rooms = 3026.
 */
function loginPickJs(lid, date) {
  return `(async () => {
  const XHR = { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' };
  const body = new URLSearchParams({ lid: String(${lid}), gid: '0', eid: '-1', seat: '0', seatId: '0',
    zone: '0', filters: '', start: ${JSON.stringify(date)}, end: ${JSON.stringify(addDays(date, 1))},
    bookings: '[]', pageIndex: '0', pageSize: '200' });
  const grid = await (await fetch('/spaces/availability/grid', { method: 'POST', credentials: 'include',
    headers: XHR, body: body.toString() })).json();
  if (!Array.isArray(grid.slots)) return { error: 'grid-failed' };
  const minT = Date.now() + 30 * 60 * 1000;
  const slot = grid.slots.find(s => !s.className && new Date(s.start.replace(' ', 'T')).getTime() > minT);
  if (!slot) return { error: 'no-free-slot' };

  // Fill gid and seatId from page resources. Use defaults if they are missing.
  let gid = 3026, seatId = null, eid = slot.itemId;
  try {
    const fc = getCurrentTimelineInstance(${lid});
    for (const e of (fc && fc.getEvents ? fc.getEvents() : [])) {
      let r = null; try { r = (e.getResources ? e.getResources() : [])[0]; } catch {}
      if (!r) continue;
      const ext = r.extendedProps || {};
      if (String(ext.eid) === String(slot.itemId)) { gid = ext.gid ?? gid; seatId = ext.seatId ?? null; break; }
    }
  } catch {}

  const addBody = new URLSearchParams();
  addBody.append('add[eid]', String(eid));
  addBody.append('add[seat_id]', String(seatId ?? ''));
  addBody.append('add[gid]', String(gid));
  addBody.append('add[lid]', '${lid}');
  addBody.append('add[start]', slot.start.replace(':00:00', ':00'));
  addBody.append('add[checksum]', slot.checksum);
  addBody.append('lid', '${lid}'); addBody.append('gid', '0');
  addBody.append('start', ${JSON.stringify(date)}); addBody.append('end', ${JSON.stringify(addDays(date, 1))});
  addBody.append('bookings', '[]');
  const add = await (await fetch('/spaces/availability/booking/add', { method: 'POST', credentials: 'include',
    headers: XHR, body: addBody.toString() })).json();
  if (!add || add.error || !Array.isArray(add.bookings) || !add.bookings.length) return { error: 'add-rejected', detail: add };
  const b = add.bookings[0];
  try {
    if (typeof updatePendingBookingsFromData === 'function') updatePendingBookingsFromData(add.bookings);
    if (typeof renderPendingRoomBookings === 'function') renderPendingRoomBookings();
  } catch {}
  return { ok: true, booking: { id: b.id, start: b.start, end: b.end, eid: b.eid } };
})()`;
}

const SUBMIT_JS = `(() => {
  if (typeof submitPendingTimes !== 'function') return { error: 'no-submit-fn' };
  if (!(window.pendingRoomBookings || []).length) return { error: 'empty-cart' };
  try { submitPendingTimes(); return { ok: true }; } catch (err) { return { error: String(err) }; }
})()`;

const CLEAN_JS = `(() => {
  try { if (typeof pendingBookingsBlowAwayCart === 'function') { pendingBookingsBlowAwayCart(); return 'cleared'; } } catch {}
  return 'noop';
})()`;

// ---------------------------------------------------------------- browser

function edgeRunning() {
  try {
    const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq msedge.exe", "/NH"], { encoding: "utf8" });
    return /msedge\.exe/i.test(out);
  } catch {
    return false;
  }
}

/** Run fn with one script-owned Edge. Never kills unrelated Edge processes. */
export async function withBrowser(o, fn) {
  if (o.userProfile) {
    if (edgeRunning()) throw new BookError("browser", "--use-user-profile needs every Edge window closed (Edge locks its profile).");
    o.profile = USER_EDGE_DATA;
  }
  const port = o.port || (await freePort(9333));
  const { child } = launchEdge({ profileDir: o.profile, port, headless: !o.headed });
  try {
    await waitForDevtools(port, 30000);
    return await fn({ port });
  } finally {
    if (!o.keepAlive) killBrowser(child);
  }
}

/** Open the form page, then the availability page, and wait for the grid. The order matters. */
async function openGrid(o, date, { port, headed }) {
  const cdp = await connectTab(port, formUrl(o, date));
  for (let i = 0; i < 50; i += 1) {
    await sleep(400);
    if ((await cdp.evaluate("document.readyState", { awaitPromise: false }).catch(() => "")) === "complete") break;
  }
  await sleep(1000);
  await cdp.send("Page.navigate", { url: availUrl(o, date) }).catch(() => {});
  for (let i = 0; i < 60; i += 1) {
    await sleep(400);
    const ready = await cdp
      .evaluate(`(() => ({ r: document.readyState, n: (typeof getCurrentTimelineInstance === 'function')
        ? ((getCurrentTimelineInstance(${o.lid}) || {}).getEvents ? getCurrentTimelineInstance(${o.lid}).getEvents().length : 0) : 0 }))()`)
      .catch(() => null);
    if (ready?.r === "complete" && ready.n > 0) return { cdp, events: ready.n };
  }
  throw new BookError("timeout", "availability grid did not render in time");
}

// ---------------------------------------------------------------- ledger

function ledgerAppend(rec) {
  return appendLedger(rec, STATE_DIR);
}

// ---------------------------------------------------------------- one-time bootstrap

export async function bootstrap(o) {
  if (edgeRunning()) throw new BookError("browser", "Edge is still running (background processes count). Close ALL Edge windows, then retry.");
  if (!existsSync(USER_EDGE_DATA)) throw new BookError("browser", `Edge user data not found: ${USER_EDGE_DATA}`);
  mkdirSync(join(o.profile, "Default", "Network"), { recursive: true });
  const copied = [];
  const cp = (src, dst, names) => {
    for (const n of names) {
      const s = join(src, n);
      if (!existsSync(s)) continue;
      try { copyFileSync(s, join(dst, n)); copied.push(n); }
      catch (e) { throw new BookError("browser", `Cannot copy ${n}: ${e.message}`); }
    }
  };
  cp(USER_EDGE_DATA, o.profile, ["Local State"]);
  cp(join(USER_EDGE_DATA, "Default", "Network"), join(o.profile, "Default", "Network"), ["Cookies", "Cookies-journal"]);
  cp(join(USER_EDGE_DATA, "Default"), join(o.profile, "Default"), ["Preferences"]);

  const port = await freePort(9333);
  const { child } = launchEdge({ profileDir: o.profile, port, headless: true });
  try {
    await waitForDevtools(port, 30000);
    const { cdp } = await openGrid({ ...o, kind: "room", capacity: "any" }, resolveDate(o.date), { port });
    const auth = await cdp.evaluate(AUTH_JS).catch(() => null);
    await cdp.close();
    if (isAuthed(auth)) return { ok: true, step: "bootstrap", copied, patron: auth.patron ?? "(session)", profile: o.profile };
    throw new BookError("auth", `Copied ${copied.join(", ")} but LibCal still reports anonymous (the SSO session was probably a session cookie that dies with Edge). Use --login instead.`);
  } finally {
    killBrowser(child);
  }
}

// ---------------------------------------------------------------- login

export async function login(o) {
  mkdirSync(o.profile, { recursive: true });
  return withBrowser({ ...o, headed: true }, async ({ port }) => {
    const date = resolveDate(o.date);
    const { cdp } = await openGrid({ ...o, kind: "room", capacity: "any" }, date, { port });

    const already = await cdp.evaluate(AUTH_JS).catch(() => null);
    if (isAuthed(already)) {
      await cdp.close();
      return { ok: true, patron: already.patron ?? "(session)", alreadyLoggedIn: true, profile: o.profile };
    }

    const any = await cdp.evaluate(loginPickJs(o.lid, date));
    if (!any?.ok) throw new BookError("server", `could not create a hold: ${JSON.stringify(any).slice(0, 300)}`);

    await cdp.evaluate(SUBMIT_JS);
    process.stdout.write(
      "\n============================================================\n" +
        " An Edge window is opening the Newcastle University sign-in page.\n" +
        " >>> Sign in with your NCL account in THAT window. <<<\n" +
        " The session is saved to the dedicated profile (one-time).\n" +
        "============================================================\n\n",
    );

    let patron = null;
    for (let i = 0; i < 300; i += 1) {
      await sleep(2000);
      const url = (await cdp.url().catch(() => "")) || "";
      const auth = await cdp.evaluate(AUTH_JS).catch(() => null);
      if (isAuthed(auth)) { patron = auth.patron ?? "(session)"; break; }
      const body = await cdp
        .evaluate("(() => { const m = document.querySelector('main') || document.body; return m ? m.innerText.slice(0, 1500) : ''; })()")
        .catch(() => "");
      const name = /Full Name[:\s]*\n?\s*([^\n]+)/i.exec(body)?.[1]?.trim();
      if (name) { patron = name; break; }
      if (/Booking Details/i.test(body) && /Submit my Booking/i.test(body)) { patron = "(signed in)"; break; }
      if (i % 15 === 14) process.stdout.write(`  waiting for sign-in... ${(i + 1) * 2}s\n`);
    }
    if (!patron) throw new BookError("timeout", "login was not completed within 10 minutes");

    await cdp.evaluate(CLEAN_JS).catch(() => {});
    await cdp.close();
    return { ok: true, patron, profile: o.profile };
  });
}

// ---------------------------------------------------------------- booking

/**
 * Execute one reservation on an already-open script-owned browser.
 * The caller must hold the booking lock. Used by the legacy run() below and by
 * libcal.mjs for batches sharing one Edge. A real write is recorded as submitting
 * immediately before the final button; only a confirmed page becomes confirmed.
 */
export async function runWithPort(o, { port }) {
  const startedAt = new Date().toISOString();
  const date = resolveDate(o.date);
  const attemptId = o.attemptId || newId(o.source === "auto" ? "auto" : "b");
  const mode = o.mode || "book";
  const start = o.start;
  const end = o.end ?? null;
  const base = {
    ts: startedAt, attemptId, mode, source: o.source || "interactive", kind: o.kind, id: o.id,
    room: o.roomName || null, location: o.lid, date, start, end,
  };
  const audit = (state, fields, note) => ledgerAppend({ ...base, ...fields, state, ...(note ? { note } : {}) });
  const isReal = mode !== "check" && mode !== "dry-run";

  if (isReal) {
    const records = deriveReservations(readLedger(STATE_DIR));
    const unresolved = unresolvedReservations(records);
    if (unresolved.length) {
      throw new BookError("review", `An earlier submission is unresolved (${unresolved[0].attemptId}). Check its confirmation email and run: libcal resolve ${unresolved[0].attemptId} confirmed|not_booked`);
    }
    const target = { date, start, end, id: o.id, kind: o.kind, location: o.lid };
    if (o.id && hasDuplicate(records, target)) {
      audit("failed", { ok: false, code: 3 }, "duplicate");
      throw new BookError("dup", `Already booked ${date} ${start}-${end} (${o.id}) per the local ledger.`);
    }
    const quota = checkQuota(records, date, start, end);
    if (!quota.ok) {
      audit("failed", { ok: false, code: 5 }, quota.reasons.join("; "));
      throw new BookError("server", `Local library quota does not allow this: ${quota.reasons.join("; ")}.`, { quota });
    }
  }

  return withOpenGrid(o, date, port, async (cdp) => {
    const auth = await cdp.evaluate(AUTH_JS).catch(() => null);
    if (!isAuthed(auth)) {
      audit("failed", { ok: false, code: 2 }, "auth-required");
      throw new BookError("auth", "Not signed in. Run: libcal login");
    }

    const res = await cdp.evaluate(locateJs(o, date, start));
    if (!res?.ok) {
      audit("failed", { ok: false, code: 3, res }, "locate-failed");
      throw new BookError("slot", `Slot not found: ${date} ${start} (${o.id ?? o.roomName}). ${JSON.stringify(res).slice(0, 200)}`);
    }

    if (mode === "check") {
      audit("checked", { ok: true, code: 0, name: res.name }, "check");
      return { ok: true, checkedOnly: true, patron: auth.patron ?? "(session)", name: res.name, date, start };
    }

    const actualId = o.kind === "seat" ? res.seatId : res.eid;
    if (isReal && !o.id) {
      const records = deriveReservations(readLedger(STATE_DIR));
      if (hasDuplicate(records, { date, start, end, id: actualId, kind: o.kind, location: o.lid })) {
        audit("failed", { ok: false, code: 3, id: actualId }, "duplicate");
        throw new BookError("dup", `Already booked ${date} ${start}-${end} (${actualId}) per the local ledger.`);
      }
    }

    const prep = await cdp.evaluate(prepareJs(o, date, start, end, res));
    if (!prep?.ok) {
      await cdp.evaluate(CLEAN_JS).catch(() => {});
      audit("failed", { ok: false, code: 5, prep }, "prepare-failed");
      const unavailable = prep?.error === "slot-unavailable" || prep?.error === "add-rejected";
      throw new BookError(unavailable ? "slot" : "server", `Could not hold the slot: ${JSON.stringify(prep).slice(0, 320)}`, { prep, unavailable });
    }

    if (mode === "dry-run") {
      await cdp.evaluate(CLEAN_JS).catch(() => {});
      audit("dry_run", { ok: true, code: 0, id: actualId ?? o.id, preview: prep.booking, dryRun: true, name: res.name }, "dry-run");
      return { ok: true, dryRun: true, patron: auth.patron, name: res.name, date, start, end, preview: prep.booking };
    }

    // Submit Times (and any SSO/Continue steps). The final booking is not yet submitted here.
    await cdp.evaluate(SUBMIT_JS);

    const ADVANCE = `(() => {
      const body = document.body ? document.body.innerText : '';
      if (/Booking Confirmed/i.test(body)) return { step: 'confirmed' };
      const pick = (re) => [...document.querySelectorAll('button, input[type=submit], a')].find(b => re.test((b.innerText || b.value || '').trim()));
      if (pick(/^Submit my Booking$/i)) return { step: 'ready-submit' };
      const next = pick(/^Continue$/i);
      if (next) { next.click(); return { step: 'continue-clicked' }; }
      return { step: 'waiting', url: location.href, head: body.slice(0, 160) };
    })()`;
    const CLICK_SUBMIT = `(() => {
      const pick = [...document.querySelectorAll('button, input[type=submit], a')].find(b => /^Submit my Booking$/i.test((b.innerText || b.value || '').trim()));
      if (!pick) return { ok: false };
      pick.click();
      return { ok: true };
    })()`;

    let details = null;
    let lastStep = null;
    let intentWritten = false;
    const markUncertain = (reason, last = lastStep) => {
      audit("needs_review", { ok: false, code: 6, id: actualId ?? base.id, name: res.name, lastStep: last }, reason);
      throw new BookError("review", `Booking outcome is uncertain (${reason}). Check your university email; then run: libcal resolve ${attemptId} confirmed|not_booked`, { attemptId, state: "needs_review" });
    };

    for (let i = 0; i < 75; i += 1) {
      await sleep(800);
      const url = (await cdp.url().catch(() => "")) || "";
      if (/gateway\.ncl\.ac\.uk/.test(url)) {
        if (intentWritten) markUncertain("sso-required-after-submit", "sso-required");
        audit("failed", { ok: false, code: 2, name: res.name }, "sso-required");
        throw new BookError("auth", "Run into the NCL sign-in page mid-booking; the stored session expired. Run: libcal login");
      }
      const adv = (await cdp.evaluate(ADVANCE).catch(() => null)) ?? { step: "error" };
      lastStep = adv.step;
      if (adv.step === "confirmed") {
        const body = await cdp.evaluate("document.body.innerText.slice(0, 5000)").catch(() => "");
        details = parseConfirmation(body, url);
        break;
      }
      if (adv.step === "ready-submit") {
        if (!intentWritten) {
          try {
            ledgerAppend({ ...base, id: actualId ?? base.id, name: res.name, state: "submitting", reason: "final-submit" });
            intentWritten = true;
          } catch (err) {
            throw new BookError("browser", `Cannot write the durable booking intent; nothing was submitted. ${err.message}`);
          }
          const clicked = await cdp.evaluate(CLICK_SUBMIT).catch(() => null);
          if (!clicked?.ok) markUncertain("submit-button-missing-after-intent", "submit-button-missing");
          lastStep = "submit-clicked";
        }
        // After the first click only wait for the confirmation. Never click Submit twice.
      }
    }
    if (!details) {
      if (intentWritten) markUncertain("no-confirmation-after-final-submit", lastStep);
      audit("failed", { ok: false, code: 6, name: res.name, lastStep }, "no-confirmation-before-submit");
      throw new BookError("timeout", `no "Booking Confirmed" page before final submission (last step: ${lastStep}).`);
    }
    audit("confirmed", { ok: true, code: 0, id: actualId ?? o.id, name: res.name, confirmation: details }, "booked");
    return { ok: true, attemptId, patron: auth.patron, name: res.name, id: actualId ?? o.id, date, start, end, confirmation: details, ledger: LEDGER };
  });
}

async function withOpenGrid(o, date, port, fn) {
  const { cdp } = await openGrid(o, date, { port, headed: o.headed });
  try {
    return await fn(cdp);
  } finally {
    await cdp.close().catch(() => {});
  }
}

/** Legacy single-booking API: same engine, owns the lock and one browser per call. */
export async function run(o) {
  let lock;
  try {
    lock = await acquireLock(STATE_DIR, { waitMs: 15000 });
    return await withBrowser(o, async ({ port }) => runWithPort(o, { port }));
  } catch (err) {
    if (err?.name === "StoreError") throw new BookError("browser", err.message);
    throw err;
  } finally {
    if (lock) lock.release();
  }
}

function parseConfirmation(body, url) {
  const lines = body.split(/\r?\n/).map((l) => l.trim());
  const val = (label) => {
    const i = lines.findIndex((l) => l.toLowerCase() === label.toLowerCase() + ":");
    if (i < 0) return null;
    for (let j = i + 1; j < lines.length; j += 1) if (lines[j]) return lines[j];
    return null;
  };
  const email = /email confirmation at\s+([^\s,]+@[^\s,]+)/i.exec(body)?.[1] ?? val("Email");
  return {
    location: val("Location"), floor: val("Floor"), space: val("Space"), date: val("Date"),
    time: /Time:\s*\n?\s*([0-9]{1,2}:[0-9]{2}\s*-\s*[0-9]{1,2}:[0-9]{2})/i.exec(body)?.[1] ?? null,
    name: val("Full Name"), email, url, at: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- entry

const EXIT = { usage: 1, auth: 2, slot: 3, dup: 3, browser: 4, server: 5, timeout: 6, review: 6 };

function renderHuman(r) {
  if (r.dryRun) return `DRY RUN OK\n  ${r.name}\n  ${r.date} ${r.start}-${r.end}\n  (hold created and removed; nothing booked)`;
  if (r.checkedOnly) return `CHECK OK\n  ${r.name}\n  ${r.date} ${r.start} is bookable\n  signed in as ${r.patron}`;
  const c = r.confirmation ?? {};
  return [
    "BOOKING CONFIRMED",
    `  Location : ${c.location ?? "-"}`,
    `  Floor    : ${c.floor ?? "-"}`,
    `  Space    : ${c.space ?? r.name ?? "-"}`,
    `  Date     : ${c.date ?? r.date}`,
    `  Time     : ${c.time ?? `${r.start}-${r.end}`}`,
    `  Name     : ${c.name ?? r.patron ?? "-"}`,
    "",
    "Scan the QR code on arrival (no scan-in within 20 min = auto-cancelled).",
    "Cancel from the link in the confirmation email.",
  ].join("\n");
}

export async function main(argv = process.argv.slice(2)) {
  let o;
  try {
    o = parseArgs(argv);
    if (o.help) { process.stdout.write(HELP); return 0; }
    if (o.version) { process.stdout.write(`libcal-book ${VERSION}\n`); return 0; }
    const result =
      o.mode === "bootstrap" ? await bootstrap(o)
        : o.mode === "login" ? await login(o)
          : await run(o);
    process.stdout.write((o.json ? JSON.stringify(result, null, 2) : renderHuman(result)) + "\n");
    return 0;
  } catch (err) {
    if (err instanceof BookError) { process.stderr.write(`Error: ${err.message}\n`); return EXIT[err.code] ?? 1; }
    process.stderr.write(`Unexpected error: ${err?.stack ?? err}\n`);
    return 4;
  }
}

const invokePath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === invokePath) process.exitCode = await main();
