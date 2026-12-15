// SCRIPT: REUSABLE | Purpose: offline regression tests for libcal-space.mjs (no network, fixtures only) | Use: node --test test/ | Rerun: after changing the script or when LibCal changes
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  addDays,
  ceilToSlot,
  collectAvailability,
  filterWindows,
  londonDate,
  main,
  mergeWindows,
  parseArgs,
  parseResources,
  parseSlotStamp,
  renderJson,
  renderTable,
  resolveDate,
  resolveLocation,
  windowEndsOn,
  LibCalError,
} from "../libcal-space.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(join(here, "fixtures", name), "utf8");
const fixtureJson = (name) => JSON.parse(fixture(name));

// ---------------------------------------------------------------- resource list parsing

test("parseResources: seat entries use seatId as the key and decode unicode escapes", () => {
  const map = parseResources(fixture("resources-seat.html"));
  assert.ok(map.size >= 2, `expected at least 2 entries, got ${map.size}`);
  const seat = map.get(178276);
  assert.ok(seat, "178276 must exist (keyed by seatId, not eid 10968)");
  assert.equal(seat.name, "YourSpace SR157");
  assert.equal(seat.group, "Study rooms");
  assert.equal(seat.isSeat, true);
  assert.equal(map.has(10968), false, "eid must not be used as a seat key");
});

test("parseResources: room entries use eid as the key (double-quoted form)", () => {
  const map = parseResources(fixture("resources-room.html"));
  assert.ok(map.size >= 2);
  const room = map.get(30878);
  assert.ok(room, "30878 must exist (room key is eid)");
  assert.match(room.name, /SR155B/);
  assert.equal(room.isSeat, false);
  assert.equal(typeof room.capacity, "number");
});

// ---------------------------------------------------------------- merge and trim windows

test("mergeWindows: joins adjacent and overlapping ranges and keeps gaps", () => {
  assert.deepEqual(mergeWindows([[900, 930], [930, 960], [1000, 1030]]), [[900, 960], [1000, 1030]]);
  assert.deepEqual(mergeWindows([[960, 990], [900, 960]]), [[900, 990]], "unsorted input still merges");
  assert.deepEqual(mergeWindows([[900, 990], [920, 940]]), [[900, 990]], "a contained range is not counted twice");
  assert.deepEqual(mergeWindows([]), []);
});

test("collectAvailability: non-empty className means unavailable; a midnight-ending slot closes at 1440", () => {
  const slots = [
    { start: "2026-12-01 23:00:00", end: "2026-12-01 23:45:00", itemId: 1 },
    { start: "2026-12-01 23:45:00", end: "2026-12-02 00:00:00", itemId: 1 },
    { start: "2026-12-01 20:00:00", end: "2026-12-01 20:15:00", itemId: 1, className: "s-lc-eq-checkout" },
    { start: "2026-12-02 09:00:00", end: "2026-12-02 09:15:00", itemId: 2 },
  ];
  const av = collectAvailability(slots, "2026-12-01");
  assert.deepEqual(av.get(1), [[1380, 1440]], "23:00-24:00 becomes one block and leaves out the className slot");
  assert.equal(av.has(2), false, "slots from other dates are not counted");
});

test("ceilToSlot: a started slot cannot be booked -> round up to the next 15-minute mark", () => {
  assert.equal(ceilToSlot(1157), 1170); // 19:17 -> 19:30
  assert.equal(ceilToSlot(1155), 1155); // 19:15 stays the same
  assert.equal(ceilToSlot(1440), 1440);
});

test("filterWindows: drops the past, clips to from/to and keeps only enough minutes", () => {
  const wins = [[1155, 1440]];
  assert.deepEqual(filterWindows(wins, { nowMinutes: 1170, minMinutes: 30 }), [
    { start: 1170, end: 1440, minutes: 270 },
  ]);
  assert.deepEqual(filterWindows(wins, { nowMinutes: 0, from: 1200, to: 1260, minMinutes: 30 }), [
    { start: 1200, end: 1260, minutes: 60 },
  ]);
  assert.deepEqual(filterWindows([[1425, 1440]], { minMinutes: 30 }), [], "a 15-minute window is filtered out by the default minimum");
  assert.deepEqual(filterWindows([[1425, 1440]], { minMinutes: 15 }), [
    { start: 1425, end: 1440, minutes: 15 },
  ]);
  assert.deepEqual(filterWindows([[1000, 1100]], { nowMinutes: 1200 }), [], "the whole range is in the past");
});

// ---------------------------------------------------------------- dates and arguments

test("date helpers: addDays crosses months and years; today/tomorrow; 14-day window", () => {
  assert.equal(addDays("2026-11-30", 1), "2026-12-01");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  const now = new Date("2026-12-01T18:00:00Z");
  assert.equal(resolveDate("today", now), "2026-12-01");
  assert.equal(resolveDate("tomorrow", now), "2026-12-02");
  assert.equal(resolveDate("2026-12-15", now), "2026-12-15");
  assert.equal(windowEndsOn(now), "2026-12-15");
  assert.throws(() => resolveDate("2026-13-01", now), LibCalError);
  assert.throws(() => resolveDate("01/12/2026", now), LibCalError);
});

test("londonDate: date boundary follows Europe/London", () => {
  // 2026-12-01T23:30:00Z = London 23:30 (winter, UTC+0)
  assert.equal(londonDate(new Date("2026-12-01T23:30:00Z")), "2026-12-01");
  // Summer time: 2026-07-01T23:30:00Z = London next day 00:30
  assert.equal(londonDate(new Date("2026-07-01T23:30:00Z")), "2026-07-02");
});

test("parseArgs: defaults, aliases and bad input", () => {
  const d = parseArgs([]);
  assert.equal(d.command, "check");
  assert.equal(d.location, "pr");
  assert.equal(d.date, "today");
  assert.equal(d.kind, "seat");
  assert.equal(d.minMinutes, 30);

  const o = parseArgs(["--location", "walton", "--date", "tomorrow", "--kind", "room", "--capacity", "6", "--json", "--limit", "5"]);
  assert.equal(o.location, "walton");
  assert.equal(o.date, "tomorrow");
  assert.equal(o.kind, "room");
  assert.equal(o.capacity, "6");
  assert.equal(o.json, true);
  assert.equal(o.limit, 5);

  assert.throws(() => parseArgs(["--nope"]), LibCalError);
  assert.throws(() => parseArgs(["--kind", "desk"]), LibCalError);
  assert.throws(() => parseArgs(["--from", "20:00", "--to", "19:00"]), LibCalError);
  assert.throws(() => parseArgs(["--min-minutes", "-5"]), LibCalError);
  assert.throws(() => parseArgs(["delete"]), LibCalError);
});

test("resolveLocation: aliases, lid and unknown input", () => {
  assert.equal(resolveLocation("pr").lid, 940);
  assert.equal(resolveLocation("philip").lid, 940);
  assert.equal(resolveLocation("marjorie").lid, 1378);
  assert.equal(resolveLocation("walton").lid, 1629);
  assert.equal(resolveLocation("940").lid, 940);
  assert.throws(() => resolveLocation("nope"), LibCalError);
});

// ---------------------------------------------------------------- rendering

const makeResult = (over = {}) => ({
  location: { lid: 940, name: "Philip Robinson Library", short: "Philip Robinson Library" },
  date: "2026-12-01",
  isToday: true,
  kind: "seat",
  capacity: null,
  generatedAt: "2026-12-01T19:20:00.000Z",
  windowEndsOn: "2026-12-15",
  totalItems: 2,
  availableItems: 2,
  observed: { first: 1155, last: 1440 },
  opens24h: true,
  items: [
    {
      id: 178276, name: "YourSpace SR157", group: "Study rooms", capacity: 0,
      windows: [{ start: 1155, end: 1440, minutes: 285 }], totalMinutes: 285,
    },
    {
      id: 161213, name: "Study Room 427.1", group: "Study rooms", capacity: 0,
      windows: [{ start: 1155, end: 1200, minutes: 45 }, { start: 1425, end: 1440, minutes: 15 }], totalMinutes: 60,
    },
  ],
  ...over,
});

test("renderTable: English output, groups, windows, totals", () => {
  const text = renderTable(makeResult());
  assert.match(text, /Philip Robinson Library \| 2026-12-01 \(Tue\) \| Single seats/);
  assert.match(text, /\[Study rooms\] 2 available/);
  assert.match(text, /YourSpace SR157\s+19:15-24:00/);
  assert.match(text, /19:15-20:00, 23:45-24:00/);
  assert.match(text, /Total: 2 available \/ 2 bookable/);
  assert.match(text, /bookable up to 2026-12-15/);
  assert.doesNotMatch(text, /[\u4e00-\u9fff]/, "no CJK characters in human output");
});

test("renderTable: empty result is explicit", () => {
  const text = renderTable(makeResult({ items: [], availableItems: 0 }));
  assert.match(text, /No space available in the selected window\./);
});

test("renderJson: schema stable and English", () => {
  const data = JSON.parse(renderJson(makeResult()));
  assert.deepEqual(Object.keys(data), [
    "location", "date", "weekday", "kind", "capacity", "generatedAt",
    "availableItems", "totalItems", "windowEndsOn", "opens24h", "observed", "items",
  ]);
  assert.equal(data.weekday, "Tue");
  assert.equal(data.items[0].windows[0].start, "19:15");
  assert.equal(data.items[1].windows.length, 2);
});

// ---------------------------------------------------------------- real response regression

test("real grid fixture: merged ranges and availability match", () => {
  const grid = fixtureJson("grid-seat.json");
  const av = collectAvailability(grid.slots, "2026-12-01");
  assert.ok(av.size >= 1);
  for (const windows of av.values()) {
    for (const [start, end] of windows) {
      assert.ok(end > start, `window must have a positive length: ${start}-${end}`);
      assert.equal((end - start) % 15, 0, "window length should be a multiple of 15 minutes");
    }
  }
  const all = [...av.values()].flat();
  assert.ok(all.some(([, end]) => end === 1440), "must recognise the 24:00 close across midnight");
});

test("empty window fixture: windowEnd flag is set but nothing crashes", () => {
  const grid = fixtureJson("grid-empty.json");
  const av = collectAvailability(grid.slots, "2026-12-01");
  assert.equal(av.size, 0);
  assert.equal(grid.windowEnd, true);
});

// ---------------------------------------------------------------- CLI exit codes (offline)

test("main: --help -> 0", async () => {
  assert.equal(await main(["--help"]), 0);
});

test("main: --version -> 0", async () => {
  assert.equal(await main(["--version"]), 0);
});

test("main: date outside the 14-day window -> 5 (blocked before any request)", async () => {
  assert.equal(await main(["--date", "2099-01-01"]), 5);
});

test("main: bad arguments -> 1", async () => {
  assert.equal(await main(["--kind", "desk"]), 1);
});
