// SCRIPT: REUSABLE | Purpose: English help, menus and terminal rendering for the single LibCal entry | Run: imported by libcal.mjs and UI tests | Rerun: after user-facing output changes
import { formatClock } from './libcal-rank.mjs';

const line = '-';
const windowsText = (windows) => (windows?.length ? windows.map(([s, e]) => `${formatClock(s)}-${formatClock(e)}`).join(', ') : 'none');

export function renderHome() {
  return [
    'LibCal Booking - Newcastle University Library',
    '',
    '  1  Login       Save your university sign-in once in a private browser profile',
    '  2  Book        Enter a time; favorite rooms that fit come first',
    '  3  Favorites   Show / reorder / remove saved rooms',
    '  4  Formula     Show or change the L/O/P ranking weights',
    '  5  Auto        List / remove scheduled rules',
    '  6  Status      Recent bookings and scheduled runs',
    '  7  Help        Quick start and every command',
    '  q  Quit',
  ].join('\n');
}

export function renderHelp(topic = '') {
  const key = String(topic || '').toLowerCase();
  const quick = [
    'LibCal quick start (one entry for everything)',
    '',
    '  First time:',
    '    1. libcal login        Sign in to the official NCL page once; the script never sees your password.',
    '    2. libcal               Open the home menu. Choose Book, type a time, then type a row number.',
    '    3. In the results, type f 2 to save row 2 as a favorite. Favorites that fit appear first.',
    '',
    'Everyday commands:',
    '  libcal book [--date today|tomorrow|YYYY-MM-DD] --from HH:MM --to HH:MM [--select N] [--dry-run]',
    '  libcal book --kind room|seat --location pr,marjorie,walton --capacity any|3|4|6|8',
    '  libcal favorites [list | remove N | move FROM TO]',
    '  libcal formula [show | set L O P | reset]',
    '  libcal auto add        Guided scheduled rule using saved favorite rooms.',
    '  libcal auto [list | enable ID | disable ID | remove ID]',
    '  libcal status | resolve ATTEMPT_ID confirmed|not_booked | account hold|release ...',
    '  libcal setup [--locations pr,walton] [--kind room|seat] [--capacity any|3|4|6|8]',
    '  libcal login [--from-edge] | version | help [topic]',
    '',
    'How to read results:',
    '  [FULL]     covers your whole time range. Enter its row number to book it directly.',
    '  [PARTIAL]  does not cover the whole range, but still has a positive ranking score. Enter its',
    '             row number to open the time slider, even when the same list also has [FULL] rows.',
    '  [FAV]      saved favorite. Fitting favorites come first in saved order.',
    '  Scores only decide the order; they are not printed. Rooms with score 0 are hidden.',
    '  The default library is Philip Robinson. Use --location marjorie, walton or all to change it.',
    '',
    'When you pick any [PARTIAL] room:',
    '  The time slider opens for that room. Left/Right moves the active handle by 15 minutes,',
    '  Tab switches between start and end, Up/Down picks another free block that day, and Enter books.',
    '  One booking stays inside one continuous free block and can be at most 4 hours. Esc or b goes back.',
    '',
    'Moving between layers:',
    '  In the room list, type b to go back and change the date or time. Type q to quit.',
    '  An empty result list stays open: b changes the time and q exits. One back always moves one layer.',
    '',
    'Notes: times use Europe/London, 15-minute slots, max 4 hours per booking. One browser session is shared',
    'by the script. A real booking is confirmed only when the official page says Booking Confirmed.',
  ].join('\n');
  if (!key) return quick;
  const topics = {
    book: ['libcal book', '  Interactive: libcal book    then enter date (blank = today) and start/end time.', '  Direct: libcal --date tomorrow --from 10:00 --to 12:00 [--select 2]', '  Entering a [FULL] row books that room for your whole requested time.', '  Entering any [PARTIAL] row opens the time slider instead of booking, whether or not [FULL] rows are listed.', '  Slider: Left/Right moves the active handle, Tab switches start/end, Up/Down picks one free block,', '          Enter books the shown time. Each move is 15 minutes. The range must stay inside one free', '          block and cannot be longer than 4 hours. Esc or b returns to the room list without booking.', '  In the room list: f N saves a favorite, r N removes saved favorite N, m A B reorders, b changes', '                   the time, q quits. Empty results stay open: b changes the time, q exits.', '  b also goes back one layer from the date/time prompts. Old values are offered as defaults.', '  --select N books a [FULL] row without another prompt. It never shortens a [PARTIAL] room.', '  --dry-run only tests the flow. --kind, --location and --capacity override defaults for this query only.', '  Default location is PR. Use --location walton or --location pr,marjorie for more.'].join('\n'),
    login: ['libcal login', '  Opens a script-controlled Edge on the official university sign-in page when needed.', '  Type your password only in the browser. Cookies stay in Edge\'s dedicated profile.', '  --from-edge is an optional shortcut that imports an existing Edge session; close Edge first.'].join('\n'),
    favorites: ['libcal favorites', '  During book results use: f N (save), r N (remove), m FROM TO (reorder).', '  From the shell: libcal favorites remove N | move FROM TO. Indexes start at 1.', '  Identity is location + kind + id; renaming does not lose a favorite.'].join('\n'),
    formula: ['libcal formula', '  Show current weights: libcal formula', '  Set weights in L O P order: libcal formula set 0.7 0.2 0.1', '  Reset to defaults: libcal formula reset', '', '  L = longest continuous free block inside your time range', '  O = total free time inside your time range', '  P = how close other free time is to your range (0 to 1)', '  D = length of your requested time range', '  score = longest*(L/D) + total*(O/D) + near*P', '', '  FULL rooms always come first, regardless of score. Scores only sort the rest.', '  Other rooms with score <= 0 are hidden. Scores are never printed in the room list.', '  Weights must be finite numbers >= 0, and at least one must be above 0.'].join('\n'),
    auto: ['libcal auto', '  Guided: libcal auto add    (chooses rooms from your favorites, then asks when to run).', '  Direct example:', '    libcal auto add --time 07:00 --days mon-fri --offsets 14-14 --from 10:00 --to 12:00 --rooms-favorites --yes', '  One-off example:', '    libcal auto add --at 2026-12-15T07:00 --dates 2026-12-20..2026-12-24 --from 10:00 --to 12:00 --rooms-favorites --yes', '  Rules use saved favorites in the default library (PR unless changed). Add --location to choose another.', '  Rules only book saved favorite rooms that fully fit. Missed runs are not replayed.', '  Creating a rule registers a current-user Windows scheduled task; disable/remove also updates it.', '  libcal auto list | enable ID | disable ID | remove ID'].join('\n'),
    status: ['libcal status', '  Shows saved favorites, rules, recent reservations and recent automatic runs.', '  resolve ATTEMPT_ID confirmed|not_booked closes an uncertain submission after you check email.'].join('\n'),
    account: ['libcal account hold|release', '  Tell the quota planner about bookings made manually on the website:', '    libcal account hold --date YYYY-MM-DD --from HH:MM --to HH:MM [--note "..."]', '    libcal account release ATTEMPT_ID', '  These records affect local limits only; they do not modify LibCal.'].join('\n'),
  };
  if (topics[key]) return topics[key];
  if (key === 'weights') return topics.formula;
  return `No detailed help for ${JSON.stringify(topic)}.\n\n${quick}`;
}

/** Only FULL rows and non-full rows with a positive score are shown. */
export function visibleRows(rows) {
  return (rows ?? []).filter((r) => r.full || r.score > 0);
}

/** Clean machine-readable rows: no scores, internal ids or ranking breakdown. */
export function publicRows(rows) {
  return visibleRows(rows).map((r) => ({
    index: r.index,
    favorite: r.favorite,
    status: r.full ? 'FULL' : 'PARTIAL',
    location: r.space.locationName || String(r.space.location),
    name: r.space.name,
    windows: (r.space.windows ?? []).map(([s, e]) => `${formatClock(s)}-${formatClock(e)}`),
  }));
}

export function renderResults(rows, request, { locationLabel = request.locationLabel ?? 'Philip Robinson Library' } = {}) {
  const out = [`${locationLabel} | ${request.date} | ${request.formatText ?? `${request.startText ?? formatClock(request.start)}-${request.endText ?? formatClock(request.end)}`}`, ''];
  const shown = visibleRows(rows);
  if (!shown.length) {
    out.push('  No rooms to show.');
    return out.join('\n');
  }
  for (const r of shown) {
    const status = (r.full ? '[FULL]' : '[PARTIAL]').padEnd(10);
    const favorite = r.favorite ? '[FAV] ' : '';
    out.push(`${String(r.index).padStart(3)} ${status}${favorite}${r.space.locationName || r.space.location} | ${r.space.name} | free ${windowsText(r.space.windows)}`);
  }
  return out.join('\n');
}

export function renderFormula(weights) {
  return [
    'Ranking formula weights:',
    `  L (longest free block in your time range): ${weights.longest}`,
    `  O (total free time in your time range):    ${weights.total}`,
    `  P (how close nearby free time is, 0 to 1): ${weights.near}`,
    '',
    `score = ${weights.longest}*(L/D) + ${weights.total}*(O/D) + ${weights.near}*P`,
    '',
    'FULL rooms always come first. Other rooms are shown only if score > 0.',
    'Scores only sort rooms; they are never printed in the room list.',
    'Change weights in L O P order: libcal formula set 0.7 0.2 0.1',
    'Restore defaults: libcal formula reset',
  ].join('\n');
}

export function renderFavorites(favorites) {
  if (!favorites.length) return 'No favorites yet. Book a query and type f N next to a room to save it.';
  return ['Saved rooms (priority order):', ...favorites.map((f, i) => `  ${i + 1} [FAV] ${f.locationName || f.location} | ${f.name} (#${f.id}, ${f.kind})`)].join('\n');
}

export function renderStatus({ favorites = [], rules = [], reservations = [], runs = [] }) {
  const out = ['LibCal status', `  Favorites: ${favorites.length}   Rules: ${rules.length} (${rules.filter((r) => r.enabled).length} enabled)`];
  const unresolved = reservations.filter((r) => ['submitting', 'needs_review'].includes(r.state));
  if (unresolved.length) {
    out.push('', 'NEEDS ATTENTION - automatic submissions pause until resolved:');
    for (const r of unresolved) out.push(`  ${r.attemptId} | ${r.date} ${r.start}-${r.end} | ${r.name || r.id || 'booking'} | check confirmation email, then: libcal resolve ${r.attemptId} confirmed|not_booked`);
  }
  const recent = reservations.filter((r) => ['confirmed', 'submitting', 'needs_review'].includes(r.state) && !r.legacy && r.origin !== 'manual').slice(-8).reverse();
  if (recent.length) {
    out.push('', 'Recent booking attempts:');
    for (const r of recent) out.push(`  ${r.attemptId} | ${String(r.state).padEnd(12)} | ${r.date} ${r.start}-${r.end} | ${r.name || r.id || ''}${r.note ? ' | ' + r.note : ''}`);
  }
  const auto = runs.slice(-8).reverse();
  if (auto.length) {
    out.push('', 'Recent scheduled runs:');
    for (const r of auto) out.push(`  ${r.at} | rule ${r.ruleId} | ${r.status}${r.detail ? ' | ' + r.detail : ''}`);
  }
  if (!recent.length && !auto.length) out.push('', 'No booking attempts recorded yet.');
  return out.join('\n');
}

export function renderRules(rules) {
  if (!rules.length) return 'No automatic rules. Create one with: libcal auto add';
  return ['Automatic rules:', ...rules.map((r, i) => {
    const when = r.trigger.kind === 'once' ? `once at ${r.trigger.at}` : `weekly ${(r.trigger.days || []).join(',')} at ${r.trigger.time}`;
    const target = r.target.kind === 'dates' ? r.target.from === r.target.to ? r.target.from : `${r.target.from}..${r.target.to}` : `offset ${r.target.from}-${r.target.to} day(s)`;
    return `  ${i + 1} ${r.id} | ${r.enabled ? 'enabled' : 'disabled'} | ${when} | ${r.start}-${r.end} | target ${target}${r.target.weekdays?.length ? ' ' + r.target.weekdays.join(',') : ''} | rooms: ${r.rooms.map((x) => x.name).join(' > ')}`;
  })].join('\n');
}

export { windowsText, line };
