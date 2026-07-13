/**
 * Lesestoff - German immersion reading coach backend.
 *
 * Generates a short daily German passage built from the vocab the user is
 * actually learning in Anki (deck "New", tag "vocab-de"), with a glossary and
 * comprehension questions, ramping difficulty by CEFR level. The passage is
 * cached per day so reopening the app never re-bills the API.
 *
 * Endpoints (deploy as Web app: Execute as Me, Anyone has access):
 *  - GET  ?action=passage&secret=...&level=B1[&date=YYYY-MM-DD][&fresh=1]
 *        -> today's passage (generate-if-missing; fresh=1 forces a new one)
 *  - GET  ?action=stats&secret=...
 *        -> month-to-date API spend, vocab count, passages generated, last sync
 *  - POST {action:"sync_vocab", secret, words:[...]}
 *        -> desktop sync job replaces the vocab snapshot (read-only pull from Anki)
 *
 * Setup:
 *  - Anthropic API key in Script Properties (ANTHROPIC_API_KEY).
 *  - Shared secret in Script Properties (APP_SECRET) - same value goes in the
 *    PWA's config.js and the desktop sync script, so the Haiku proxy isn't open.
 *  Sheets (Vocab, Passages, Usage, Meta) are created automatically on first use.
 *
 * Least privilege (see appsscript.json): the only scopes are external_request
 * (to call the Anthropic API) and spreadsheets.currentonly (this bound sheet).
 * No Gmail, no Calendar, no Drive. The desktop job reads Anki read-only.
 */

// Haiku 4.5 pricing (USD per million tokens) - used for the in-app spend display.
var PRICE_IN_PER_MTOK = 1.0;
var PRICE_OUT_PER_MTOK = 5.0;

// CEFR levels the difficulty engine ramps across (client owns the current level).
var LEVELS = ["A2", "B1", "B2", "C1"];

// How many target vocab words to weave into a passage, by level.
var WORDS_PER_LEVEL = { A2: 5, B1: 6, B2: 7, C1: 8 };

// Don't reuse a word in a passage if it was used within this many days (when the
// pool is large enough to avoid it) - keeps daily passages feeling fresh.
var REUSE_COOLDOWN_DAYS = 5;

// Everyday settings the passage can be set in, so it isn't all work-German.
// One is picked at random per generation; the model skips vocab that doesn't fit.
var TOPICS = [
  "everyday family life with two young kids",
  "running training or getting ready for a race",
  "cooking a healthy dinner at home",
  "a weekend hike or a climbing trip",
  "a game of tennis or a workout",
  "planning a trip or a short holiday",
  "a small slice-of-life moment (a cafe, a market, chatting with neighbours)",
  "a light popular-science or technology story",
  "a situation at the office / at work",
  "getting things done around the house or with errands",
];

// ---------------------------------------------------------------- sheet access

function getSpreadsheet() {
  return SpreadsheetApp.getActiveSpreadsheet();
}

function getTab(name, headers) {
  var ss = getSpreadsheet();
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

// id = Anki note id. term/example/gloss parsed from the card. interval/reps =
// maturity (lower = weaker, prioritised). last_used = YYYY-MM-DD it last appeared.
var VOCAB_HEADERS = ["id", "term", "example", "gloss", "interval", "reps", "is_new", "last_used"];
function getVocabSheet() { return getTab("Vocab", VOCAB_HEADERS); }

var PASSAGE_HEADERS = ["id", "date", "level", "title", "json", "created_at"];
function getPassagesSheet() { return getTab("Passages", PASSAGE_HEADERS); }

// Words the user tapped for a translation while reading = a signal they're still
// shaky on them. in_deck = whether it's already one of their Anki vocab terms;
// added_to_anki = a desktop helper has since turned a new one into a card.
var TAP_HEADERS = ["word", "en", "count", "first_tapped", "last_tapped", "in_deck", "added_to_anki"];
function getTapsSheet() { return getTab("Taps", TAP_HEADERS); }

function getUsageSheet() { return getTab("Usage", ["timestamp", "input_tokens", "output_tokens", "cost_usd"]); }

// Small key/value tab for things like last_sync time.
function getMetaSheet() { return getTab("Meta", ["key", "value"]); }

function metaGet(key) {
  var sheet = getMetaSheet();
  var last = sheet.getLastRow();
  if (last < 2) return "";
  var rows = sheet.getRange(2, 1, last - 1, 2).getValues();
  for (var i = 0; i < rows.length; i++) if (rows[i][0] === key) return rows[i][1];
  return "";
}

function metaSet(key, value) {
  var sheet = getMetaSheet();
  var last = sheet.getLastRow();
  if (last >= 2) {
    var rows = sheet.getRange(2, 1, last - 1, 2).getValues();
    for (var i = 0; i < rows.length; i++) {
      if (rows[i][0] === key) { sheet.getRange(i + 2, 2).setValue(value); return; }
    }
  }
  sheet.appendRow([key, value]);
}

function readVocab() {
  var sheet = getVocabSheet();
  var last = sheet.getLastRow();
  if (last < 2) return [];
  var rows = sheet.getRange(2, 1, last - 1, VOCAB_HEADERS.length).getValues();
  return rows.map(function (r, i) {
    return {
      _row: i + 2,
      id: String(r[0]),
      term: String(r[1]),
      example: String(r[2]),
      gloss: String(r[3]),
      interval: Number(r[4]) || 0,
      reps: Number(r[5]) || 0,
      is_new: r[6] === true || r[6] === "TRUE" || r[6] === 1,
      last_used: r[7] ? toDateStr(r[7]) : "",
    };
  });
}

// ---------------------------------------------------------------- helpers

function todayStr() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
}

// Sheets silently coerces a "yyyy-MM-dd" string cell into a Date. Normalize
// whatever comes back (Date or string) to a "yyyy-MM-dd" string for comparison.
function toDateStr(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), "yyyy-MM-dd");
  return String(v).slice(0, 10);
}

// Normalize a German word/phrase for matching: lowercase, drop a leading
// article, strip parenthetical notes and punctuation. "die Abmahnung" and
// "angucken (separable: ...)" collapse to their bare lemma-ish form.
function normWord(s) {
  return String(s).toLowerCase()
    .replace(/\(.*?\)/g, " ")
    .replace(/^(der|die|das|ein|eine)\s+/, "")
    .replace(/[^a-zäöüß]+/g, " ")
    .trim();
}

function daysBetween(aStr, bStr) {
  if (!aStr || !bStr) return 99999;
  var a = new Date(aStr + "T00:00:00");
  var b = new Date(bStr + "T00:00:00");
  return Math.round((b - a) / 86400000);
}

function normLevel(lv) {
  lv = String(lv || "B1").toUpperCase();
  return LEVELS.indexOf(lv) >= 0 ? lv : "B1";
}

function checkSecret(e, body) {
  var want = PropertiesService.getScriptProperties().getProperty("APP_SECRET");
  if (!want) return true; // not configured -> open (personal use); set APP_SECRET to lock down
  var got = (e && e.parameter && e.parameter.secret) || (body && body.secret) || "";
  return String(got) === String(want);
}

// ---------------------------------------------------------------- GET

function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) || "passage";
  if (!checkSecret(e, null)) return jsonOut({ ok: false, error: "bad secret" });
  try {
    if (action === "stats") return jsonOut(statsPayload());
    if (action === "taps") return jsonOut(tapsPayload());
    return jsonOut(passagePayload(e.parameter || {}));
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  }
}

// Words the user looked up, newest first, for the "looked up" review panel.
function tapsPayload() {
  var sheet = getTapsSheet();
  var last = sheet.getLastRow();
  if (last < 2) return { ok: true, taps: [] };
  var rows = sheet.getRange(2, 1, last - 1, TAP_HEADERS.length).getValues();
  var taps = rows.map(function (r) {
    return {
      word: String(r[0]),
      en: String(r[1]),
      count: Number(r[2]) || 0,
      last_tapped: r[4] instanceof Date ? r[4].toISOString() : String(r[4]),
      in_deck: r[5] === true || r[5] === "TRUE",
      added: r[6] === true || r[6] === "TRUE",
    };
  });
  taps.sort(function (a, b) { return String(b.last_tapped).localeCompare(String(a.last_tapped)); });
  return { ok: true, taps: taps };
}

function statsPayload() {
  return {
    ok: true,
    week_cost_usd: weekToDateCost(),
    month_cost_usd: monthToDateCost(),
    vocab_count: Math.max(0, getVocabSheet().getLastRow() - 1),
    passages_count: Math.max(0, getPassagesSheet().getLastRow() - 1),
    last_sync: metaGet("last_sync") || "",
  };
}

// Return today's passage (generate-if-missing). fresh=1 always makes a new one.
function passagePayload(params) {
  var level = normLevel(params.level);
  var date = params.date ? String(params.date).slice(0, 10) : todayStr();
  var fresh = params.fresh === "1" || params.fresh === "true";

  if (!fresh) {
    var existing = findPassage(date);
    if (existing) return { ok: true, cached: true, passage: existing };
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    // re-check inside the lock so two opens on the same morning don't double-bill
    if (!fresh) {
      var again = findPassage(date);
      if (again) return { ok: true, cached: true, passage: again };
    }
    var made = generatePassage(level, date);
    if (made._err) return { ok: false, error: made._err };
    return { ok: true, cached: false, passage: made };
  } finally {
    lock.releaseLock();
  }
}

// Newest stored passage for a date, or null.
function findPassage(date) {
  var sheet = getPassagesSheet();
  var last = sheet.getLastRow();
  if (last < 2) return null;
  var rows = sheet.getRange(2, 1, last - 1, PASSAGE_HEADERS.length).getValues();
  for (var i = rows.length - 1; i >= 0; i--) {
    if (toDateStr(rows[i][1]) === date) {
      try { return JSON.parse(rows[i][4]); } catch (e) { return null; }
    }
  }
  return null;
}

// ---------------------------------------------------------------- generation

// Choose target words: favour weak (low interval / new) and not-recently-used,
// with some shuffle so passages vary day to day.
function selectWords(count) {
  var vocab = readVocab();
  if (!vocab.length) return [];
  var today = todayStr();

  var eligible = vocab.filter(function (w) {
    return daysBetween(w.last_used, today) >= REUSE_COOLDOWN_DAYS;
  });
  if (eligible.length < count) eligible = vocab.slice(); // relax if pool is small

  // weakest first: new cards, then lowest interval, then fewest reps
  eligible.sort(function (a, b) {
    if (a.is_new !== b.is_new) return a.is_new ? -1 : 1;
    if (a.interval !== b.interval) return a.interval - b.interval;
    return a.reps - b.reps;
  });

  // take a window of the weakest ~5x candidates, shuffle, pick `count`
  var window = eligible.slice(0, Math.max(count * 5, 20));
  for (var i = window.length - 1; i > 0; i--) {
    var j = Math.floor(Math.random() * (i + 1));
    var t = window[i]; window[i] = window[j]; window[j] = t;
  }
  return window.slice(0, count);
}

function markUsed(words, date) {
  var sheet = getVocabSheet();
  var col = VOCAB_HEADERS.indexOf("last_used") + 1;
  words.forEach(function (w) {
    if (w._row) sheet.getRange(w._row, col).setValue(date);
  });
}

var LEVEL_GUIDE = {
  A2: "4-5 short simple sentences. Present tense mostly. Everyday concrete topics.",
  B1: "5-7 sentences, one short paragraph. Mix of tenses, some subordinate clauses. Everyday and work topics.",
  B2: "7-9 sentences, a rich paragraph. Varied tenses, subordinate clauses, some idiom and connectors (allerdings, dennoch, obwohl).",
  C1: "9-12 sentences. Nuanced, abstract or professional topics. Sophisticated connectors, subjunctive, natural idiom.",
};

function generatePassage(level, date) {
  var count = WORDS_PER_LEVEL[level] || 6;
  var words = selectWords(count);
  if (!words.length) return { _err: "no vocab yet - run the Anki sync first" };

  var targetLines = words.map(function (w) {
    return "- " + w.term + (w.gloss ? "  (" + w.gloss + ")" : "");
  }).join("\n");

  var schema = {
    type: "object",
    properties: {
      title: { type: "string", description: "Short German title for the passage" },
      passage: { type: "string", description: "The German passage itself" },
      translation: { type: "string", description: "Natural full English translation of the passage" },
      glossary: {
        type: "array",
        description: "Every target word, plus any other word likely unknown at this level",
        items: {
          type: "object",
          properties: {
            de: { type: "string", description: "German word/phrase as it helps to learn it (nouns with article)" },
            en: { type: "string", description: "Concise English meaning" },
          },
          required: ["de", "en"],
          additionalProperties: false,
        },
      },
      questions: {
        type: "array",
        description: "Exactly 3 multiple-choice comprehension questions, in German",
        items: {
          type: "object",
          properties: {
            q: { type: "string", description: "Question in German about the passage" },
            options: { type: "array", items: { type: "string" }, description: "Exactly 3 answer options, in German" },
            answer: { type: "integer", description: "0-based index of the correct option" },
            why: { type: "string", description: "One short English line explaining the correct answer" },
          },
          required: ["q", "options", "answer", "why"],
          additionalProperties: false,
        },
      },
      used_terms: { type: "array", items: { type: "string" }, description: "Which target terms you actually used" },
    },
    required: ["title", "passage", "translation", "glossary", "questions", "used_terms"],
    additionalProperties: false,
  };

  var system =
    "You are a warm, engaging German reading-comprehension author writing for a motivated adult learner at CEFR level " +
    level + ". Write ONE short, natural, interesting passage in German that weaves in the target vocab words below so the " +
    "learner sees their own study words in real context. Vary the topic day to day (culture, daily life, work, travel, " +
    "science, a small story) - do not default to the same subject. Length and complexity for this level: " +
    (LEVEL_GUIDE[level] || LEVEL_GUIDE.B1) + " " +
    "Use each target word naturally (correct grammar, article, conjugation) - you may use most but not necessarily every one; " +
    "list the ones you used in used_terms. Then give a glossary (all target words plus anything else likely unknown at this " +
    "level), a natural English translation, and exactly 3 multiple-choice comprehension questions in German that test whether " +
    "the reader understood the passage (not trivia), each with 3 plausible options and the 0-based index of the correct one. " +
    "Keep the tone calm and encouraging.";

  var topic = TOPICS[Math.floor(Math.random() * TOPICS.length)];
  var user =
    "Target vocab words to weave in:\n" + targetLines +
    "\n\nSet today's passage in this everyday context: " + topic + ". " +
    "Weave the vocab in naturally; it's completely fine to skip a target word that doesn't fit this context. " +
    "Prefer everyday human situations over dry business writing unless the context is work.";

  var out = callClaude(system, user, schema, 3200);
  if (out && out._err) return out;

  // stamp metadata, store, and mark the words used so they cool down
  out.level = level;
  out.date = date;
  out.topic = topic;
  out.targets = words.map(function (w) { return { de: w.term, en: w.gloss }; });

  var id = Utilities.getUuid().slice(0, 8);
  getPassagesSheet().appendRow([id, date, level, out.title || "", JSON.stringify(out), new Date()]);
  markUsed(words, date);
  return out;
}

// ---------------------------------------------------------------- POST (sync)

function doPost(e) {
  var body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return jsonOut({ ok: false, error: "bad JSON" }); }
  if (!checkSecret(e, body)) return jsonOut({ ok: false, error: "bad secret" });

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    if (body.action === "sync_vocab") return jsonOut(handleSyncVocab(body));
    if (body.action === "log_tap") return jsonOut(handleLogTap(body));
    if (body.action === "mark_added") return jsonOut(handleMarkAdded(body));
    return jsonOut({ ok: false, error: "unknown action" });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

// Record a glossary tap. Upserts by normalized word: bumps count + last_tapped,
// or adds a new row (flagging whether it's already one of the user's Anki terms).
function handleLogTap(body) {
  var word = String(body.word || "").trim();
  if (!word) return { ok: false, error: "no word" };
  var en = String(body.en || "").trim();
  var nw = normWord(word);
  if (!nw) return { ok: false, error: "empty word" };

  var sheet = getTapsSheet();
  var last = sheet.getLastRow();
  var rows = last >= 2 ? sheet.getRange(2, 1, last - 1, TAP_HEADERS.length).getValues() : [];
  for (var i = 0; i < rows.length; i++) {
    if (normWord(rows[i][0]) === nw) {
      sheet.getRange(i + 2, 3).setValue((Number(rows[i][2]) || 0) + 1); // count
      sheet.getRange(i + 2, 5).setValue(new Date());                    // last_tapped
      return { ok: true };
    }
  }
  var inDeck = false;
  var vocab = readVocab();
  for (var j = 0; j < vocab.length; j++) {
    if (normWord(vocab[j].term) === nw) { inDeck = true; break; }
  }
  sheet.appendRow([word, en, 1, new Date(), new Date(), inDeck, false]);
  return { ok: true };
}

// Desktop Anki helper calls this after turning looked-up new words into cards.
function handleMarkAdded(body) {
  var words = (body.words || []).map(normWord);
  if (!words.length) return { ok: true, marked: 0 };
  var sheet = getTapsSheet();
  var last = sheet.getLastRow();
  if (last < 2) return { ok: true, marked: 0 };
  var rows = sheet.getRange(2, 1, last - 1, TAP_HEADERS.length).getValues();
  var marked = 0;
  for (var i = 0; i < rows.length; i++) {
    if (words.indexOf(normWord(rows[i][0])) >= 0) {
      sheet.getRange(i + 2, 7).setValue(true); // added_to_anki
      marked++;
    }
  }
  return { ok: true, marked: marked };
}

// Replace the vocab snapshot with the words the desktop job pulled from Anki.
// Carries over last_used per word id so cooldown survives a resync.
function handleSyncVocab(body) {
  var incoming = body.words || [];
  if (!incoming.length) return { ok: false, error: "no words" };

  var prevUsed = {};
  readVocab().forEach(function (w) { if (w.last_used) prevUsed[w.id] = w.last_used; });

  var sheet = getVocabSheet();
  var last = sheet.getLastRow();
  if (last > 1) sheet.getRange(2, 1, last - 1, VOCAB_HEADERS.length).clearContent();

  var rows = incoming.map(function (w) {
    var id = String(w.id || "");
    return [
      id,
      String(w.term || "").slice(0, 200),
      String(w.example || "").slice(0, 400),
      String(w.gloss || "").slice(0, 200),
      Number(w.interval) || 0,
      Number(w.reps) || 0,
      !!w.is_new,
      prevUsed[id] || "",
    ];
  });
  if (rows.length) sheet.getRange(2, 1, rows.length, VOCAB_HEADERS.length).setValues(rows);

  metaSet("last_sync", new Date().toISOString());
  return { ok: true, count: rows.length };
}

// ---------------------------------------------------------------- spend

function monthToDateCost() {
  var sheet = getUsageSheet();
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var rows = sheet.getRange(2, 1, last - 1, 4).getValues();
  var now = new Date();
  var total = 0;
  rows.forEach(function (r) {
    var ts = r[0];
    if (ts instanceof Date && ts.getMonth() === now.getMonth() && ts.getFullYear() === now.getFullYear()) {
      total += Number(r[3]) || 0;
    }
  });
  return Math.round(total * 10000) / 10000;
}

// Spend since the start of the current week (Sunday 00:00, script timezone).
// Compares yyyy-MM-dd strings so it's DST-safe.
function weekToDateCost() {
  var sheet = getUsageSheet();
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var tz = Session.getScriptTimeZone();
  var now = new Date();
  var isoDow = Number(Utilities.formatDate(now, tz, "u")); // 1=Mon ... 7=Sun
  var daysSinceSunday = isoDow % 7; // Sun->0, Mon->1, ... Sat->6
  var weekStart = Utilities.formatDate(new Date(now.getTime() - daysSinceSunday * 86400000), tz, "yyyy-MM-dd");
  var rows = sheet.getRange(2, 1, last - 1, 4).getValues();
  var total = 0;
  rows.forEach(function (r) {
    var ts = r[0];
    if (ts instanceof Date && Utilities.formatDate(ts, tz, "yyyy-MM-dd") >= weekStart) {
      total += Number(r[3]) || 0;
    }
  });
  return Math.round(total * 10000) / 10000;
}

// ---------------------------------------------------------------- Claude

function getAnthropicKey() {
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty("ANTHROPIC_API_KEY") || props.getProperty("Anthropic_API_Key");
  return key ? key.trim() : null;
}

// One structured-output call to Haiku. Returns the parsed object, or {_err}.
function callClaude(systemPrompt, userContent, schema, maxTokens) {
  var key = getAnthropicKey();
  if (!key) return { _err: "no ANTHROPIC_API_KEY script property found" };

  var payload = {
    model: "claude-haiku-4-5",
    max_tokens: maxTokens || 2048,
    system: systemPrompt,
    messages: [{ role: "user", content: userContent }],
    output_config: { format: { type: "json_schema", schema: schema } },
  };

  var res = UrlFetchApp.fetch("https://api.anthropic.com/v1/messages", {
    method: "post",
    contentType: "application/json",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });

  if (res.getResponseCode() !== 200) {
    return { _err: "API HTTP " + res.getResponseCode() + ": " + res.getContentText().slice(0, 300) };
  }
  var data = JSON.parse(res.getContentText());

  if (data.usage) {
    var cost =
      (data.usage.input_tokens / 1e6) * PRICE_IN_PER_MTOK +
      (data.usage.output_tokens / 1e6) * PRICE_OUT_PER_MTOK;
    getUsageSheet().appendRow([new Date(), data.usage.input_tokens, data.usage.output_tokens, cost]);
  }

  if (data.stop_reason === "refusal") return { _err: "refusal" };
  var textBlock = (data.content || []).filter(function (b) { return b.type === "text"; })[0];
  if (!textBlock) return { _err: "no text block in response" };
  try { return JSON.parse(textBlock.text); } catch (e) { return { _err: "unparseable model output" }; }
}

// ---------------------------------------------------------------- util

function jsonOut(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
