import { beforeEach, describe, expect, it, vi } from "vitest";
import { scorecard } from "../src/analyze/scorecard.js";
import type { Ctx } from "../src/context.js";
import { EvidenceStore } from "../src/evidence.js";
import { fetchText } from "../src/http.js";
import { normalizeGtmIds } from "../src/index.js";
import { detectTags } from "../src/sources/tracking.js";
import { collectWebsite } from "../src/sources/website.js";

// Only the network layer is faked: every collector below runs for real.
vi.mock("../src/http.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/http.js")>();
  return { ...actual, fetchText: vi.fn() };
});

const fetchMock = vi.mocked(fetchText);

// A homepage that loads a Snap Pixel, an X pixel and a Criteo tag.
const PIXEL_HTML = [
  '<script src="https://sc-static.net/scevent.min.js"></script>',
  "<script>snaptr('init', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890');</script>",
  '<script src="https://static.ads-twitter.com/uwt.js"></script>',
  "<script>twq('init','abc123');</script>",
  '<script src="https://static.criteo.net/js/ld/publishertag.js"></script>',
].join("\n");

/** The tracking evidence the website collector would have stored for that page. */
function storeWithPixels(): EvidenceStore {
  const store = new EvidenceStore();
  const tags = detectTags(PIXEL_HTML);
  const pixels = tags.filter(t => t.category === "ads_pixel");
  store.add({
    source: "tracking",
    kind: "observation",
    title: `Ad/attribution pixels: ${pixels.map(p => p.name).join(", ")}`,
    data: { pixels },
  });
  return store;
}

describe("scorecard: Snapchat, X and programmatic rows", () => {
  it("reports the pixel-only paid channels as likely (strength 1)", () => {
    const card = scorecard(storeWithPixels());
    const row = (channel: string) => card.find(c => c.channel === channel)!;

    expect(row("paid_snapchat").status).toBe("likely");
    expect(row("paid_snapchat").strength).toBe(1);
    expect(row("paid_snapchat").signal).toContain("Snap Pixel");

    expect(row("paid_x").status).toBe("likely");
    expect(row("paid_x").strength).toBe(1);
    expect(row("paid_x").signal).toContain("X Pixel");

    expect(row("paid_programmatic").status).toBe("likely");
    expect(row("paid_programmatic").strength).toBe(1);
    expect(row("paid_programmatic").signal).toContain("Criteo");
  });

  it("reports them as unknown when no such tag was seen", () => {
    const card = scorecard(new EvidenceStore());
    for (const channel of ["paid_snapchat", "paid_x", "paid_programmatic"]) {
      const row = card.find(c => c.channel === channel)!;
      expect(row.status).toBe("unknown");
      expect(row.strength).toBe(0);
    }
  });

  it("never lets a pixel alone score above likely/1", () => {
    const card = scorecard(storeWithPixels());
    for (const channel of ["paid_snapchat", "paid_x", "paid_programmatic"]) {
      const row = card.find(c => c.channel === channel)!;
      expect(row.strength).toBeLessThanOrEqual(1);
      expect(row.status).not.toBe("active");
    }
  });
});

describe("tracking: GTM's own loader is not a programmatic signal", () => {
  it("ignores the Google Ads template embedded in GTM's loader", () => {
    const loader = 'Kf[3]=function(a){return"https://"+a.Dp+".fls.doubleclick.net/activityi;"}';
    expect(detectTags(loader).map(t => t.id)).not.toContain("google_dv360");
  });

  it("still detects a real DV360 / Google Ads beacon", () => {
    expect(detectTags('<img src="https://fls.doubleclick.net/activity?f=abc">').map(t => t.id)).toContain("google_dv360");
    expect(detectTags("gtag('config', 'DC-1234567890');").map(t => t.id)).toContain("google_dv360");
  });
});

describe("normalizeGtmIds", () => {
  it("accepts a valid id and upper-cases it", () => {
    expect(normalizeGtmIds("GTM-ABC123")).toEqual(["GTM-ABC123"]);
    expect(normalizeGtmIds("gtm-abc123")).toEqual(["GTM-ABC123"]);
    expect(normalizeGtmIds(["  gtm-abc123  "])).toEqual(["GTM-ABC123"]);
    expect(normalizeGtmIds("GTM-AAA111,GTM-BBB222")).toEqual(["GTM-AAA111", "GTM-BBB222"]);
  });

  it("drops anything that is not a GTM container id", () => {
    expect(normalizeGtmIds("not-an-id")).toEqual([]);
    expect(normalizeGtmIds("GTM-abc")).toEqual([]); // too short
    expect(normalizeGtmIds("GTM-ABCDEFGHIJK")).toEqual([]); // too long
    expect(normalizeGtmIds("<script>alert(1)</script>")).toEqual([]);
    expect(normalizeGtmIds("")).toEqual([]);
  });

  it("dedupes and caps the list at two ids", () => {
    expect(normalizeGtmIds(["GTM-AAA111", "GTM-AAA111"])).toEqual(["GTM-AAA111"]);
    expect(normalizeGtmIds(["GTM-AAA111", "GTM-BBB222", "GTM-CCC333"])).toEqual(["GTM-AAA111", "GTM-BBB222"]);
  });

  it("ignores non-string input", () => {
    expect(normalizeGtmIds(42)).toEqual([]);
    expect(normalizeGtmIds(null)).toEqual([]);
    expect(normalizeGtmIds(undefined)).toEqual([]);
    expect(normalizeGtmIds({})).toEqual([]);
    expect(normalizeGtmIds([1, null, {}])).toEqual([]);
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

const GTM_BODY = "snaptr('init','a1b2c3d4-e5f6-7890-abcd-ef1234567890');";

describe("website collector: user-supplied GTM container", () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it("scans the supplied container instead of throwing when the homepage is blocked", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("googletagmanager.com/gtm.js"))
        return { url, finalUrl: url, status: 200, contentType: "application/javascript", body: GTM_BODY };
      return { url, finalUrl: url, status: 403, contentType: "text/html", body: "<html>blocked</html>" };
    });

    const ctx = makeCtx(["GTM-TEST1"]);
    await expect(collectWebsite(ctx)).resolves.toBeUndefined();

    const tracking = ctx.store.bySource("tracking").find(e => e.title.startsWith("Ad/attribution pixels"));
    expect(tracking).toBeDefined();
    const data = tracking!.data as { pixels: Array<{ id: string; name: string; supplied?: string }>; supplied?: string; suppliedGtmIds?: string[] };
    expect(data.supplied).toBe("user");
    expect(data.suppliedGtmIds).toEqual(["GTM-TEST1"]);
    const snap = data.pixels.find(p => p.id === "snap_pixel");
    expect(snap?.name).toBe("Snap Pixel");
    expect(snap?.supplied).toBe("user");

    const block = ctx.store.unknowns.find(u => /blocked/i.test(u.reason));
    expect(block?.reason).toMatch(/HTTP 403/);
    expect(block?.reason).toMatch(/WAF\/Cloudflare/i);
    expect(block?.reason).toMatch(/run locally/i);
  });

  it("throws a clear error when the homepage is blocked and no container was supplied", async () => {
    fetchMock.mockImplementation(async (url: string) => ({ url, finalUrl: url, status: 403, contentType: "text/html", body: "" }));

    const ctx = makeCtx();
    await expect(collectWebsite(ctx)).rejects.toThrow(/homepage returned HTTP 403 .*blocked by site WAF\/Cloudflare from the server IP/);
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining("gtm.js"), expect.anything());
  });

  it("also scans a supplied container when the homepage loads normally", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("googletagmanager.com/gtm.js"))
        return { url, finalUrl: url, status: 200, contentType: "application/javascript", body: GTM_BODY };
      if (url.startsWith("https://example.com"))
        return { url, finalUrl: url, status: 200, contentType: "text/html", body: "<html><head><title>Example</title></head><body><h1>Hi</h1></body></html>" };
      return { url, finalUrl: url, status: 404, contentType: "text/html", body: "" };
    });

    const ctx = makeCtx(["GTM-TEST1"]);
    await collectWebsite(ctx);

    const tracking = ctx.store.bySource("tracking").find(e => e.title.startsWith("Ad/attribution pixels"));
    const data = tracking!.data as { pixels: Array<{ id: string; supplied?: string }> };
    const snap = data.pixels.find(p => p.id === "snap_pixel");
    expect(snap?.supplied).toBe("user");
    // The homepage itself was readable, so there is no block unknown.
    expect(ctx.store.unknowns.some(u => /blocked/i.test(u.reason))).toBe(false);
  });
});
