# FamilySplit

A Splitwise-style, installable single page web app for family expense sharing. No backend, no accounts. A Google Sheet is the database, Apps Script is the API, and anyone with the link joins by entering their name.

## Files

| File | Purpose |
|---|---|
| `index.html` | App shell (login, dashboard, activity, stats, modals) |
| `style.css` | Theme, dark mode, animations |
| `app.js` | All logic: API client, balances, splits, charts, PWA |
| `Code.gs` | Apps Script backend, maintained by the sheet owner |

## Admin setup (one time, ~10 minutes)

### 1. Create the sheet
1. Create a new Google Sheet (any name).
2. Extensions > Apps Script. Delete the default code, paste `Code.gs`, save.
3. In the editor, select the `setup` function and click Run. Authorize when asked.
   This creates two tabs: `Master` (settings + members) and `Expenses` (raw data).

### 2. Deploy the API
1. Deploy > New deployment > gear icon > Web app.
2. Execute as: **Me**. Who has access: **Anyone**.
3. Deploy and copy the Web App URL (ends with `/exec`).

Note: after any future change to `Code.gs`, use Deploy > Manage deployments > Edit > New version, so the same URL keeps working.

### 3. Configure the app
1. Open `app.js` and paste the Web App URL into `API_URL` at the top.
2. Host the three web files anywhere static and free, for example GitHub Pages, Netlify Drop, or Cloudflare Pages. HTTPS is required for PWA install.
3. Share the URL with the family. That link is the only "password", so treat it accordingly.

### 4. Optional settings
In the `Master` tab you can edit:
- `groupName` value, shown in the app header
- `currency` value, the symbol used everywhere (default ₹)

## Features

- Join with just a name, returning users are remembered on the device
- Add, edit, delete expenses with description, amount, date, category, notes
- Split equally, by exact amounts, by percentage, or by shares
- Dashboard: your net balance, who owes you, whom you owe
- Simplified group debts (minimum number of payments)
- Settle up with one tap suggestions and confetti
- Activity feed grouped by month, with search and member filter
- Stats: monthly filter, category doughnut, paid-by-member bar chart
- Refresh button plus pull-to-refresh on mobile
- Offline-friendly: last data is cached locally and shown instantly on launch
- Installable PWA with dark mode support

## Notes and limits

- Data refreshes on launch and on demand, not realtime, by design.
- Concurrent writes are protected by a server-side lock in Apps Script.
- Deletes are soft deletes, the row stays in the sheet with a `Deleted` flag, so the admin can audit or restore.
- The PWA manifest is injected from JS to honor the 3-file constraint. Chrome on Android shows the install prompt; if it ever does not, adding a separate `manifest.json` and a tiny service worker makes installability bulletproof.
- Editing an expense that was split by % or shares reopens it as exact amounts (the computed result), which keeps the sheet schema simple.
