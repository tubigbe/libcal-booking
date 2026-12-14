// SCRIPT: REUSABLE | Purpose: pure rule date expansion and Windows scheduled-task XML for libcal.mjs | Run: imported by libcal.mjs and offline tests | Rerun: after scheduling rules change
import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { addDays, londonDate } from './libcal-space.mjs';
import { parseClock } from './libcal-rank.mjs';
import { getStateDir, newId } from './libcal-store.mjs';

export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const CANON = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_INDEX = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const XML_DAY = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };

export function parseWeekdays(value) {
  if (value == null || String(value).trim() === '') return [];
  const raw = String(value).toLowerCase().trim();
  if (raw === 'daily' || raw === 'everyday') return [...CANON];
  const out = new Set();
  for (const part of raw.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const range = /^([a-z]{3})-([a-z]{3})$/.exec(item);
    if (range) {
      if (!(range[1] in DAY_INDEX) || !(range[2] in DAY_INDEX)) throw new Error(`Unknown weekday in ${JSON.stringify(part)}`);
      let i = DAY_INDEX[range[1]];
      const end = DAY_INDEX[range[2]];
      for (let guard = 0; guard < 7; guard += 1) { out.add(WEEKDAYS[i]); if (i === end) break; i = (i + 1) % 7; }
    } else {
      if (!(item in DAY_INDEX)) throw new Error(`Unknown weekday ${JSON.stringify(item)}; use mon,tue,wed,thu,fri,sat,sun or ranges like mon-fri.`);
      out.add(item);
    }
  }
  return CANON.filter((d) => out.has(d));
}

export function weekdayOf(dateStr) { return WEEKDAYS[new Date(`${dateStr}T12:00:00Z`).getUTCDay()]; }

export function parseDateRange(text) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:\.\.(\d{4}-\d{2}-\d{2}))?$/.exec(String(text ?? '').trim());
  if (!m) throw new Error('Dates must look like YYYY-MM-DD..YYYY-MM-DD');
  for (const d of [m[1], m[2] ?? m[1]]) {
    const [y, mo, da] = d.split('-').map(Number);
    const probe = new Date(Date.UTC(y, mo - 1, da));
    if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== da) throw new Error(`Date does not exist: ${d}`);
  }
  const from = m[1], to = m[2] ?? m[1];
  if (to < from) throw new Error('End date must not be before start date.');
  return { from, to };
}

export function expandDateRange(from, to, { maxDays = 62 } = {}) {
  if (to < from) return [];
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    out.push(d);
    if (out.length > maxDays) throw new Error(`Date range is too large; limit is ${maxDays} days.`);
  }
  return out;
}

export function londonNowParts(now = new Date()) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(now);
  const get = (t) => p.find((x) => x.type === t)?.value;
  return { hour: Number(get('hour')) % 24, minute: Number(get('minute')) };
}

/** Resolve targets for one occurrence. Offsets are relative to the run's London date. */
export function expandTargetDates(rule, runDate) {
  let dates;
  if (rule.target.kind === 'dates') dates = expandDateRange(rule.target.from, rule.target.to);
  else if (rule.target.kind === 'offsets') {
    if (!Number.isInteger(rule.target.from) || !Number.isInteger(rule.target.to) || rule.target.from < 0 || rule.target.to < rule.target.from || rule.target.to > 60) throw new Error('Offsets must be integers in the range 0..60 with from <= to.');
    dates = [];
    for (let i = rule.target.from; i <= rule.target.to; i += 1) dates.push(addDays(runDate, i));
  } else throw new Error(`Unknown target kind: ${rule.target?.kind}`);
  const wanted = new Set(rule.target.weekdays ?? []);
  return [...new Set(dates)].filter((d) => d >= runDate && (!wanted.size || wanted.has(weekdayOf(d)))).sort();
}

/** Validate and normalize an automatic rule before it is written or scheduled. */
export function makeRule(input) {
  const start = parseClock(input.start);
  const end = parseClock(input.end, { allow24: true });
  if (!(end > start)) throw new Error('End time must be after start time.');
  if (end - start < 15 || end - start > 240 || start % 15 || end % 15) throw new Error('Automatic bookings must be 15-minute aligned and 15-240 minutes long.');
  if (!Array.isArray(input.rooms) || !input.rooms.length) throw new Error('Choose at least one saved favorite room for an automatic rule.');
  const rooms = input.rooms.map((r) => ({ location: Number(r.location), locationName: r.locationName ?? '', kind: r.kind ?? 'room', id: Number(r.id), name: r.name ?? `#${r.id}` }));
  const weekdays = [...new Set(input.weekdays ?? [])];
  for (const d of weekdays) if (!(d in DAY_INDEX)) throw new Error(`Unknown weekday ${d}`);
  let target;
  if (input.dates) {
    if (input.offsets) throw new Error('Use either dates or offsets, not both.');
    const { from, to } = parseDateRange(input.dates);
    expandDateRange(from, to);
    target = { kind: 'dates', from, to, weekdays };
  } else if (input.offsets) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(String(input.offsets).trim());
    if (!m) throw new Error('Offsets must look like 14 or 7-14 (days after the run date).');
    const from = Number(m[1]), to = Number(m[2] ?? m[1]);
    if (to < from || to > 60) throw new Error('Offsets must satisfy from <= to <= 60.');
    target = { kind: 'offsets', from, to, weekdays };
  } else throw new Error('Automatic rules need --dates YYYY-MM-DD..YYYY-MM-DD or --offsets A-B.');
  let trigger;
  if (input.at) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(input.at)) throw new Error('--at must be YYYY-MM-DDTHH:MM (local London time).');
    const [datePart, timePart] = input.at.split('T');
    parseDateRange(datePart); parseClock(timePart);
    trigger = { kind: 'once', at: input.at };
  } else {
    if (!input.time) throw new Error('Automatic rules need a one-off --at YYYY-MM-DDTHH:MM or recurring --time HH:MM --days mon-fri.');
    parseClock(input.time);
    const days = input.triggerDays?.length ? input.triggerDays : input.weekdays?.length ? input.weekdays : [...CANON];
    trigger = { kind: 'weekly', time: input.time, days: [...days] };
  }
  return { id: input.id ?? newId('r'), enabled: true, createdAt: input.createdAt ?? new Date().toISOString(), start: input.start, end: input.end, target, trigger, rooms, source: input.source ?? 'manual' };
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
export const taskName = (ruleId) => `LibCal-${ruleId}`;

/** Pure XML builder; no task is registered here. Boundaries are local London wall-clock times. */
export function buildTaskXml(rule, { now = new Date(), nodePath = process.execPath, entryPath, launcherPath, userId = `${process.env.USERDOMAIN || ''}\\${process.env.USERNAME || ''}`.replace(/^\\/, '') } = {}) {
  entryPath = resolve(entryPath); launcherPath = resolve(launcherPath);
  if (!rule?.trigger) throw new Error('Rule has no trigger.');
  let triggerXml;
  if (rule.trigger.kind === 'once') {
    const boundary = `${rule.trigger.at}:00`;
    triggerXml = `<TimeTrigger><StartBoundary>${xml(boundary)}</StartBoundary><Enabled>true</Enabled></TimeTrigger>`;
  } else {
    const want = new Set(rule.trigger.days ?? []);
    if (!want.size) throw new Error('Recurring trigger has no weekdays.');
    const hm = parseClock(rule.trigger.time);
    const cur = londonNowParts(now);
    let date = londonDate(now);
    for (let i = 0; i < 8; i += 1) {
      if (want.has(weekdayOf(date)) && (i > 0 || hm > cur.hour * 60 + cur.minute)) break;
      date = addDays(date, 1);
    }
    const daysXml = [...want].map((d) => `<${XML_DAY[d]} />`).join('');
    triggerXml = `<CalendarTrigger><StartBoundary>${xml(`${date}T${rule.trigger.time}:00`)}</StartBoundary><Enabled>true</Enabled><ScheduleByWeek><WeeksInterval>1</WeeksInterval><DaysOfWeek>${daysXml}</DaysOfWeek></ScheduleByWeek></CalendarTrigger>`;
  }
  const args = `"${launcherPath}" "${nodePath}" "${entryPath}" auto run "${rule.id}"`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo><Description>LibCal automatic booking rule (managed by libcal.mjs auto).</Description></RegistrationInfo>',
    `  <Triggers>${triggerXml}</Triggers>`,
    '  <Principals><Principal id="Author"><UserId>' + xml(userId) + '</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>',
    '  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowHardTerminate>true</AllowHardTerminate><StartWhenAvailable>false</StartWhenAvailable><RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable><Enabled>true</Enabled><Hidden>true</Hidden><ExecutionTimeLimit>PT1H</ExecutionTimeLimit><Priority>7</Priority></Settings>',
    `  <Actions Context="Author"><Exec><Command>${xml(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe'))}</Command><Arguments>${xml(args)}</Arguments><WorkingDirectory>${xml(resolve('.'))}</WorkingDirectory></Exec></Actions>`,
    '</Task>', ''
  ].join('\n');
}

export function registerRuleTask(rule, opts = {}) {
  const dir = opts.dir ?? getStateDir();
  const temp = join(dir, `.${taskName(rule.id)}.${process.pid}.xml`);
  const launcherPath = opts.launcherPath ?? join(import.meta.dirname, 'libcal-silent.vbs');
  const entryPath = opts.entryPath ?? join(import.meta.dirname, 'libcal.mjs');
  writeFileSync(temp, buildTaskXml(rule, { ...opts, launcherPath, entryPath }), 'utf8');
  try {
    execFileSync('schtasks.exe', ['/Create', '/TN', taskName(rule.id), '/XML', temp, '/F'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } finally { try { unlinkSync(temp); } catch { /* ignore */ } }
}

export function changeRuleTask(ruleId, action) {
  if (!['enable', 'disable', 'remove'].includes(action)) throw new Error(`Unknown task action: ${action}`);
  const args = action === 'remove' ? ['/Delete', '/TN', taskName(ruleId), '/F'] : ['/Change', '/TN', taskName(ruleId), action === 'enable' ? '/ENABLE' : '/DISABLE'];
  execFileSync('schtasks.exe', args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function nextLondonDate(now = new Date()) { return londonDate(now); }
