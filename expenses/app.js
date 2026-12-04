/* =====================================================================
   FamilySplit - app.js
   Splitwise-style family expense sharing on top of a Google Sheet.
   ===================================================================== */

/* ------------------------------ CONFIG ------------------------------ */
// Paste the Apps Script Web App URL here (admin sets this once).
const API_URL = 'https://script.google.com/macros/s/AKfycbxBZ_AdOU-dwd_4BK2EdWPe6JNFnAdHsEaJLq4CNQ7EbUihruYEoYO7nGHUTQq5beRdVA/exec';

const CATEGORIES = [
  { id: 'General',       emoji: '🧾' },
  { id: 'Groceries',     emoji: '🛒' },
  { id: 'Food & Dining', emoji: '🍽️' },
  { id: 'Transport',     emoji: '🚗' },
  { id: 'Home',          emoji: '🏠' },
  { id: 'Utilities',     emoji: '💡' },
  { id: 'Entertainment', emoji: '🎬' },
  { id: 'Shopping',      emoji: '🛍️' },
  { id: 'Health',        emoji: '💊' },
  { id: 'Travel',        emoji: '✈️' },
  { id: 'Education',     emoji: '📚' },
  { id: 'Gifts',         emoji: '🎁' }
];
const SETTLE_EMOJI = '🤝';
const AVATAR_COLORS = ['#1cc29f', '#5b8def', '#ff652f', '#a855f7', '#f59e0b', '#ec4899', '#14b8a6', '#8b5cf6'];

/* ------------------------------ STATE ------------------------------- */
const state = {
  user: localStorage.getItem('fs_user') || null,
  data: null,            // { settings, members, expenses }
  view: 'dashboard',
  splitMode: 'equal',
  editingId: null,
  detailId: null,
  charts: {}
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/* ----------------------------- HELPERS ------------------------------ */
function currency() {
  return (state.data && state.data.settings && state.data.settings.currency) || '₹';
}
function fmt(n, withSign = false) {
  const abs = Math.abs(n);
  const s = currency() + abs.toLocaleString('en-IN', { minimumFractionDigits: abs % 1 ? 2 : 0, maximumFractionDigits: 2 });
  if (!withSign) return s;
  return (n < 0 ? '-' : '+') + s;
}
function round2(n) { return Math.round(n * 100) / 100; }
function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function prettyDate(iso) {
  if (!iso) return '';
  const d = new Date(iso + 'T00:00:00');
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}
function monthKey(iso) { return (iso || '').slice(0, 7); }
function monthLabel(key) {
  if (!key) return 'Unknown';
  const d = new Date(key + '-01T00:00:00');
  return d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
}
function avatarColor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}
function initials(name) {
  return name.trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
}
function avatarHtml(name, cls = 'avatar') {
  return `<div class="${cls}" style="background:${avatarColor(name)}">${esc(initials(name))}</div>`;
}
function catEmoji(id) {
  const c = CATEGORIES.find(c => c.id === id);
  return c ? c.emoji : '🧾';
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}
function refreshIcons() { if (window.lucide) lucide.createIcons(); }

function toast(msg, type = 'success') {
  const t = document.createElement('div');
  t.className = 'toast ' + type;
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; }, 2600);
  setTimeout(() => t.remove(), 3000);
}
function showLoader(text) {
  $('#loader-text').textContent = text || 'Loading…';
  $('#loader').classList.remove('hidden');
}
function hideLoader() { $('#loader').classList.add('hidden'); }

/* ------------------------------- API -------------------------------- */
function assertConfigured() {
  if (!API_URL || API_URL.indexOf('script.google') === -1) {
    throw new Error('App not configured: set API_URL in app.js to your Apps Script Web App URL.');
  }
}
async function apiGet() {
  assertConfigured();
  const res = await fetch(API_URL + '?action=getData', { redirect: 'follow' });
  const json = await res.json();
  if (!json.ok) throw new Error(json.error || 'Server error');
  return json.data;
}
async function apiPost(action, payload) {
  assertConfigured();
  const res = await fetch(API_URL, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // avoids CORS preflight
    body: JSON.stringify({ action, payload })
  });
  const json = await res.json();
  if (!json.ok) throw new Error(json.error || 'Server error');
  return json.data;
}

function cacheData() { try { localStorage.setItem('fs_cache', JSON.stringify(state.data)); } catch (e) {} }
function loadCache() {
  try { return JSON.parse(localStorage.getItem('fs_cache') || 'null'); } catch (e) { return null; }
}

/* --------------------------- BALANCE MATH --------------------------- */
// Net balance per member: + means others owe them.
function netBalances() {
  const net = {};
  state.data.members.forEach(m => { net[m.name] = 0; });
  state.data.expenses.forEach(x => {
    if (net[x.paidBy] === undefined) net[x.paidBy] = 0;
    net[x.paidBy] += x.amount;
    Object.keys(x.splits).forEach(k => {
      const v = Number(x.splits[k]) || 0;
      if (net[k] === undefined) net[k] = 0;
      net[k] -= v;
    });
  });
  Object.keys(net).forEach(k => { net[k] = round2(net[k]); });
  return net;
}

// Pairwise ledger: owes[a][b] = how much a owes b (net, >0 only one direction).
function pairwiseDebts() {
  const owes = {};
  const add = (from, to, amt) => {
    if (from === to || !amt) return;
    owes[from] = owes[from] || {};
    owes[from][to] = (owes[from][to] || 0) + amt;
  };
  state.data.expenses.forEach(x => {
    Object.keys(x.splits).forEach(k => add(k, x.paidBy, Number(x.splits[k]) || 0));
  });
  // net out both directions
  const result = [];
  const seen = new Set();
  Object.keys(owes).forEach(a => Object.keys(owes[a]).forEach(b => {
    const key = [a, b].sort().join('|');
    if (seen.has(key)) return;
    seen.add(key);
    const ab = owes[a][b] || 0;
    const ba = (owes[b] && owes[b][a]) || 0;
    const net = round2(ab - ba);
    if (Math.abs(net) < 0.01) return;
    if (net > 0) result.push({ from: a, to: b, amount: net });
    else result.push({ from: b, to: a, amount: -net });
  }));
  return result;
}

// Greedy debt simplification (min cash flow).
function simplifiedDebts() {
  const net = netBalances();
  const creditors = [], debtors = [];
  Object.keys(net).forEach(k => {
    if (net[k] > 0.009) creditors.push({ name: k, amt: net[k] });
    else if (net[k] < -0.009) debtors.push({ name: k, amt: -net[k] });
  });
  creditors.sort((a, b) => b.amt - a.amt);
  debtors.sort((a, b) => b.amt - a.amt);
  const result = [];
  let i = 0, j = 0;
  while (i < debtors.length && j < creditors.length) {
    const pay = round2(Math.min(debtors[i].amt, creditors[j].amt));
    if (pay > 0.009) result.push({ from: debtors[i].name, to: creditors[j].name, amount: pay });
    debtors[i].amt = round2(debtors[i].amt - pay);
    creditors[j].amt = round2(creditors[j].amt - pay);
    if (debtors[i].amt < 0.01) i++;
    if (creditors[j].amt < 0.01) j++;
  }
  return result;
}

/* ------------------------------ LOGIN ------------------------------- */
async function boot() {
  // PWA bits
  setupManifest();
  setupInstallPrompt();

  const cached = loadCache();
  if (cached) state.data = cached;

  if (state.user && state.data) {
    enterApp();
    refreshData(true); // silent background refresh
    return;
  }

  showLoader('Connecting to your family sheet…');
  try {
    state.data = await apiGet();
    cacheData();
  } catch (err) {
    if (!state.data) {
      hideLoader();
      showLogin();
      $('#login-error').textContent = 'Could not reach the sheet: ' + err.message;
      $('#login-error').classList.remove('hidden');
      return;
    }
  }
  hideLoader();

  if (state.user && memberExists(state.user)) enterApp();
  else showLogin();
}

function memberExists(name) {
  return state.data && state.data.members.some(m => m.name.toLowerCase() === String(name).toLowerCase());
}

function showLogin() {
  $('#screen-login').classList.remove('hidden');
  $('#app').classList.add('hidden');
  if (state.data) {
    $('#login-title').textContent = state.data.settings.groupName || 'FamilySplit';
    const wrap = $('#login-members-wrap');
    const box = $('#login-members');
    box.innerHTML = '';
    if (state.data.members.length) {
      wrap.classList.remove('hidden');
      state.data.members.forEach(m => {
        const b = document.createElement('button');
        b.className = 'member-chip';
        b.textContent = m.name;
        b.onclick = () => loginAs(m.name, false);
        box.appendChild(b);
      });
    } else {
      wrap.classList.add('hidden');
    }
  }
  refreshIcons();
}

async function loginAs(name, isNew) {
  name = name.trim();
  if (!name) return;
  try {
    if (isNew && !memberExists(name)) {
      showLoader('Joining the group…');
      state.data = await apiPost('addMember', { name });
      cacheData();
      hideLoader();
      toast('Welcome, ' + name + '! 👋');
    }
    state.user = state.data.members.find(m => m.name.toLowerCase() === name.toLowerCase()).name;
    localStorage.setItem('fs_user', state.user);
    enterApp();
  } catch (err) {
    hideLoader();
    $('#login-error').textContent = err.message;
    $('#login-error').classList.remove('hidden');
  }
}

function logout() {
  localStorage.removeItem('fs_user');
  state.user = null;
  showLogin();
}

/* ----------------------------- MAIN APP ----------------------------- */
function enterApp() {
  $('#screen-login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  renderAll();
}

async function refreshData(silent) {
  const btn = $('#btn-refresh');
  btn.classList.add('spinning');
  try {
    state.data = await apiGet();
    cacheData();
    renderAll();
    if (!silent) toast('Up to date ✓');
  } catch (err) {
    if (!silent) toast('Refresh failed: ' + err.message, 'error');
  } finally {
    btn.classList.remove('spinning');
  }
}

function renderAll() {
  if (!state.data || !state.user) return;
  $('#group-name').textContent = state.data.settings.groupName || 'Family Expenses';
  $('#header-sub').textContent = state.user + ' · ' + state.data.members.length + ' members';
  const av = $('#header-avatar');
  av.textContent = initials(state.user);
  av.style.background = avatarColor(state.user);
  renderDashboard();
  renderActivity();
  renderStats();
  refreshIcons();
}

/* --------------------------- DASHBOARD ------------------------------ */
function renderDashboard() {
  const net = netBalances();
  const mine = net[state.user] || 0;
  const pair = pairwiseDebts();

  const heroAmt = $('#hero-amount');
  heroAmt.textContent = fmt(Math.abs(mine));
  heroAmt.className = mine > 0.009 ? 'positive' : mine < -0.009 ? 'negative' : '';
  $('#hero-status').textContent =
    mine > 0.009 ? 'Overall, you are owed' :
    mine < -0.009 ? 'Overall, you owe' : 'All settled up 🎉';

  let owed = 0, owe = 0;
  pair.forEach(d => {
    if (d.to === state.user) owed += d.amount;
    if (d.from === state.user) owe += d.amount;
  });
  $('#hero-owed').textContent = fmt(owed);
  $('#hero-owe').textContent = fmt(owe);

  // My balances (pairwise, like Splitwise friends list)
  const myBox = $('#my-balances');
  const myDebts = pair.filter(d => d.from === state.user || d.to === state.user);
  myBox.innerHTML = myDebts.length ? '' : '<div class="empty-state">You are all settled up with everyone 🎉</div>';
  myDebts.sort((a, b) => b.amount - a.amount).forEach(d => {
    const other = d.from === state.user ? d.to : d.from;
    const iOwe = d.from === state.user;
    const row = document.createElement('div');
    row.className = 'card-row row-anim';
    row.innerHTML = `
      ${avatarHtml(other)}
      <div class="card-main">
        <div class="card-title">${esc(other)}</div>
        <div class="card-sub">${iOwe ? 'you owe ' + esc(other) : esc(other) + ' owes you'}</div>
      </div>
      <div class="card-amount ${iOwe ? 'amount-neg' : 'amount-pos'}">${fmt(d.amount)}</div>`;
    myBox.appendChild(row);
  });

  // Simplified group debts
  const gBox = $('#group-debts');
  const simp = simplifiedDebts();
  gBox.innerHTML = simp.length ? '' : '<div class="empty-state">No outstanding debts in the group 🙌</div>';
  simp.forEach(d => {
    const row = document.createElement('div');
    row.className = 'card-row row-anim';
    row.innerHTML = `
      ${avatarHtml(d.from)}
      <div class="card-main">
        <div class="card-title">${esc(d.from)} → ${esc(d.to)}</div>
        <div class="card-sub">suggested settlement</div>
      </div>
      <div class="card-amount">${fmt(d.amount)}</div>`;
    gBox.appendChild(row);
  });

  // Members
  const mBox = $('#members-list');
  mBox.innerHTML = '';
  state.data.members.forEach(m => {
    const bal = net[m.name] || 0;
    const row = document.createElement('div');
    row.className = 'card-row row-anim';
    row.innerHTML = `
      ${avatarHtml(m.name)}
      <div class="card-main">
        <div class="card-title">${esc(m.name)}${m.name === state.user ? ' <span class="muted">(you)</span>' : ''}</div>
        <div class="card-sub">${bal > 0.009 ? 'gets back' : bal < -0.009 ? 'owes' : 'settled up'}</div>
      </div>
      <div class="card-amount ${bal > 0.009 ? 'amount-pos' : bal < -0.009 ? 'amount-neg' : ''}">${fmt(Math.abs(bal))}</div>`;
    mBox.appendChild(row);
  });
}

/* ---------------------------- ACTIVITY ------------------------------ */
function renderActivity() {
  const q = ($('#search-input').value || '').toLowerCase();
  const who = $('#filter-member').value || '';

  // member filter options
  const sel = $('#filter-member');
  const current = sel.value;
  sel.innerHTML = '<option value="">Everyone</option>' +
    state.data.members.map(m => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('');
  sel.value = current;

  const list = $('#expense-list');
  list.innerHTML = '';

  let items = state.data.expenses.slice().sort((a, b) =>
    (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));

  if (q) items = items.filter(x =>
    x.description.toLowerCase().includes(q) ||
    x.category.toLowerCase().includes(q) ||
    x.paidBy.toLowerCase().includes(q));
  if (who) items = items.filter(x => x.paidBy === who || x.splits[who] !== undefined);

  if (!items.length) {
    list.innerHTML = '<div class="empty-state">No expenses yet. Tap + to add your first one!</div>';
    return;
  }

  let lastMonth = '';
  items.forEach(x => {
    const mk = monthKey(x.date);
    if (mk !== lastMonth) {
      lastMonth = mk;
      const total = items.filter(i => monthKey(i.date) === mk && i.type !== 'settlement')
        .reduce((s, i) => s + i.amount, 0);
      const h = document.createElement('div');
      h.className = 'month-header';
      h.innerHTML = `<span>${esc(monthLabel(mk))}</span><span>${fmt(total)}</span>`;
      list.appendChild(h);
    }
    list.appendChild(expenseRow(x));
  });
}

function expenseRow(x) {
  const row = document.createElement('button');
  row.className = 'card-row row-anim';
  row.onclick = () => openDetail(x.id);

  const isSettle = x.type === 'settlement';
  let myLine = '';
  if (isSettle) {
    const to = Object.keys(x.splits)[0] || '';
    myLine = `<div class="card-sub settle-row-text">${esc(x.paidBy)} paid ${esc(to)}</div>`;
  } else {
    const myShare = Number(x.splits[state.user]) || 0;
    if (x.paidBy === state.user) {
      const lent = round2(x.amount - myShare);
      myLine = lent > 0
        ? `<div class="card-sub amount-pos">you lent ${fmt(lent)}</div>`
        : `<div class="card-sub">you paid, just for you</div>`;
    } else if (myShare > 0) {
      myLine = `<div class="card-sub amount-neg">you borrowed ${fmt(myShare)}</div>`;
    } else {
      myLine = `<div class="card-sub muted">not involved</div>`;
    }
  }

  row.innerHTML = `
    <div class="exp-emoji ${isSettle ? 'settle' : ''}">${isSettle ? SETTLE_EMOJI : catEmoji(x.category)}</div>
    <div class="card-main">
      <div class="card-title">${esc(isSettle ? 'Settlement' : x.description || x.category)}</div>
      <div class="card-sub">${esc(x.paidBy)} paid · ${esc(prettyDate(x.date))}</div>
      ${myLine}
    </div>
    <div class="card-amount">${fmt(x.amount)}</div>`;
  return row;
}

/* ------------------------------ STATS ------------------------------- */
function renderStats() {
  const sel = $('#stats-month');
  const months = [...new Set(state.data.expenses.map(x => monthKey(x.date)).filter(Boolean))].sort().reverse();
  const current = sel.value;
  sel.innerHTML = '<option value="">All time</option>' +
    months.map(m => `<option value="${m}">${esc(monthLabel(m))}</option>`).join('');
  if (months.includes(current) || current === '') sel.value = current;

  const month = sel.value;
  const items = state.data.expenses.filter(x =>
    x.type !== 'settlement' && (!month || monthKey(x.date) === month));

  const total = items.reduce((s, x) => s + x.amount, 0);
  const mine = items.reduce((s, x) => s + (Number(x.splits[state.user]) || 0), 0);
  const biggest = items.reduce((m, x) => Math.max(m, x.amount), 0);
  $('#stat-total').textContent = fmt(total);
  $('#stat-mine').textContent = fmt(mine);
  $('#stat-count').textContent = items.length;
  $('#stat-biggest').textContent = fmt(biggest);

  if (!window.Chart) return;

  // category doughnut
  const byCat = {};
  items.forEach(x => { byCat[x.category] = (byCat[x.category] || 0) + x.amount; });
  const catLabels = Object.keys(byCat).sort((a, b) => byCat[b] - byCat[a]);
  drawChart('chart-category', 'doughnut', {
    labels: catLabels.map(c => catEmoji(c) + ' ' + c),
    datasets: [{
      data: catLabels.map(c => round2(byCat[c])),
      backgroundColor: AVATAR_COLORS.concat(AVATAR_COLORS),
      borderWidth: 0
    }]
  }, { plugins: { legend: { position: 'right', labels: { boxWidth: 12, font: { size: 11 } } } } });

  // paid by member bar
  const byMem = {};
  state.data.members.forEach(m => { byMem[m.name] = 0; });
  items.forEach(x => { byMem[x.paidBy] = (byMem[x.paidBy] || 0) + x.amount; });
  const memLabels = Object.keys(byMem);
  drawChart('chart-member', 'bar', {
    labels: memLabels,
    datasets: [{
      data: memLabels.map(m => round2(byMem[m])),
      backgroundColor: memLabels.map(avatarColor),
      borderRadius: 8
    }]
  }, { plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true } } });
}

function drawChart(id, type, data, extra) {
  if (state.charts[id]) state.charts[id].destroy();
  const css = getComputedStyle(document.documentElement);
  Chart.defaults.color = css.getPropertyValue('--text-2').trim();
  Chart.defaults.font.family = 'Inter, sans-serif';
  state.charts[id] = new Chart($('#' + id), {
    type, data,
    options: Object.assign({ responsive: true, maintainAspectRatio: false, animation: { duration: 600 } }, extra)
  });
}

/* -------------------------- EXPENSE MODAL --------------------------- */
function openExpenseModal(expense) {
  state.editingId = expense ? expense.id : null;
  state.splitMode = 'equal';
  $('#expense-modal-title').textContent = expense ? 'Edit expense' : 'Add expense';
  $('#btn-delete-expense').classList.toggle('hidden', !expense);
  $('#exp-currency').textContent = currency();

  $('#exp-id').value = expense ? expense.id : '';
  $('#exp-desc').value = expense ? expense.description : '';
  $('#exp-amount').value = expense ? expense.amount : '';
  $('#exp-date').value = expense ? expense.date : todayStr();
  $('#exp-notes').value = expense ? expense.notes : '';

  // categories
  const catBox = $('#exp-categories');
  catBox.innerHTML = '';
  const selectedCat = expense ? expense.category : 'General';
  CATEGORIES.forEach(c => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cat-btn' + (c.id === selectedCat ? ' active' : '');
    b.dataset.cat = c.id;
    b.innerHTML = `<span class="cat-emoji">${c.emoji}</span>${esc(c.id)}`;
    b.onclick = () => {
      $$('#exp-categories .cat-btn').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
    };
    catBox.appendChild(b);
  });

  // paid by
  const pb = $('#exp-paidby');
  pb.innerHTML = state.data.members.map(m => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('');
  pb.value = expense ? expense.paidBy : state.user;

  // split mode: editing percent/shares reopens as exact amounts
  if (expense) {
    state.splitMode = (expense.splitType === 'equal') ? 'equal' : 'unequal';
  }
  $$('#split-tabs .split-tab').forEach(t =>
    t.classList.toggle('active', t.dataset.mode === state.splitMode));

  buildSplitRows(expense);
  openModal('#modal-expense');
}

function buildSplitRows(expense) {
  const box = $('#split-rows');
  box.innerHTML = '';
  const mode = state.splitMode;
  state.data.members.forEach(m => {
    const inSplit = expense ? expense.splits[m.name] !== undefined : true;
    const row = document.createElement('div');
    row.className = 'split-row' + (inSplit ? '' : ' excluded');
    row.dataset.name = m.name;

    let control = '';
    if (mode === 'unequal') {
      const v = expense && inSplit ? expense.splits[m.name] : '';
      control = `<input type="number" class="split-input" inputmode="decimal" min="0" step="0.01" placeholder="0" value="${v}">`;
    } else if (mode === 'percent') {
      control = `<input type="number" class="split-input" inputmode="decimal" min="0" step="0.01" placeholder="0">
                 <span class="split-calc"></span>`;
    } else if (mode === 'shares') {
      control = `<input type="number" class="split-input" inputmode="numeric" min="0" step="1" placeholder="1" value="${inSplit ? 1 : 0}">
                 <span class="split-calc"></span>`;
    } else {
      control = `<span class="split-calc"></span>`;
    }

    row.innerHTML = `
      <input type="checkbox" ${inSplit ? 'checked' : ''}>
      ${avatarHtml(m.name)}
      <span class="split-name">${esc(m.name)}${m.name === state.user ? ' (you)' : ''}</span>
      ${control}`;

    row.querySelector('input[type="checkbox"]').onchange = (e) => {
      row.classList.toggle('excluded', !e.target.checked);
      updateSplitSummary();
    };
    const inp = row.querySelector('.split-input');
    if (inp) inp.oninput = updateSplitSummary;
    box.appendChild(row);
  });
  updateSplitSummary();
}

// Compute final per-member amounts from current UI; returns {splits, error}
function computeSplits() {
  const amount = round2(Number($('#exp-amount').value) || 0);
  const mode = state.splitMode;
  const rows = $$('#split-rows .split-row').filter(r => r.querySelector('input[type="checkbox"]').checked);
  if (!rows.length) return { error: 'Select at least one person.' };

  const splits = {};
  if (mode === 'equal') {
    const share = Math.floor((amount / rows.length) * 100) / 100;
    let rem = round2(amount - share * rows.length);
    rows.forEach((r, idx) => {
      let v = share;
      if (rem >= 0.01) { v = round2(v + 0.01); rem = round2(rem - 0.01); }
      splits[r.dataset.name] = v;
      const calc = r.querySelector('.split-calc');
      if (calc) calc.textContent = fmt(v);
    });
  } else if (mode === 'unequal') {
    let sum = 0;
    rows.forEach(r => {
      const v = round2(Number(r.querySelector('.split-input').value) || 0);
      splits[r.dataset.name] = v;
      sum = round2(sum + v);
    });
    if (Math.abs(sum - amount) > 0.01) {
      return { error: `${fmt(sum)} of ${fmt(amount)} assigned · ${fmt(round2(amount - sum))} left`, splits };
    }
  } else if (mode === 'percent') {
    let pctSum = 0;
    rows.forEach(r => { pctSum = round2(pctSum + (Number(r.querySelector('.split-input').value) || 0)); });
    if (Math.abs(pctSum - 100) > 0.01) return { error: pctSum + '% assigned · must total 100%' };
    let assigned = 0;
    rows.forEach((r, idx) => {
      const pct = Number(r.querySelector('.split-input').value) || 0;
      let v = round2(amount * pct / 100);
      if (idx === rows.length - 1) v = round2(amount - assigned); // absorb rounding
      assigned = round2(assigned + v);
      splits[r.dataset.name] = v;
      r.querySelector('.split-calc').textContent = fmt(v);
    });
  } else if (mode === 'shares') {
    let totalShares = 0;
    rows.forEach(r => { totalShares += Number(r.querySelector('.split-input').value) || 0; });
    if (totalShares <= 0) return { error: 'Enter at least one share.' };
    let assigned = 0;
    rows.forEach((r, idx) => {
      const sh = Number(r.querySelector('.split-input').value) || 0;
      let v = round2(amount * sh / totalShares);
      if (idx === rows.length - 1) v = round2(amount - assigned);
      assigned = round2(assigned + v);
      splits[r.dataset.name] = v;
      r.querySelector('.split-calc').textContent = fmt(v);
    });
  }
  // drop zero-amount members
  Object.keys(splits).forEach(k => { if (!splits[k]) delete splits[k]; });
  if (!Object.keys(splits).length) return { error: 'Splits cannot all be zero.' };
  return { splits };
}

function updateSplitSummary() {
  const out = computeSplits();
  const el = $('#split-summary');
  if (out.error) { el.textContent = out.error; el.className = 'split-summary bad'; }
  else {
    const n = Object.keys(out.splits).length;
    el.textContent = `Split between ${n} ${n === 1 ? 'person' : 'people'} ✓`;
    el.className = 'split-summary ok';
  }
}

async function saveExpense(e) {
  e.preventDefault();
  const amount = round2(Number($('#exp-amount').value) || 0);
  if (amount <= 0) return toast('Enter a valid amount.', 'error');
  const out = computeSplits();
  if (out.error) return toast(out.error, 'error');

  const expense = {
    date: $('#exp-date').value || todayStr(),
    description: $('#exp-desc').value.trim(),
    category: ($('#exp-categories .cat-btn.active') || {}).dataset ? $('#exp-categories .cat-btn.active').dataset.cat : 'General',
    amount,
    paidBy: $('#exp-paidby').value,
    splitType: state.splitMode,
    splits: out.splits,
    notes: $('#exp-notes').value.trim(),
    type: 'expense',
    createdBy: state.user
  };

  const btn = $('#btn-save-expense');
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    state.data = state.editingId
      ? await apiPost('updateExpense', { id: state.editingId, expense })
      : await apiPost('addExpense', { expense });
    cacheData();
    closeModals();
    renderAll();
    toast(state.editingId ? 'Expense updated ✓' : 'Expense added ✓');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false; btn.textContent = 'Save expense';
  }
}

async function deleteExpense(id) {
  if (!confirm('Delete this entry? This cannot be undone from the app.')) return;
  showLoader('Deleting…');
  try {
    state.data = await apiPost('deleteExpense', { id });
    cacheData();
    closeModals();
    renderAll();
    toast('Deleted ✓');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    hideLoader();
  }
}

/* ---------------------------- SETTLE UP ------------------------------ */
function openSettleModal() {
  const opts = state.data.members.map(m => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('');
  $('#settle-from').innerHTML = opts;
  $('#settle-to').innerHTML = opts;
  $('#settle-from').value = state.user;
  $('#settle-date').value = todayStr();
  $('#settle-amount').value = '';
  $('#settle-notes').value = '';
  $('#settle-currency').textContent = currency();

  // suggestions from simplified debts
  const box = $('#settle-suggestions');
  box.innerHTML = '';
  simplifiedDebts().slice(0, 4).forEach(d => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'suggestion-chip';
    b.textContent = `💡 ${d.from} pays ${d.to} ${fmt(d.amount)}`;
    b.onclick = () => {
      $('#settle-from').value = d.from;
      $('#settle-to').value = d.to;
      $('#settle-amount').value = d.amount;
    };
    box.appendChild(b);
  });
  openModal('#modal-settle');
}

async function saveSettlement(e) {
  e.preventDefault();
  const from = $('#settle-from').value;
  const to = $('#settle-to').value;
  const amount = round2(Number($('#settle-amount').value) || 0);
  if (from === to) return toast('Payer and receiver must be different.', 'error');
  if (amount <= 0) return toast('Enter a valid amount.', 'error');

  const expense = {
    date: $('#settle-date').value || todayStr(),
    description: from + ' paid ' + to,
    category: 'Settlement',
    amount,
    paidBy: from,
    splitType: 'settlement',
    splits: { [to]: amount },
    notes: $('#settle-notes').value.trim(),
    type: 'settlement',
    createdBy: state.user
  };

  showLoader('Recording payment…');
  try {
    state.data = await apiPost('addExpense', { expense });
    cacheData();
    closeModals();
    renderAll();
    toast('Payment recorded 🤝');
    if (window.confetti && (from === state.user || to === state.user)) {
      confetti({ particleCount: 90, spread: 70, origin: { y: 0.7 } });
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    hideLoader();
  }
}

/* --------------------------- DETAIL MODAL ---------------------------- */
function openDetail(id) {
  const x = state.data.expenses.find(e => e.id === id);
  if (!x) return;
  state.detailId = id;
  const isSettle = x.type === 'settlement';

  const splitRows = Object.keys(x.splits).map(k => `
    <div class="detail-split-row">
      <span>${esc(k)}${k === state.user ? ' (you)' : ''}</span>
      <span>${isSettle ? 'received ' : 'owes '}${fmt(Number(x.splits[k]) || 0)}</span>
    </div>`).join('');

  $('#detail-body').innerHTML = `
    <div class="detail-hero">
      <div class="exp-emoji ${isSettle ? 'settle' : ''}">${isSettle ? SETTLE_EMOJI : catEmoji(x.category)}</div>
      <h3>${esc(isSettle ? 'Settlement' : x.description || x.category)}</h3>
      <div class="detail-amount">${fmt(x.amount)}</div>
      <p>${esc(x.paidBy)} paid · ${esc(prettyDate(x.date))} · ${esc(x.category)}</p>
      <p class="muted">added by ${esc(x.createdBy || 'unknown')}</p>
    </div>
    <div class="detail-splits">${splitRows}</div>
    ${x.notes ? `<div class="detail-notes">📝 ${esc(x.notes)}</div>` : ''}`;

  $('#btn-detail-edit').classList.toggle('hidden', isSettle);
  openModal('#modal-detail');
}

/* ------------------------- MODAL UTILITIES --------------------------- */
function openModal(sel) {
  $(sel).classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  refreshIcons();
}
function closeModals() {
  $$('.modal').forEach(m => m.classList.add('hidden'));
  document.body.style.overflow = '';
}

/* ------------------------- PULL TO REFRESH --------------------------- */
function setupPullToRefresh() {
  const ptr = $('#ptr');
  let startY = 0, pulling = false, armed = false;
  const THRESHOLD = 70;

  window.addEventListener('touchstart', (e) => {
    if (window.scrollY <= 0 && $('#app') && !$('#app').classList.contains('hidden') &&
        !$$('.modal').some(m => !m.classList.contains('hidden'))) {
      startY = e.touches[0].clientY;
      pulling = true;
      armed = false;
    }
  }, { passive: true });

  window.addEventListener('touchmove', (e) => {
    if (!pulling) return;
    const dy = e.touches[0].clientY - startY;
    if (dy > 8 && window.scrollY <= 0) {
      const h = Math.min(dy * 0.45, 64);
      ptr.style.height = h + 'px';
      armed = h >= THRESHOLD * 0.45;
      ptr.classList.toggle('armed', armed);
      ptr.querySelector('span').textContent = armed ? 'Release to refresh' : 'Pull to refresh';
    }
  }, { passive: true });

  window.addEventListener('touchend', async () => {
    if (!pulling) return;
    pulling = false;
    if (armed) {
      ptr.classList.add('refreshing');
      ptr.querySelector('span').textContent = 'Refreshing…';
      await refreshData(false);
      ptr.classList.remove('refreshing', 'armed');
    }
    ptr.style.height = '0px';
  });
}

/* ----------------------------- PWA BITS ------------------------------ */
function setupManifest() {
  const icon = (size) =>
    'data:image/svg+xml,' + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" rx="${size * 0.22}" fill="#1cc29f"/><text x="50%" y="68%" font-size="${size * 0.52}" text-anchor="middle" fill="white" font-family="Arial">₹</text></svg>`);
  const manifest = {
    name: 'FamilySplit',
    short_name: 'FamilySplit',
    description: 'Share expenses with your family',
    start_url: location.href.split('#')[0],
    display: 'standalone',
    background_color: '#1cc29f',
    theme_color: '#1cc29f',
    icons: [
      { src: icon(192), sizes: '192x192', type: 'image/svg+xml', purpose: 'any' },
      { src: icon(512), sizes: '512x512', type: 'image/svg+xml', purpose: 'any' }
    ]
  };
  const link = document.createElement('link');
  link.rel = 'manifest';
  link.href = 'data:application/manifest+json,' + encodeURIComponent(JSON.stringify(manifest));
  document.head.appendChild(link);
}

function setupInstallPrompt() {
  let deferred = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    $('#btn-install').classList.remove('hidden');
  });
  $('#btn-install').addEventListener('click', async () => {
    if (!deferred) return;
    deferred.prompt();
    await deferred.userChoice;
    deferred = null;
    $('#btn-install').classList.add('hidden');
  });
}

/* --------------------------- EVENT WIRING ---------------------------- */
function wireEvents() {
  // login
  $('#login-form').addEventListener('submit', (e) => {
    e.preventDefault();
    loginAs($('#login-name').value, true);
  });

  // header
  $('#btn-refresh').addEventListener('click', () => refreshData(false));
  $('#btn-logout').addEventListener('click', logout);

  // nav
  $$('.nav-btn').forEach(b => b.addEventListener('click', () => {
    state.view = b.dataset.view;
    $$('.nav-btn').forEach(x => x.classList.toggle('active', x === b));
    $$('.view').forEach(v => v.classList.add('hidden'));
    $('#view-' + state.view).classList.remove('hidden');
    if (state.view === 'stats') renderStats();
    window.scrollTo({ top: 0 });
  }));

  // fab + settle
  $('#fab').addEventListener('click', () => openExpenseModal(null));
  $('#btn-settle').addEventListener('click', openSettleModal);

  // modals close
  $$('[data-close]').forEach(el => el.addEventListener('click', closeModals));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModals(); });

  // expense form
  $('#expense-form').addEventListener('submit', saveExpense);
  $('#exp-amount').addEventListener('input', updateSplitSummary);
  $$('#split-tabs .split-tab').forEach(t => t.addEventListener('click', () => {
    state.splitMode = t.dataset.mode;
    $$('#split-tabs .split-tab').forEach(x => x.classList.toggle('active', x === t));
    buildSplitRows(null);
  }));
  $('#btn-delete-expense').addEventListener('click', () => deleteExpense(state.editingId));

  // settle form
  $('#settle-form').addEventListener('submit', saveSettlement);

  // detail actions
  $('#btn-detail-edit').addEventListener('click', () => {
    const x = state.data.expenses.find(e => e.id === state.detailId);
    closeModals();
    if (x) openExpenseModal(x);
  });
  $('#btn-detail-delete').addEventListener('click', () => deleteExpense(state.detailId));

  // activity filters
  $('#search-input').addEventListener('input', renderActivity);
  $('#filter-member').addEventListener('change', renderActivity);

  // stats month
  $('#stats-month').addEventListener('change', renderStats);

  setupPullToRefresh();
}

/* ------------------------------- INIT -------------------------------- */
document.addEventListener('DOMContentLoaded', () => {
  wireEvents();
  refreshIcons();
  boot();
});
