// Local web app: `rem web`. Binds to 127.0.0.1 only and rejects foreign
// Host/Origin headers, because it can spawn the user's Claude Code / Codex.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { readConfig, writeConfig } from "../config.js";
import { detectEngines, writeReport, type EngineId } from "../engines.js";
import { AREAS, reverseEngineer, VERSION, type Area, type EvidenceBundle } from "../index.js";
import { renderMarkdown } from "../report/markdown.js";
import { validateReport } from "../report/validate.js";
import { listRuns, loadReport, loadRun, saveReport, saveRun } from "../runs.js";
import { LOGIN_PAGE } from "./login.js";
import { PAGE } from "./page.js";

type Event = { type: string; [k: string]: unknown };

interface Job {
  id: string;
  runId?: string;
  events: Event[];
  listeners: Set<ServerResponse>;
  done: boolean;
  abort: AbortController;
}

const jobs = new Map<string, Job>();

function emit(job: Job, e: Event): void {
  job.events.push(e);
  const chunk = `data: ${JSON.stringify(e)}\n\n`;
  for (const res of job.listeners) res.write(chunk);
  if (e.type === "done") {
    job.done = true;
    for (const res of job.listeners) res.end();
    job.listeners.clear();
  }
}

/** Summary the UI renders while the report is being written. */
function bundleView(b: EvidenceBundle) {
  return {
    brand: b.brand,
    target: b.target,
    discovered: b.discovered,
    scorecard: b.scorecard,
    evidence: b.evidence,
    unknowns: b.unknowns,
    credits: b.credits,
    harness: b.harness,
    generatedAt: b.generatedAt,
    identity: b.identity ?? { logos: [], founders: [] },
    content: b.content ?? [],
  };
}

async function startJob(body: { url: string; engine: EngineId; model?: string; effort?: string; only?: Area[]; handles?: Record<string, string> }): Promise<Job> {
  const job: Job = { id: randomUUID().slice(0, 8), events: [], listeners: new Set(), done: false, abort: new AbortController() };
  jobs.set(job.id, job);
  void (async () => {
    try {
      emit(job, { type: "stage", stage: "collect", state: "start" });
      const bundle = await reverseEngineer(body.url, {
        only: body.only?.filter(a => AREAS.includes(a)),
        handles: body.handles,
        log: msg => emit(job, { type: "log", msg }),
        onStage: (stage, state, detail) => emit(job, { type: "stage", stage, state, detail }),
      });
      const { id } = await saveRun(bundle);
      job.runId = id;
      emit(job, { type: "stage", stage: "collect", state: "done" });
      emit(job, { type: "bundle", runId: id, bundle: bundleView(bundle) });

      if (body.engine === "none") {
        emit(job, { type: "report", markdown: renderMarkdown(bundle), engine: "none" });
      } else {
        emit(job, { type: "stage", stage: "write", state: "start" });
        const res = await writeReport(body.engine, bundle, {
          model: body.model || undefined,
          effort: body.effort || undefined,
          signal: job.abort.signal,
          onText: delta => emit(job, { type: "delta", text: delta, replace: body.engine === "codex" }),
          onStatus: msg => emit(job, { type: "status", msg }),
        });
        const validation = validateReport(res.markdown, bundle);
        await saveReport(id, res.markdown, { engine: body.engine, model: res.model });
        emit(job, { type: "stage", stage: "write", state: "done" });
        emit(job, { type: "report", markdown: res.markdown, engine: body.engine, model: res.model, validation });
      }
    } catch (err) {
      emit(job, { type: "error", message: err instanceof Error ? err.message : String(err) });
    } finally {
      emit(job, { type: "done" });
      setTimeout(() => jobs.delete(job.id), 30 * 60_000);
    }
  })();
  return job;
}

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

async function readBody(req: IncomingMessage): Promise<any> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error("body too large");
  }
  return raw ? JSON.parse(raw) : {};
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

const SESSION_COOKIE = "rem_session";
const SESSION_TTL_MS = 7 * 86_400_000;
const LOGIN_WINDOW_MS = 15 * 60_000;
const MAX_LOGIN_FAILURES = 10;
const loginFailures = new Map<string, { count: number; resetAt: number }>();
let cachedSecret: string | null = null;

function authConfig() {
  const password = process.env.REM_AUTH_PASSWORD || process.env.REM_WEB_PASSWORD || "";
  const email = (process.env.REM_AUTH_EMAIL || process.env.REM_WEB_USER || "").trim().toLowerCase();
  return { enabled: Boolean(password), email, password };
}

function sessionSecret(): string {
  if (process.env.REM_AUTH_SECRET) return process.env.REM_AUTH_SECRET;
  if (cachedSecret) return cachedSecret;
  const dir = process.env.REM_CONFIG_DIR || join(homedir(), ".config", "reverse-engineer-marketing");
  const file = join(dir, "session.secret");
  try {
    if (existsSync(file)) {
      const existing = readFileSync(file, "utf8").trim();
      if (existing.length >= 32) {
        cachedSecret = existing;
        return existing;
      }
    }
    mkdirSync(dir, { recursive: true });
    const generated = randomBytes(32).toString("hex");
    writeFileSync(file, generated, { mode: 0o600 });
    chmodSync(file, 0o600);
    cachedSecret = generated;
    return generated;
  } catch {
    cachedSecret = randomBytes(32).toString("hex");
    return cachedSecret;
  }
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function signSession(subject: string): string {
  const payload = Buffer.from(JSON.stringify({ u: subject, exp: Date.now() + SESSION_TTL_MS })).toString("base64url");
  const sig = createHmac("sha256", sessionSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySession(token: string | undefined, expectedUser: string): boolean {
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = createHmac("sha256", sessionSecret()).update(payload).digest("base64url");
  if (!safeEqual(sig, expectedSig)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { u?: string; exp?: number };
    if (!data.exp || data.exp <= Date.now()) return false;
    return expectedUser ? safeEqual(String(data.u ?? "").toLowerCase(), expectedUser) : true;
  } catch {
    return false;
  }
}

function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) return fwd.split(",")[0]!.trim();
  return req.socket.remoteAddress ?? "unknown";
}

function isRateLimited(ip: string): boolean {
  const entry = loginFailures.get(ip);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    loginFailures.delete(ip);
    return false;
  }
  return entry.count >= MAX_LOGIN_FAILURES;
}

function recordFailure(ip: string): void {
  const now = Date.now();
  const entry = loginFailures.get(ip);
  if (!entry || now > entry.resetAt) loginFailures.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  else entry.count++;
}

function isHttps(req: IncomingMessage): boolean {
  if (process.env.REM_COOKIE_SECURE === "true") return true;
  const proto = req.headers["x-forwarded-proto"];
  return typeof proto === "string" && proto.split(",")[0]?.trim().toLowerCase() === "https";
}

function cookieHeader(req: IncomingMessage, value: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isHttps(req) ? "; Secure" : ""}`;
}

function authorized(req: IncomingMessage): boolean {
  const cfg = authConfig();
  if (!cfg.enabled) return true;
  if (verifySession(parseCookies(req)[SESSION_COOKIE], cfg.email)) return true;
  const hdr = req.headers.authorization ?? "";
  if (!hdr.startsWith("Basic ")) return false;
  const decoded = Buffer.from(hdr.slice(6), "base64").toString("utf8");
  const idx = decoded.indexOf(":");
  if (idx < 0) return false;
  const userOk = cfg.email ? safeEqual(decoded.slice(0, idx).trim().toLowerCase(), cfg.email) : true;
  return userOk && safeEqual(decoded.slice(idx + 1), cfg.password);
}

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  // Scripts only from us + the two pinned CDNs; no framing; API calls only to ourselves.
  "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src * data: blob:; media-src *; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

export function startWeb(port: number): Promise<string> {
  const bindHost = process.env.REM_BIND_HOST || "127.0.0.1";
  const extraHosts = (process.env.REM_ALLOWED_HOSTS ?? "")
    .split(",")
    .map(s => s.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase())
    .filter(Boolean);
  const allowAnyHost = extraHosts.includes("*");
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...extraHosts]);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host || `localhost:${port}`}`);
      const path = url.pathname;
      if (req.method === "GET" && path === "/api/health") {
        return json(res, 200, { ok: true, version: VERSION });
      }

      // DNS-rebinding / CSRF guard: only allowed hosts/origins may talk to us.
      const host = (req.headers.host ?? "").toLowerCase();
      if (!allowAnyHost && !allowedHosts.has(host)) return json(res, 403, { error: "forbidden host" });
      const origin = req.headers.origin;
      if (req.method !== "GET" && origin) {
        const originHost = origin.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
        if (!allowAnyHost && !allowedHosts.has(originHost)) return json(res, 403, { error: "forbidden origin" });
      }

      const auth = authConfig();
      if (req.method === "GET" && path === "/login") {
        if (!auth.enabled || authorized(req)) {
          res.writeHead(302, { location: "/", "cache-control": "no-store" });
          return res.end();
        }
        res.writeHead(200, HTML_HEADERS);
        return res.end(LOGIN_PAGE);
      }
      if (req.method === "POST" && path === "/api/auth/login") {
        if (!auth.enabled) return json(res, 200, { ok: true });
        const ip = clientIp(req);
        if (isRateLimited(ip)) return json(res, 429, { error: "Too many attempts. Try again later." });
        const body = await readBody(req);
        const emailInput = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const passInput = typeof body.password === "string" ? body.password : "";
        const emailOk = auth.email ? safeEqual(emailInput, auth.email) : true;
        const passOk = safeEqual(passInput, auth.password);
        if (!emailOk || !passOk) {
          recordFailure(ip);
          return json(res, 401, { error: "Invalid email or password" });
        }
        loginFailures.delete(ip);
        res.setHeader("set-cookie", cookieHeader(req, signSession(auth.email || emailInput || "admin"), Math.floor(SESSION_TTL_MS / 1000)));
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && path === "/api/auth/logout") {
        res.setHeader("set-cookie", cookieHeader(req, "", 0));
        return json(res, 200, { ok: true });
      }

      if (!authorized(req)) {
        if (req.method === "GET" && path === "/") {
          res.writeHead(302, { location: "/login", "cache-control": "no-store" });
          return res.end();
        }
        return json(res, 401, { error: "authentication required" });
      }

      if (req.method === "GET" && path === "/") {
        res.writeHead(200, HTML_HEADERS);
        return res.end(PAGE);
      }
      if (req.method === "GET" && path === "/api/status") {
        const cfg = readConfig();
        return json(res, 200, {
          version: VERSION,
          auth: { enabled: auth.enabled, ...(auth.email ? { email: auth.email } : {}) },
          defaultEngine: process.env.REM_DEFAULT_ENGINE || cfg.defaultEngine || undefined,
          engines: await detectEngines(),
          scrapecreators: { set: Boolean(process.env.SCRAPECREATORS_API_KEY || process.env.SCRAPE_CREATORS_API_KEY), fromConfig: Boolean(cfg.scrapecreatorsKey) },
          areas: AREAS,
        });
      }
      if (req.method === "POST" && path === "/api/settings") {
        const body = await readBody(req);
        const patch: Record<string, string> = {};
        for (const k of ["scrapecreatorsKey", "defaultEngine", "claudeModel", "claudeEffort", "codexModel", "codexEffort", "anthropicModel", "anthropicEffort"] as const) {
          if (typeof body[k] === "string") patch[k] = body[k].trim();
        }
        if (Object.keys(patch).length) writeConfig(patch);
        return json(res, 200, { ok: true });
      }
      if (req.method === "GET" && path === "/api/runs") return json(res, 200, await listRuns());
      if (req.method === "POST" && path === "/api/runs") {
        const body = await readBody(req);
        if (typeof body.url !== "string" || !body.url.trim()) return json(res, 400, { error: "url is required" });
        if (!["claude-code", "codex", "anthropic-api", "none"].includes(body.engine)) return json(res, 400, { error: "bad engine" });
        const job = await startJob(body);
        return json(res, 200, { jobId: job.id });
      }
      const ev = path.match(/^\/api\/jobs\/([a-z0-9-]+)\/events$/);
      if (req.method === "GET" && ev) {
        const job = jobs.get(ev[1]!);
        if (!job) return json(res, 404, { error: "unknown job" });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        for (const e of job.events) res.write(`data: ${JSON.stringify(e)}\n\n`);
        if (job.done) return res.end();
        job.listeners.add(res);
        req.on("close", () => job.listeners.delete(res));
        return;
      }
      const cancel = path.match(/^\/api\/jobs\/([a-z0-9-]+)\/cancel$/);
      if (req.method === "POST" && cancel) {
        jobs.get(cancel[1]!)?.abort.abort();
        return json(res, 200, { ok: true });
      }
      const run = path.match(/^\/api\/runs\/([A-Za-z0-9._-]+)$/);
      if (req.method === "GET" && run) {
        const bundle = await loadRun(run[1]!);
        const report = await loadReport(run[1]!);
        return json(res, 200, { runId: run[1], bundle: bundleView(bundle), report, validation: report ? validateReport(report.markdown, bundle) : null });
      }
      json(res, 404, { error: "not found" });
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bindHost, () => resolve(`http://${bindHost === "0.0.0.0" ? "0.0.0.0" : "localhost"}:${port}`));
  });
}
