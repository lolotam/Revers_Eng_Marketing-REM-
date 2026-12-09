import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeClaudeModel } from "../src/analyze/synthesize.js";
import { formatEngineError } from "../src/engines.js";
import { assertPublicUrl, curlFallback } from "../src/http.js";
import { clientIp, signSession, startWeb, verifySession } from "../src/web/server.js";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn() };
});

function fakeReq(headers: Record<string, string>, remoteAddress: string): IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as IncomingMessage;
}

/** Restore an env var to whatever it was before the test. */
function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/** A fake curl process that writes the given byte chunks and exits cleanly. */
function fakeCurl(chunks: Buffer[]): ChildProcess {
  const proc = new EventEmitter() as EventEmitter & { stdout: PassThrough };
  proc.stdout = new PassThrough();
  setImmediate(() => {
    for (const c of chunks) proc.stdout.write(c);
    proc.stdout.end();
    proc.emit("close", 0);
  });
  return proc as unknown as ChildProcess;
}

/** What curl prints: the body, then the meta line written by --write-out. */
function curlOutput(body: Buffer, status: number, effective: string, contentType: string, redirectUrl: string): Buffer[] {
  const meta = Buffer.from(`\n__REM_META__:${status}\t${effective}\t${contentType}\t${redirectUrl}`, "utf8");
  return [body, meta];
}

describe("model ids", () => {
  it("normalizes dotted claude versions and leaves other ids untouched", () => {
    expect(normalizeClaudeModel("claude-opus-5.5")).toBe("claude-opus-5-5");
    expect(normalizeClaudeModel("claude-sonnet-5.5")).toBe("claude-sonnet-5-5");
    expect(normalizeClaudeModel("claude-haiku-5.5")).toBe("claude-haiku-5-5");
    expect(normalizeClaudeModel("gpt-6.2-sol")).toBe("gpt-6.2-sol");
    expect(normalizeClaudeModel("gpt-5.6-terra")).toBe("gpt-5.6-terra");
    expect(normalizeClaudeModel("  gpt-6.2-sol  ")).toBe("gpt-6.2-sol");
  });
});

describe("client ip", () => {
  const saved = process.env.REM_TRUST_PROXY;
  afterEach(() => restoreEnv("REM_TRUST_PROXY", saved));

  it("ignores a spoofed X-Forwarded-For when no proxy is trusted", () => {
    delete process.env.REM_TRUST_PROXY;
    expect(clientIp(fakeReq({ "x-forwarded-for": "203.0.113.7" }, "10.0.0.9"))).toBe("10.0.0.9");
  });

  it("uses the last X-Forwarded-For entry when the proxy is trusted", () => {
    process.env.REM_TRUST_PROXY = "true";
    expect(clientIp(fakeReq({ "x-forwarded-for": "203.0.113.7, 198.51.100.4" }, "10.0.0.9"))).toBe("198.51.100.4");
    expect(clientIp(fakeReq({ "x-forwarded-for": "203.0.113.7" }, "10.0.0.9"))).toBe("203.0.113.7");
  });

  it("falls back to the socket address without a forwarded header", () => {
    process.env.REM_TRUST_PROXY = "true";
    expect(clientIp(fakeReq({}, "10.0.0.9"))).toBe("10.0.0.9");
    expect(clientIp(fakeReq({}, undefined as unknown as string))).toBe("unknown");
  });
});

describe("sessions", () => {
  const savedPassword = process.env.REM_AUTH_PASSWORD;
  const savedWebPassword = process.env.REM_WEB_PASSWORD;
  const savedSecret = process.env.REM_AUTH_SECRET;

  beforeEach(() => {
    process.env.REM_AUTH_SECRET = "test-secret-0123456789abcdef0123456789abcdef";
    process.env.REM_AUTH_PASSWORD = "hunter2";
  });

  afterEach(() => {
    restoreEnv("REM_AUTH_PASSWORD", savedPassword);
    restoreEnv("REM_WEB_PASSWORD", savedWebPassword);
    restoreEnv("REM_AUTH_SECRET", savedSecret);
  });

  it("round-trips a signed session for the signed-in user", () => {
    const token = signSession("admin@example.com");
    expect(token).toContain(".");
    expect(verifySession(token, "admin@example.com")).toBe(true);
    expect(verifySession(token, "someone-else@example.com")).toBe(false);
    expect(verifySession(undefined, "admin@example.com")).toBe(false);
  });

  it("invalidates sessions when the password changes", () => {
    const token = signSession("admin@example.com");
    expect(verifySession(token, "admin@example.com")).toBe(true);
    process.env.REM_AUTH_PASSWORD = "hunter3";
    expect(verifySession(token, "admin@example.com")).toBe(false);
  });

  it("rejects expired sessions", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const token = signSession("admin@example.com");
      expect(verifySession(token, "admin@example.com")).toBe(true);
      vi.setSystemTime(new Date("2026-01-08T00:00:01Z")); // past the 7 day TTL
      expect(verifySession(token, "admin@example.com")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a tampered signature", () => {
    const token = signSession("admin@example.com");
    const dot = token.indexOf(".");
    const sig = token.slice(dot + 1);
    const flipped = (sig[0] === "a" ? "b" : "a") + sig.slice(1);
    expect(verifySession(`${token.slice(0, dot + 1)}${flipped}`, "admin@example.com")).toBe(false);
  });
});

describe("SSRF guard", () => {
  it("blocks link-local, private, loopback and non-http targets", () => {
    expect(() => assertPublicUrl("http://169.254.169.254/latest/meta-data/")).toThrow();
    expect(() => assertPublicUrl("http://10.0.0.5/")).toThrow();
    expect(() => assertPublicUrl("http://172.16.0.1/")).toThrow();
    expect(() => assertPublicUrl("http://192.168.1.1/")).toThrow();
    expect(() => assertPublicUrl("http://127.0.0.1:4321/")).toThrow();
    expect(() => assertPublicUrl("http://localhost:4321/")).toThrow();
    expect(() => assertPublicUrl("http://[::1]:4321/")).toThrow();
    expect(() => assertPublicUrl("file:///etc/passwd")).toThrow();
  });

  it("allows public hosts", () => {
    expect(assertPublicUrl("https://example.com/ads").hostname).toBe("example.com");
    expect(assertPublicUrl("https://www.notion.so/pricing").hostname).toBe("www.notion.so");
  });
});

describe("curl fallback", () => {
  const spawnMock = vi.mocked(spawn);

  afterEach(() => {
    spawnMock.mockReset();
  });

  it("follows a redirect by hand and returns the final page", async () => {
    const outputs = [
      curlOutput(Buffer.from("<html>moved</html>", "utf8"), 302, "https://example.com/", "text/html", "https://example.org/final"),
      curlOutput(Buffer.from("FINAL PAGE", "utf8"), 200, "https://example.org/final", "text/html", ""),
    ];
    let call = 0;
    spawnMock.mockImplementation(() => fakeCurl(outputs[call++]!));
    const page = await curlFallback("https://example.com/", 15_000, 10_000);
    expect(page?.status).toBe(200);
    expect(page?.finalUrl).toBe("https://example.org/final");
    expect(page?.body).toBe("FINAL PAGE");
    expect(spawnMock).toHaveBeenCalledTimes(2);
    // curl must not follow redirects itself: every hop is checked by us.
    const firstArgs = spawnMock.mock.calls[0]![1] as string[];
    expect(firstArgs).not.toContain("-L");
    expect(firstArgs).toContain("-sS");
  });

  it("never requests a redirect target on a private address", async () => {
    spawnMock.mockImplementation(() =>
      fakeCurl(curlOutput(Buffer.from("moved", "utf8"), 302, "https://example.com/", "text/html", "http://169.254.169.254/latest/meta-data/")),
    );
    await expect(curlFallback("https://example.com/", 15_000, 10_000)).rejects.toThrow(/Blocked private address/);
    // The private hop was blocked before curl was asked to fetch it.
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("decodes multibyte bodies that arrive split across chunks", async () => {
    const arabic = "مرحبا بالعالم";
    const bytes = Buffer.from(arabic, "utf8");
    // Split in the middle of a two-byte Arabic character.
    spawnMock.mockImplementation(() => fakeCurl([bytes.subarray(0, 3), bytes.subarray(3), ...curlOutput(Buffer.alloc(0), 200, "https://example.com/", "text/html", "")]));
    const page = await curlFallback("https://example.com/", 15_000, 10_000);
    expect(page?.body).toBe(arabic);
  });
});

describe("engine error classification", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("classifies a 429 as a quota / rate limit failure", () => {
    const err = formatEngineError("anthropic-api", "429 Too Many Requests");
    expect(err.message).toContain("Quota / Rate Limit");
    expect(err.message).toContain("429");
  });

  it("classifies a 401 as an auth failure", () => {
    const err = formatEngineError("anthropic-api", "401 Unauthorized");
    expect(err.message).toContain("Auth");
    expect(err.message).not.toContain("Quota");
  });
});

describe("web bind guard", () => {
  const savedHost = process.env.REM_BIND_HOST;
  const savedPassword = process.env.REM_AUTH_PASSWORD;
  const savedWebPassword = process.env.REM_WEB_PASSWORD;
  const savedAllow = process.env.REM_ALLOW_NO_AUTH;

  afterEach(() => {
    restoreEnv("REM_BIND_HOST", savedHost);
    restoreEnv("REM_AUTH_PASSWORD", savedPassword);
    restoreEnv("REM_WEB_PASSWORD", savedWebPassword);
    restoreEnv("REM_ALLOW_NO_AUTH", savedAllow);
  });

  it("refuses to bind a non-loopback host without login auth", async () => {
    process.env.REM_BIND_HOST = "0.0.0.0";
    delete process.env.REM_AUTH_PASSWORD;
    delete process.env.REM_WEB_PASSWORD;
    delete process.env.REM_ALLOW_NO_AUTH;
    await expect(startWeb(0)).rejects.toThrow(/REM_AUTH_PASSWORD/);
  });
});
