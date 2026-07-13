#!/usr/bin/env python3
"""
Lesestoff — desktop Anki sync.

Reads the vocab the user is learning from AnkiConnect (deck "New", tag
"vocab-de") READ-ONLY and pushes a snapshot to the Lesestoff backend so the
phone PWA (which can't reach localhost) always has fresh words to build
passages from.

For each note it extracts: the German term, an example sentence, the English
gloss, and card maturity (interval / reps / whether it's still new) — the
backend uses maturity to prioritise the words you're still shaky on.

Config: ~/.config/lesestoff/config.json  (chmod 600)
    {
      "backend_url": "https://script.google.com/macros/s/…/exec",
      "secret": "the same APP_SECRET you set in Script Properties"
    }
(Env vars LESESTOFF_BACKEND_URL / LESESTOFF_SECRET override the file.)

Run:
    python3 sync-anki.py            # sync now
    python3 sync-anki.py --dry-run  # parse + print, don't push
    python3 sync-anki.py --json     # print the payload it would send

Anki must be running (this opens it if it isn't). stdlib only.
"""

import json
import os
import re
import sys
import time
import subprocess
import urllib.request
import urllib.error

ANKI_URL = "http://localhost:8765"
QUERY = "deck:New tag:vocab-de"
CONFIG_PATH = os.path.expanduser("~/.config/lesestoff/config.json")

TAG_RE = re.compile(r"<[^>]+>")


# ----------------------------------------------------------------- AnkiConnect

def anki(action, **params):
    payload = json.dumps({"action": action, "version": 6, "params": params}).encode()
    req = urllib.request.Request(ANKI_URL, data=payload,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        data = json.load(r)
    if data.get("error"):
        raise RuntimeError("AnkiConnect: %s" % data["error"])
    return data["result"]


def ensure_anki_running():
    for attempt in range(20):
        try:
            if anki("version") >= 6:
                return
        except Exception:
            if attempt == 0:
                subprocess.run(["open", "-a", "Anki"], check=False)
            time.sleep(1.5)
    raise SystemExit("Anki did not become reachable on localhost:8765")


# ----------------------------------------------------------------- field parse

def clean(text):
    """Strip HTML tags/entities from an Anki field down to plain text."""
    text = text.replace("&nbsp;", " ")
    text = TAG_RE.sub("", text)
    text = (text.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
                .replace("&quot;", '"').replace("&#39;", "'"))
    return re.sub(r"\s+", " ", text).strip()


def split_pipe(value):
    """'term | example' -> ('term', 'example'); no pipe -> (value, '')."""
    parts = value.split("|", 1)
    if len(parts) == 2:
        return parts[0].strip(), parts[1].strip()
    return value.strip(), ""


def is_vocab_term(term, had_pipe):
    """A clean vocab term (to weave into passages) vs. a whole-sentence card.

    'term | example' cards are always terms. Pipe-less cards are terms only if
    they're short and don't read as a sentence (matches the Anki card-format
    convention: a term's pre-pipe segment is a short noun/verb phrase, never a
    full sentence)."""
    if had_pipe:
        return True
    words = term.split()
    if len(words) > 4:
        return False
    if term[-1:] in (".", "?", "!"):
        return False
    return True


def build_words(notes, cards_by_id):
    words = []
    dropped = 0
    for n in notes:
        fields = n.get("fields", {})
        front = clean(fields.get("Front", {}).get("value", ""))
        back = clean(fields.get("Back", {}).get("value", ""))
        if not front:
            continue
        term, example = split_pipe(front)
        gloss, _ = split_pipe(back)

        # skip whole-sentence cards — they aren't single vocab words, and feeding
        # them as targets pollutes passages with names and over-highlights commons
        if not is_vocab_term(term, "|" in front):
            dropped += 1
            continue

        # maturity: weakest of the note's two cards
        intervals, reps_list, is_new = [], [], False
        for cid in n.get("cards", []):
            c = cards_by_id.get(cid)
            if not c:
                continue
            intervals.append(max(0, int(c.get("interval", 0))))
            reps_list.append(int(c.get("reps", 0)))
            if int(c.get("type", 0)) == 0:  # 0 = new
                is_new = True
        words.append({
            "id": str(n["noteId"]),
            "term": term,
            "example": example,
            "gloss": gloss,
            "interval": min(intervals) if intervals else 0,
            "reps": min(reps_list) if reps_list else 0,
            "is_new": is_new,
        })
    return words, dropped


# ----------------------------------------------------------------- config / push

def load_config():
    url = os.environ.get("LESESTOFF_BACKEND_URL", "")
    secret = os.environ.get("LESESTOFF_SECRET", "")
    if (not url or not secret) and os.path.exists(CONFIG_PATH):
        with open(CONFIG_PATH) as f:
            cfg = json.load(f)
        url = url or cfg.get("backend_url", "")
        secret = secret or cfg.get("secret", "")
    return url, secret


def push(url, secret, words):
    body = json.dumps({"action": "sync_vocab", "secret": secret, "words": words}).encode()
    req = urllib.request.Request(url, data=body,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


# ----------------------------------------------------------------- main

def main():
    dry = "--dry-run" in sys.argv
    dump = "--json" in sys.argv

    ensure_anki_running()
    note_ids = anki("findNotes", query=QUERY)
    if not note_ids:
        print("No notes match '%s' — nothing to sync." % QUERY)
        return
    notes = anki("notesInfo", notes=note_ids)

    all_card_ids = [cid for n in notes for cid in n.get("cards", [])]
    cards = anki("cardsInfo", cards=all_card_ids) if all_card_ids else []
    cards_by_id = {c["cardId"]: c for c in cards}

    words, dropped = build_words(notes, cards_by_id)
    print("Parsed %d vocab terms from Anki (skipped %d whole-sentence cards)." % (len(words), dropped))

    if dump:
        print(json.dumps(words[:5], ensure_ascii=False, indent=2))
        print("… (%d total)" % len(words))

    if dry:
        new_count = sum(1 for w in words if w["is_new"])
        print("Dry run — not pushing. %d still new, %d in review." %
              (new_count, len(words) - new_count))
        return

    url, secret = load_config()
    if not url:
        raise SystemExit("No backend_url — set it in %s or LESESTOFF_BACKEND_URL." % CONFIG_PATH)

    try:
        res = push(url, secret, words)
    except urllib.error.HTTPError as e:
        raise SystemExit("Push failed: HTTP %s — %s" % (e.code, e.read()[:200]))

    if res.get("ok"):
        print("Synced %d words to the backend." % res.get("count", 0))
    else:
        raise SystemExit("Backend rejected sync: %s" % res.get("error"))


if __name__ == "__main__":
    main()
