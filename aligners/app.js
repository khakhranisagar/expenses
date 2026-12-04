/* =====================================================================
   Aligner Tracker - app.js
   Tracks aligner wear time, breaks, and when to move to the next set.
   All data lives in localStorage on this device (key: al_state).
   ===================================================================== */
'use strict';

const STORE_KEY = 'al_state';
const NB_DISMISS_KEY = 'al_nb_dismissed';
const MIN = 60e3, HOUR = 36e5, DAY = 864e5;
const STALE_BREAK = 3 * HOUR; // ask "did you forget to resume?" after this

const REASONS = [
  { id: 'eating',   label: 'Eating',   emoji: '🍽️' },
  { id: 'drinking', label: 'Drink',    emoji: '☕' },
  { id: 'brushing', label: 'Brushing', emoji: '🪥' },
  { id: 'cleaning', label: 'Cleaning', emoji: '🫧' },
  { id: 'other',    label: 'Other',    emoji: '⏸️' }
];
const reasonOf = (id) => REASONS.find(r => r.id === id) || REASONS[REASONS.length - 1];

const DEFAULTS = {
  totalSets: 20,
  daysPerSet: 10,
  targetHours: 21,
  graceMins: 30,       // "around 21h": a day counts if within this many minutes of the goal
  rule: 'daily',       // 'daily' = every day must reach the goal, 'total' = hours across the set
  remindMins: 30,      // first break reminder
  repeatMins: 15,      // repeat while still on break
  notify: true
};

/* ------------------------------ STATE ------------------------------- */
let S = load();
let view = 'today';
let editingBreakId = null;
let switchStart = 'today';
let swReg = null;
let lastListSig = '';

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (!s || !s.set) return null;
    s.settings = Object.assign({}, DEFAULTS, s.settings);
    s.breaks = s.breaks || [];
    s.history = s.history || [];
    s.notified = s.notified || {};
    return s;
  } catch (e) { return null; }
}
function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(S)); }
  catch (e) { toast('Could not save', 'Storage is full or blocked.', 'alert'); }
}

/* ------------------------------ TIME -------------------------------- */
const sod = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const addDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
const daysBetween = (a, b) => Math.round((sod(b) - sod(a)) / DAY);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function fmtDur(ms) {
  ms = Math.max(0, ms);
  const m = Math.floor(ms / MIN);
  if (m < 60) return m + 'm';
  return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
}
function fmtTimer(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return (h ? h + ':' + pad(m) : m) + ':' + pad(sec);
}
const fmtH = (ms) => (Math.round(ms / HOUR * 10) / 10).toString().replace(/\.0$/, '') + 'h';
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDate = (t) => new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
const fmtDateLong = (t) => new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
function dayName(t) {
  const d = daysBetween(t, Date.now());
  if (d === 0) return 'Today';
  if (d === 1) return 'Yesterday';
  if (d === -1) return 'Tomorrow';
  return fmtDate(t);
}
function toLocalInput(t) {
  const d = new Date(t);
  return new Date(d.getTime() - d.getTimezoneOffset() * MIN).toISOString().slice(0, 16);
}
const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');

/* --------------------------- WEAR MATHS ----------------------------- */
const targetMs = () => S.settings.targetHours * HOUR;
const passMs = () => targetMs() - S.settings.graceMins * MIN;
const openBreak = () => S.breaks.find(b => !b.end) || null;

function breakTime(a, b, now) {
  let t = 0;
  for (const br of S.breaks) {
    const s = Math.max(br.start, a), e = Math.min(br.end || now, b);
    if (e > s) t += e - s;
  }
  return t;
}

/** Wear figures for one calendar day. Days before tracking began are assumed worn to goal. */
function dayInfo(dayStart, now = Date.now()) {
  const end = addDays(dayStart, 1);
  if (dayStart < S.trackFrom) {
    return { start: dayStart, end, assumed: true, wear: targetMs(), pass: true, breaks: [] };
  }
  if (dayStart > now) return { start: dayStart, end, future: true, wear: 0, pass: false, breaks: [] };
  const upto = Math.min(end, now);
  const wear = (upto - dayStart) - breakTime(dayStart, upto, now);
  const isToday = now < end;
  const breaks = S.breaks.filter(b => b.start < upto && (b.end || now) > dayStart);
  // Most wear still possible today if aligners go back in right now
  const possible = isToday ? wear + (end - now) : wear;
  return { start: dayStart, end, wear, isToday, possible, pass: wear >= passMs(), breaks };
}

/** Where the current set stands and when it is expected to finish. */
function setStatus(now = Date.now()) {
  const st = S.settings, set = S.set, today = sod(now);
  const need = st.daysPerSet;
  const dayNum = daysBetween(set.start, now) + 1;

  if (dayNum <= 0) {
    const lastDay = addDays(set.start, need - 1);
    return { notStarted: true, dayNum, days: [], qualifying: 0, missed: 0, ready: false, lastDay, need };
  }

  const days = [];
  let qualifying = 0, missed = 0, worn = 0;
  for (let i = 0; i < dayNum; i++) {
    const di = dayInfo(addDays(set.start, i), now);
    days.push(di);
    worn += di.wear;
    if (di.pass) qualifying++;
    else if (!di.isToday) missed++;
  }
  const todayD = days[days.length - 1];
  const todayCanPass = todayD.pass || todayD.possible >= passMs();

  let ready, lastDay, extraDays, required = 0;
  if (st.rule === 'total') {
    required = need * targetMs();
    ready = worn >= required && dayNum >= need;
    // Assume today reaches the goal if it still can, then count whole goal-days needed
    const todayProj = todayCanPass ? Math.max(todayD.wear, Math.min(targetMs(), todayD.possible)) : todayD.possible;
    const left = Math.max(0, required - (worn - todayD.wear + todayProj));
    extraDays = Math.ceil(left / targetMs() - 1e-9);
    lastDay = ready ? today : Math.max(addDays(set.start, need - 1), addDays(today, extraDays));
  } else {
    ready = qualifying >= need;
    const remaining = need - qualifying;
    extraDays = todayD.pass ? remaining : (todayCanPass ? remaining - 1 : remaining);
    lastDay = ready ? today : addDays(today, Math.max(0, extraDays));
  }
  const totalDays = daysBetween(set.start, lastDay) + 1;
  return { dayNum, days, qualifying, missed, worn, required, ready, lastDay, totalDays, need, todayD, todayCanPass };
}

/** Average wear per 24h so far in the set (today counts by the hours elapsed). */
function avgWear(ss, now = Date.now()) {
  const elapsed = now - S.set.start;
  return elapsed > 0 && ss.days.length ? ss.worn / elapsed * DAY : 0;
}

/* ------------------------------ SETUP ------------------------------- */
function initSetup() {
  $('#setup-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const set = +$('#su-set').value, total = +$('#su-total').value, day = +$('#su-day').value;
    const days = +$('#su-days').value, target = +$('#su-target').value;
    if (set > total) return toast('Check your numbers', 'Current set can\'t be higher than total sets.', 'alert');
    const now = Date.now();
    S = {
      v: 1,
      createdAt: now,
      trackFrom: sod(now),
      settings: Object.assign({}, DEFAULTS, { totalSets: total, daysPerSet: days, targetHours: target }),
      set: { number: set, start: addDays(sod(now), -(day - 1)) },
      breaks: [],
      history: [],
      notified: {}
    };
    save();
    boot();
    toast('All set', 'Tracking started. Tap “Take a break” whenever you remove your aligners.', 'good');
  });
}

/* --------------------------- BREAK ACTIONS -------------------------- */
function startBreak() {
  if (openBreak()) return;
  S.breaks.push({ id: uid(), start: Date.now(), end: null, reason: 'eating' });
  save();
  vibrate(30);
  render(true);
}

function endBreak(at = Date.now()) {
  const b = openBreak();
  if (!b) return;
  b.end = Math.max(b.start + 1000, Math.min(at, Date.now()));
  save();
  vibrate([20, 40, 20]);
  toast('Aligners back in', 'Break lasted ' + fmtDur(b.end - b.start) + '.', 'good');
  render(true);
}

function shiftBreakStart(mins) {
  const b = openBreak();
  if (!b) return;
  const prev = S.breaks.filter(x => x !== b && x.end && x.end <= b.start).sort((a, c) => c.end - a.end)[0];
  const min = prev ? prev.end : 0;
  b.start = Math.max(min, b.start - mins * MIN);
  save();
  toast('Break start moved', 'Now started at ' + fmtTime(b.start) + '.');
  render(true);
}

function discardBreak() {
  const b = openBreak();
  if (!b) return;
  S.breaks = S.breaks.filter(x => x !== b);
  save();
  render(true);
}

/* ----------------------------- RENDERING ---------------------------- */
function render(full) {
  if (!S) return;
  renderHeader();
  renderToday(full);
  if (full && view === 'history') renderHistory();
}

function renderHeader() {
  const ss = setStatus();
  $('#top-sub').textContent = ss.notStarted
    ? `Set ${S.set.number} starts ${dayName(S.set.start).toLowerCase()}`
    : `Set ${S.set.number} of ${S.settings.totalSets} · Day ${ss.dayNum}`;
  const perm = notifyPermission();
  $('#bell-dot').classList.toggle('hidden', perm === 'granted' || perm === 'unsupported');
}

function renderToday(full) {
  const now = Date.now();
  const td = dayInfo(sod(now), now);
  const ob = openBreak();
  const hero = $('#hero');
  const target = targetMs(), pass = passMs();

  // Ring
  const frac = Math.min(td.wear / target, 1);
  $('#ring-fg').style.strokeDashoffset = (540.35 * (1 - frac)).toFixed(1);
  $('#ring-value').textContent = fmtDur(td.wear);
  $('#ring-goal').textContent = 'goal ' + S.settings.targetHours + 'h';
  hero.classList.toggle('met', td.pass && !ob);
  hero.classList.toggle('onbreak', !!ob);
  hero.classList.toggle('overdue', !!ob && now - ob.start >= S.settings.remindMins * MIN);

  // State + main button
  if (ob) {
    $('#state-text').textContent = 'On break · ' + fmtTimer(now - ob.start);
    $('#btn-toggle').textContent = 'Put aligners back in';
  } else {
    $('#state-text').textContent = 'Wearing';
    $('#btn-toggle').textContent = 'Take a break';
  }
  $('#break-panel').classList.toggle('hidden', !ob);
  if (ob && full) {
    $$('#reason-chips .chip').forEach(c => c.classList.toggle('active', c.dataset.reason === ob.reason));
  }

  // Hint: how much break time is left today / latest time to put them back
  const budget = td.possible - pass; // break time still allowed today
  let hint;
  if (td.pass && !ob) {
    hint = '✓ Today\'s goal is reached. Keep them in.';
  } else if (td.pass && ob) {
    hint = 'Today\'s goal is reached, but put them back soon to keep your teeth moving.';
  } else if (budget < 0) {
    hint = '<strong>Today\'s goal is out of reach.</strong> Wear them as much as you can.' +
      (S.settings.rule === 'daily' ? ' Today won\'t count, so this set gets one more day.' : '');
  } else if (ob) {
    hint = 'Put them back by <strong>' + fmtTime(now + budget) + '</strong> to reach ' + S.settings.targetHours + 'h today.';
    if (ob.reason === 'eating' || ob.reason === 'drinking') hint += '<br>Brush or rinse before you put them back.';
  } else {
    hint = 'You can still take <strong>' + fmtDur(budget) + '</strong> of breaks today.';
  }
  $('#hint').innerHTML = hint;

  // Stale break banner
  const stale = ob && now - ob.start > STALE_BREAK;
  $('#stale-banner').classList.toggle('hidden', !stale);
  if (stale) $('#stale-text').textContent = `Your aligners have been out for ${fmtDur(now - ob.start)}. Did you forget to tap “Put aligners back in”?`;

  // Notification banner
  const perm = notifyPermission();
  const dismissed = localStorage.getItem(NB_DISMISS_KEY) === '1';
  $('#notify-banner').classList.toggle('hidden', perm !== 'default' || dismissed || !S.settings.notify);
  $('#nb-mins').textContent = S.settings.remindMins;

  renderSetCard(now);
  renderTreatment(now);

  // Today's breaks list: rebuild only when it changed (or each minute for the live row)
  const sig = JSON.stringify(td.breaks.map(b => [b.id, b.start, b.end, b.reason])) + Math.floor(now / MIN);
  if (full || sig !== lastListSig) {
    lastListSig = sig;
    renderBreakList($('#today-breaks'), td.breaks.slice().sort((a, b) => b.start - a.start), 'No breaks yet today. 💪');
  }
}

function renderSetCard(now) {
  const ss = setStatus(now);
  const st = S.settings;
  const last = S.set.number >= st.totalSets;
  $('#set-title').textContent = `Set ${S.set.number} of ${st.totalSets}`;

  const dayBadge = $('#set-day');
  if (ss.notStarted) {
    dayBadge.textContent = 'Starts ' + dayName(S.set.start).toLowerCase();
    dayBadge.className = 'badge';
  } else {
    dayBadge.textContent = ss.dayNum > ss.need ? `Day ${ss.dayNum} · extended` : `Day ${ss.dayNum} of ${ss.need}`;
    dayBadge.className = 'badge' + (ss.ready ? ' ok' : ss.dayNum > ss.need ? ' warn' : '');
  }

  // Dots: one per expected day
  const total = Math.max(ss.need, ss.totalDays || ss.need);
  let dots = '';
  for (let i = 0; i < total; i++) {
    const d = ss.days[i];
    let cls = 'd';
    if (d) cls += d.assumed ? ' assumed' : d.isToday ? (' today' + (d.pass ? ' pass' : '')) : d.pass ? ' pass' : ' miss';
    const title = d ? `Day ${i + 1}: ${d.assumed ? 'before tracking' : fmtDur(d.wear)}` : `Day ${i + 1}`;
    dots += `<span class="${cls}" title="${title}"></span>`;
  }
  $('#set-dots').innerHTML = dots;

  const line = $('#set-line'), extra = $('#set-extra');
  extra.classList.add('hidden');
  if (ss.notStarted) {
    line.innerHTML = `Day 1 begins <strong>${dayName(S.set.start).toLowerCase()}</strong>. Planned switch: <strong>${fmtDate(ss.lastDay)}</strong>.`;
  } else if (ss.ready) {
    line.innerHTML = last
      ? '🎉 <strong>Final set complete!</strong> Check with your orthodontist about retainers.'
      : `🎉 <strong>Ready for set ${S.set.number + 1}.</strong> You've had ${ss.qualifying} good days.`;
  } else if (st.rule === 'total') {
    line.innerHTML = `<strong>${fmtH(ss.worn)}</strong> of ${fmtH(ss.required)} worn. Expected switch: <strong>${dayName(ss.lastDay)}</strong>, in the evening.`;
  } else {
    const left = ss.need - ss.qualifying;
    line.innerHTML = `<strong>${ss.qualifying} of ${ss.need}</strong> good days. ${plural(left, 'more day')} needed. Expected switch: <strong>${dayName(ss.lastDay)}</strong>, in the evening.`;
  }
  if (!ss.notStarted && ss.missed > 0 && st.rule === 'daily') {
    extra.textContent = `${plural(ss.missed, 'day')} under ${st.targetHours}h didn't count, so this set takes ${plural(ss.missed, 'extra day')}.`;
    extra.classList.remove('hidden');
  }

  const sw = $('#btn-switch');
  sw.classList.toggle('hidden', !ss.ready || last);
  sw.textContent = `Switch to set ${S.set.number + 1}`;
  $('#btn-switch-early').classList.toggle('hidden', ss.ready || last);
}

function renderTreatment(now) {
  const st = S.settings, ss = setStatus(now);
  const done = (S.set.number - 1) + (ss.ready ? 1 : Math.min(ss.qualifying || 0, st.daysPerSet) / st.daysPerSet);
  const pct = Math.min(100, Math.round(done / st.totalSets * 100));
  $('#tr-bar').style.width = pct + '%';
  $('#tr-pct').textContent = pct + '%';
  const finish = addDays(ss.lastDay, (st.totalSets - S.set.number) * st.daysPerSet);
  const setsLeft = st.totalSets - S.set.number;
  $('#tr-line').innerHTML = setsLeft > 0
    ? `${plural(setsLeft, 'set')} after this one. Estimated finish: <strong>${fmtDateLong(finish)}</strong>.`
    : `This is your last set. Estimated finish: <strong>${fmtDateLong(finish)}</strong>.`;
}

function renderBreakList(el, breaks, emptyText) {
  const now = Date.now();
  if (!breaks.length) { el.innerHTML = `<p class="empty">${emptyText}</p>`; return; }
  el.innerHTML = breaks.map(b => {
    const r = reasonOf(b.reason);
    const live = !b.end;
    const range = fmtTime(b.start) + ' – ' + (live ? 'now' : fmtTime(b.end));
    return `<button class="row" data-break="${b.id}">
      <span class="row-emoji">${r.emoji}</span>
      <span class="row-main"><p>${r.label}</p><small>${range}</small></span>
      <span class="row-amt${live ? ' live' : ''}">${fmtDur((b.end || now) - b.start)}</span>
    </button>`;
  }).join('');
}

/* ------------------------------ HISTORY ----------------------------- */
function renderHistory() {
  const now = Date.now(), today = sod(now);
  const pass = passMs();

  // Last 7 complete+today days that were tracked
  const last7 = [];
  for (let i = 6; i >= 0; i--) {
    const ds = addDays(today, -i);
    if (ds >= S.trackFrom) last7.push(dayInfo(ds, now));
  }
  const complete = last7.filter(d => !d.isToday);
  const avgBase = complete.length ? complete : last7;
  const avg = avgBase.reduce((s, d) => s + d.wear, 0) / Math.max(avgBase.length, 1);
  $('#st-avg').textContent = avgBase.length ? fmtDur(avg) : '–';
  $('#st-met').textContent = last7.length ? `${last7.filter(d => d.pass).length} / ${last7.length}` : '–';

  // Streak: consecutive goal days back from today (today counts only if already met)
  let streak = 0;
  for (let i = 0; ; i++) {
    const ds = addDays(today, -i);
    if (ds < S.trackFrom) break;
    const d = dayInfo(ds, now);
    if (d.isToday && !d.pass) continue;
    if (!d.pass) break;
    streak++;
    if (i > 400) break;
  }
  $('#st-streak').textContent = plural(streak, 'day');
  const brCount = last7.reduce((s, d) => s + d.breaks.length, 0);
  $('#st-breaks').textContent = last7.length ? (Math.round(brCount / last7.length * 10) / 10).toString() : '–';

  // 14-day chart
  $('#chart-goal').textContent = 'goal ' + S.settings.targetHours + 'h';
  let bars = `<div class="goal-line" style="bottom:calc(34px + (100% - 34px) * ${(S.settings.targetHours / 24).toFixed(3)})"></div>`;
  for (let i = 13; i >= 0; i--) {
    const ds = addDays(today, -i);
    const d = ds >= S.trackFrom ? dayInfo(ds, now) : null;
    const h = d ? Math.max(2, d.wear / DAY * 100) : 2;
    const cls = !d ? 'none' : (d.pass ? 'pass' : '') + (d.isToday ? ' today' : '');
    const label = new Date(ds).toLocaleDateString([], { weekday: 'narrow' }) + '<br>' + new Date(ds).getDate();
    bars += `<div class="bar-col" title="${fmtDate(ds)}: ${d ? fmtDur(d.wear) : 'no data'}">
      ${d ? `<span class="bar-val">${Math.floor(d.wear / HOUR)}</span>` : ''}
      <div class="bar ${cls}" style="height:calc((100% - 14px) * ${(h / 100).toFixed(3)})"></div>
      <span class="bar-label">${label}</span></div>`;
  }
  $('#chart').innerHTML = bars;

  // Reasons (last 7 days)
  const from = addDays(today, -6);
  const byReason = {};
  S.breaks.forEach(b => {
    const s = Math.max(b.start, from), e = b.end || now;
    if (e > s) byReason[b.reason] = (byReason[b.reason] || 0) + (e - s);
  });
  const maxR = Math.max(1, ...Object.values(byReason));
  const rows = REASONS.filter(r => byReason[r.id]).sort((a, b) => byReason[b.id] - byReason[a.id]);
  $('#reasons').innerHTML = rows.length ? rows.map(r => `
    <div class="reason-row"><span>${r.emoji} ${r.label}</span>
      <div class="reason-track"><div style="width:${(byReason[r.id] / maxR * 100).toFixed(1)}%"></div></div>
      <span>${fmtDur(byReason[r.id])}</span></div>`).join('')
    : '<p class="empty">No breaks in the last 7 days.</p>';

  // Set history
  const ss = setStatus(now);
  const cur = `<div class="row"><span class="row-emoji">🦷</span><span class="row-main"><p>Set ${S.set.number} (current)</p>
    <small>Since ${fmtDate(S.set.start)}</small></span><span class="row-amt">${ss.notStarted ? '–' : 'Day ' + ss.dayNum}</span></div>`;
  $('#set-history').innerHTML = cur + S.history.slice().reverse().map(h => `
    <div class="row"><span class="row-emoji">✅</span><span class="row-main"><p>Set ${h.number}</p>
      <small>${fmtDate(h.start)} – ${fmtDate(h.end)} · ${plural(h.days, 'day')}</small></span>
      <span class="row-amt">${h.avgWear ? fmtDur(h.avgWear) + '/day' : ''}</span></div>`).join('');

  // Break log grouped by day
  let log = '';
  for (let i = 0; i < 7; i++) {
    const ds = addDays(today, -i), de = addDays(ds, 1);
    const list = S.breaks.filter(b => b.start >= ds && b.start < de).sort((a, b) => b.start - a.start);
    if (!list.length) continue;
    const di = ds >= S.trackFrom ? dayInfo(ds, now) : null;
    log += `<p class="day-head">${dayName(ds)}${di ? ' · ' + fmtDur(di.wear) + ' worn' : ''}</p><div class="list" data-log="${ds}"></div>`;
  }
  $('#break-log').innerHTML = log || '<p class="empty">No breaks logged yet.</p>';
  $$('#break-log [data-log]').forEach(el => {
    const ds = +el.dataset.log, de = addDays(ds, 1);
    renderBreakList(el, S.breaks.filter(b => b.start >= ds && b.start < de).sort((a, b) => b.start - a.start), '');
  });
}

/* ------------------------------ SETTINGS ---------------------------- */
function fillSettings() {
  const st = S.settings, ss = setStatus();
  $('#cs-set').value = S.set.number;
  $('#cs-day').value = Math.max(1, ss.dayNum);
  $('#pl-total').value = st.totalSets;
  $('#pl-days').value = st.daysPerSet;
  $('#pl-target').value = st.targetHours;
  $('#pl-grace').value = st.graceMins;
  $('#pl-rule').value = st.rule;
  $('#nt-first').value = st.remindMins;
  $('#nt-repeat').value = st.repeatMins;
  $('#nt-on').checked = st.notify;
  ruleHelp();
  renderNotifyStatus();
}

function ruleHelp() {
  const st = S.settings;
  const r = $('#pl-rule').value;
  const days = +$('#pl-days').value || st.daysPerSet, tgt = +$('#pl-target').value || st.targetHours;
  $('#rule-help').textContent = r === 'daily'
    ? `A day counts when you wear them ${tgt}h (minus the grace time). A set is done after ${days} counted days, so each short day adds one more day.`
    : `A set is done once you have worn them ${days} × ${tgt}h = ${days * tgt}h in total, and at least ${days} days have passed. A short day can be made up later.`;
}

function initSettings() {
  $('#form-current').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = +$('#cs-set').value, d = +$('#cs-day').value;
    if (n > S.settings.totalSets) return toast('Check the set number', 'It is higher than your total sets.', 'alert');
    S.set.number = n;
    S.set.start = addDays(sod(Date.now()), -(d - 1));
    clearSetNotices();
    save(); render(true);
    toast('Updated', `Set ${n}, day ${d}.`, 'good');
  });

  $('#form-plan').addEventListener('submit', (e) => {
    e.preventDefault();
    Object.assign(S.settings, {
      totalSets: +$('#pl-total').value,
      daysPerSet: +$('#pl-days').value,
      targetHours: +$('#pl-target').value,
      graceMins: +$('#pl-grace').value,
      rule: $('#pl-rule').value
    });
    if (S.set.number > S.settings.totalSets) S.settings.totalSets = S.set.number;
    save(); render(true); fillSettings();
    toast('Plan saved', '', 'good');
  });
  ['#pl-rule', '#pl-days', '#pl-target'].forEach(s => $(s).addEventListener('input', ruleHelp));

  $('#form-notify').addEventListener('submit', (e) => {
    e.preventDefault();
    S.settings.remindMins = Math.max(5, +$('#nt-first').value);
    S.settings.repeatMins = Math.max(5, +$('#nt-repeat').value);
    S.settings.notify = $('#nt-on').checked;
    save(); render(true);
    toast('Reminders saved', '', 'good');
  });
  $('#nt-enable').addEventListener('click', requestNotify);
  $('#nt-test').addEventListener('click', () => {
    notify('Test reminder', 'This is how break reminders will look.', { tag: 'test', force: true });
  });

  $('#btn-ics').addEventListener('click', downloadIcs);
  $('#btn-export').addEventListener('click', exportData);
  $('#btn-import').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', importData);
  $('#btn-reset').addEventListener('click', () => {
    if (!confirm('Erase all aligner data on this device? This cannot be undone. Export a backup first if you want to keep it.')) return;
    localStorage.removeItem(STORE_KEY);
    location.reload();
  });
}

function clearSetNotices() {
  Object.keys(S.notified).forEach(k => { if (k.startsWith('ready:')) delete S.notified[k]; });
}

/* ------------------------------ SWITCH SET -------------------------- */
function openSwitch(early) {
  const ss = setStatus();
  const next = S.set.number + 1;
  $('#ms-title').textContent = `Switch to set ${next}`;
  const avg = avgWear(ss);
  $('#ms-summary').innerHTML = ss.notStarted ? `Set ${S.set.number} hasn't started yet.` :
    `Set ${S.set.number}: <strong>${plural(ss.dayNum, 'day')}</strong>, ${ss.qualifying} counted, average <strong>${fmtDur(avg)}</strong> a day.`;
  const warn = $('#ms-warning');
  warn.classList.toggle('hidden', !early);
  if (early) warn.textContent = `You haven't finished this set yet (${ss.qualifying} of ${ss.need} days). Switching early can make the next set fit poorly. Only do this if your orthodontist told you to.`;
  switchStart = new Date().getHours() >= 18 ? 'tomorrow' : 'today';
  $$('#ms-start .chip').forEach(c => c.classList.toggle('active', c.dataset.start === switchStart));
  openModal('#modal-switch');
}

function confirmSwitch() {
  const now = Date.now(), ss = setStatus(now);
  S.history.push({
    number: S.set.number,
    start: S.set.start,
    end: now,
    days: Math.max(ss.dayNum, 0),
    counted: ss.qualifying,
    avgWear: Math.round(avgWear(ss))
  });
  S.set = { number: S.set.number + 1, start: switchStart === 'tomorrow' ? addDays(sod(now), 1) : sod(now) };
  clearSetNotices();
  save();
  closeModals();
  render(true);
  toast(`Set ${S.set.number} 🎉`, switchStart === 'tomorrow' ? 'Day 1 starts tomorrow.' : 'Day 1 starts today.', 'good');
}

/* ----------------------------- BREAK EDITOR ------------------------- */
function openBreakEditor(id) {
  editingBreakId = id;
  const b = id ? S.breaks.find(x => x.id === id) : null;
  const now = Date.now();
  $('#mb-title').textContent = b ? 'Edit break' : 'Add missed break';
  $('#mb-start').value = toLocalInput(b ? b.start : now - 30 * MIN);
  $('#mb-end').value = b ? (b.end ? toLocalInput(b.end) : '') : toLocalInput(now);
  $('#mb-start').max = $('#mb-end').max = toLocalInput(now);
  $('#mb-delete').classList.toggle('hidden', !b);
  $('#mb-end-help').classList.toggle('hidden', !(b && !b.end));
  $('#mb-error').classList.add('hidden');
  const reason = b ? b.reason : 'eating';
  $('#mb-reasons').innerHTML = REASONS.map(r =>
    `<button type="button" class="chip${r.id === reason ? ' active' : ''}" data-reason="${r.id}">${r.emoji} ${r.label}</button>`).join('');
  openModal('#modal-break');
}

function saveBreak(e) {
  e.preventDefault();
  const now = Date.now();
  const start = new Date($('#mb-start').value).getTime();
  const endVal = $('#mb-end').value;
  const end = endVal ? new Date(endVal).getTime() : null;
  const reason = ($('#mb-reasons .chip.active') || {}).dataset?.reason || 'other';
  const err = (msg) => { const el = $('#mb-error'); el.textContent = msg; el.classList.remove('hidden'); };

  if (!start || isNaN(start)) return err('Pick when you took them out.');
  if (start > now + MIN) return err('The start can\'t be in the future.');
  if (end !== null) {
    if (end <= start) return err('“Put back in” must be after “Taken out”.');
    if (end > now + MIN) return err('“Put back in” can\'t be in the future.');
  } else {
    const other = openBreak();
    if (other && other.id !== editingBreakId) return err('Another break is already running. Fill in when you put them back.');
  }
  const clash = S.breaks.find(b => b.id !== editingBreakId &&
    start < (b.end || now) && (end || now) > b.start);
  if (clash) return err(`This overlaps another break (${fmtTime(clash.start)} – ${clash.end ? fmtTime(clash.end) : 'now'}).`);

  if (editingBreakId) {
    Object.assign(S.breaks.find(b => b.id === editingBreakId), { start, end: end === null ? null : Math.min(end, now), reason });
  } else {
    S.breaks.push({ id: uid(), start, end: end === null ? null : Math.min(end, now), reason });
  }
  save();
  closeModals();
  render(true);
  toast('Break saved', '', 'good');
}

function deleteBreak() {
  if (!editingBreakId || !confirm('Delete this break?')) return;
  S.breaks = S.breaks.filter(b => b.id !== editingBreakId);
  save(); closeModals(); render(true);
}

/* ---------------------------- NOTIFICATIONS ------------------------- */
function notifyPermission() {
  if (!('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

async function requestNotify() {
  if (notifyPermission() === 'unsupported') {
    return toast('Not supported here', isIos() ? 'On iPhone, add this app to your Home Screen first (Share › Add to Home Screen), then open it from there.' : 'This browser can\'t show notifications.', 'alert');
  }
  const p = await Notification.requestPermission();
  if (p === 'granted') {
    S.settings.notify = true; save();
    notify('Notifications are on', `You'll be reminded after ${S.settings.remindMins} minutes of break.`, { tag: 'test', force: true });
  } else {
    toast('Notifications blocked', 'You can allow them later in your browser\'s site settings.', 'alert');
  }
  render(true);
  if (view === 'settings') fillSettings();
}

function renderNotifyStatus() {
  const p = notifyPermission();
  const el = $('#nt-status');
  const map = { granted: ['On', 'badge ok'], denied: ['Blocked', 'badge warn'], default: ['Off', 'badge'], unsupported: ['Unavailable', 'badge warn'] };
  el.textContent = map[p][0]; el.className = map[p][1];
  $('#nt-enable').classList.toggle('hidden', p !== 'default');
  $('#nt-help').innerHTML = (p === 'denied'
    ? 'Notifications are blocked. Allow them in your browser\'s site settings for this page. '
    : p === 'unsupported' && isIos() ? 'On iPhone, notifications only work after you add this app to the Home Screen. ' : '') +
    'Reminders come from this app itself, with no outside service. They work while the app is open or in the background. If your phone closes the app, the reminder shows when you open it again. To make sure you see them, install the app and keep it in recent apps. For set changes, also add the calendar file below.';
}

/** Show a notification once per key. Uses the service worker so it works on Android. */
async function notify(title, body, opts = {}) {
  const visible = document.visibilityState === 'visible';
  if (visible || opts.force) toast(title, body, opts.tag === 'break' ? 'alert' : '');
  if (visible && !opts.force) vibrate([200, 100, 200]);
  if (notifyPermission() !== 'granted' || (!S.settings.notify && !opts.force)) return;
  if (visible && !opts.force) return; // in-app toast is enough while looking at the app
  const options = {
    body,
    tag: opts.tag || 'aligners',
    renotify: true,
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    vibrate: [200, 100, 200],
    requireInteraction: opts.tag === 'break',
    data: { url: location.href.split('?')[0] },
    actions: opts.tag === 'break' ? [{ action: 'resume', title: 'They\'re back in' }] : []
  };
  try {
    const reg = swReg || (navigator.serviceWorker && await navigator.serviceWorker.ready);
    if (reg) return reg.showNotification(title, options);
    new Notification(title, options);
  } catch (e) {
    try { new Notification(title, { body }); } catch (ignored) {}
  }
}

function fireOnce(key, title, body, opts) {
  if (S.notified[key]) return;
  S.notified[key] = Date.now();
  // forget notices older than 10 days
  const cutoff = Date.now() - 10 * DAY;
  Object.keys(S.notified).forEach(k => { if (S.notified[k] < cutoff) delete S.notified[k]; });
  save();
  notify(title, body, opts);
}

/** Runs every few seconds: decides which reminders are due. */
function checkAlerts() {
  if (!S || !S.set) return;
  const now = Date.now(), st = S.settings;
  const ob = openBreak();

  if (ob) {
    const out = now - ob.start;
    // 1. Break reminder: first at remindMins, then every repeatMins
    if (out >= st.remindMins * MIN) {
      const n = Math.floor((out - st.remindMins * MIN) / (st.repeatMins * MIN));
      fireOnce(`brk:${ob.id}:${n}`, 'Put your aligners back in 🦷',
        `They've been out for ${fmtDur(out)}.`, { tag: 'break' });
    }
    // 2. Daily goal at risk
    const td = dayInfo(sod(now), now);
    if (!td.pass) {
      const latest = now + (td.possible - passMs());
      const day = sod(now);
      if (latest > now && latest - now <= 15 * MIN) {
        fireOnce(`risk:${day}:soon`, 'Today\'s goal is at risk',
          `Put them back by ${fmtTime(latest)} to reach ${st.targetHours}h today.`, { tag: 'break' });
      } else if (latest <= now && (td.possible + (now - ob.start)) >= passMs()) {
        // only if the goal was still reachable when this break started
        fireOnce(`risk:${day}:missed`, 'Today\'s goal is out of reach',
          st.rule === 'daily' ? 'Today won\'t count, so this set gets one more day. Put them back in now.' : 'Put them back in now to limit the shortfall.', { tag: 'break' });
      }
    }
  }

  // 3. Set finished
  const ss = setStatus(now);
  if (ss.ready) {
    const last = S.set.number >= st.totalSets;
    fireOnce(`ready:${S.set.number}:${S.set.start}`,
      last ? 'Treatment complete 🎉' : `Time for set ${S.set.number + 1} 🎉`,
      last ? 'You finished your final set. Check with your orthodontist about retainers.'
        : `Set ${S.set.number} is done. Switch tonight and tap “Switch” in the app.`, { tag: 'ready' });
  }
}

/* --------------------------- CALENDAR (.ics) ------------------------ */
function downloadIcs() {
  const st = S.settings, ss = setStatus();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = (t) => { const d = new Date(t); return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`; };
  const nowUtc = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Family Hub//Aligner Tracker//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];
  let day = ss.lastDay;
  for (let n = S.set.number; n <= st.totalSets; n++) {
    const last = n === st.totalSets;
    const title = last ? 'Final aligner set complete 🎉' : `Switch to aligner set ${n + 1}`;
    lines.push('BEGIN:VEVENT',
      `UID:aligner-${n}-${stamp(day)}@family-hub`,
      `DTSTAMP:${nowUtc}`,
      `DTSTART:${stamp(day)}T210000`,
      `DTEND:${stamp(day)}T211500`,
      `SUMMARY:${title}`,
      `DESCRIPTION:Set ${n} should be done tonight if you wore it ${st.targetHours}h a day. Check the Aligner Tracker first.`,
      'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${title}`, 'TRIGGER:PT0M', 'END:VALARM',
      'END:VEVENT');
    day = addDays(day, st.daysPerSet);
  }
  lines.push('END:VCALENDAR');
  downloadFile('aligner-schedule.ics', lines.join('\r\n'), 'text/calendar');
  toast('Calendar file downloaded', 'Open it to add the dates to your calendar.', 'good');
}

/* ------------------------------ BACKUP ------------------------------ */
function exportData() {
  const d = new Date();
  downloadFile(`aligners-backup-${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}.json`, JSON.stringify(S, null, 2), 'application/json');
}

function importData(e) {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      if (!data || !data.set || !Array.isArray(data.breaks)) throw new Error('bad');
      if (!confirm('Replace the data on this device with this backup?')) return;
      localStorage.setItem(STORE_KEY, JSON.stringify(data));
      S = load();
      render(true); fillSettings();
      toast('Backup restored', '', 'good');
    } catch (err) {
      toast('Import failed', 'That file is not an Aligner Tracker backup.', 'alert');
    }
    e.target.value = '';
  };
  reader.readAsText(file);
}

function downloadFile(name, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/* ------------------------------ UI UTILS ---------------------------- */
function toast(title, body, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.innerHTML = `<strong></strong><span></span>`;
  el.querySelector('strong').textContent = title;
  el.querySelector('span').textContent = body || '';
  $('#toasts').appendChild(el);
  setTimeout(() => { el.style.transition = 'opacity .3s'; el.style.opacity = '0'; }, 3800);
  setTimeout(() => el.remove(), 4200);
}
function vibrate(p) {
  try { if (navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) navigator.vibrate(p); } catch (e) {}
}
function isIos() { return /iphone|ipad|ipod/i.test(navigator.userAgent); }
function openModal(sel) { $(sel).classList.remove('hidden'); }
function closeModals() { $$('.modal').forEach(m => m.classList.add('hidden')); }

function setView(v) {
  view = v;
  $$('.view').forEach(el => el.classList.toggle('hidden', el.id !== 'view-' + v));
  $$('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  if (v === 'history') renderHistory();
  if (v === 'settings') fillSettings();
  window.scrollTo({ top: 0 });
}

/* ------------------------------- EVENTS ----------------------------- */
function initEvents() {
  $('#btn-toggle').addEventListener('click', () => openBreak() ? endBreak() : startBreak());

  $('#reason-chips').innerHTML = REASONS.map(r =>
    `<button class="chip" data-reason="${r.id}">${r.emoji} ${r.label}</button>`).join('');
  $('#reason-chips').addEventListener('click', (e) => {
    const c = e.target.closest('[data-reason]');
    const b = openBreak();
    if (!c || !b) return;
    b.reason = c.dataset.reason; save(); render(true);
  });
  $$('[data-earlier]').forEach(c => c.addEventListener('click', () => shiftBreakStart(+c.dataset.earlier)));
  $('#btn-discard').addEventListener('click', discardBreak);

  $('#stale-resume').addEventListener('click', () => endBreak());
  $('#stale-edit').addEventListener('click', () => { const b = openBreak(); if (b) openBreakEditor(b.id); });

  $('#nb-enable').addEventListener('click', requestNotify);
  $('#nb-dismiss').addEventListener('click', () => { localStorage.setItem(NB_DISMISS_KEY, '1'); render(true); });
  $('#btn-bell').addEventListener('click', () => setView('settings'));

  $('#btn-add-break').addEventListener('click', () => openBreakEditor(null));
  document.addEventListener('click', (e) => {
    const row = e.target.closest('[data-break]');
    if (row) openBreakEditor(row.dataset.break);
  });
  $('#mb-reasons').addEventListener('click', (e) => {
    const c = e.target.closest('[data-reason]');
    if (!c) return;
    $$('#mb-reasons .chip').forEach(x => x.classList.toggle('active', x === c));
  });
  $('#break-form').addEventListener('submit', saveBreak);
  $('#mb-delete').addEventListener('click', deleteBreak);

  $('#btn-switch').addEventListener('click', () => openSwitch(false));
  $('#btn-switch-early').addEventListener('click', () => openSwitch(true));
  $('#ms-start').addEventListener('click', (e) => {
    const c = e.target.closest('[data-start]');
    if (!c) return;
    switchStart = c.dataset.start;
    $$('#ms-start .chip').forEach(x => x.classList.toggle('active', x === c));
  });
  $('#ms-confirm').addEventListener('click', confirmSwitch);

  $$('[data-close]').forEach(el => el.addEventListener('click', closeModals));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModals(); });
  $$('.nav-btn').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { render(true); checkAlerts(); }
  });

  // "They're back in" tapped on a notification while the app was running
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'resume') endBreak(e.data.at);
    });
  }
}

/** Handles ?resume=<timestamp> when a notification action opened the app. */
function handleLaunchParams() {
  const p = new URLSearchParams(location.search);
  const at = +p.get('resume');
  if (at && openBreak()) endBreak(at);
  if (p.has('resume')) history.replaceState(null, '', location.pathname);
}

/* -------------------------------- BOOT ------------------------------ */
let booted = false;
function boot() {
  if (!S) {
    $('#screen-setup').classList.remove('hidden');
    $('#app').classList.add('hidden');
    return;
  }
  $('#screen-setup').classList.add('hidden');
  $('#app').classList.remove('hidden');
  if (!booted) {
    booted = true;
    initEvents();
    initSettings();
    handleLaunchParams();
    setInterval(() => { if (document.visibilityState === 'visible') render(false); }, 1000);
    setInterval(checkAlerts, 15000);
  }
  setView(view);
  render(true);
  checkAlerts();
}

initSetup();
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').then(r => { swReg = r; }).catch(() => {});
}
boot();
