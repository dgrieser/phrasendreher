// Wählt die beiden Redewendungen, die das LLM verdreht.
//
// Die erste kommt aus einem gemischten Stapel: jede Redewendung ist einmal dran, bevor neu gemischt wird.
// Die zweite ist ein Partner, der zur ersten passt – aus einer von vier Quellen:
//   meaning  ähnliche Bedeutung   (server/data/partners.json, per LLM + Embeddings)
//   image    ähnliches Bild/Wort  (server/data/partners.json, per Embeddings)
//   sound    ähnlicher Klang      (server/data/partners.json, Kölner Phonetik und Reime)
//   grammar  grammatisch kombinierbar (Mischmotor in public/dreher.js)
// partners.json erzeugt scripts/build-partners.js (make partners).
//
// Für mehrere Versuche pro Dreh (nextSet) kommt jedes Paar über eine andere Quelle zustande; reichen die
// Quellen nicht, ist ein Versuch ein reiner Zufallspartner.
"use strict";

const fs = require("fs");
const path = require("path");

const DATA = path.join(__dirname, "data", "partners.json");
const DEFAULT_WEIGHTS = { meaning: 50, image: 25, sound: 10, grammar: 15 };
const SOURCE_LABELS = { meaning: "Bedeutung", image: "Bild", sound: "Klang", grammar: "Grammatik", random: "Zufall" };
const RECENT = 300;
const TRIES = 6; // so viele Karten probiert next(), bis eine einen Partner aus der gewünschten Quelle hat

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
  const held = new Set(); // Paare aus nextSet, über die noch nicht entschieden ist
  const waiting = [];     // Drehs, die auf die Rückkehr solcher Paare warten
  const drawn = new WeakMap(); // Paar → seine Redewendung aus dem Stapel, bis es freigegeben wird
  const recent = [];
  const recentSet = new Set();
  const remember = (key) => {
    recent.push(key);
    recentSet.add(key);
    if (recent.length > RECENT) {
      const old = recent.shift();
      if (!recent.includes(old)) recentSet.delete(old);
    }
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

  const blocked = (a, b) => recentSet.has(a + "\u0000" + b) || recentSet.has(b + "\u0000" + a);
  const anyPartner = (a) => {
    const free = list.filter((p) => p !== a && !blocked(a, p));
    return { source: "random", b: pick(free.length ? free : list.filter((p) => p !== a)) };
  };

  // Quelle nach Gewicht wählen – nur unter denen, die für diese Redewendung überhaupt Partner haben.
  function choose(a) {
    const cands = candidates(a);
    const usable = Object.keys(weights).filter((k) => weights[k] > 0 && cands[k].length);
    if (!usable.length) return anyPartner(a);
    const total = usable.reduce((s, k) => s + weights[k], 0);
    let r = rnd() * total;
    const source = usable.find((k) => (r -= weights[k]) < 0) || usable[usable.length - 1];
    return { source, b: pick(cands[source]) };
  }

  // Partner aus genau dieser Quelle – null, wenn die Redewendung dort keinen hat.
  function chooseFrom(a, source) {
    if (source === "random") return anyPartner(a);
    const cands = candidates(a)[source];
    return cands.length ? { source, b: pick(cands) } : null;
  }

  const putBack = (card) => { if (!deck.includes(card)) deck.splice(Math.floor(rnd() * (deck.length + 1)), 0, card); };

  // want: gewünschte Quelle (für nextSet). Hat die gezogene Redewendung dort keinen Partner, kommt sie zurück
  // in den Stapel und die nächste ist dran; nach TRIES Karten entscheidet wie sonst das Gewicht.
  function next(want) {
    let a = draw();
    let found = want ? chooseFrom(a, want) : null;
    // Nur solange noch Karten da sind: ein leerer Stapel würde neu gemischt, bevor alle einmal dran waren.
    for (let i = 1; want && !found && i < TRIES && deck.length; i++) {
      const skipped = a;
      a = draw();
      putBack(skipped);
      found = chooseFrom(a, want);
    }
    const { source, b } = found || choose(a);
    remember(a + "\u0000" + b);
    // Reihenfolge würfeln, damit die Stapel-Redewendung nicht immer vorn steht.
    const [first, second] = rnd() < 0.5 ? [a, b] : [b, a];
    const pair = { a: first, b: second, source, label: SOURCE_LABELS[source] };
    drawn.set(pair, a);
    return pair;
  }

  // Mehrere Paare für einen Dreh, jedes über eine andere Quelle: zuerst die Quellen mit Gewicht (bei weniger
  // Paaren als Quellen gewinnt eher die schwerere), dann einmal reiner Zufall, darüber hinaus nach Gewicht.
  // Die Reihenfolge ist gemischt, damit keine Quelle immer an derselben Stelle steht.
  // Am Ende eines Durchgangs gibt es nur noch so viele Paare, wie Karten im Stapel sind – sonst würde neu
  // gemischt, bevor die zurückgelegten Karten der Verlierer dran waren.
  // Die Paare gelten als offen, bis settle() sagt, welches gezeigt wurde.
  function nextSet(wanted) {
    const count = deck.length ? Math.min(wanted, deck.length) : wanted;
    const open = Object.keys(weights).filter((k) => weights[k] > 0);
    const ways = [];
    while (ways.length < count && open.length) {
      let r = rnd() * open.reduce((s, k) => s + weights[k], 0);
      const i = Math.max(0, open.findIndex((k) => (r -= weights[k]) < 0));
      ways.push(open.splice(i, 1)[0]);
    }
    if (ways.length < count) ways.push("random");
    while (ways.length < count) ways.push(undefined);
    for (let i = ways.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [ways[i], ways[j]] = [ways[j], ways[i]];
    }
    const pairs = ways.map((way) => next(way));
    pairs.forEach((pair) => held.add(pair));
    return pairs;
  }

  // Schließt einen Dreh ab: Das Paar an der Stelle winner wurde gezeigt (-1: keines), alle anderen sind wieder frei.
  function settle(pairs, winner) {
    pairs.forEach((pair, i) => { if (i !== winner) release(pair); });
    pairs.forEach((pair) => held.delete(pair));
    wake();
  }

  // Wie nextSet, wartet aber, wenn der Stapel leer ist und noch Paare offen sind: Deren Verlierer kommen gleich
  // zurück und sind in diesem Durchgang noch dran. Ohne das Warten würde bei gleichzeitigen Drehs zu früh neu
  // gemischt. Prüfen und Ziehen geschehen in einem Zug, damit kein anderer Dreh dazwischenkommt.
  // wait: längste Wartezeit in Millisekunden, danach geht es auch so weiter.
  async function takeSet(wanted, wait = 10000) {
    const until = Date.now() + wait;
    while (!deck.length && held.size && Date.now() < until) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, until - Date.now());
        waiting.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    return nextSet(wanted);
  }
  const wake = () => waiting.splice(0).forEach((go) => go());

  // Gibt ein gezogenes, aber nicht gezeigtes Paar wieder frei: Es ist nicht mehr gesperrt, und seine
  // Stapel-Redewendung kommt zurück in den Stapel (an eine zufällige Stelle).
  function release(pair) {
    const card = drawn.get(pair);
    if (!card) return false; // nicht von hier oder schon freigegeben
    drawn.delete(pair);
    const key = card + "\u0000" + (card === pair.a ? pair.b : pair.a);
    const i = recent.lastIndexOf(key);
    if (i >= 0) {
      recent.splice(i, 1);
      if (!recent.includes(key)) recentSet.delete(key);
    }
    putBack(card);
    if (held.delete(pair)) wake();
    return true;
  }

  return { next, nextSet, takeSet, settle, release, candidates, missing, weights };
}

module.exports = { createPicker, parseWeights, SOURCE_LABELS, DEFAULT_WEIGHTS };
