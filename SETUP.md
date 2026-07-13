# Lesestoff — setup (~10 minutes, one time)

Three pieces: the **backend** (a Google Apps Script that generates passages and
holds your API key), the **desktop sync** (reads your Anki vocab and feeds the
backend), and the **app** itself (already built — just needs the backend URL).

Only you can do the Google steps — Google lets just the account owner deploy a
script. Everything else is wired up.

---

## 1 · Backend (Apps Script)

1. **Create the spreadsheet.** At [sheets.google.com](https://sheets.google.com)
   (as ritchie3237@gmail.com) create a blank sheet named `Lesestoff`. The
   Vocab / Passages / Usage / Meta tabs create themselves on first use.

2. **Open the editor:** in the sheet, **Extensions → Apps Script**.

3. **Paste the code.** Delete the placeholder, paste all of
   [`apps-script/Code.gs`](apps-script/Code.gs). Save (⌘S).

4. **Set the manifest.** In the editor: **Project Settings (gear) → check
   “Show appsscript.json”**. Open `appsscript.json`, replace its contents with
   [`apps-script/appsscript.json`](apps-script/appsscript.json), save. (This
   pins the scopes to just external-request + this sheet — no Gmail, Calendar,
   or Drive.)

5. **Add two Script Properties** (gear → **Script properties → Add**):
   - `ANTHROPIC_API_KEY` — a key from
     [console.anthropic.com](https://console.anthropic.com). Name it `lesestoff`
     and use it nowhere else, so the in-app spend number stays exact.
   - `APP_SECRET` — any long random string you make up (e.g. from a password
     manager). This same value goes in `config.js` and the sync config so the
     passage generator isn’t an open proxy.

6. **Deploy:** **Deploy → New deployment → (gear) Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**

   Deploy, then authorize (click **Advanced → Go to Lesestoff (unsafe)** if it
   warns it’s unverified — that’s just because you wrote it yourself).

7. **Copy the Web app URL** (`https://script.google.com/macros/s/…/exec`).

---

## 2 · App config

Put the URL and secret into [`config.js`](config.js) (edit locally, or right on
GitHub):

```js
window.LESESTOFF_SCRIPT_URL = "https://script.google.com/macros/s/…/exec";
window.LESESTOFF_SECRET     = "the same APP_SECRET you set above";
```

The app is served at **ritchie3237.github.io/german-coach** — open it in Safari
→ Share → **Add to Home Screen** to dock it next to Docket.

> Note: `config.js` is public on GitHub Pages, so the secret is light
> protection (it stops casual abuse if the URL leaks), not a real auth wall —
> same trust model as Docket’s unguessable URL. Fine for a personal app.

---

## 3 · Desktop Anki sync

This reads your `vocab-de` cards (read-only) and pushes them to the backend so
the app always has fresh words.

1. **Config file** — create `~/.config/lesestoff/config.json`:
   ```json
   {
     "backend_url": "https://script.google.com/macros/s/…/exec",
     "secret": "the same APP_SECRET"
   }
   ```
   ```sh
   mkdir -p ~/.config/lesestoff
   chmod 600 ~/.config/lesestoff/config.json
   ```

2. **First sync** (Anki must be running):
   ```sh
   python3 ~/german-coach/sync-anki.py
   ```
   You should see `Synced N words to the backend.`

3. **Schedule it daily at 5:45am** (so words are fresh before morning reading):
   ```sh
   cp ~/german-coach/com.ritchie.lesestoff-sync.plist ~/Library/LaunchAgents/
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.ritchie.lesestoff-sync.plist
   ```
   Manage it later:
   - Run now:  `launchctl kickstart -k gui/$(id -u)/com.ritchie.lesestoff-sync`
   - Unload:   `launchctl bootout gui/$(id -u)/com.ritchie.lesestoff-sync`
   - Logs:     `~/Library/Logs/lesestoff-sync.log`

That’s it. Open the app — it builds today’s passage from your weakest words,
and reopening it never re-bills (passages cache per day).

---

## Updating the backend later

Edits to `Code.gs` go live only after **Deploy → Manage deployments →
(pencil) → Version: New version → Deploy**. The URL stays the same.
