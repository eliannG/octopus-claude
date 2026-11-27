// Corre dentro de GitHub Actions cuando llega un mensaje de WhatsApp. Hace de «Claude de tu plan» para el Worker:
//  1. levanta server.mjs (Claude Code sin interfaz) en la máquina de GitHub;
//  2. lo publica con un túnel rápido de Cloudflare (sin cuenta): el Worker no puede entrar a GitHub de otra forma;
//  3. le dice al Worker «acá estoy, esta es mi dirección» y el Worker procesa los mensajes pendientes usando Claude;
//  4. se queda un rato por si escribís de nuevo (así el segundo mensaje no espera el arranque) y se apaga.
// Variables: WORKER_URL, OCTOPUS_API_TOKEN (el API_TOKEN del Worker), CLAUDE_CODE_OAUTH_TOKEN, LINGER_SECONDS (150).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

const WORKER = String(process.env.WORKER_URL || "").replace(/\/+$/, "");
const API = process.env.OCTOPUS_API_TOKEN || "";
const LINGER = +(process.env.LINGER_SECONDS || 150) * 1000;
const PORT = 8787;
if (!WORKER || !API || !process.env.CLAUDE_CODE_OAUTH_TOKEN) { console.error("Faltan secretos: WORKER_URL, OCTOPUS_API_TOKEN o CLAUDE_CODE_OAUTH_TOKEN."); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const token = randomBytes(32).toString("hex");   // clave de esta sesión entre el Worker y este servidor
const kids = [];
const stop = () => { for (const k of kids) { try { k.kill("SIGTERM"); } catch { /* ya terminó */ } } };
process.on("exit", stop);

// 1. Claude
const server = spawn("node", ["server.mjs"], { env: { ...process.env, OCTOPUS_VM_TOKEN: token, PORT: String(PORT), HOST: "127.0.0.1" }, stdio: "inherit" });
kids.push(server);

// si algo sale mal, se le avisa al Worker por qué (se ve en /health → github_error) y se termina
const fail = async (why) => {
  console.error(why);
  try { await fetch(WORKER + "/gh/bye", { method: "POST", headers: { authorization: "Bearer " + API, "content-type": "application/json" }, body: JSON.stringify({ error: why }), signal: AbortSignal.timeout(120_000) }); } catch { /* sin Worker */ }   // el Worker contesta ya lo pendiente con el respaldo
  stop(); process.exit(1);
};

// ¿queda algo por atender? Si otra corrida (o la PC) ya contestó, no hay nada que hacer: se termina bien, sin fallar.
// (Pasaba: llegaban dos mensajes, la corrida anterior los contestaba y esta arrancaba igual, en la cola, para nada.)
const pendientes = async () => {
  try {
    const r = await fetch(WORKER + "/gh/pendientes", { headers: { authorization: "Bearer " + API }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) return null;   // un Worker viejo no lo sabe decir: se sigue como siempre
    return (await r.json()).pendientes ?? null;
  } catch { return null; }
};
{
  const p = await pendientes();
  if (p === 0) { console.log("No hay nada pendiente (ya lo contestó otra corrida o la PC). Me apago."); stop(); process.exit(0); }
}

// 2. SIN TÚNEL (si el Worker lo sabe hacer): la corrida le pregunta al Worker si hay pedidos para Claude (/gh/next), los
//    resuelve con el Claude de esta máquina y devuelve la respuesta (/gh/answer). No hay dirección pública que se caiga
//    (antes el túnel rápido a veces no se dejaba alcanzar: «530» o «no anduvo en 3 intentos» y todo caía al respaldo).
const post = async (path, body, ms = 60_000) => {
  const r = await fetch(WORKER + path, { method: "POST", headers: { authorization: "Bearer " + API, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${path} → ${r.status}${r.status === 401 ? " (el secreto OCTOPUS_API_TOKEN no es el API_TOKEN del Worker)" : ""}`);
  return r.json();
};
const sinTunel = await fetch(WORKER + "/gh/cola", { headers: { authorization: "Bearer " + API }, signal: AbortSignal.timeout(10_000) }).then((r) => r.ok).catch(() => false);
if (sinTunel) {
  console.log("Modo sin túnel: le pido los pedidos al Worker.");
  // esperar a que el Claude local esté escuchando
  for (let i = 0; i < 40; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/`, { signal: AbortSignal.timeout(2000) })).ok) break; } catch { /* todavía no */ } await sleep(500); }
  let ultimo = Date.now(), done = 0, fallas = 0, fin = false;
  const resolver = async () => {
    while (!fin) {
      try {
        const { pedido } = await post("/gh/next", {}, 40_000);
        fallas = 0;
        if (!pedido) continue;
        ultimo = Date.now();
        const { id, ...ask } = pedido;
        let res;
        try { res = await (await fetch(`http://127.0.0.1:${PORT}/ask`, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(ask) })).json(); }
        catch (e) { res = { error: "Claude local: " + e.message }; }
        await post("/gh/answer", { id, text: res.text || null, error: res.error || null, usage: res.usage || null, model: res.model || ask.model }, 30_000).catch((e) => console.warn("No pude devolver la respuesta:", e.message));
        ultimo = Date.now();
      } catch (e) { fallas++; console.warn("Pidiendo trabajo:", e.message); await sleep(3000); }
    }
  };
  const trabajar = async () => {
    while (!fin) {
      try {
        const j = await post("/gh/work", { cola: true }, 600_000);
        if (j.processed) { done += j.processed; ultimo = Date.now(); console.log(`Mensaje procesado (${done}). Quedan ${j.pending ?? 0}.`); continue; }
      } catch (e) { fallas++; console.warn("El Worker no contestó:", e.message); }
      if (Date.now() - ultimo > LINGER || fallas >= 8) { fin = true; break; }
      await sleep(4000);
    }
  };
  await Promise.all([trabajar(), resolver(), resolver()]);
  if (fallas >= 8) await fail("El Worker no contestó en " + WORKER.replace(/^https:\/\//, "").split(".")[0] + ": revisá la dirección (secreto WORKER_URL) y el API_TOKEN.");
  await post("/gh/bye", {}, 15_000).catch(() => undefined);
  console.log(`Listo: ${done} mensaje(s). Me apago.`);
  stop();
  process.exit(0);
}

// (Worker viejo, sin cola) 2. túnel (hasta 3 intentos). Antes se probaba pidiéndose a sí mismo la dirección nueva desde esta máquina y fallaba
//    las 3 veces: el DNS de la máquina de GitHub guarda el «no existe» del nombre recién creado y no lo vuelve a
//    preguntar por minutos. Ahora: (a) se espera a que cloudflared diga que la conexión quedó registrada; (b) la prueba
//    la hace el Worker (que es el que la va a usar, desde la red de Cloudflare); (c) protocolo http2 (el QUIC por UDP a
//    veces está bloqueado y tarda en caer a http2).
let url = "", up = false;
const probarDesdeElWorker = async (u) => {
  try {
    const r = await fetch(WORKER + "/gh/ping", { method: "POST", headers: { authorization: "Bearer " + API, "content-type": "application/json" }, body: JSON.stringify({ url: u }), signal: AbortSignal.timeout(15000) });
    if (r.status === 404) return "viejo";
    return (await r.json()).ok ? "ok" : "no";
  } catch { return "no"; }
};
for (let intento = 1; intento <= 3 && !up; intento++) {
  const tunnel = spawn("./cloudflared", ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", `http://127.0.0.1:${PORT}`], { stdio: ["ignore", "pipe", "pipe"] });
  kids.push(tunnel);
  let registrado = false, onReg = null;
  const reg = new Promise((r) => { onReg = r; });
  url = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(""), 90_000);
    const look = (d) => {
      const s = String(d);
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(s); if (m) { clearTimeout(t); resolve(m[0]); }
      if (/Registered tunnel connection/i.test(s)) { registrado = true; onReg(); }
    };
    tunnel.stdout.on("data", look); tunnel.stderr.on("data", look);
    tunnel.on("exit", () => { clearTimeout(t); resolve(""); onReg(); });
  });
  if (url && !registrado) await Promise.race([reg, sleep(60_000)]);
  for (let i = 0; url && i < 20 && !up; i++) {
    const r = await probarDesdeElWorker(url);
    if (r === "viejo") { await sleep(8000); up = registrado; break; }   // Worker viejo: alcanza con que esté registrado
    up = r === "ok";
    if (!up) await sleep(3000);
  }
  if (!up) { console.warn(`Túnel: intento ${intento} sin éxito${url ? (registrado ? " (registrado, pero el Worker no llegó)" : " (no se registró)") : " (no dio dirección)"}.`); try { tunnel.kill("SIGTERM"); } catch { /* */ } }
}
if (!up) {
  // si mientras tanto lo contestó otro (la PC, otra corrida o el respaldo), no es un error: no hay que mandar mail
  if ((await pendientes()) === 0) { console.log("El túnel no anduvo, pero ya no queda nada pendiente: termino bien."); stop(); process.exit(0); }
  await fail("El túnel de Cloudflare no anduvo en 3 intentos.");
}
console.log("Túnel listo: " + url);

// 3 y 4. trabajar y quedarse un rato
const call = async (path) => {
  const r = await fetch(WORKER + path, { method: "POST", headers: { authorization: "Bearer " + API, "content-type": "application/json" }, body: JSON.stringify({ url, token }) });
  if (!r.ok) throw new Error(`${path} → ${r.status}${r.status === 401 ? " (el secreto OCTOPUS_API_TOKEN no es el API_TOKEN del Worker)" : ""}`);
  return r.json();
};
let idleSince = Date.now(), fails = 0, done = 0;
while (Date.now() - idleSince < LINGER && fails < 5) {
  try {
    const j = await call("/gh/work");
    fails = 0;
    if (j.processed) { done += j.processed; idleSince = Date.now(); console.log(`Mensaje procesado (${done}). Quedan ${j.pending ?? 0}.`); continue; }
  } catch (e) { fails++; console.warn("El Worker no contestó:", e.message); }
  await sleep(4000);
}
if (fails >= 5) await fail("El Worker no contestó en " + WORKER.replace(/^https:\/\//, "").split(".")[0] + ": revisá la dirección (secreto WORKER_URL) y el API_TOKEN.");
await call("/gh/bye").catch(() => undefined);
console.log(`Listo: ${done} mensaje(s). Me apago.`);
stop();
process.exit(0);
