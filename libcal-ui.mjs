// SCRIPT: REUSABLE | Purpose: English help, menus and terminal rendering for the single LibCal entry | Run: imported by libcal.mjs and UI tests | Rerun: after user-facing output changes
import { formatClock } from './libcal-rank.mjs';

const line = '-';
const windowsText = (windows) => (windows?.length ? windows.map(([s, e]) => `${formatClock(s)}-${formatClock(e)}`).join(', ') : 'none');
const pct = (n) => `${Math.round(n * 100)}%`;

export function renderHome() {
  return [
    'LibCal Booking - Newcastle University Library',
    '',
    '  1  Login       Save your university sign-in once in a private browser profile',
    '  2  Book        Enter a time; favorite rooms that fit come first',
    '  3  Favorites   Show / reorder / remove saved rooms',
    '  4  Series      Try the same room(s) across several days',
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
    '  libcal book [--date today|tomorrow|YYYY-MM-DD] --from HH:MM --to HH:MM [--explain] [--select N] [--dry-run]',
    '  libcal book --kind room|seat --location pr,marjorie,walton --capacity any|3|4|6|8',
    '  libcal series --dates YYYY-MM-DD..YYYY-MM-DD --from HH:MM --to HH:MM [--weekdays mon-fri] [--rooms 1,3] [--dry-run]',
    '  libcal favorites [list | remove N | move FROM TO]',
    '  libcal auto add        Guided scheduled rule using saved favorite rooms.',
    '  libcal auto [list | enable ID | disable ID | remove ID]',
    '  libcal status | resolve ATTEMPT_ID confirmed|not_booked | account hold|release ...',
    '  libcal setup [--locations pr,walton] [--kind room|seat] [--capacity any|3|4|6|8]',
    '  libcal login [--from-edge] | version | help [topic]',
    '',
    'How to read results:',
    '  [FAV][FULL]  bookable for the whole interval; favorites come first in saved order.',
    '  [PARTIAL]    free for only part of the interval. [OUTSIDE] free nearby. [NONE] no free time.',
    '  Only FULL rows can be booked. The listed score is for choosing an alternative time, not a discount.',
    '  --explain prints L/D (longest usable share), O/D (total usable share), P (proximity), and S.',
    '',
    'Notes: times use Europe/London, 15-minute slots, max 4 hours per booking. One browser session is shared',
    'by the script. A real booking is confirmed only when the official page says Booking Confirmed.',
  ].join('\n');
  if (!key) return quick;
  const topics = {
    book: ['libcal book', '  Interactive: libcal book    then enter date (blank = today) and start/end time.', '  Direct: libcal --date tomorrow --from 10:00 --to 12:00 [--select 2]', '  --select N books that FULL row without another prompt; --dry-run only tests the flow.', '  --kind, --location and --capacity override saved defaults for this query only.'].join('\n'),
    login: ['libcal login', '  Opens a script-controlled Edge on the official university sign-in page when needed.', '  Type your password only in the browser. Cookies stay in Edge\'s dedicated profile.', '  --from-edge is an optional shortcut that imports an existing Edge session; close Edge first.'].join('\n'),
    series: ['libcal series', '  No arguments starts a guided flow. Direct flags:', '    --dates YYYY-MM-DD..YYYY-MM-DD  or  --days N', '    --from HH:MM --to HH:MM [--weekdays mon-fri] [--rooms 1,2] [--favorites] [--dry-run]', '  --rooms numbers refer to the ranked list for the first eligible date. 1,2 means try room 1 then 2.', '  Each day gets at most one booking in a series. Unavailable days are skipped and reported.'].join('\n'),
    favorites: ['libcal favorites', '  During book results use: f N (save), r N (remove), m FROM TO (reorder).', '  From the shell: libcal favorites remove N | move FROM TO. Indexes start at 1.', '  Identity is location + kind + id; renaming does not lose a favorite.'].join('\n'),
    auto: ['libcal auto', '  Guided: libcal auto add    (chooses rooms from your favorites, then asks when to run).', '  Direct example:', '    libcal auto add --time 07:00 --days mon-fri --offsets 14-14 --from 10:00 --to 12:00 --rooms-favorites --yes', '  One-off example:', '    libcal auto add --at 2026-12-15T07:00 --dates 2026-12-20..2026-12-24 --from 10:00 --to 12:00 --rooms-favorites --yes', '  Rules only book saved favorite rooms that fully fit. Missed runs are not replayed.', '  Creating a rule registers a current-user Windows scheduled task; disable/remove also updates it.', '  libcal auto list | enable ID | disable ID | remove ID'].join('\n'),
    status: ['libcal status', '  Shows saved favorites, rules, recent reservations and recent automatic runs.', '  resolve ATTEMPT_ID confirmed|not_booked closes an uncertain submission after you check email.'].join('\n'),
    account: ['libcal account hold|release', '  Tell the quota planner about bookings made manually on the website:', '    libcal account hold --date YYYY-MM-DD --from HH:MM --to HH:MM [--note "..."]', '    libcal account release ATTEMPT_ID', '  These records affect local limits only; they do not modify LibCal.'].join('\n'),
  };
  if (topics[key]) return topics[key];
  return `No detailed help for ${JSON.stringify(topic)}.\n\n${quick}`;
}

export function renderResults(rows, request, { favorites = new Set(), explain = false } = {}) {
  const out = [];
  out.push(`Newcastle University Library | ${request.date} | ${formatClock(request.start)}-${formatClock(request.end)}`);
  const full = rows.filter((r) => r.full);
  const rest = rows.filter((r) => !r.full);
  out.push(`FULL MATCHES - bookable for the whole interval (${full.length})`);
  if (!full.length) out.push('  No room is free for the entire interval.');
  for (const r of full) {
    const fav = r.favorite ? '[FAV]' : '';
    out.push(`  ${String(r.index).padStart(3)} ${fav}[FULL] ${r.space.locationName || r.space.location} | ${r.space.name} (#${r.space.id}) | free ${windowsText(r.space.windows)}`);
    if (explain) out.push(`        L/D=${pct(r.coverage)} O/D=${pct(r.overlap)} P=${r.P.toFixed(3)} S=${r.score.toFixed(4)}`);
  }
  out.push('');
  out.push(`NOT A FULL MATCH - information only; cannot book ${request.startText ?? formatClock(request.start)}-${request.endText ?? formatClock(request.end)} here (${rest.length})`);
  if (!rest.length) out.push('  Every room in this scope fits.');
  for (const r of rest) {
    const fav = r.favorite ? '[FAV]' : '';
    const tag = r.kind === 'partial' ? '[PARTIAL]' : r.kind === 'outside' ? '[OUTSIDE]' : '[NONE]';
    let why;
    if (r.kind === 'partial') why = `usable ${r.L}/${r.D ?? 0}m continuous, ${r.O}m total inside request`;
    else if (r.kind === 'outside') why = `no overlap; nearest free block gap ${r.nearestGap}m`;
    else why = 'no free time shown for this date';
    out.push(`  ${String(r.index).padStart(3)} ${fav}${tag} ${r.space.locationName || r.space.location} | ${r.space.name} (#${r.space.id}) | ${why} | score ${r.score.toFixed(4)}`);
    out.push(`        free ${windowsText(r.space.windows)}`);
    if (explain) out.push(`        S = .70*${r.coverage.toFixed(3)} + .20*${r.overlap.toFixed(3)} + .10*${r.P.toFixed(3)} = ${r.score.toFixed(4)}; shortfall ${r.shortfall}m`);
  }
  return out.join('\n');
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
