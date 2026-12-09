// Local web app: `rem web`. Binds to 127.0.0.1 only and rejects foreign
// Host/Origin headers, because it can spawn the user's Claude Code / Codex.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { readConfig, writeConfig } from "../config.js";
import { detectEngines, translateReport, writeReport, type EngineId } from "../engines.js";
import { AREAS, normalizeGtmIds, parseTarget, reverseEngineer, VERSION, type Area, type EvidenceBundle } from "../index.js";
import { loadHarness } from "../harness.js";
import { renderMarkdown } from "../report/markdown.js";
import { diffRuns, renderDiff } from "../report/diff.js";
import { validateReport } from "../report/validate.js";
import { deleteRun, listRuns, loadReport, loadRun, loadRunMeta, markRunDone, markRunFailed, runId as makeRunId, runsForDomain, saveReport, saveReportAr, saveRun } from "../runs.js";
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
const activeJobsByRunId = new Map<string, string>();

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
    ...(b.gtmIds?.length ? { gtmIds: b.gtmIds } : {}),
  };
}

function initialBundle(input: string, handles?: Record<string, string>, gtmIds?: string[]): EvidenceBundle {
  const target = parseTarget(input);
  const harness = loadHarness();
  return {
    tool: { name: "reverse-engineer-marketing", version: VERSION },
    harness: { version: harness.version, sha: harness.sha },
    target,
    generatedAt: new Date().toISOString(),
    brand: target.brand ?? target.domain ?? input,
    discovered: { socials: { ...handles }, people: [], appStoreIds: [], playIds: [], logos: [], founderHints: [] },
    scorecard: [],
    evidence: [],
    unknowns: [],
    sources: [],
    credits: { scrapecreators: null },
    content: [],
    identity: { logos: [], founders: [] },
    ...(gtmIds?.length ? { gtmIds } : {}),
  };
}

function canSkipCollect(bundle: EvidenceBundle, failedStage?: string): boolean {
  const hasErrors = bundle.sources?.some(s => s.status === "error") ?? false;
  if (failedStage === "write" && bundle.evidence.length > 0 && !hasErrors) return true;
  if (!bundle.sources?.length || bundle.evidence.length === 0) return false;
  const hasWebsiteOrApp = bundle.sources.some(s => (s.source === "website" || s.source === "appstore") && s.status === "ok");
  return hasWebsiteOrApp && !hasErrors;
}

function runPipeline(
  job: Job,
  id: string,
  opts: {
    url: string;
    engine: EngineId;
    model?: string;
    effort?: string;
    only?: Area[];
    handles?: Record<string, string>;
    resumeFrom?: EvidenceBundle;
    failedStage?: string;
    /** GTM container ids supplied by the user (validated before they reach the pipeline). */
    gtmIds?: string[];
  },
): void {
  activeJobsByRunId.set(id, job.id);
  job.runId = id;
  void (async () => {
    let writeStarted = false;
    try {
      let bundle: EvidenceBundle;
      if (opts.resumeFrom && canSkipCollect(opts.resumeFrom, opts.failedStage)) {
        bundle = opts.resumeFrom;
        emit(job, { type: "stage", stage: "collect", state: "done" });
        for (const st of ["website", ...AREAS]) emit(job, { type: "stage", stage: st, state: "done" });
        await saveRun(bundle, { id, status: "running", engine: opts.engine, model: opts.model, effort: opts.effort });
      } else {
        emit(job, { type: "stage", stage: "collect", state: "start" });
        bundle = await reverseEngineer(opts.url, {
          only: opts.only?.filter(a => AREAS.includes(a)),
          handles: opts.handles,
          gtmIds: opts.gtmIds,
          resumeFrom: opts.resumeFrom,
          signal: job.abort.signal,
          log: msg => emit(job, { type: "log", msg }),
          onStage: (stage, state, detail) => emit(job, { type: "stage", stage, state, detail }),
          onCheckpoint: async partial => {
            await saveRun(partial, { id, status: "running", engine: opts.engine, model: opts.model, effort: opts.effort, gtmIds: opts.gtmIds });
          },
        });
        await saveRun(bundle, { id, status: "running", engine: opts.engine, model: opts.model, effort: opts.effort, gtmIds: opts.gtmIds });
        emit(job, { type: "stage", stage: "collect", state: "done" });
      }

      emit(job, { type: "bundle", runId: id, bundle: bundleView(bundle) });
      const prior = bundle.target.domain
        ? (await runsForDomain(bundle.target.domain)).find(r => r.id !== id && r.status === "done")
        : undefined;
      if (prior) {
        try {
          const prevBundle = await loadRun(prior.id);
          const diff = diffRuns(prevBundle, bundle);
          emit(job, { type: "diff", previousRunId: prior.id, diff, markdown: renderDiff(diff) });
        } catch {
          // ignore if previous run unreadable
        }
      }

      if (opts.engine === "none") {
        await markRunDone(id, { engine: "none" });
        emit(job, { type: "report", markdown: renderMarkdown(bundle), engine: "none" });
      } else {
        writeStarted = true;
        emit(job, { type: "stage", stage: "write", state: "start" });
        const res = await writeReport(opts.engine, bundle, {
          model: opts.model || undefined,
          effort: opts.effort || undefined,
          signal: job.abort.signal,
          onText: delta => emit(job, { type: "delta", text: delta, replace: opts.engine === "codex" }),
          onStatus: msg => emit(job, { type: "status", msg }),
        });
        const validation = validateReport(res.markdown, bundle);
        await saveReport(id, res.markdown, { engine: opts.engine, model: res.model, effort: opts.effort, keepRunning: true });
        emit(job, { type: "report", markdown: res.markdown, engine: opts.engine, model: res.model, validation });
        emit(job, { type: "status", msg: "Translating report to Arabic…" });
        try {
          const tr = await translateReport(opts.engine, res.markdown, {
            model: opts.model || undefined,
            effort: opts.effort || undefined,
            signal: job.abort.signal,
            onStatus: msg => emit(job, { type: "status", msg }),
          });
          await saveReportAr(id, tr.markdown);
          emit(job, { type: "translated", markdown: tr.markdown, engine: tr.engine });
        } catch (trErr) {
          if (job.abort.signal.aborted) throw trErr;
          const trMsg = trErr instanceof Error ? trErr.message : String(trErr);
          console.error("[rem auto-translate]", trMsg);
          emit(job, { type: "status", msg: `English report saved (Arabic translation skipped: ${trMsg})` });
        }
        await markRunDone(id, { engine: opts.engine, model: res.model, effort: opts.effort });
        emit(job, { type: "stage", stage: "write", state: "done" });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stage = writeStarted ? "write" : "collect";
      console.error(`[rem run] ${id} failed at ${stage}:`, message);
      await markRunFailed(id, stage, message, { engine: opts.engine, model: opts.model, effort: opts.effort }).catch(() => {});
      emit(job, { type: "error", message, runId: id, stage });
    } finally {
      if (activeJobsByRunId.get(id) === job.id) activeJobsByRunId.delete(id);
      emit(job, { type: "done" });
      setTimeout(() => jobs.delete(job.id), 30 * 60_000);
    }
  })();
}

async function startJob(body: { url: string; engine: EngineId; model?: string; effort?: string; only?: Area[]; handles?: Record<string, string>; gtmIds?: string[] }): Promise<Job> {
  const job: Job = { id: randomUUID().slice(0, 8), events: [], listeners: new Set(), done: false, abort: new AbortController() };
  jobs.set(job.id, job);
  // Invalid ids are dropped by the validator — we never hand a raw string to the pipeline.
  const gtmIds = normalizeGtmIds(body.gtmIds);
  const seed = initialBundle(body.url, body.handles, gtmIds);
  const { id } = await saveRun(seed, { id: makeRunId(seed), status: "running", engine: body.engine, model: body.model, effort: body.effort, gtmIds });
  runPipeline(job, id, { ...body, gtmIds });
  return job;
}

function startTranslateJob(
  runId: string,
  sourceMd: string,
  body: { engine?: EngineId; model?: string; effort?: string },
  opts: { job?: Job; markRun?: boolean } = {},
): Job {
  const job: Job = opts.job ?? { id: randomUUID().slice(0, 8), runId, events: [], listeners: new Set(), done: false, abort: new AbortController() };
  job.runId = runId;
  jobs.set(job.id, job);
  void (async () => {
    try {
      emit(job, { type: "status", msg: "Translating report to Arabic…" });
      const res = await translateReport(body.engine, sourceMd, {
        model: body.model || undefined,
        effort: body.effort || undefined,
        signal: job.abort.signal,
        onStatus: msg => emit(job, { type: "status", msg }),
        onText: delta => emit(job, { type: "delta", text: delta, replace: body.engine === "codex" }),
      });
      await saveReportAr(runId, res.markdown);
      if (opts.markRun) await markRunDone(runId, { engine: res.engine, model: body.model, effort: body.effort });
      emit(job, { type: "translated", markdown: res.markdown, engine: res.engine });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[rem translate]", message);
      if (opts.markRun) await markRunFailed(runId, "write", message, { engine: body.engine, model: body.model, effort: body.effort }).catch(() => {});
      emit(job, { type: "error", message });
    } finally {
      emit(job, { type: "done" });
      if (activeJobsByRunId.get(runId) === job.id) activeJobsByRunId.delete(runId);
      setTimeout(() => jobs.delete(job.id), 30 * 60_000);
    }
  })();
  return job;
}

async function startRetryJob(runId: string, body: { engine?: EngineId; model?: string; effort?: string; gtmIds?: string[] }): Promise<Job> {
  const bundle = await loadRun(runId);
  const meta = await loadRunMeta(runId);
  // A retry reuses the GTM container ids the user supplied for the original run.
  const gtmIds = normalizeGtmIds(body.gtmIds ?? meta.gtmIds ?? bundle.gtmIds);
  const engine = (body.engine || meta.lastEngine || "anthropic-api") as EngineId;
  const model = body.model ?? meta.lastModel;
  const effort = body.effort ?? meta.lastEffort;
  const job: Job = { id: randomUUID().slice(0, 8), events: [], listeners: new Set(), done: false, abort: new AbortController() };
  jobs.set(job.id, job);
  await saveRun(bundle, { id: runId, status: "running", engine, model, effort, gtmIds });
  // The English report is already saved and only the Arabic translation is missing:
  // retry the translation instead of paying for the whole report again.
  const saved = await loadReport(runId);
  if (saved?.markdown && !saved.markdownAr && meta.failedStage !== "collect") {
    activeJobsByRunId.set(runId, job.id);
    job.runId = runId;
    emit(job, { type: "report", markdown: saved.markdown, engine: saved.engine ?? engine, model: saved.model ?? model });
    startTranslateJob(runId, saved.markdown, { engine, model, effort }, { job, markRun: true });
    return job;
  }
  runPipeline(job, runId, {
    url: bundle.target.input,
    engine,
    model,
    effort,
    handles: bundle.discovered?.socials,
    resumeFrom: bundle,
    failedStage: meta.failedStage,
    gtmIds,
  });
  return job;
}

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > 1_000_000) throw new Error("body too large");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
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

/** Session key: the secret plus a hash of the password, so a password change invalidates every old session. */
function sessionKey(): string {
  return `${sessionSecret()}:${createHash("sha256").update(authConfig().password).digest("hex")}`;
}

export function signSession(subject: string): string {
  const payload = Buffer.from(JSON.stringify({ u: subject, exp: Date.now() + SESSION_TTL_MS })).toString("base64url");
  const sig = createHmac("sha256", sessionKey()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySession(token: string | undefined, expectedUser: string): boolean {
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = createHmac("sha256", sessionKey()).update(payload).digest("base64url");
  if (!safeEqual(sig, expectedSig)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { u?: string; exp?: number };
    if (!data.exp || data.exp <= Date.now()) return false;
    return expectedUser ? safeEqual(String(data.u ?? "").toLowerCase(), expectedUser) : true;
  } catch {
    return false;
  }
}

export function clientIp(req: IncomingMessage): string {
  // X-Forwarded-For is client-controlled: without a trusted proxy in front of us it is
  // spoofable, so it would let anyone dodge the login rate limit.
  if (process.env.REM_TRUST_PROXY === "true") {
    const fwd = req.headers["x-forwarded-for"];
    const raw = Array.isArray(fwd) ? fwd.join(",") : (fwd ?? "");
    const chain = raw.split(",").map(s => s.trim()).filter(Boolean);
    // Behind a proxy the last entry is the one our own proxy appended.
    if (chain.length) return chain[chain.length - 1]!;
  }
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

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none"><rect width="32" height="32" rx="8" fill="#171717"/><circle cx="16" cy="16" r="10.5" stroke="#ff4f00" stroke-opacity="0.34" stroke-width="1.5"/><circle cx="16" cy="16" r="6" stroke="#ff4f00" stroke-opacity="0.62" stroke-width="1.5"/><path d="M16 16L23.5 8.5" stroke="#ff4f00" stroke-width="2.1" stroke-linecap="round"/><circle cx="16" cy="16" r="2.2" fill="#ff4f00"/><circle cx="22.2" cy="9.8" r="2.1" fill="#ff6a24"/></svg>`;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export async function startWeb(port: number): Promise<string> {
  const bindHost = process.env.REM_BIND_HOST || "127.0.0.1";
  const extraHosts = (process.env.REM_ALLOWED_HOSTS ?? "")
    .split(",")
    .map(s => s.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase())
    .filter(Boolean);
  const allowAnyHost = extraHosts.includes("*");
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...extraHosts]);
  const loopback = LOOPBACK_HOSTS.has(bindHost.toLowerCase());
  // The web app can spawn the user's Claude Code / Codex, so it must never be
  // reachable on the network without a password.
  if (!loopback && !authConfig().enabled) {
    if (process.env.REM_ALLOW_NO_AUTH !== "true") {
      throw new Error(
        `Refusing to bind ${bindHost} without login auth. Set REM_AUTH_PASSWORD (and REM_AUTH_EMAIL) to require a login, or set REM_ALLOW_NO_AUTH=true to run it unauthenticated on purpose.`,
      );
    }
    console.warn(`[rem web] REM_ALLOW_NO_AUTH=true — ${bindHost} is reachable without a password.`);
  }
  if (!loopback && allowAnyHost) {
    console.warn("[rem web] REM_ALLOWED_HOSTS contains '*' — the Host/Origin guard is disabled.");
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host || `localhost:${port}`}`);
      const path = url.pathname;
      if (req.method === "GET" && path === "/api/health") {
        return json(res, 200, { ok: true, version: VERSION });
      }
      if (req.method === "GET" && (path === "/favicon.svg" || path === "/favicon.ico")) {
        res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" });
        return res.end(FAVICON_SVG);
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
      if (req.method === "GET" && path === "/api/runs") {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") || 100) || 100));
        const list = await listRuns(limit);
        return json(res, 200, list.map(r => ({ ...r, ...(activeJobsByRunId.has(r.id) ? { activeJobId: activeJobsByRunId.get(r.id) } : {}) })));
      }
      if (req.method === "POST" && path === "/api/runs") {
        const body = await readBody(req);
        if (typeof body.url !== "string" || !body.url.trim()) return json(res, 400, { error: "url is required" });
        if (!["claude-code", "codex", "anthropic-api", "none"].includes(body.engine)) return json(res, 400, { error: "bad engine" });
        const job = await startJob(body);
        return json(res, 200, { jobId: job.id, runId: job.runId });
      }
      const retry = path.match(/^\/api\/runs\/([A-Za-z0-9._-]+)\/retry$/);
      if (req.method === "POST" && retry) {
        const body = await readBody(req);
        if (body.engine && !["claude-code", "codex", "anthropic-api", "none"].includes(body.engine)) return json(res, 400, { error: "bad engine" });
        const existingJobId = activeJobsByRunId.get(retry[1]!);
        if (existingJobId) return json(res, 200, { jobId: existingJobId, runId: retry[1] });
        const job = await startRetryJob(retry[1]!, body);
        return json(res, 200, { jobId: job.id, runId: job.runId });
      }
      const tr = path.match(/^\/api\/runs\/([A-Za-z0-9._-]+)\/translate$/);
      if (req.method === "POST" && tr) {
        const id = tr[1]!;
        const body = await readBody(req);
        if (body.engine && !["claude-code", "codex", "anthropic-api", "none"].includes(body.engine)) return json(res, 400, { error: "bad engine" });
        const report = await loadReport(id);
        if (report?.markdownAr) return json(res, 200, { markdown: report.markdownAr, cached: true });
        const bundle = await loadRun(id);
        const sourceMd = report?.markdown || renderMarkdown(bundle);
        const job = startTranslateJob(id, sourceMd, body);
        return json(res, 200, { jobId: job.id, cached: false });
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
        const id = run[1]!;
        const bundle = await loadRun(id);
        const report = await loadReport(id);
        const meta = await loadRunMeta(id);
        const activeJobId = activeJobsByRunId.get(id);
        let diffInfo: { previousRunId: string; diff: ReturnType<typeof diffRuns>; markdown: string } | null = null;
        if (bundle.target.domain) {
          const sameDomain = (await runsForDomain(bundle.target.domain)).filter(r => r.status === "done");
          const idx = sameDomain.findIndex(r => r.id === id);
          const prev = idx >= 0 ? sameDomain[idx + 1] : sameDomain.find(r => r.id !== id);
          if (prev) {
            try {
              const prevBundle = await loadRun(prev.id);
              const diff = diffRuns(prevBundle, bundle);
              diffInfo = { previousRunId: prev.id, diff, markdown: renderDiff(diff) };
            } catch {
              // ignore unreadable prior
            }
          }
        }
        let evidenceMarkdown: string | undefined;
        if (!report) {
          try {
            evidenceMarkdown = renderMarkdown(bundle);
          } catch {
            evidenceMarkdown = undefined;
          }
        }
        return json(res, 200, {
          runId: id,
          status: meta.status,
          failedStage: meta.failedStage,
          errorMessage: meta.errorMessage,
          lastEngine: meta.lastEngine,
          lastModel: meta.lastModel,
          lastEffort: meta.lastEffort,
          ...(activeJobId ? { activeJobId } : {}),
          bundle: bundleView(bundle),
          report,
          ...(evidenceMarkdown ? { evidenceMarkdown } : {}),
          validation: report ? validateReport(report.markdown, bundle) : null,
          diff: diffInfo,
        });
      }
      if (req.method === "DELETE" && run) {
        const removed = await deleteRun(run[1]!);
        return json(res, removed ? 200 : 404, { ok: removed });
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
