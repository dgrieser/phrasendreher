#!/usr/bin/env node
// Erzeugt server/data/partners.json. Für jede Redewendung:
//   meaning   kurze Umschreibung der Bedeutung (per LLM, von Hand korrigierbar)
//   similar   die 10 Redewendungen mit der ähnlichsten Bedeutung (Embeddings der Umschreibungen)
//   image     die 10 Redewendungen mit dem ähnlichsten Bild/Wortlaut (Embeddings der Redewendung selbst)
//   sound     die Redewendungen mit einem ähnlich klingenden Wort (Kölner Phonetik und Reime, ohne API)
// Grammatische Partner stehen nicht in der Datei – die liefert der Mischmotor (public/dreher.js) zur Laufzeit.
//
//   make partners                                         aktualisieren und prüfen in einem Schritt
//   LLM_API_KEY=… node scripts/build-partners.js          nur fehlende Umschreibungen erzeugen, Nachbarn und Klang neu berechnen
//   LLM_API_KEY=… node scripts/build-partners.js --all    alle Umschreibungen neu erzeugen (überschreibt Korrekturen!)
//   node scripts/build-partners.js --check                prüft ohne API, ob die Datei zur Liste passt
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const { DEFAULT_MODEL, requestFields } = require(path.join(ROOT, "server", "models.js"));
const OUT = path.join(ROOT, "server", "data", "partners.json");
const BASE_URL = (process.env.LLM_BASE_URL || "https://llm.aihosting.mittwald.de/v1").replace(/\/+$/, "");
const API_KEY = process.env.LLM_API_KEY || "";
// Dasselbe Modell wie der Automat (LLM_MODEL), sofern PARTNERS_MODEL nichts anderes vorgibt.
const CHAT_MODEL = process.env.PARTNERS_MODEL || process.env.LLM_MODEL || DEFAULT_MODEL;
const EMBED_MODEL = process.env.PARTNERS_EMBED_MODEL || "Qwen3-Embedding-8B";
const NEIGHBORS = 10;

function loadList() {
  global.window = {};
  delete require.cache[require.resolve(path.join(ROOT, "public", "redewendungen.js"))];
  require(path.join(ROOT, "public", "redewendungen.js"));
  return global.window.REDEWENDUNGEN;
}

function loadExisting() {
  try { return JSON.parse(fs.readFileSync(OUT, "utf8")); } catch (e) { return null; }
}

// Was fehlt oder überzählig ist – Grundlage für --check und den Server.
function diff(list, data) {
  const entries = (data && data.entries) || {};
  return {
    missing: list.filter((p) => !entries[p] || !Array.isArray(entries[p].sound)),
    extra: Object.keys(entries).filter((p) => !list.includes(p)),
  };
}

async function api(endpoint, body) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(BASE_URL + endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + API_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(180000),
    });
    if (res.ok) return res.json();
    const text = await res.text();
    if (attempt >= 3 || res.status < 500 && res.status !== 429) throw new Error(`${endpoint}: HTTP ${res.status} ${text.slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
}

// ---------- Bedeutungen ----------
const MEANING_PROMPT = `Erkläre für jede deutsche Redewendung ihre übertragene Bedeutung in einfachen Worten (5–12 Wörter).
Wiederhole keine Wörter oder Bilder der Redewendung – es geht nur um den Sinn, so wie man ihn einem Kind erklären würde.
Achte auf Ironie und regionale Bedeutungen. Beispiele:
"Auf dem Schlauch stehen" → "etwas gerade nicht begreifen"
"Polen ist offen" → "jetzt ist alles möglich, es herrscht Chaos"
"Pünktlich wie die Maurer" → "auf die Minute genau Feierabend machen"
Antworte nur mit JSON: {"1": "…", "2": "…"}`;

async function describeBatch(batch) {
  const data = await api("/chat/completions", {
    model: CHAT_MODEL,
    messages: [{ role: "system", content: MEANING_PROMPT }, { role: "user", content: batch.map((p, i) => `${i + 1}. ${p}`).join("\n") }],
    // Denksteuerung in der Form, die das gewählte Modell versteht (server/models.js).
    ...requestFields({ model: CHAT_MODEL, thinking: true, effort: "low", temperature: 0.6, max_tokens: 12000 }),
  });
  const raw = data.choices[0].message.content || "";
  const json = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  const out = {};
  batch.forEach((p, i) => {
    const text = typeof json[String(i + 1)] === "string" ? json[String(i + 1)].trim().replace(/\.$/, "") : "";
    if (text) out[p] = text;
  });
  return out;
}

async function describe(todo) {
  const result = {};
  let rest = todo;
  for (let round = 1; rest.length && round <= 3; round++) {
    // Bei Wiederholungen kleinere Stapel – manche Antworten scheitern nur an der Menge.
    const size = 20 >> (round - 1);
    const batches = [];
    for (let i = 0; i < rest.length; i += size) batches.push(rest.slice(i, i + size));
    // Ein paar Stapel gleichzeitig, damit es nicht ewig dauert.
    for (let i = 0; i < batches.length; i += 6) {
      await Promise.all(batches.slice(i, i + 6).map((b) => describeBatch(b)
        .then((r) => Object.assign(result, r))
        .catch((err) => console.error(`\n  Stapel fehlgeschlagen: ${err.message}`))));
      process.stdout.write(`\r  Umschreibungen: ${Object.keys(result).length}/${todo.length}`);
    }
    rest = rest.filter((p) => !result[p]);
  }
  process.stdout.write("\n");
  if (rest.length) console.warn(`  Ohne Umschreibung geblieben (${rest.length}): ${rest.join(" | ")}`);
  return result;
}

// ---------- Bild-Nachbarn ----------
async function embed(texts, label) {
  const vectors = [];
  for (let i = 0; i < texts.length; i += 200) {
    const data = await api("/embeddings", { model: EMBED_MODEL, input: texts.slice(i, i + 200) });
    for (const item of data.data.sort((a, b) => a.index - b.index)) {
      const norm = Math.hypot(...item.embedding);
      vectors.push(item.embedding.map((x) => x / norm));
    }
    process.stdout.write(`\r  Embeddings (${label}): ${vectors.length}/${texts.length}`);
  }
  process.stdout.write("\n");
  return vectors;
}

function neighbors(list, vectors) {
  const out = {};
  list.forEach((p, i) => {
    const scores = [];
    for (let j = 0; j < list.length; j++) {
      if (j === i) continue;
      let s = 0;
      const a = vectors[i], b = vectors[j];
      for (let k = 0; k < a.length; k++) s += a[k] * b[k];
      scores.push([j, s]);
    }
    scores.sort((x, y) => y[1] - x[1]);
    out[p] = scores.slice(0, NEIGHBORS).map(([j]) => list[j]);
  });
  return out;
}

// ---------- Klang ----------
const STOP = new Set(("aber alle alles als also auch auf aus bei beim bin bis da dann das dass dein dem den der des die dich dir doch "
  + "dort du ein eine einem einen einer eines einmal er es etwas für gar geht hat hin ich ihm ihn ihr im in ins ist jede jemand "
  + "jemandem jemanden kann kein keine keinen man mal mehr mein mich mir mit nach nicht noch nur oder ohne schon sein seine "
  + "seinen sich sie sind so über um und uns unter vom von vor war was weg wenn wer wie wird wo zu zum zur zwei").split(" "));

// Kölner Phonetik: gleicher Code = ähnlich klingende Konsonanten (Schnippchen ≈ Schnäppchen).
function koelner(word) {
  const w = word.toLowerCase().replace(/ä/g, "a").replace(/ö/g, "o").replace(/ü/g, "u").replace(/ß/g, "s").replace(/[^a-z]/g, "");
  let code = "";
  for (let i = 0; i < w.length; i++) {
    const c = w[i], prev = w[i - 1] || "", next = w[i + 1] || "";
    let d;
    if ("aeijouy".includes(c)) d = "0";
    else if (c === "h") d = "";
    else if (c === "b") d = "1";
    else if (c === "p") d = next === "h" ? "3" : "1";
    else if (c === "d" || c === "t") d = "csz".includes(next) ? "8" : "2";
    else if ("fvw".includes(c)) d = "3";
    else if ("gkq".includes(c)) d = "4";
    else if (c === "c") {
      if (i === 0) d = "ahkloqrux".includes(next) ? "4" : "8";
      else d = "sz".includes(prev) || !"ahkoqux".includes(next) ? "8" : "4";
    } else if (c === "x") d = "ckq".includes(prev) ? "8" : "48";
    else if (c === "l") d = "5";
    else if (c === "m" || c === "n") d = "6";
    else if (c === "r") d = "7";
    else if (c === "s" || c === "z") d = "8";
    else d = "";
    code += d;
  }
  code = code.replace(/(\d)\1+/g, "$1");
  return code[0] + code.slice(1).replace(/0/g, "");
}

// Reim: ab dem letzten betonten Vokal, Endungen wie -e/-en/-er zählen nicht (Rede ↔ Schwede, Sinn ↔ Finn).
function rhyme(word) {
  const w = word.toLowerCase().replace(/(e|en|er|el|es|ern|eln|chen)$/, "");
  const m = w.match(/[aeiouäöüy]+[^aeiouäöüy]*$/);
  return m && m[0].length >= 2 ? m[0] : null;
}

function soundIndex(list) {
  const words = new Map(); // Redewendung → Schlüsselwörter
  const byCode = new Map(), byRhyme = new Map();
  const add = (map, key, entry) => { if (!map.has(key)) map.set(key, []); map.get(key).push(entry); };
  for (const phrase of list) {
    const keys = phrase.split(/[\s,–-]+/).map((w) => w.replace(/[^A-Za-zÄÖÜäöüß]/g, ""))
      .filter((w) => w.length >= 4 && !STOP.has(w.toLowerCase()));
    words.set(phrase, keys);
    for (const w of keys) {
      add(byCode, koelner(w), { phrase, word: w.toLowerCase() });
      const r = rhyme(w);
      if (r) add(byRhyme, r, { phrase, word: w.toLowerCase() });
    }
  }
  return function soundPartners(phrase) {
    const out = new Set();
    for (const w of words.get(phrase) || []) {
      const lw = w.toLowerCase();
      const r = rhyme(w);
      // Nur seltene Klänge – „-ung“ reimt sich auf alles und ist kein Witz.
      const sameCode = byCode.get(koelner(w)) || [];
      const sameRhyme = (r && byRhyme.get(r)) || [];
      if (sameCode.length <= 40) {
        for (const e of sameCode) if (e.word !== lw) out.add(e.phrase);            // Schnippchen ≈ Schnäppchen
      }
      if (sameRhyme.length <= 40) {
        for (const e of sameRhyme) if (e.word !== lw && e.word[0] !== lw[0]) out.add(e.phrase); // Sinn ↔ Finn
      }
    }
    out.delete(phrase);
    return [...out];
  };
}

// ---------- Ablauf ----------
async function main() {
  const list = loadList();
  const existing = loadExisting();
  const args = process.argv.slice(2);

  if (args.includes("--check")) {
    const { missing, extra } = diff(list, existing);
    if (!missing.length && !extra.length) { console.log(`partners.json passt zur Liste (${list.length} Einträge).`); return; }
    console.error(`partners.json ist veraltet – fehlend: ${missing.length}, überzählig: ${extra.length}`);
    if (missing.length) console.error("  fehlend: " + missing.slice(0, 20).join(" | "));
    if (extra.length) console.error("  überzählig: " + extra.slice(0, 20).join(" | "));
    console.error("Bitte ausführen: make partners");
    process.exit(1);
  }
  if (!API_KEY) { console.error("LLM_API_KEY fehlt."); process.exit(1); }

  const all = args.includes("--all");
  const old = (existing && existing.entries) || {};
  const meanings = {};
  for (const p of list) if (!all && old[p] && old[p].meaning) meanings[p] = old[p].meaning;
  const todo = list.filter((p) => !meanings[p]);
  console.log(`Redewendungen: ${list.length} · neue Umschreibungen: ${todo.length}${all ? " (alle)" : ""}`);
  if (todo.length) Object.assign(meanings, await describe(todo));

  console.log("Nachbarn werden berechnet …");
  // Die Aufgabenbeschreibung und die Redewendung selbst machen die Bedeutungs-Nachbarn deutlich treffsicherer
  // als die Umschreibung allein (an den Beispielpaaren aus dem Prompt gemessen).
  const instruct = "Instruct: Finde Redewendungen mit derselben übertragenen Bedeutung\nQuery: ";
  const similar = neighbors(list, await embed(list.map((p) => instruct + p + " – " + (meanings[p] || "")), "Bedeutung"));
  const image = neighbors(list, await embed(list, "Bild"));

  const sound = soundIndex(list);

  const entries = {};
  for (const p of list) entries[p] = { meaning: meanings[p] || "", similar: similar[p], image: image[p], sound: sound(p) };
  // Ohne neue Umschreibungen bleibt das Modell stehen, von dem die vorhandenen stammen.
  const meaningModel = todo.length ? CHAT_MODEL : (existing && existing.models && existing.models.meaning) || CHAT_MODEL;
  const data = { generated: new Date().toISOString(), models: { meaning: meaningModel, embeddings: EMBED_MODEL }, entries };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(data, null, 1) + "\n");
  console.log(`Geschrieben: ${path.relative(ROOT, OUT)}`);
}

if (require.main === module) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}

module.exports = { diff };
