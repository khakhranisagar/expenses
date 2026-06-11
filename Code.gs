/**
 * FamilySplit - Google Apps Script backend
 * ----------------------------------------
 * Maintained by the sheet owner (admin).
 *
 * SETUP (one time):
 * 1. Create a Google Sheet.
 * 2. Extensions > Apps Script, paste this file, save.
 * 3. Run setup() once (authorize when asked). It creates the two tabs:
 *      - Master   : settings + members
 *      - Expenses : raw expense / settlement rows
 * 4. Deploy > New deployment > type "Web app"
 *      - Execute as: Me
 *      - Who has access: Anyone
 * 5. Copy the Web App URL and paste it into API_URL in app.js.
 *
 * API:
 *   GET  ?action=getData                -> { ok, data: { settings, members, expenses } }
 *   POST { action, payload }  (Content-Type: text/plain to avoid CORS preflight)
 *     addMember     { name }
 *     addExpense    { expense }          expense.type: "expense" | "settlement"
 *     updateExpense { id, expense }
 *     deleteExpense { id }               (soft delete)
 *     updateSetting { key, value }
 *   Every successful POST returns the full fresh dataset (saves a round trip).
 */

var SHEET_MASTER = 'Master';
var SHEET_EXPENSES = 'Expenses';

var MASTER_HEADERS = ['Type', 'Key', 'Value', 'CreatedAt'];
var EXPENSE_HEADERS = [
  'ID', 'Date', 'Description', 'Category', 'Amount', 'PaidBy',
  'SplitType', 'SplitsJSON', 'Notes', 'Type', 'CreatedBy',
  'CreatedAt', 'UpdatedAt', 'Deleted'
];

/** Run once manually to create tabs and seed default settings. */
function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  var master = ss.getSheetByName(SHEET_MASTER) || ss.insertSheet(SHEET_MASTER);
  if (master.getLastRow() === 0) {
    master.appendRow(MASTER_HEADERS);
    master.appendRow(['SETTING', 'groupName', 'Family Expenses', new Date().toISOString()]);
    master.appendRow(['SETTING', 'currency', '₹', new Date().toISOString()]);
    master.setFrozenRows(1);
  }

  var exp = ss.getSheetByName(SHEET_EXPENSES) || ss.insertSheet(SHEET_EXPENSES);
  if (exp.getLastRow() === 0) {
    exp.appendRow(EXPENSE_HEADERS);
    exp.setFrozenRows(1);
  }
}

/* ----------------------------- HTTP entry ----------------------------- */

function doGet(e) {
  try {
    return respond({ ok: true, data: getAllData() });
  } catch (err) {
    return respond({ ok: false, error: String(err) });
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    var req = JSON.parse(e.postData.contents);
    var p = req.payload || {};

    switch (req.action) {
      case 'addMember':     addMember(p.name); break;
      case 'addExpense':    addExpense(p.expense); break;
      case 'updateExpense': updateExpense(p.id, p.expense); break;
      case 'deleteExpense': deleteExpense(p.id); break;
      case 'updateSetting': updateSetting(p.key, p.value); break;
      default: throw new Error('Unknown action: ' + req.action);
    }
    return respond({ ok: true, data: getAllData() });
  } catch (err) {
    return respond({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (ignored) {}
  }
}

function respond(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ------------------------------- Reads -------------------------------- */

function getAllData() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  // Master: settings + members
  var settings = {};
  var members = [];
  var mSheet = ss.getSheetByName(SHEET_MASTER);
  if (!mSheet) throw new Error('Run setup() first: Master tab missing.');
  var mRows = mSheet.getDataRange().getValues();
  for (var i = 1; i < mRows.length; i++) {
    var r = mRows[i];
    if (r[0] === 'SETTING') settings[r[1]] = r[2];
    if (r[0] === 'MEMBER' && r[2] !== 'inactive') {
      members.push({ name: String(r[1]), joinedAt: String(r[3] || '') });
    }
  }

  // Expenses (skip soft-deleted)
  var expenses = [];
  var eSheet = ss.getSheetByName(SHEET_EXPENSES);
  if (!eSheet) throw new Error('Run setup() first: Expenses tab missing.');
  var eRows = eSheet.getDataRange().getValues();
  for (var j = 1; j < eRows.length; j++) {
    var x = eRows[j];
    if (!x[0] || x[13] === true || x[13] === 'TRUE') continue;
    var splits = {};
    try { splits = JSON.parse(x[7] || '{}'); } catch (ignored) {}
    expenses.push({
      id: String(x[0]),
      date: toIsoDate(x[1]),
      description: String(x[2] || ''),
      category: String(x[3] || 'General'),
      amount: Number(x[4]) || 0,
      paidBy: String(x[5] || ''),
      splitType: String(x[6] || 'equal'),
      splits: splits,
      notes: String(x[8] || ''),
      type: String(x[9] || 'expense'),
      createdBy: String(x[10] || ''),
      createdAt: String(x[11] || ''),
      updatedAt: String(x[12] || '')
    });
  }

  return { settings: settings, members: members, expenses: expenses };
}

function toIsoDate(v) {
  if (v instanceof Date) {
    return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return String(v || '');
}

/* ------------------------------- Writes ------------------------------- */

function addMember(name) {
  name = String(name || '').trim();
  if (!name) throw new Error('Member name is required.');
  if (name.length > 30) throw new Error('Name too long (max 30 chars).');

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_MASTER);
  var rows = sheet.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (rows[i][0] === 'MEMBER' &&
        String(rows[i][1]).toLowerCase() === name.toLowerCase()) {
      return; // already exists, idempotent
    }
  }
  sheet.appendRow(['MEMBER', name, 'active', new Date().toISOString()]);
}

function validateExpense(x) {
  if (!x) throw new Error('Expense payload missing.');
  if (!x.paidBy) throw new Error('paidBy is required.');
  var amount = Number(x.amount);
  if (!(amount > 0)) throw new Error('Amount must be greater than 0.');
  if (!x.splits || Object.keys(x.splits).length === 0) {
    throw new Error('At least one split participant is required.');
  }
  var sum = 0;
  Object.keys(x.splits).forEach(function (k) { sum += Number(x.splits[k]) || 0; });
  if (Math.abs(sum - amount) > 0.05) {
    throw new Error('Splits (' + sum.toFixed(2) + ') do not add up to amount (' + amount.toFixed(2) + ').');
  }
}

function expenseToRow(id, x, createdAt) {
  var now = new Date().toISOString();
  return [
    id,
    String(x.date || '').slice(0, 10),
    String(x.description || '').slice(0, 120),
    String(x.category || 'General'),
    Number(x.amount),
    String(x.paidBy),
    String(x.splitType || 'equal'),
    JSON.stringify(x.splits || {}),
    String(x.notes || '').slice(0, 300),
    x.type === 'settlement' ? 'settlement' : 'expense',
    String(x.createdBy || ''),
    createdAt || now,
    now,
    false
  ];
}

function addExpense(x) {
  validateExpense(x);
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_EXPENSES);
  sheet.appendRow(expenseToRow(Utilities.getUuid(), x, null));
}

function findExpenseRow(sheet, id) {
  var ids = sheet.getRange(2, 1, Math.max(sheet.getLastRow() - 1, 1), 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(id)) return i + 2;
  }
  throw new Error('Expense not found: ' + id);
}

function updateExpense(id, x) {
  validateExpense(x);
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_EXPENSES);
  var range = sheet.getRange(findExpenseRow(sheet, id), 1, 1, EXPENSE_HEADERS.length);
  var createdAt = range.getValues()[0][11]; // preserve CreatedAt
  range.setValues([expenseToRow(id, x, String(createdAt))]);
}

function deleteExpense(id) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_EXPENSES);
  var row = findExpenseRow(sheet, id);
  sheet.getRange(row, 14).setValue(true); // Deleted flag
  sheet.getRange(row, 13).setValue(new Date().toISOString());
}

function updateSetting(key, value) {
  if (!key) throw new Error('Setting key required.');
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_MASTER);
  var rows = sheet.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (rows[i][0] === 'SETTING' && rows[i][1] === key) {
      sheet.getRange(i + 1, 3).setValue(String(value));
      return;
    }
  }
  sheet.appendRow(['SETTING', key, String(value), new Date().toISOString()]);
}
