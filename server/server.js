// Kleiner Server ohne Abhängigkeiten: liefert die Seite aus und dreht Redewendungen per LLM.
"use strict";

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { loadConfig, combineBest, combineStream, userMessage, SYSTEM_PROMPT } = require("./llm");
const { parse, createLimiter, clientIp } = require("./ratelimit");
const { listModels } = require("./models");
const { createPicker, parseWeights } = require("./pairs");

const PUBLIC = path.join(__dirname, "..", "public");
const PORT = Number(process.env.PORT) || 8080;
const config = loadConfig();
const TEST_PAGE = !/^(0|false|no|off)$/i.test(process.env.TEST_PAGE || "");
const TRUST_PROXY = !/^(0|false|no|off)$/i.test(process.env.TRUST_PROXY || "");
// Zugang zum Testlabor (HTTP Basic Auth): nur wenn beide gesetzt sind, sonst ist es offen
const TEST_USER = process.env.TEST_USER || "";
const TEST_PASSWORD = process.env.TEST_PASSWORD || "";
const TEST_AUTH = !!(TEST_USER && TEST_PASSWORD);

// Ratenbegrenzung pro IP – schützt vor allem das LLM-Kontingent.
const limits = {
  dreh: parse(process.env.RATE_LIMIT_SPIN, "20/min"),
  test: parse(process.env.RATE_LIMIT_TEST, "10/10min"),
};
const limiters = Object.fromEntries(Object.entries(limits).map(([k, rule]) => [k, rule ? createLimiter(rule) : () => 0]));

// true = weiter; sonst ist die 429-Antwort schon verschickt.
function allow(kind, req, res) {
  const wait = limiters[kind](clientIp(req, TRUST_PROXY));
  if (!wait) return true;
  res.setHeader("Retry-After", String(wait));
  sendJson(res, 429, { error: `Zu viele Anfragen – bitte in ${wait} s erneut versuchen.`, retryAfter: wait });
  return false;
}

// Testlabor: seine Dateien (geprüft am fertig aufgelösten Pfad – so helfen weder //, %-Kodierung noch ../) und seine
// Schnittstellen. Der Automat selbst (und /api/dreh) bleibt offen.
const TEST_FILES = new Set(["test.html", "test.js", "test.css"].map((f) => path.join(PUBLIC, f)));
const TEST_API = new Set(["/api/test", "/api/prompt", "/api/pair", "/api/models"]);

// Gleich lange Hashes vergleichen, in konstanter Zeit – verrät nichts über Länge oder erste richtige Zeichen.
const digest = (s) => crypto.createHash("sha256").update(s).digest();
const EXPECTED = digest(`${TEST_USER}:${TEST_PASSWORD}`);

// true = weiter; sonst ist die 401-Antwort (Browser fragt nach Name und Passwort) schon verschickt.
function authorized(req, res) {
  const m = /^Basic\s+(\S+)$/i.exec(req.headers.authorization || "");
  const given = m ? Buffer.from(m[1], "base64").toString("utf8") : "";
  if (m && crypto.timingSafeEqual(digest(given), EXPECTED)) return true;
  res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Phrasendreher-Testlabor", charset="UTF-8"',
    "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end("Das Testlabor ist geschlossen – bitte anmelden.");
  return false;
}

// Dieselbe Liste und derselbe Mischmotor wie im Browser.
global.window = {};
require(path.join(PUBLIC, "redewendungen.js"));
const Dreher = require(path.join(PUBLIC, "dreher.js"));
const dreher = Dreher.createDreher(global.window.REDEWENDUNGEN);
const known = new Set(global.window.REDEWENDUNGEN);
const picker = createPicker(global.window.REDEWENDUNGEN, dreher, { weights: parseWeights(process.env.PAIR_WEIGHTS) });

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".glb": "model/gltf-binary",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".hdr": "application/octet-stream",
  ".ico": "image/x-icon",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
};

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": TYPES[".json"], "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

async function dreh(res) {
  // Die Paare kommen aus dem Stapel mit passendem Partner (server/pairs.js), jedes über eine andere Quelle:
  // mehrere Versuche in einer Anfrage, danach wählt die Jury (zweite Anfrage) den lustigsten – ohne Jury das Modell selbst.
  // Nur das gezeigte Paar bleibt gesperrt – die übrigen sind wieder frei.
  // Der Mischmotor liefert die Notlösung, falls das LLM streikt.
  if (config.apiKey) {
    const pairs = await picker.takeSet(config.attempts);
    let winner = -1;
    try {
      const best = await combineBest(pairs, config);
      winner = best.index;
      return sendJson(res, 200, { text: best.text, by: "llm" });
    } catch (err) {
      console.error("LLM-Fehler, nehme Notlösung:", err.message, err.cause ? `(${err.cause.code || err.cause.message})` : "");
    } finally {
      picker.settle(pairs, winner);
    }
  }
  sendJson(res, 200, { text: dreher.spin().text, by: "local" });
}

// ---------- Testseite ----------
function readJson(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("zu groß")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("kein JSON-Objekt");
        resolve(data);
      } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

// Übernimmt die Einstellungen aus dem Testlabor – nur bekannte Modelle, Werte in sinnvollen Grenzen.
function testSettings(input, models) {
  const model = models.find((m) => m.id === input.model) || models.find((m) => m.id === config.settings.model) || models[0];
  const n = (v, min, max, int) => {
    if (v === "" || v === null || v === undefined) return undefined;
    const x = Number(v);
    if (!Number.isFinite(x)) return undefined;
    const c = Math.min(max, Math.max(min, x));
    return int ? Math.round(c) : c;
  };
  return {
    model: model ? model.id : config.settings.model,
    thinking: !!input.thinking,
    effort: typeof input.effort === "string" ? input.effort : undefined,
    temperature: n(input.temperature, 0, 2),
    top_p: n(input.top_p, 0, 1),
    top_k: n(input.top_k, 1, 200, true),
    presence_penalty: n(input.presence_penalty, -2, 2),
    max_tokens: n(input.max_tokens, 16, Math.min(32768, (model && model.maxOutput) || 32768), true) ?? config.settings.max_tokens,
  };
}

// Streamt Denken und Antwort als NDJSON: eine JSON-Zeile pro Ereignis.
async function test(req, res) {
  let input;
  try { input = await readJson(req); } catch (e) { return sendJson(res, 400, { error: "Ungültige Anfrage" }); }
  const { a, b } = input;
  const system = typeof input.system === "string" ? input.system.slice(0, 8000) : "";
  if (!known.has(a) || !known.has(b)) return sendJson(res, 400, { error: "Bitte zwei Redewendungen aus der Liste wählen" });
  if (!config.apiKey) return sendJson(res, 503, { error: "Kein LLM_API_KEY gesetzt" });

  const settings = testSettings(input.settings || {}, await listModels(config));

  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
  const send = (event) => res.write(JSON.stringify(event) + "\n");
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  const started = Date.now();
  try {
    const result = await combineStream(a, b, {
      system: system.trim() || SYSTEM_PROMPT,
      settings,
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(Math.max(config.timeoutMs, 180000))]),
    }, send, config);
    send({ type: "done", ...result, settings, ms: Date.now() - started });
  } catch (err) {
    if (!abort.signal.aborted) send({ type: "error", message: err.message });
  }
  res.end();
}

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (urlPath === "/") urlPath = "/index.html";
  if (urlPath === "/test/" && TEST_PAGE) { res.writeHead(301, { Location: "../test" }); return res.end(); }
  if (urlPath === "/test") {
    if (!TEST_PAGE) { res.writeHead(404); return res.end(); }
    urlPath = "/test.html";
  }
  const file = path.normalize(path.join(PUBLIC, urlPath));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  if (TEST_FILES.has(file)) {
    if (!TEST_PAGE) { res.writeHead(404); return res.end(); }
    if (TEST_AUTH && !authorized(req, res)) return;
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("Da liegt der Hund begraben: 404"); }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  if (TEST_PAGE && TEST_AUTH && TEST_API.has(req.url) && !authorized(req, res)) return;
  if (req.url === "/api/dreh" && req.method === "POST") return void (allow("dreh", req, res) && dreh(res));
  if (req.url === "/healthz") return sendJson(res, 200, { ok: true });
  if (TEST_PAGE && req.url === "/api/test" && req.method === "POST") return void (allow("test", req, res) && test(req, res));
  if (TEST_PAGE && req.url === "/api/prompt") {
    return sendJson(res, 200, {
      system: SYSTEM_PROMPT,
      user: userMessage("{1}", "{2}"),
      server: config.settings,
      ready: !!config.apiKey,
    });
  }
  if (TEST_PAGE && req.url === "/api/pair") return sendJson(res, 200, picker.next());
  if (TEST_PAGE && req.url === "/api/models") {
    if (!config.apiKey) return sendJson(res, 200, { models: [] });
    return void listModels(config).then((models) => sendJson(res, 200, { models }), (err) => sendJson(res, 502, { error: err.message }));
  }
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
  serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`Phrasendreher läuft auf Port ${PORT}`);
  console.log(config.apiKey
    ? `LLM: ${config.settings.model} @ ${config.baseUrl} (Thinking: ${config.settings.thinking ? config.settings.effort : "aus"}, Versuche pro Dreh: ${config.attempts}, Jury: ${config.judge && config.attempts > 1 ? "an" : "aus"})`
    : "Kein LLM_API_KEY gesetzt – es dreht nur der eingebaute Mischmotor.");
  console.log(`Paare: ${Object.entries(picker.weights).map(([k, v]) => `${k} ${v}`).join(", ")}`
    + (picker.missing ? ` – ${picker.missing} Redewendungen fehlen in server/data/partners.json (make partners ausführen)` : ""));
  const show = (r) => (r ? `${r.limit} pro ${r.windowMs / 1000} s` : "aus");
  console.log(`Ratenbegrenzung: Automat ${show(limits.dreh)}, Testlabor ${show(limits.test)} (Proxy-IP: ${TRUST_PROXY ? "ja" : "nein"})`);
  if (TEST_PAGE) {
    console.log(TEST_AUTH ? `Testlabor /test: Anmeldung nötig (Benutzer ${TEST_USER})`
      : "Testlabor /test ist offen – TEST_USER und TEST_PASSWORD setzen, um es zu schützen.");
  }
});

const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
