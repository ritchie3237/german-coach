# Lesestoff

A daily German reading + listening coach that builds short, graded passages
from the vocab you’re actually learning in Anki — so you see your own study
words in real context instead of flashcards alone. A companion to the
`vocab-de` Anki pipeline; a phone-bookmarkable PWA in the home-screen dock next
to Docket, Fuel, and Garmin.

**Live:** [ritchie3237.github.io/german-coach](https://ritchie3237.github.io/german-coach)

## How it works

```
Desktop (sync-anki.py, daily 5:45am)
   reads AnkiConnect :8765  ·  deck "New" · tag "vocab-de"  ·  READ-ONLY
   → pushes {term, example, gloss, interval, reps} to the backend
        │
Apps Script backend  (holds the API key — never ships to the phone)
   → picks 5–8 of your weakest / least-recently-seen words
   → Haiku 4.5 writes a passage + glossary + 3 comprehension questions
   → caches per day (reopening is free) · logs token spend
        │
PWA (this repo, GitHub Pages)
   → read + 🔊 listen (on-device de-DE speech)
   → tap any word for its meaning
   → answer 3 questions · rate easy / ok / hard
   → streak + adaptive CEFR level (A2–C1), kept in localStorage
```

## Daily use

Open it once a day. Read (or listen to) the passage, tap words you don’t know,
answer the three questions, and rate how it felt. **Easy** nudges the level up,
**Hard** nudges it down — it starts at **B1** and adapts. Rating the passage
ticks your streak. Tap the level pill for manual control or to reset.

## Difficulty engine

Level is a float over `[A2, B1, B2, C1]` starting at B1 (1.0). Each rating moves
it: easy `+0.34`, hard `−0.34`, ok `+0.05` (a slow drift up while you’re
comfortable). Three easies ≈ one level up. Passage length and grammar
complexity scale with the level in the generation prompt.

## Cost

Haiku 4.5, one small generation per day — roughly **15–25¢/month** even with a
few extra passages. The footer shows month-to-date spend, pulled from the
backend’s Usage log.

## Layout

| path | what |
|------|------|
| `index.html` | the whole app (reader, TTS, questions, streak/level engine) |
| `config.js` | backend URL + shared secret (you fill this in) |
| `sw.js` · `manifest.webmanifest` | PWA shell cache + install metadata |
| `apps-script/Code.gs` | passage generation, vocab store, spend tracking |
| `apps-script/appsscript.json` | least-privilege scopes (external request + this sheet only) |
| `sync-anki.py` | desktop → backend vocab sync (stdlib only) |
| `com.ritchie.lesestoff-sync.plist` | launchd job for daily sync |

See [SETUP.md](SETUP.md) to wire it up.

## Privacy / least privilege

- The Anthropic API key lives only in Apps Script properties, never in this repo
  or the phone app.
- The backend scopes are external-request + the one bound spreadsheet. No Gmail,
  Calendar, or Drive.
- The desktop job reads Anki **read-only** — it never writes to your deck.
- Streak and level live only on your device; no accounts, no login.
