// SCRIPT: REUSABLE | Purpose: pure slider model, ASCII renderer and raw-key driver for PARTIAL room times | Run: imported by libcal.mjs and offline tests | Rerun: after picker UI or booking time rules change
import { emitKeypressEvents } from 'node:readline';
import { formatClock, validateRequest } from './libcal-rank.mjs';

export const SLIDER_STEP = 15;
export const SLIDER_MAX_MINUTES = 240;
const DEFAULT_CELLS = 48;

const alignUp = (m) => Math.ceil(m / SLIDER_STEP) * SLIDER_STEP;
const alignDown = (m) => Math.floor(m / SLIDER_STEP) * SLIDER_STEP;

/** Clip the room's real day windows to now (for today), snap to 15 minutes, and merge touching ranges. */
export function sliderBlocks(windows, { nowMinutes = null } = {}) {
  const floor = Number.isFinite(nowMinutes) ? Math.max(0, nowMinutes) : 0;
  const ranges = [];
  for (const w of Array.isArray(windows) ? windows : []) {
    if (!Array.isArray(w) || !Number.isFinite(w[0]) || !Number.isFinite(w[1])) continue;
    const start = alignUp(Math.max(0, w[0], floor));
    const end = alignDown(Math.min(1440, w[1]));
    if (end - start >= SLIDER_STEP) ranges.push([start, end]);
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [start, end] of ranges) {
    const last = out[out.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else out.push({ start, end });
  }
  return out;
}

/** The first selected range in a free block: overlap the original request when possible, otherwise the nearest side. */
function initialRange(block, request, maxMinutes) {
  let start;
  let end;
  if (block.end > request.start && block.start < request.end) {
    start = Math.max(block.start, request.start);
    end = Math.min(block.end, request.end);
  } else if (block.end <= request.start) {
    end = block.end;
    start = Math.max(block.start, end - maxMinutes);
  } else {
    start = block.start;
    end = Math.min(block.end, start + maxMinutes);
  }
  if (end - start > maxMinutes) end = start + maxMinutes;
  return { start, end };
}

function pickBlock(blocks, request) {
  let best = 0;
  let bestOverlap = -1;
  let bestGap = Infinity;
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    const overlap = Math.max(0, Math.min(b.end, request.end) - Math.max(b.start, request.start));
    const gap = Math.max(request.start - b.end, b.start - request.end, 0);
    const better = overlap > bestOverlap || (overlap === bestOverlap && gap < bestGap);
    if (better) { best = i; bestOverlap = overlap; bestGap = gap; }
  }
  return best;
}

/** Create the picker state for one PARTIAL room. Returns null when the room has no usable free time. */
export function createSliderState(windows, request, { nowMinutes = null, maxMinutes = SLIDER_MAX_MINUTES, blockIndex = null } = {}) {
  const req = validateRequest({ start: request.start, end: request.end });
  const blocks = sliderBlocks(windows, { nowMinutes });
  if (!blocks.length) return null;
  const cap = Number.isFinite(maxMinutes) && maxMinutes >= SLIDER_STEP ? Math.floor(maxMinutes / SLIDER_STEP) * SLIDER_STEP : SLIDER_MAX_MINUTES;
  const chosen = Number.isInteger(blockIndex) && blockIndex >= 0 && blockIndex < blocks.length ? blockIndex : pickBlock(blocks, req);
  const range = initialRange(blocks[chosen], req, cap);
  return {
    blocks, blockIndex: chosen, start: range.start, end: range.end, active: 'start',
    request: { start: req.start, end: req.end }, maxMinutes: cap,
  };
}

/** Pure reducer: move the active end by one 15-minute slot, switch handles, or switch the single active free block. */
export function adjustSlider(state, action) {
  if (!state) return state;
  if (action === 'tab') return { ...state, active: state.active === 'start' ? 'end' : 'start' };
  if (action === 'prev-block' || action === 'next-block') {
    const nextIndex = Math.max(0, Math.min(state.blocks.length - 1, state.blockIndex + (action === 'next-block' ? 1 : -1)));
    if (nextIndex === state.blockIndex) return state;
    const range = initialRange(state.blocks[nextIndex], state.request, state.maxMinutes);
    return { ...state, blockIndex: nextIndex, start: range.start, end: range.end, active: 'start' };
  }
  if (action !== 'left' && action !== 'right') return state;
  const block = state.blocks[state.blockIndex];
  const delta = action === 'left' ? -SLIDER_STEP : SLIDER_STEP;
  let start = state.start;
  let end = state.end;
  if (state.active === 'start') {
    if (delta < 0) start = Math.max(block.start, start - SLIDER_STEP, end - state.maxMinutes);
    else start = Math.min(end - SLIDER_STEP, start + SLIDER_STEP);
  } else if (delta < 0) {
    end = Math.max(start + SLIDER_STEP, end - SLIDER_STEP);
  } else {
    end = Math.min(block.end, start + state.maxMinutes, end + SLIDER_STEP);
  }
  return start === state.start && end === state.end ? state : { ...state, start, end };
}

export function formatDuration(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

export function formatMaxDuration(minutes) {
  return minutes % 60 === 0 ? `${minutes / 60}h` : formatDuration(minutes);
}

/** Plain ASCII screen body. The terminal driver redraws this in place; tests check this exact text. */
export function renderSlider(state, { space = {}, date = '', locationName = '', cells = DEFAULT_CELLS } = {}) {
  const block = state.blocks[state.blockIndex];
  const title = [locationName || space.locationName || (space.location != null ? String(space.location) : ''), space.name || 'Selected room'].filter(Boolean).join(' | ');
  const total = block.end - block.start;
  const cellOf = (minute) => Math.round(((minute - block.start) / total) * cells);
  let startCell = Math.max(0, Math.min(cells, cellOf(state.start)));
  let endCell = Math.max(0, Math.min(cells, cellOf(state.end)));
  if (endCell <= startCell) endCell = Math.min(cells, startCell + 1);
  if (endCell <= startCell) startCell = Math.max(0, endCell - 1);
  const bar = Array.from({ length: cells + 1 }, (_, i) => (i > startCell && i < endCell ? '=' : '.'));
  bar[startCell] = '[';
  bar[endCell] = ']';
  const width = cells + 1;
  const left = formatClock(block.start);
  const right = formatClock(block.end);
  const axis = left + ' '.repeat(Math.max(1, width - left.length - right.length)) + right;
  const out = [
    'Adjust your booking time',
    `  ${title}${date ? ' | ' + date : ''}`,
    `  Your original request: ${formatClock(state.request.start)}-${formatClock(state.request.end)}`,
    '',
    '  Free blocks that day (choose one; one booking cannot cross a gap):',
  ];
  state.blocks.forEach((b, i) => {
    const current = i === state.blockIndex;
    out.push(`  ${current ? '>' : ' '} ${i + 1}  ${formatClock(b.start)}-${formatClock(b.end)}${current ? '   current block' : ''}`);
  });
  out.push('');
  out.push(`  ${axis}`);
  out.push(`  ${bar.join('')}`);
  out.push(`  start: ${formatClock(state.start)}${state.active === 'start' ? ' [active]' : ''}   end: ${formatClock(state.end)}${state.active === 'end' ? ' [active]' : ''}   length: ${formatDuration(state.end - state.start)} (max ${formatMaxDuration(state.maxMinutes)})`);
  out.push('');
  out.push('  Left/Right: move the active handle by 15 min   Tab: switch start/end');
  out.push('  Up/Down: choose another free block              Enter: book this time');
  out.push('  Esc or b: back to the room list (nothing booked)');
  return out.join('\n');
}

/** Map one readline keypress to a picker action. */
export function sliderKeyAction(str, key = {}) {
  if ((key.ctrl && key.name === 'c') || str === '\u0003') return 'exit';
  const name = key.name;
  if (name === 'left' || name === 'right' || name === 'tab' || name === 'up' || name === 'down') {
    if (name === 'up') return 'prev-block';
    if (name === 'down') return 'next-block';
    return name;
  }
  if (name === 'return' || name === 'enter' || str === '\r' || str === '\n') return 'confirm';
  if (name === 'escape' || name === 'backspace' || name === 'b' || str === 'b' || str === 'B') return 'back';
  return null;
}

/** Raw-mode interactive driver. Returns { action: 'confirm', start, end } | { action: 'back' } | { action: 'exit' } | { action: 'no-free' }. */
export async function runTerminalSlider({ space, date = '', request, nowMinutes = null, locationName = '', input = process.stdin, output = process.stdout, maxMinutes = SLIDER_MAX_MINUTES } = {}) {
  let state = createSliderState(space?.windows, request, { nowMinutes, maxMinutes });
  if (!state) return { action: 'no-free' };
  if (!input || typeof input.on !== 'function' || !output || typeof output.write !== 'function') return { action: 'no-free' };
  let drawn = 0;
  const wasRaw = !!input.isRaw;
  const draw = () => {
    const text = renderSlider(state, { space, date, locationName });
    if (drawn) output.write(`\x1b[${drawn}A\r\x1b[J`);
    output.write(text + '\n');
    drawn = text.split('\n').length;
  };
  const clear = () => { if (drawn) { output.write(`\x1b[${drawn}A\r\x1b[J`); drawn = 0; } };
  return await new Promise((resolve, reject) => {
    let settled = false;
    const restore = () => {
      input.removeListener('keypress', onKey);
      clear();
      output.write('\x1b[?25h');
      try { if (typeof input.setRawMode === 'function') input.setRawMode(wasRaw); } catch { /* terminal already closed */ }
      try { if (typeof input.pause === 'function') input.pause(); } catch { /* ignore */ }
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      restore();
      resolve(result);
    };
    const onKey = (str, key) => {
      const action = sliderKeyAction(str, key || {});
      if (!action) return;
      if (action === 'confirm') { finish({ action: 'confirm', start: state.start, end: state.end }); return; }
      if (action === 'back' || action === 'exit') { finish({ action }); return; }
      const next = adjustSlider(state, action);
      if (next !== state) { state = next; draw(); }
    };
    try {
      emitKeypressEvents(input);
      if (typeof input.setRawMode === 'function') input.setRawMode(true);
      if (typeof input.resume === 'function') input.resume();
      output.write('\x1b[?25l');
      input.on('keypress', onKey);
      draw();
    } catch (err) {
      settled = true;
      try { restore(); } catch { /* ignore */ }
      reject(err);
    }
  });
}
