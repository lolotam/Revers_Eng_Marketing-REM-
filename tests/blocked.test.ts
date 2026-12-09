// A blocked server must never look like a company that does nothing.
// Everything here fakes the network layer and checks that a wall becomes an
// Unknown, not a negative observation.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { scorecard } from "../src/analyze/scorecard.js";
import type { Ctx } from "../src/context.js";
import { EvidenceStore } from "../src/evidence.js";
import { fetchText } from "../src/http.js";
import { detectBotWall } from "../src/sources/html.js";
import { collectReddit } from "../src/sources/reddit.js";
import { collectSeo } from "../src/sources/seo.js";
import { ScrapeCreatorsError } from "../src/sources/scrapecreators.js";
import { collectWebsite } from "../src/sources/website.js";
import { reverseEngineer } from "../src/index.js";

vi.mock("../src/http.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/http.js")>();
  return { ...actual, fetchText: vi.fn() };
});

const fetchMock = vi.mocked(fetchText);

/** What Amazon serves a datacentre IP: HTTP 200 with a captcha form. */
const AMAZON_BOT_CHECK = `<!DOCTYPE html>
<html><head><title>Robot Check</title></head>
<body>
<div class="a-box-inner">
<h4>Enter the characters you see below</h4>
<p>Sorry, we just need to make sure you're not a robot. For best results, please make sure your browser is accepting cookies.</p>
<form method="get" action="/errors/validateCaptcha" name="captchaForm">
<img src="https://images-na.ssl-images-amazon.com/captcha/xyz/Amazon_Inc._captcha_xyz.jpg">
</form>
<p>To discuss automated access to Amazon data please contact api-services-support@amazon.com.</p>
</div>
</body></html>`;

/** Cloudflare's interstitial. */
const CLOUDFLARE_CHALLENGE = `<!DOCTYPE html><html><head><title>Just a moment...</title></head>
<body><div class="main-wrapper"><div class="challenge-form"><div id="cf-challenge-running"></div>
<h1>Checking your browser before accessing the site</h1>
<p>Please enable Cookies and reload the page.</p></div></div>
<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1?ray=8f2a1b0c3d4e5f60"></script>
</body></html>`;

/** A small but real landing page: a title, two links and enough text to be a page. */
const SMALL_SITE = `<!DOCTYPE html><html><head><title>Acme — Tiny tools</title></head><body>
<h1>Tiny tools</h1>
<p>${"We build tiny tools for tiny teams that ship fast and care about details. ".repeat(4)}</p>
<a href="/pricing">Pricing</a><a href="/about">About</a><a href="/docs">Docs</a>
</body></html>`;

const LARGE_SITE = `<!DOCTYPE html><html><head><title>Acme — Tiny tools</title></head><body>
<h1>Tiny tools</h1>${"<p>We build tiny tools for tiny teams that ship fast and care about details.</p>".repeat(30)}
<a href="/pricing">Pricing</a><a href="/about">About</a></body></html>`;

describe("detectBotWall", () => {
  it("recognises Amazon's robot-check page", () => {
    expect(detectBotWall({ status: 200, body: AMAZON_BOT_CHECK, contentType: "text/html" })).toMatch(/Amazon robot check/);
  });

  it("recognises a Cloudflare challenge page", () => {
    expect(detectBotWall({ status: 200, body: CLOUDFLARE_CHALLENGE, contentType: "text/html" })).toMatch(/Cloudflare challenge/);
  });

  it("leaves a normal small landing page alone", () => {
    expect(detectBotWall({ status: 200, body: SMALL_SITE, contentType: "text/html" })).toBeNull();
  });

  it("leaves a normal large page alone", () => {
    expect(detectBotWall({ status: 200, body: LARGE_SITE, contentType: "text/html" })).toBeNull();
  });

  it("flags a text-free, link-free stub page", () => {
    const stub = "<!DOCTYPE html><html><head><title></title></head><body><div id=\"root\"></div></body></html>";
    expect(detectBotWall({ status: 200, body: stub, contentType: "text/html" })).toMatch(/stub page/);
  });

  it("does not flag a tiny site that has a title and a link", () => {
    const tiny = '<html><head><title>Acme — Coming soon</title></head><body><p>Launching soon.</p></body></html>';
    expect(detectBotWall({ status: 200, body: tiny, contentType: "text/html" })).toBeNull();
  });
});

function makeCtx(manualGtmIds?: string[]): Ctx {
  return {
    target: { input: "example.com", kind: "website", url: "https://example.com", domain: "example.com", brand: "Example" },
    store: new EvidenceStore(),
    sc: null,
    found: { socials: {}, people: [], appStoreIds: [], playIds: [], logos: [], founderHints: [] },
    content: [],
    log: () => {},
    ...(manualGtmIds ? { manualGtmIds } : {}),
  };
}

describe("website collector: bot-check homepage", () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it("throws a bot-check error when the homepage is a wall and no GTM id was supplied", async () => {
    fetchMock.mockImplementation(async (url: string) => ({ url, finalUrl: url, status: 200, contentType: "text/html", body: AMAZON_BOT_CHECK }));

    const ctx = makeCtx();
    const err = await collectWebsite(ctx).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toMatch(/homepage served a bot-check page \(Amazon robot check\)/);
    expect(err?.message).toMatch(/blocked from the server IP/);
    expect(err?.message).toMatch(/run locally or provide the GTM container ID/);
    // Nothing about the company may be claimed from a wall.
    expect(ctx.store.items).toHaveLength(0);
  });

  it("records an Unknown instead of homepage negatives when a GTM id was supplied", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("googletagmanager.com/gtm.js")) return { url, finalUrl: url, status: 200, contentType: "application/javascript", body: "" };
      return { url, finalUrl: url, status: 200, contentType: "text/html", body: AMAZON_BOT_CHECK };
    });

    const ctx = makeCtx(["GTM-TEST1"]);
    await expect(collectWebsite(ctx)).resolves.toBeUndefined();

    const titles = ctx.store.items.map(e => e.title);
    expect(titles.some(t => t.includes("Linked channels: none"))).toBe(false);
    expect(titles.some(t => t.includes("No ad pixels"))).toBe(false);
    expect(titles.some(t => t.includes("Key pages found: none"))).toBe(false);
    expect(titles.some(t => t.startsWith("Homepage positioning"))).toBe(false);
    expect(titles.some(t => t.startsWith("Monetization"))).toBe(false);

    const unknown = ctx.store.unknowns.find(u => u.channel === "website");
    expect(unknown?.reason).toMatch(/bot-check/i);
    expect(unknown?.reason).toMatch(/run locally/i);
    expect(unknown?.manualCheck).toBe("https://example.com");
  });
});

/** A Scrape Creators client whose every call behaves the way the test needs. */
function fakeSc(get: (path: string, params: Record<string, unknown>) => unknown): Ctx["sc"] {
  return {
    spent: 0,
    can: () => true,
    get: async (path: string, params: Record<string, unknown>) => get(path, params),
  } as unknown as Ctx["sc"];
}

function makeRedditCtx(sc: Ctx["sc"]): Ctx {
  return {
    target: { input: "amazon.com", kind: "website", url: "https://amazon.com", domain: "amazon.com", brand: "Amazon" },
    store: new EvidenceStore(),
    sc,
    found: { socials: {}, people: [], appStoreIds: [], playIds: [], logos: [], founderHints: [] },
    content: [],
    log: () => {},
  };
}

describe("reddit collector: a blocked Reddit is not a brand with no posts", () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it("records Unknowns and no zero-count observations on HTTP 429", async () => {
    const sc = fakeSc(() => {
      throw new ScrapeCreatorsError("scrapecreators /v1/reddit/search: HTTP 429", 429);
    });
    const ctx = makeRedditCtx(sc);
    await collectReddit(ctx);

    const rm = ctx.store.unknowns.find(u => u.channel === "reddit_marketing");
    expect(rm?.reason).toMatch(/Reddit blocked or rate-limited the server \(HTTP 429\)/);
    expect(rm?.reason).toMatch(/check by hand/);
    expect(rm?.manualCheck).toMatch(/reddit\.com\/search/);
    const community = ctx.store.unknowns.find(u => u.channel === "community");
    expect(community?.reason).toMatch(/HTTP 429/);
    expect(community?.manualCheck).toMatch(/reddit\.com\/search/);

    expect(ctx.store.bySource("reddit").some(e => e.title.startsWith("Reddit mentions"))).toBe(false);
    expect(ctx.store.bySource("reddit").some(e => e.title.startsWith("Reddit marketing"))).toBe(false);

    const card = Object.fromEntries(scorecard(ctx.store).map(c => [c.channel, c]));
    expect(card.reddit_marketing?.status).toBe("unknown");
    expect(card.community?.status).toBe("unknown");
  });

  it("records Unknowns and no zero-count observations on HTTP 403", async () => {
    const sc = fakeSc(() => {
      throw new ScrapeCreatorsError("scrapecreators /v1/reddit/search: HTTP 403", 403);
    });
    const ctx = makeRedditCtx(sc);
    await collectReddit(ctx);

    expect(ctx.store.unknowns.find(u => u.channel === "reddit_marketing")?.reason).toMatch(/HTTP 403/);
    expect(ctx.store.bySource("reddit").some(e => e.title.startsWith("Reddit mentions"))).toBe(false);

    const card = Object.fromEntries(scorecard(ctx.store).map(c => [c.channel, c]));
    expect(card.reddit_marketing?.status).toBe("unknown");
    expect(card.community?.status).toBe("unknown");
  });

  it("treats an empty but valid response as a real zero", async () => {
    const sc = fakeSc((path: string) => {
      if (path.includes("/v1/reddit/search")) return { posts: [] };
      if (path.includes("/v1/google/search")) return { results: [] };
      return {};
    });
    const ctx = makeRedditCtx(sc);
    await collectReddit(ctx);

    const mentions = ctx.store.bySource("reddit").find(e => e.title.startsWith("Reddit mentions"));
    expect(mentions?.title).toMatch(/0 threads naming Amazon across 0 subreddits/);
    expect(ctx.store.unknowns.some(u => u.channel === "reddit_marketing")).toBe(false);
    expect(ctx.store.unknowns.some(u => u.channel === "community")).toBe(false);

    const card = Object.fromEntries(scorecard(ctx.store).map(c => [c.channel, c]));
    expect(card.reddit_marketing?.status).toBe("none");
    expect(card.community?.status).toBe("none");
  });

  it("treats a structurally empty response as a block, not a zero", async () => {
    const sc = fakeSc(() => ({}));
    const ctx = makeRedditCtx(sc);
    await collectReddit(ctx);

    expect(ctx.store.unknowns.find(u => u.channel === "reddit_marketing")?.reason).toMatch(/empty or non-JSON response/);
    expect(ctx.store.bySource("reddit").some(e => e.title.startsWith("Reddit mentions"))).toBe(false);
  });
});

function makeSeoCtx(): Ctx {
  return {
    target: { input: "example.com", kind: "website", url: "https://example.com", domain: "example.com", brand: "Example" },
    store: new EvidenceStore(),
    sc: null,
    found: { socials: {}, people: [], appStoreIds: [], playIds: [], logos: [], founderHints: [] },
    content: [],
    log: () => {},
  };
}

describe("seo collector: a blocked sitemap is not an empty sitemap", () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it("records an Unknown instead of \"No readable sitemap\" when the sitemap request is refused", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return { url, finalUrl: url, status: 200, contentType: "text/plain", body: "User-agent: *\nDisallow: /admin\n" };
      if (url.endsWith("/llms.txt")) return { url, finalUrl: url, status: 404, contentType: "text/plain", body: "" };
      return { url, finalUrl: url, status: 403, contentType: "text/html", body: "<html><body>Forbidden</body></html>" };
    });

    const ctx = makeSeoCtx();
    await collectSeo(ctx);

    expect(ctx.store.bySource("seo").some(e => e.title.startsWith("No readable sitemap"))).toBe(false);
    const unknown = ctx.store.unknowns.find(u => u.channel === "seo");
    expect(unknown?.reason).toMatch(/Sitemap could not be read/);
    expect(unknown?.reason).toMatch(/HTTP 403/);
    expect(unknown?.manualCheck).toBe("https://example.com/sitemap.xml");

    const card = Object.fromEntries(scorecard(ctx.store).map(c => [c.channel, c]));
    expect(card.seo?.status).toBe("unknown");
    expect(card.seo?.signal).toMatch(/HTTP 403/);
  });

  it("keeps the negative observation when the sitemap really is missing", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/robots.txt")) return { url, finalUrl: url, status: 200, contentType: "text/plain", body: "User-agent: *\nDisallow: /admin\n" };
      if (url.endsWith("/llms.txt")) return { url, finalUrl: url, status: 404, contentType: "text/plain", body: "" };
      return { url, finalUrl: url, status: 404, contentType: "text/plain", body: "" };
    });

    const ctx = makeSeoCtx();
    await collectSeo(ctx);

    expect(ctx.store.bySource("seo").some(e => e.title === "No readable sitemap found")).toBe(true);
    expect(ctx.store.unknowns.some(u => u.channel === "seo")).toBe(false);

    const card = Object.fromEntries(scorecard(ctx.store).map(c => [c.channel, c]));
    expect(card.seo?.status).toBe("none");
  });
});

describe("end to end: the amazon.com incident", () => {
  it("turns a blocked homepage, Reddit and sitemap into unknowns instead of negatives", async () => {
    const savedKey = process.env.SCRAPECREATORS_API_KEY;
    const savedCache = process.env.REM_NO_CACHE;
    const savedFetch = globalThis.fetch;
    process.env.SCRAPECREATORS_API_KEY = "test-key";
    process.env.REM_NO_CACHE = "1"; // no disk cache: the stub must be seen every time

    // What the datacentre IP got: Amazon's robot check, a rate-limited API,
    // a robots.txt that worked and a sitemap that did not.
    const stub = async (url: string): Promise<Response> => {
      if (url.includes("scrapecreators")) return new Response(JSON.stringify({ message: "rate limited" }), { status: 429, headers: { "content-type": "application/json" } });
      if (url.includes("sitemap")) return new Response("", { status: 429, headers: { "content-type": "text/plain" } });
      if (url.endsWith("/robots.txt")) return new Response("User-agent: *\nDisallow: /admin\n", { status: 200, headers: { "content-type": "text/plain" } });
      if (/amazon\.com/.test(url)) return new Response(AMAZON_BOT_CHECK, { status: 200, headers: { "content-type": "text/html" } });
      return new Response("", { status: 404, headers: { "content-type": "text/plain" } });
    };
    globalThis.fetch = (async (input: unknown) => stub(String((input as { url?: string })?.url ?? input))) as unknown as typeof fetch;
    fetchMock.mockImplementation(async (url: string) => {
      const res = await stub(url);
      return { url, finalUrl: url, status: res.status, contentType: res.headers.get("content-type") ?? "", body: await res.text() };
    });

    try {
      const bundle = await reverseEngineer("amazon.com", { maxCredits: 20 });

      // The homepage was a wall: it must be reported as a block, and nothing may be
      // concluded about the company from it.
      const website = bundle.sources.find(r => r.source === "website");
      expect(website?.status).toBe("error");
      expect(website?.reason).toMatch(/bot-check page \(Amazon robot check\)/);
      expect(website?.reason).toMatch(/blocked from the server IP/);
      const titles = bundle.evidence.map(e => e.title);
      expect(titles.some(t => t.startsWith("Homepage positioning"))).toBe(false);
      expect(titles.some(t => t.includes("Linked channels: none"))).toBe(false);
      expect(titles.some(t => t.includes("No ad pixels"))).toBe(false);
      expect(titles.some(t => t.includes("Key pages found: none"))).toBe(false);
      expect(titles.some(t => t.startsWith("Monetization"))).toBe(false);

      // Reddit and the sitemap were blocked: unknowns, not zeros.
      expect(titles.some(t => t.startsWith("Reddit mentions: 0"))).toBe(false);
      expect(titles.some(t => t.startsWith("Reddit marketing: 0"))).toBe(false);
      expect(titles.includes("No readable sitemap found")).toBe(false);
      expect(bundle.unknowns.some(u => u.channel === "reddit_marketing")).toBe(true);
      expect(bundle.unknowns.some(u => u.channel === "community")).toBe(true);
      expect(bundle.unknowns.some(u => u.channel === "seo")).toBe(true);

      const card = Object.fromEntries(bundle.scorecard.map(c => [c.channel, c]));
      expect(card.reddit_marketing?.status).toBe("unknown");
      expect(card.community?.status).toBe("unknown");
      expect(card.seo?.status).toBe("unknown");
      expect(card.affiliate?.status).toBe("unknown");
    } finally {
      globalThis.fetch = savedFetch;
      if (savedKey === undefined) delete process.env.SCRAPECREATORS_API_KEY;
      else process.env.SCRAPECREATORS_API_KEY = savedKey;
      if (savedCache === undefined) delete process.env.REM_NO_CACHE;
      else process.env.REM_NO_CACHE = savedCache;
    }
  });
});

