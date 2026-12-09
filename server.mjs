// Claude de tu plan para Octopus: lo levanta cloud/gh/runner.mjs dentro de GitHub Actions (ver LEEME.md).
// Es un servidor chiquito: recibe {system, user, model, images?, web?} del Worker de Cloudflare, se lo pasa a Claude Code en
// modo sin interfaz (`claude -p`, con la sesión de tu plan) y devuelve el texto. Sin herramientas: Claude solo piensa;
// las acciones (notas, agenda, personas) las ejecuta el Worker. Con `web: true` (buscar_web) puede SOLO buscar en
// internet y abrir páginas (WebSearch, WebFetch). Sin dependencias: solo Node 18+.
//
// Variables (Settings → Variables and secrets del Space, como Secret):
//   OCTOPUS_VM_TOKEN         — clave larga (mínimo 24 caracteres); la misma que CLAUDE_VM_TOKEN del Worker
//   CLAUDE_CODE_OAUTH_TOKEN  — la sesión de tu plan: sale de `claude setup-token` en tu PC
// Opcionales: PORT (7860), HOST (0.0.0.0), CLAUDE_BIN (claude), CLAUDE_TIMEOUT_MS (120000), MAX_PARALLEL (2)
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { timingSafeEqual, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TOKEN = process.env.OCTOPUS_VM_TOKEN || "";
const PORT = +(process.env.PORT || 7860);
const HOST = process.env.HOST || "0.0.0.0";
const BIN = process.env.CLAUDE_BIN || "claude";
const MAX_BODY = 12 * 1024 * 1024;      // la foto del cerebro (cientos de KB) y alguna imagen
const TIMEOUT = +(process.env.CLAUDE_TIMEOUT_MS || 120_000);
const MAX_PARALLEL = +(process.env.MAX_PARALLEL || 2);
// el Worker manda el id exacto según Ajustes (claude-…); los alias viejos van a los 5.5
const MODEL_ID = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" };
const ID_OK = /^claude-[a-z0-9][a-z0-9.-]{2,60}$/;
const modeloDe = (m) => (ID_OK.test(String(m || "")) ? String(m) : MODEL_ID[m] || MODEL_ID.sonnet);
const EFFORTS = new Set(["low", "medium", "high"]);   // Haiku primero con esfuerzo alto (lo pide el Worker)
const MEDIA = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
if (TOKEN.length < 24) { console.error("Falta OCTOPUS_VM_TOKEN (mínimo 24 caracteres)."); process.exit(1); }
// el token de `claude setup-token` sale cortado en varios renglones en la terminal: al copiarlo suelen venir saltos de
// línea o espacios en el medio, y así Claude Code no lo acepta. Se limpian acá.
if (process.env.CLAUDE_CODE_OAUTH_TOKEN) process.env.CLAUDE_CODE_OAUTH_TOKEN = process.env.CLAUDE_CODE_OAUTH_TOKEN.replace(/\s+/g, "");
// si se pegó con texto alrededor («Your OAuth token: sk-ant-oat01-…»), se queda solo con el token
{ const m = /sk-ant-oat\d*-[A-Za-z0-9_-]+/.exec(process.env.CLAUDE_CODE_OAUTH_TOKEN || ""); if (m) process.env.CLAUDE_CODE_OAUTH_TOKEN = m[0]; }
{
  const t = process.env.CLAUDE_CODE_OAUTH_TOKEN || "";
  // sin mostrarlo: solo si tiene la forma de un token de setup-token (empieza con sk-ant-oat y es largo)
  if (!t) console.warn("Ojo: falta el secreto CLAUDE_CODE_OAUTH_TOKEN (sin eso Claude Code no tiene tu sesión).");
  else console.log(`Token de Claude: ${t.length} caracteres, ${/^sk-ant-oat\d*-/.test(t) ? (t.length < 90 ? "empieza bien (sk-ant-oat…) pero es CORTO: parece que se cortó al copiarlo" : "con la forma correcta (sk-ant-oat…)") : "NO empieza con sk-ant-oat: no parece el de «claude setup-token»"}.`);
}

// carpeta neutra: que Claude Code no lea instrucciones de ningún proyecto
const cwd = join(tmpdir(), "octopus-claude");
mkdirSync(cwd, { recursive: true });

const okToken = (h) => {
  const a = Buffer.from(String(h || "").replace(/^Bearer\s+/i, "")), b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** Un pedido a Claude Code. Las instrucciones van en un archivo (`--system-prompt-file`): como argumento, Linux corta
 *  a ~128 KB y la foto del cerebro es más grande. Con imágenes, el mensaje va en formato stream-json. */
// `ms`: el tope de ESTE pedido (el Worker lo manda: los del cerebro son cortos y si Claude se cuelga conviene cortar y reintentar)
// `web`: buscar_web del cerebro → SOLO WebSearch y WebFetch (sin web, ninguna herramienta)
const WEB_TOOLS = "WebSearch,WebFetch";
function ask(system, user, model, images, effort = "", ms = TIMEOUT, web = false) {
  const sysFile = join(cwd, `system-${randomUUID()}.txt`);
  writeFileSync(sysFile, system || "Respondé en español rioplatense.");
  const withImages = images.length > 0;
  const args = ["-p", "--model", model, ...(EFFORTS.has(effort) ? ["--effort", effort] : []), "--tools", web ? WEB_TOOLS : "", ...(web ? ["--allowedTools", WEB_TOOLS] : []), "--strict-mcp-config", "--no-session-persistence", "--system-prompt-file", sysFile,
    ...(withImages ? ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"] : ["--output-format", "json"])];
  const input = withImages
    ? JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: user }, ...images.map((im) => ({ type: "image", source: { type: "base64", media_type: im.media, data: im.data } }))] } }) + "\n"
    : user;
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env: process.env });
    let out = "", err = "";
    const done = (fn, v) => { clearTimeout(timer); rmSync(sysFile, { force: true }); fn(v); };
    const timer = setTimeout(() => { child.kill("SIGKILL"); done(reject, new Error("Claude tardó demasiado")); }, ms);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => done(reject, new Error("No pude abrir Claude Code: " + e.message)));
    child.on("close", () => {
      try {
        const j = withImages
          ? out.trim().split("\n").reverse().map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((x) => x && x.type === "result")
          : JSON.parse(out.trim());
        if (!j) throw new Error("sin resultado");
        // con el motivo de Claude al final (antes se escondía y no se sabía si era el token vencido, mal copiado o el plan)
        if (j.is_error) return done(reject, new Error(/Not logged in|\/login|invalid.*token|token.*invalid|Failed to authenticate|API Error: 401/i.test(String(j.result)) ? "Claude Code no tiene la sesión: revisá CLAUDE_CODE_OAUTH_TOKEN (Claude dijo: " + String(j.result).slice(0, 160) + ")" : String(j.result || "error de Claude").slice(0, 300)));
        // cuánto gastó (tokens), para medir: en el registro y de vuelta al Worker (nunca el contenido)
        const u = j.usage || {};
        done(resolve, { text: String(j.result || ""), usage: { input: u.input_tokens || 0, cache_read: u.cache_read_input_tokens || 0, cache_creation: u.cache_creation_input_tokens || 0, output: u.output_tokens || 0 } });
      } catch { done(reject, new Error("Respuesta rara de Claude Code: " + (err || out).slice(0, 300))); }
    });
    child.stdin.end(input);
  });
}

let running = 0;
const send = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(obj)); };

createServer((req, res) => {
  // el Worker saluda cada 6 h (GET /) para que el Space no se duerma
  if (req.method === "GET" && (req.url === "/" || req.url === "/health")) return send(res, 200, { ok: true, service: "octopus-claude", ocupado: running });
  if (req.method !== "POST" || req.url !== "/ask") return send(res, 404, { error: "no existe" });
  if (!okToken(req.headers.authorization)) return send(res, 401, { error: "sin permiso" });
  if (running >= MAX_PARALLEL) return send(res, 429, { error: "ocupado" });
  let size = 0; const chunks = [];
  req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { send(res, 413, { error: "muy grande" }); req.destroy(); } else chunks.push(c); });
  req.on("end", async () => {
    if (res.writableEnded) return;
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(res, 400, { error: "JSON inválido" }); }
    const system = String(body.system || ""), user = String(body.user || "");
    const model = modeloDe(body.model);
    const images = (Array.isArray(body.images) ? body.images : []).filter((im) => im && MEDIA.has(im.media) && typeof im.data === "string").slice(0, 16);
    if (!user) return send(res, 400, { error: "falta el mensaje" });
    running++;
    const t0 = Date.now();
    try {
      // si esta versión de Claude Code no conoce --effort, se reintenta sin
      const effort = String(body.effort || "");
      const ms = Math.min(TIMEOUT, Math.max(10_000, +body.timeoutMs || TIMEOUT));
      const web = body.web === true;
      const { text, usage } = await ask(system, user, model, images, effort, ms, web).catch((e) => (effort && /effort|unknown option/i.test(String(e.message)) ? ask(system, user, model, images, "", ms, web) : Promise.reject(e)));
      // en el registro no va nada del contenido (los registros de un Space público los ve cualquiera)
      console.log(`${new Date().toISOString()} ok ${model} ${Date.now() - t0} ms · ${system.length + user.length} caracteres · ${images.length} imágenes${web ? " · con búsqueda web" : ""} · tokens: ${usage.input} nuevos, ${usage.cache_read} de caché, ${usage.cache_creation} a caché, ${usage.output} de salida`);
      send(res, 200, { text, model, usage });
    } catch (e) {
      console.warn(`${new Date().toISOString()} error: ${String(e.message).slice(0, 300)}`);
      send(res, 422, { error: e.message });   // 422 y no 502: el túnel de Cloudflare reemplaza los 502 y se perdía el motivo
    } finally { running--; }
  });
}).listen(PORT, HOST, () => console.log(`Octopus · Claude escuchando en ${HOST}:${PORT}`));
