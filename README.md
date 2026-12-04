# Family Hub

A small collection of installable web tools for the family. The home page (`index.html`) links to each tool, and every tool lives in its own folder so they stay independent.

| Tool | Folder | What it does |
|---|---|---|
| FamilySplit | [`expenses/`](expenses/) | Splitwise-style family expense sharing on a Google Sheet |
| Aligner Tracker | [`aligners/`](aligners/) | Tracks aligner wear time and breaks, and tells you when to switch sets |

## Structure

```
index.html              Home page with a card for each tool
expenses/               FamilySplit web app (index.html, app.js, style.css)
aligners/               Aligner Tracker web app (+ service worker, manifest, icons)
backend/expenses/       Google Apps Script backend for FamilySplit (Code.gs)
```

Everything is static HTML, CSS and JavaScript with no build step. Host the repo on GitHub Pages (or any static host with HTTPS). Each tool stores its browser data under its own prefix (`fs_` for FamilySplit, `al_` for Aligner Tracker); a new tool should pick its own prefix.

### Adding a tool
1. Create a new folder with its own `index.html`.
2. Add a card for it in the root `index.html`.
3. Link back to the hub with `href="../"`.

---

## Aligner Tracker

Everything is stored on the device only (no account, no server).

- **Setup:** current set, total sets, the day of the set you're on, days per set (default 10) and daily goal (default 21h).
- **Wear / break button:** tap *Take a break* when the aligners come out and *Put aligners back in* when they go back. Tag the reason (eating, drink, brushing, cleaning, other), or move the start back 5 to 15 minutes if you forgot to tap.
- **Today ring:** hours worn today, how much break time is left, and the latest time to put them back to still reach the goal.
- **Set rules** (pick one in Settings):
  - *Strict* (default): a day counts only if it reaches the goal (with a grace of 30 min, so "around 21h"). A set is done after 10 counted days, so every short day adds one more day.
  - *Flexible:* a set is done after 10 days and 10 × 21h of total wear, so a short day can be made up later.
- **Switching sets:** the app shows when the set is ready and records each set in the history. You can choose whether the new set's Day 1 is today or tomorrow, which helps if you switch at night.
- **History:** 14-day chart, 7-day average, streak, breaks per day, break time by reason, a log of past sets, and an editable break log. You can add breaks you forgot to record.
- **Treatment progress:** percent done and estimated finish date.
- **Backup:** export or import a JSON file. You can also download a calendar file (`.ics`) with every planned switch date.

### Notifications
Reminders come from the app and its service worker, with no Firebase or other push service:
- after 30 min of break (configurable), then every 15 min until you resume, with a *They're back in* button
- when today's goal is about to become unreachable, and when it does
- when the current set is finished

Limitation: without a push server, the phone can only show a reminder while the app is running (open or in the background). If Android or iOS fully closes the app, the reminder appears when you next open it. To make reminders more reliable, install the app to your home screen and leave it in recent apps. For set changes, also import the `.ics` calendar file. On iPhone, notifications only work after you add the app to the Home Screen (iOS 16.4+).

---

## FamilySplit

A Splitwise-style, installable single page web app for family expense sharing. No accounts. A Google Sheet is the database, Apps Script is the API, and anyone with the link joins by entering their name.

| File | Purpose |
|---|---|
| `expenses/index.html` | App shell (login, dashboard, activity, stats, modals) |
| `expenses/style.css` | Theme, dark mode, animations |
| `expenses/app.js` | All logic: API client, balances, splits, charts, PWA |
| `backend/expenses/Code.gs` | Apps Script backend, maintained by the sheet owner |

### Admin setup (one time, ~10 minutes)

#### 1. Create the sheet
1. Create a new Google Sheet (any name).
2. Extensions > Apps Script. Delete the default code, paste `backend/expenses/Code.gs`, save.
3. In the editor, select the `setup` function and click Run. Authorize when asked.
   This creates two tabs: `Master` (settings + members) and `Expenses` (raw data).

#### 2. Deploy the API
1. Deploy > New deployment > gear icon > Web app.
2. Execute as: **Me**. Who has access: **Anyone**.
3. Deploy and copy the Web App URL (ends with `/exec`).

Note: after any future change to `Code.gs`, use Deploy > Manage deployments > Edit > New version, so the same URL keeps working.

#### 3. Configure the app
1. Open `expenses/app.js` and paste the Web App URL into `API_URL` at the top.
2. Push to GitHub Pages (or any static HTTPS host). The app is served at `/expenses/` under the site.
3. Share the URL with the family. That link is the only "password", so treat it accordingly.

#### 4. Optional settings
In the `Master` tab you can edit:
- `groupName` value, shown in the app header
- `currency` value, the symbol used everywhere (default ₹)

### Features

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

### Notes and limits

- Data refreshes on launch and on demand, not realtime, by design.
- Concurrent writes are protected by a server-side lock in Apps Script.
- Deletes are soft deletes, the row stays in the sheet with a `Deleted` flag, so the admin can audit or restore.
- The PWA manifest is injected from JS. Chrome on Android shows the install prompt; if it ever does not, adding a separate `manifest.json` and a tiny service worker makes installability bulletproof.
- Editing an expense that was split by % or shares reopens it as exact amounts (the computed result), which keeps the sheet schema simple.
