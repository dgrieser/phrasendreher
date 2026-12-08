// Wählt die beiden Redewendungen, die das LLM verdreht.
//
// Die erste kommt aus einem gemischten Stapel: jede Redewendung ist einmal dran, bevor neu gemischt wird.
// Die zweite ist ein Partner, der zur ersten passt – aus einer von vier Quellen:
//   meaning  ähnliche Bedeutung   (server/data/partners.json, per LLM + Embeddings)
//   image    ähnliches Bild/Wort  (server/data/partners.json, per Embeddings)
//   sound    ähnlicher Klang      (server/data/partners.json, Kölner Phonetik und Reime)
//   grammar  grammatisch kombinierbar (Mischmotor in public/dreher.js)
// partners.json erzeugt scripts/build-partners.js (make partners).
"use strict";

const fs = require("fs");
const path = require("path");

const DATA = path.join(__dirname, "data", "partners.json");
const DEFAULT_WEIGHTS = { meaning: 50, image: 25, sound: 10, grammar: 15 };
const SOURCE_LABELS = { meaning: "Bedeutung", image: "Bild", sound: "Klang", grammar: "Grammatik", random: "Zufall" };
const RECENT = 300;

// ---------- Auswahl ----------
function parseWeights(spec) {
  const weights = { ...DEFAULT_WEIGHTS };
  for (const part of String(spec || "").split(",")) {
    const [k, v] = part.split(":").map((s) => s.trim());
    if (k in weights && v !== undefined && Number.isFinite(Number(v))) weights[k] = Math.max(0, Number(v));
  }
  return weights;
}

function loadPartners(list) {
  let data = null;
  try { data = JSON.parse(fs.readFileSync(DATA, "utf8")); } catch (e) { /* fehlt – dann eben ohne */ }
  const entries = (data && data.entries) || {};
  const missing = list.filter((p) => !entries[p] || !Array.isArray(entries[p].sound)).length;
  return { entries, missing };
}

function createPicker(list, dreher, { weights = DEFAULT_WEIGHTS, rnd = Math.random } = {}) {
  const known = new Set(list);
  const { entries, missing } = loadPartners(list);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

  let deck = [];
  const recent = [];
  const recentSet = new Set();
  const remember = (key) => {
    recent.push(key);
    recentSet.add(key);
    if (recent.length > RECENT) recentSet.delete(recent.shift());
  };

  function draw() {
    if (!deck.length) {
      deck = list.slice();
      for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
    }
    return deck.pop();
  }

  function candidates(a) {
    const e = entries[a] || {};
    const clean = (arr) => (arr || []).filter((b) => b !== a && known.has(b) && !recentSet.has(a + "\u0000" + b) && !recentSet.has(b + "\u0000" + a));
    return {
      meaning: clean(e.similar),
      image: clean(e.image),
      sound: clean(e.sound),
      grammar: clean(dreher.partners(a)),
    };
  }

  // Quelle nach Gewicht wählen – nur unter denen, die für diese Redewendung überhaupt Partner haben.
  function choose(a) {
    const cands = candidates(a);
    const usable = Object.keys(weights).filter((k) => weights[k] > 0 && cands[k].length);
    if (!usable.length) return { source: "random", b: pick(list.filter((p) => p !== a)) };
    const total = usable.reduce((s, k) => s + weights[k], 0);
    let r = rnd() * total;
    const source = usable.find((k) => (r -= weights[k]) < 0) || usable[usable.length - 1];
    return { source, b: pick(cands[source]) };
  }

  function next() {
    const a = draw();
    const { source, b } = choose(a);
    remember(a + "\u0000" + b);
    // Reihenfolge würfeln, damit die Stapel-Redewendung nicht immer vorn steht.
    const [first, second] = rnd() < 0.5 ? [a, b] : [b, a];
    return { a: first, b: second, source, label: SOURCE_LABELS[source] };
  }

  return { next, candidates, missing, weights };
}

module.exports = { createPicker, parseWeights, SOURCE_LABELS, DEFAULT_WEIGHTS };
