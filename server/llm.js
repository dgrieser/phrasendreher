// Spricht mit einem OpenAI-kompatiblen Endpunkt (Standard: mittwald AI Hosting).
"use strict";

const env = process.env;
const { DEFAULT_MODEL, describe, requestFields } = require("./models");

const num = (v, fallback) => (v === undefined || v === "" ? fallback : Number(v));
const bool = (v, fallback) => (v === undefined || v === "" ? fallback : !/^(0|false|no|off)$/i.test(v));

// Ohne eigene Werte gelten die von mittwald empfohlenen Einstellungen des gewählten Modells
// (passendes Profil aus server/models.js); gesetzte Umgebungsvariablen haben Vorrang.
function loadConfig() {
  const model = env.LLM_MODEL || DEFAULT_MODEL;
  const { reasoning, profiles, automat } = describe(model);
  const preferred = profiles.find((x) => x.id === automat);
  const thinking = bool(env.LLM_ENABLE_THINKING, preferred ? !!preferred.thinking : reasoning.defaultOn !== false);
  const p = profiles.find((x) => !!x.thinking === thinking) || profiles[0] || {};
  const attempts = Math.round(num(env.LLM_ATTEMPTS, 3));
  return {
    apiKey: env.LLM_API_KEY || "",
    baseUrl: (env.LLM_BASE_URL || "https://llm.aihosting.mittwald.de/v1").replace(/\/+$/, ""),
    timeoutMs: num(env.LLM_TIMEOUT_MS, 45000),
    // Versuche pro Dreh: so viele Paare verdreht das Modell in einer Anfrage, das lustigste Ergebnis gewinnt.
    attempts: Number.isFinite(attempts) ? Math.min(9, Math.max(1, attempts)) : 3,
    // Jury: Eine zweite Anfrage wählt unter den Versuchen eines Drehs die lustigste Verdrehung aus.
    judge: bool(env.LLM_JUDGE, true),
    settings: {
      model,
      thinking,
      effort: env.LLM_REASONING_EFFORT || p.effort || (profiles.find((x) => x.thinking && x.effort) || {}).effort || "medium",
      temperature: num(env.LLM_TEMPERATURE, p.temperature),
      top_p: num(env.LLM_TOP_P, p.top_p),
      top_k: num(env.LLM_TOP_K, p.top_k),
      presence_penalty: num(env.LLM_PRESENCE_PENALTY, p.presence_penalty),
      max_tokens: num(env.LLM_MAX_TOKENS, p.max_tokens ?? 4096),
    },
  };
}

// Die Beispiele im Prompt stehen in server/data/examples.json: je Eintrag die beiden Ausgangs-Redewendungen
// (a, b) und die Verdrehung (text).
const EXAMPLES = require("./data/examples.json")
  .map((e) => `„${e.a}“ + „${e.b}“ → ${e.text}`)
  .join("\n");

// Ein Prompt, zwei Fassungen: für ein einzelnes Paar (Testlabor, ein Versuch pro Dreh) und für mehrere Paare
// in einer Anfrage (mehrere Versuche pro Dreh). Sie unterscheiden sich nur in Aufgabe und Antwortform.
const prompt = (task, answer) => `Du bist ein Meister der verdrehten Redewendung. ${task} – so, wie Menschen im Eifer des Gefechts zwei Sprüche durcheinanderbringen und es trotzdem völlig selbstbewusst sagen.

Erlaubte Kniffe (gern kombiniert):
- Gerüst der einen Redewendung nehmen und ein markantes Bild aus der anderen einsetzen („Nicht das Gelbe vom Daumen“).
- Den Anfang der einen an das Ende der anderen hängen („Der frühe Vogel fällt nicht weit vom Stamm“).
- Zwei Schlüsselwörter zu einem neuen Wort verschmelzen („Ponyhof“ + „Zuckerschlecken“ → „Ponyschlecken“).
- Ein Wort durch ein ähnlich klingendes ersetzen („Schnippchen“ → „Schnäppchen“, „Sinn“ → „Finn“).
- Ein Wort durch ein verwandtes oder ähnliches ersetzen („Knüppel“ → „Stöcke“, „Luft“ → „Sonne“, „Gelbe“ → „Grüne“).
- Präpositionen und Verben vertauschen („auf dem Schlauch“ → „vor’m Schlauch“, „aufzäumen“ → „aufrollen“).
- Die Form frei anpassen: Ich-Form, Vergangenheit, Ausruf, Umgangssprache („Da steh’ ich mal wieder …“).

Regeln:
- Beide Redewendungen müssen erkennbar bleiben – mindestens ein markantes Wort oder Bild aus jeder.
- Das Ergebnis klingt wie ein echter Spruch: grammatisch korrekt und natürlich gesprochen.
- Der Witz entsteht durch den schiefen Bildbruch oder den Beinahe-Treffer, nie durch Erklärungen oder Zusätze.
- Kurz und knackig: höchstens 12 Wörter.
- Überlege dir mehrere Varianten und nimm die lustigste.
${answer}

Beispiele:
${EXAMPLES}`;

const SYSTEM_PROMPT = prompt(
  "Du bekommst zwei deutsche Redewendungen und verschmilzt sie zu genau EINER neuen, verdrehten Redewendung",
  "- Antworte ausschließlich mit der neuen Redewendung: keine Anführungszeichen, keine Erklärung, kein Satz davor oder danach.",
);
const SYSTEM_PROMPT_MANY = prompt(
  "Du bekommst mehrere nummerierte Paare deutscher Redewendungen und verschmilzt jedes Paar für sich zu genau EINER neuen, verdrehten Redewendung",
  "- Antworte ausschließlich in dieser Form: je Paar eine Zeile „Nummer. neue Redewendung“, danach eine letzte Zeile „Beste: Nummer“ mit der Nummer der Verdrehung, über die Menschen am ehesten laut lachen. Keine Anführungszeichen, keine Erklärung.",
);

const userMessage = (a, b) => `„${a}“ + „${b}“ →`;

function buildMessages(a, b, system = SYSTEM_PROMPT) {
  return [
    { role: "system", content: system },
    { role: "user", content: userMessage(a, b) },
  ];
}

function buildBody(a, b, settings, system) {
  return { model: settings.model, messages: buildMessages(a, b, system), ...requestFields(settings) };
}

function request(body, cfg, signal) {
  return fetch(cfg.baseUrl + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.apiKey },
    body: JSON.stringify(body),
    signal,
  });
}

// Entfernt Anführungszeichen, Pfeile, Denk-Reste und alles nach der ersten Zeile.
function clean(text) {
  if (!text) return "";
  let t = String(text).replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  t = t.split(/\n/).map((l) => l.trim()).filter(Boolean)[0] || "";
  t = t.replace(/^.*→\s*/, "").replace(/^["„“”'»«‚‘’\s]+|["„“”'»«‚‘’\s]+$/g, "").replace(/\.$/, "").trim();
  return t.length > 160 ? "" : t;
}

async function combine(a, b, cfg = loadConfig()) {
  if (!cfg.apiKey) throw new Error("LLM_API_KEY fehlt");
  const res = await request(buildBody(a, b, cfg.settings), cfg, AbortSignal.timeout(cfg.timeoutMs));
  if (!res.ok) throw new Error(`LLM antwortet mit HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const choice = data.choices && data.choices[0];
  const text = clean(choice && choice.message && choice.message.content);
  if (!text) throw new Error(`Leere LLM-Antwort (finish_reason: ${choice && choice.finish_reason})`);
  return text;
}

// ---------- Mehrere Versuche, der beste gewinnt ----------
// Verdreht mehrere Paare in EINER Anfrage: Das Modell schreibt zu jedem Paar eine Verdrehung und nennt die
// lustigste. Eine Anfrage statt mehrerer, weil der Endpunkt die Anfragen pro Minute begrenzt.
// Mit Jury (cfg.judge) entscheidet danach eine zweite Anfrage, welche Verdrehung gewinnt; die Wahl des
// Modells gilt dann nur noch, wenn die Jury ausfällt oder keinen Sieger nennt.
// Liefert { index, text, judged } des Siegers; index zeigt in pairs, judged sagt, ob die Jury gewählt hat.
// Nennt auch das Modell keinen (gültigen) Sieger, gewinnt die erste lesbare Verdrehung. Wirft, wenn keine lesbar ist.
async function combineBest(pairs, cfg = loadConfig()) {
  if (pairs.length === 1) return { index: 0, text: await combine(pairs[0].a, pairs[0].b, cfg), judged: false };
  if (!cfg.apiKey) throw new Error("LLM_API_KEY fehlt");
  const body = {
    model: cfg.settings.model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT_MANY },
      { role: "user", content: pairs.map((p, i) => `${i + 1}. ${userMessage(p.a, p.b)}`).join("\n") },
    ],
    ...requestFields(cfg.settings),
  };
  const res = await request(body, cfg, AbortSignal.timeout(cfg.timeoutMs));
  if (!res.ok) throw new Error(`LLM antwortet mit HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const choice = data.choices && data.choices[0];
  const { texts, best } = parseMany((choice && choice.message && choice.message.content) || "", pairs.length);
  let index = texts[best] ? best : texts.findIndex(Boolean);
  if (index < 0) throw new Error(`Leere LLM-Antwort (finish_reason: ${choice && choice.finish_reason})`);
  let judged = false;
  const candidates = texts.map((text, i) => ({ a: pairs[i].a, b: pairs[i].b, text, i })).filter((c) => c.text);
  if (cfg.judge && candidates.length > 1) {
    try {
      const pick = await judgeBest(candidates, cfg);
      if (pick >= 0) { index = candidates[pick].i; judged = true; }
    } catch (err) {
      console.error("Jury-Fehler, es gilt die Wahl des Modells:", err.message);
    }
  }
  return { index, text: texts[index], judged };
}

// ---------- Jury ----------
// Wählt unter fertigen Verdrehungen die lustigste. Im Vergleich mit Bewertungen von Menschen schnitt diese
// Form am besten ab: erst zu jedem Kandidaten ein Satz, dann die Wahl. Die Wahl ohne Begründung fällt meist
// auf den zweiten Kandidaten, egal welcher es ist; mehrere Rollen, andere Modelle oder Noten halfen nicht.
const JUDGE_PROMPT = `Du bist die Jury für verdrehte Redewendungen. Du bekommst mehrere nummerierte Kandidaten. Jeder zeigt zwei deutsche Redewendungen und die daraus verdrehte neue Redewendung.

Es geht darum, über welchen Kandidaten Menschen am ehesten laut lachen. Schreibe zu jedem Kandidaten einen kurzen Satz, was daran lustig oder schwach ist. Schreibe danach in eine letzte Zeile: Beste: Nummer`;
const JUDGE_TIMEOUT_MS = 15000;

// candidates: [{ a, b, text }]. Liefert den Index des Siegers oder -1, wenn die Antwort keinen gültigen nennt.
// Die Jury urteilt ohne Thinking und ohne Zufall, unabhängig von den Einstellungen für das Verdrehen.
async function judgeBest(candidates, cfg = loadConfig()) {
  if (!cfg.apiKey) throw new Error("LLM_API_KEY fehlt");
  const settings = { model: cfg.settings.model, thinking: false, effort: "low", temperature: 0, max_tokens: 1024 };
  const body = {
    model: settings.model,
    messages: [
      { role: "system", content: JUDGE_PROMPT },
      { role: "user", content: candidates.map((c, i) => `${i + 1}. ${userMessage(c.a, c.b)} ${c.text}`).join("\n") },
    ],
    ...requestFields(settings),
  };
  const res = await request(body, cfg, AbortSignal.timeout(Math.min(cfg.timeoutMs, JUDGE_TIMEOUT_MS)));
  if (!res.ok) throw new Error(`LLM antwortet mit HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const choice = data.choices && data.choices[0];
  return parseBest((choice && choice.message && choice.message.content) || "", candidates.length);
}

// Liest die Zeile „Beste: Nummer“: Index des Siegers, -1 wenn sie fehlt oder die Nummer nicht passt.
// Steht die Zeile mehrfach da, gilt die letzte.
function parseBest(content, count) {
  const answer = String(content).replace(/<think>[\s\S]*?<\/think>/g, "");
  const all = [...answer.matchAll(/^[ \t*]*Beste[ \t*]*:\D*?(\d+)/gim)];
  const best = all.length ? Number(all[all.length - 1][1]) - 1 : -1;
  return best >= 0 && best < count ? best : -1;
}

// Liest die Antwort auf SYSTEM_PROMPT_MANY: texts[i] ist die Verdrehung zu Paar i ("" wenn sie fehlt),
// best der genannte Sieger (-1 wenn keiner genannt ist).
function parseMany(content, count) {
  const answer = String(content).replace(/<think>[\s\S]*?<\/think>/g, "");
  const texts = Array.from({ length: count }, (_, i) => {
    const m = answer.match(new RegExp(`^[ \\t]*${i + 1}[.):][ \\t]*(.+)$`, "m"));
    return m ? clean(m[1]) : "";
  });
  return { texts, best: parseBest(answer, count) };
}

// Wie combine(), aber gestreamt: meldet Denk- und Antwort-Häppchen einzeln über onEvent.
// Für die Testseite – dort darf der System-Prompt überschrieben werden.
async function combineStream(a, b, { system, signal, settings } = {}, onEvent, cfg = loadConfig()) {
  if (!cfg.apiKey) throw new Error("LLM_API_KEY fehlt");
  const body = { ...buildBody(a, b, settings || cfg.settings, system || SYSTEM_PROMPT), stream: true, stream_options: { include_usage: true } };
  const res = await request(body, cfg, signal);
  if (!res.ok) throw new Error(`LLM antwortet mit HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let finish = null;
  let usage = null;
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let json;
      try { json = JSON.parse(data); } catch (e) { continue; }
      if (json.usage) usage = json.usage;
      const choice = json.choices && json.choices[0];
      if (!choice) continue;
      if (choice.finish_reason) finish = choice.finish_reason;
      const delta = choice.delta || {};
      const reasoning = delta.reasoning_content || delta.reasoning;
      if (reasoning) onEvent({ type: "reasoning", text: reasoning });
      if (delta.content) { content += delta.content; onEvent({ type: "content", text: delta.content }); }
    }
  }
  return { raw: content, text: clean(content), finish, usage };
}

module.exports = { loadConfig, combine, combineBest, judgeBest, parseMany, parseBest, combineStream, clean, userMessage, SYSTEM_PROMPT, SYSTEM_PROMPT_MANY, JUDGE_PROMPT };
