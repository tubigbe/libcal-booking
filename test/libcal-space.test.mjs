// SCRIPT: REUSABLE | 用途: libcal-space.mjs 离线回归（不联网，全走 fixtures） | 怎么跑: node --test test/ | 何时重跑: 改脚本后、LibCal 改版后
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

// ---------------------------------------------------------------- 资源清单解析

test("parseResources：座位条目用 seatId 作键，并还原 \\uXXXX 转义", () => {
  const map = parseResources(fixture("resources-seat.html"));
  assert.ok(map.size >= 2, `至少要解析出 2 条，实际 ${map.size}`);
  const seat = map.get(178276);
  assert.ok(seat, "178276 必须存在（键是 seatId，不是 eid 10968）");
  assert.equal(seat.name, "YourSpace SR157");
  assert.equal(seat.group, "Study rooms");
  assert.equal(seat.isSeat, true);
  assert.equal(map.has(10968), false, "不能把 eid 当座位键");
});

test("parseResources：房间条目用 eid 作键（双引号写法）", () => {
  const map = parseResources(fixture("resources-room.html"));
  assert.ok(map.size >= 2);
  const room = map.get(30878);
  assert.ok(room, "30878 必须存在（房间键是 eid）");
  assert.match(room.name, /SR155B/);
  assert.equal(room.isSeat, false);
  assert.equal(typeof room.capacity, "number");
});

// ---------------------------------------------------------------- 窗口合并 / 裁剪

test("mergeWindows：相邻与重叠区间合并，断档保留", () => {
  assert.deepEqual(mergeWindows([[900, 930], [930, 960], [1000, 1030]]), [[900, 960], [1000, 1030]]);
  assert.deepEqual(mergeWindows([[960, 990], [900, 960]]), [[900, 990]], "乱序输入也要合");
  assert.deepEqual(mergeWindows([[900, 990], [920, 940]]), [[900, 990]], "被包含的区间不重复");
  assert.deepEqual(mergeWindows([]), []);
});

test("collectAvailability：className 非空 = 不可用，跨午夜末槽按 1440 收口", () => {
  const slots = [
    { start: "2026-12-01 23:00:00", end: "2026-12-01 23:45:00", itemId: 1 },
    { start: "2026-12-01 23:45:00", end: "2026-12-02 00:00:00", itemId: 1 },
    { start: "2026-12-01 20:00:00", end: "2026-12-01 20:15:00", itemId: 1, className: "s-lc-eq-checkout" },
    { start: "2026-12-02 09:00:00", end: "2026-12-02 09:15:00", itemId: 2 },
  ];
  const av = collectAvailability(slots, "2026-12-01");
  assert.deepEqual(av.get(1), [[1380, 1440]], "23:00-24:00 连成一段，且不含 className 槽");
  assert.equal(av.has(2), false, "其他日期的槽不计入");
});

test("ceilToSlot：已开始的槽不能订 → 向上取整到 15 分钟刻度", () => {
  assert.equal(ceilToSlot(1157), 1170); // 19:17 → 19:30
  assert.equal(ceilToSlot(1155), 1155); // 19:15 整点不变
  assert.equal(ceilToSlot(1440), 1440);
});

test("filterWindows：裁掉过去、按 from/to 截断、按最小时长过滤", () => {
  const wins = [[1155, 1440]];
  assert.deepEqual(filterWindows(wins, { nowMinutes: 1170, minMinutes: 30 }), [
    { start: 1170, end: 1440, minutes: 270 },
  ]);
  assert.deepEqual(filterWindows(wins, { nowMinutes: 0, from: 1200, to: 1260, minMinutes: 30 }), [
    { start: 1200, end: 1260, minutes: 60 },
  ]);
  assert.deepEqual(filterWindows([[1425, 1440]], { minMinutes: 30 }), [], "15 分钟窗口默认被过滤");
  assert.deepEqual(filterWindows([[1425, 1440]], { minMinutes: 15 }), [
    { start: 1425, end: 1440, minutes: 15 },
  ]);
  assert.deepEqual(filterWindows([[1000, 1100]], { nowMinutes: 1200 }), [], "整段已过去");
});

// ---------------------------------------------------------------- 日期 / 参数

test("日期工具：addDays 跨月跨年、today/tomorrow、14 天窗口", () => {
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

test("londonDate：跨零点按 Europe/London 判定", () => {
  // 2026-12-01T23:30:00Z = London 23:30（冬令时 UTC+0）
  assert.equal(londonDate(new Date("2026-12-01T23:30:00Z")), "2026-12-01");
  // 夏令时 2026-07-01T23:30:00Z = London 次日 00:30
  assert.equal(londonDate(new Date("2026-07-01T23:30:00Z")), "2026-07-02");
});

test("parseArgs：默认值、别名、错误输入", () => {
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

test("resolveLocation：别名、lid、未知输入", () => {
  assert.equal(resolveLocation("pr").lid, 940);
  assert.equal(resolveLocation("philip").lid, 940);
  assert.equal(resolveLocation("marjorie").lid, 1378);
  assert.equal(resolveLocation("walton").lid, 1629);
  assert.equal(resolveLocation("940").lid, 940);
  assert.throws(() => resolveLocation("nope"), LibCalError);
});

// ---------------------------------------------------------------- 渲染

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

test("renderTable：English output, groups, windows, totals", () => {
  const text = renderTable(makeResult());
  assert.match(text, /Philip Robinson Library \| 2026-12-01 \(Tue\) \| Single seats/);
  assert.match(text, /\[Study rooms\] 2 available/);
  assert.match(text, /YourSpace SR157\s+19:15-24:00/);
  assert.match(text, /19:15-20:00, 23:45-24:00/);
  assert.match(text, /Total: 2 available \/ 2 bookable/);
  assert.match(text, /bookable up to 2026-12-15/);
  assert.doesNotMatch(text, /[\u4e00-\u9fff]/, "no CJK characters in human output");
});

test("renderTable：empty result is explicit", () => {
  const text = renderTable(makeResult({ items: [], availableItems: 0 }));
  assert.match(text, /No space available in the selected window\./);
});

test("renderJson：schema stable and English", () => {
  const data = JSON.parse(renderJson(makeResult()));
  assert.deepEqual(Object.keys(data), [
    "location", "date", "weekday", "kind", "capacity", "generatedAt",
    "availableItems", "totalItems", "windowEndsOn", "opens24h", "observed", "items",
  ]);
  assert.equal(data.weekday, "Tue");
  assert.equal(data.items[0].windows[0].start, "19:15");
  assert.equal(data.items[1].windows.length, 2);
});

// ---------------------------------------------------------------- 真响应回归

test("真实网格 fixture：合并结果与可用性判定一致", () => {
  const grid = fixtureJson("grid-seat.json");
  const av = collectAvailability(grid.slots, "2026-12-01");
  assert.ok(av.size >= 1);
  for (const windows of av.values()) {
    for (const [start, end] of windows) {
      assert.ok(end > start, `窗口必须正长度：${start}-${end}`);
      assert.equal((end - start) % 15, 0, "窗口应是 15 分钟倍数");
    }
  }
  const all = [...av.values()].flat();
  assert.ok(all.some(([, end]) => end === 1440), "必须识别出跨午夜的 24:00 收口");
});

test("空窗口 fixture：windowEnd 标记但不崩", () => {
  const grid = fixtureJson("grid-empty.json");
  const av = collectAvailability(grid.slots, "2026-12-01");
  assert.equal(av.size, 0);
  assert.equal(grid.windowEnd, true);
});

// ---------------------------------------------------------------- CLI 退出码（离线）

test("main：--help → 0", async () => {
  assert.equal(await main(["--help"]), 0);
});

test("main：--version → 0", async () => {
  assert.equal(await main(["--version"]), 0);
});

test("main：date outside the 14-day window → 5 (blocked before any request)", async () => {
  assert.equal(await main(["--date", "2099-01-01"]), 5);
});

test("main：bad arguments → 1", async () => {
  assert.equal(await main(["--kind", "desk"]), 1);
});
