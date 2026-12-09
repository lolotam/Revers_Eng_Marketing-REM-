// Pure HTML helpers (unit-tested in tests/html.test.ts).
import { parse, type HTMLElement } from "node-html-parser";
import type { Discovered } from "../context.js";

export interface PageFacts {
  title: string;
  description: string;
  siteName?: string;
  h1: string[];
  h2: string[];
  ctas: string[];
  links: string[];
  scripts: string[];
  jsonLdTypes: string[];
  sameAs: string[];
  rating?: { value: number; count: number };
  lang?: string;
  wordCount: number;
  /** Brand image candidates: apple-touch-icon, icons, JSON-LD logo, og:image. */
  logos: LogoCandidate[];
  /** People from JSON-LD `founder` / Person with a founder job title. */
  jsonLdFounders: { name: string; role?: string; url?: string }[];
}

export interface LogoCandidate {
  url: string;
  source: "apple-touch-icon" | "icon" | "jsonld" | "og-image" | "linkedin" | "appstore" | "wikidata" | "instagram" | "favicon";
  size?: number;
}

export function pageFacts(html: string, baseUrl: string): PageFacts {
  const root = parse(html, { comment: false, blockTextElements: { script: true, style: false, noscript: false } });
  const meta = (sel: string) => root.querySelector(sel)?.getAttribute("content")?.trim() ?? "";
  const text = (el: HTMLElement) => collapseRepeats(el.text.replace(/\s+/g, " ").trim());

  const links: string[] = [];
  for (const a of root.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href");
    if (!href || href.startsWith("#") || href.startsWith("javascript:")) continue;
    try {
      links.push(new URL(href, baseUrl).toString());
    } catch {
      // ignore malformed
    }
  }

  const ctas = new Set<string>();
  for (const el of root.querySelectorAll("a, button")) {
    const t = text(el);
    if (t.length < 3 || t.length > 40) continue;
    const cls = `${el.getAttribute("class") ?? ""} ${el.getAttribute("role") ?? ""}`;
    if (CTA_TEXT.test(t) || /\b(btn|button|cta)\b/i.test(cls)) ctas.add(t);
    if (ctas.size >= 15) break;
  }

  const jsonLdTypes = new Set<string>();
  const sameAs = new Set<string>();
  const logos: LogoCandidate[] = [];
  const jsonLdFounders: PageFacts["jsonLdFounders"] = [];
  const abs = (u: unknown) => {
    try {
      return typeof u === "string" && u.trim() ? new URL(u.trim(), baseUrl).toString() : null;
    } catch {
      return null;
    }
  };
  const person = (p: any, role?: string) => {
    const name = typeof p === "string" ? p : p?.name;
    if (typeof name === "string" && looksLikeName(name.trim())) jsonLdFounders.push({ name: name.trim(), role: role ?? p?.jobTitle, url: typeof p?.url === "string" ? p.url : undefined });
  };
  let rating: PageFacts["rating"];
  for (const s of root.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      walkJsonLd(JSON.parse(s.rawText), node => {
        const t = node["@type"];
        for (const x of Array.isArray(t) ? t : [t]) if (typeof x === "string") jsonLdTypes.add(x);
        const sa = node.sameAs;
        for (const x of Array.isArray(sa) ? sa : [sa]) if (typeof x === "string") sameAs.add(x);
        if (/Organization|Corporation|Brand|SoftwareApplication|WebSite/.test(String(node["@type"]))) {
          const l = abs(typeof node.logo === "object" ? node.logo?.url ?? node.logo?.contentUrl : node.logo);
          if (l) logos.push({ url: l, source: "jsonld" });
        }
        for (const f of [node.founder ?? []].flat()) person(f, "Founder");
        if (node["@type"] === "Person" && /founder|ceo/i.test(String(node.jobTitle ?? ""))) person(node);
        const ar = node.aggregateRating;
        if (ar && !rating) {
          const value = Number(ar.ratingValue);
          const count = Number(ar.ratingCount ?? ar.reviewCount);
          if (Number.isFinite(value) && Number.isFinite(count)) rating = { value, count };
        }
      });
    } catch {
      // invalid JSON-LD is common
    }
  }

  for (const l of root.querySelectorAll("link[rel][href]")) {
    const rel = (l.getAttribute("rel") ?? "").toLowerCase();
    if (!/\bicon\b|apple-touch-icon/.test(rel) || /mask-icon/.test(rel)) continue;
    const url = abs(l.getAttribute("href"));
    if (!url) continue;
    const size = Number((l.getAttribute("sizes") ?? "").split(/x/i)[0]) || (/\.svg(\?|$)/i.test(url) ? 512 : rel.includes("apple") ? 180 : 32);
    logos.push({ url, source: rel.includes("apple-touch-icon") ? "apple-touch-icon" : "icon", size });
  }
  const og = abs(meta('meta[property="og:image"]'));
  if (og) logos.push({ url: og, source: "og-image" });

  const scripts = root
    .querySelectorAll("script[src]")
    .map(s => s.getAttribute("src") ?? "")
    .filter(Boolean);

  const bodyText = root.querySelector("body")?.text ?? "";
  return {
    title: text(root.querySelector("title") ?? parse("<i></i>")),
    description: meta('meta[name="description"]') || meta('meta[property="og:description"]'),
    siteName: meta('meta[property="og:site_name"]') || undefined,
    h1: root.querySelectorAll("h1").map(text).filter(Boolean).slice(0, 3),
    h2: root.querySelectorAll("h2").map(text).filter(Boolean).slice(0, 10),
    ctas: [...ctas],
    links: [...new Set(links)],
    scripts,
    jsonLdTypes: [...jsonLdTypes],
    sameAs: [...sameAs],
    rating,
    lang: root.querySelector("html")?.getAttribute("lang") ?? undefined,
    wordCount: bodyText.split(/\s+/).filter(Boolean).length,
    logos,
    jsonLdFounders,
  };
}

/** Animated headlines often render the same phrase 2–4 times in the DOM. */
export function collapseRepeats(t: string): string {
  for (let k = 4; k >= 2; k--) {
    if (t.length % k) continue;
    const p = t.slice(0, t.length / k);
    if (p.length >= 8 && p.repeat(k) === t) return p;
  }
  return t;
}

const CTA_TEXT =
  /^(get started|start|try|sign up|signup|join|book|request|schedule|talk to|contact sales|download|get the app|get .{0,20}free|start .{0,20}free|try .{0,20}free|claim|buy|subscribe|install|add to|create .{0,15}account|see (a )?demo|watch (the )?demo|apply)/i;

function walkJsonLd(node: any, visit: (n: any) => void, depth = 0): void {
  if (!node || typeof node !== "object" || depth > 6) return;
  if (Array.isArray(node)) {
    for (const x of node) walkJsonLd(x, visit, depth + 1);
    return;
  }
  visit(node);
  for (const v of Object.values(node)) if (v && typeof v === "object") walkJsonLd(v, visit, depth + 1);
}

const SOCIAL_RULES: [keyof Discovered["socials"], RegExp][] = [
  ["tiktok", /tiktok\.com\/@([A-Za-z0-9._]{2,30})/i],
  ["instagram", /instagram\.com\/(?!p\/|reel\/|explore\/|accounts\/)([A-Za-z0-9._]{2,30})/i],
  ["youtube", /youtube\.com\/(@[A-Za-z0-9._-]{2,40}|channel\/[A-Za-z0-9_-]{10,}|c\/[A-Za-z0-9._-]{2,40}|user\/[A-Za-z0-9._-]{2,40})/i],
  ["x", /(?:twitter|x)\.com\/(?!intent\/|share|home|search|i\/)([A-Za-z0-9_]{2,15})(?:[/?#]|$)/i],
  ["linkedin", /linkedin\.com\/company\/([A-Za-z0-9._%-]{2,80})/i],
  ["facebook", /facebook\.com\/(?!sharer|share|dialog|plugins|tr\b)([A-Za-z0-9.]{2,60})/i],
  ["threads", /threads\.(?:net|com)\/@([A-Za-z0-9._]{2,30})/i],
  ["reddit", /reddit\.com\/r\/([A-Za-z0-9_]{2,30})/i],
  ["discord", /(discord\.gg\/[A-Za-z0-9]+|discord\.com\/invite\/[A-Za-z0-9]+)/i],
  ["github", /github\.com\/([A-Za-z0-9-]{2,40})(?:[/?#]|$)/i],
  ["producthunt", /producthunt\.com\/(?:products|posts)\/([A-Za-z0-9-]{2,80})/i],
];

/** First matching handle per platform; site footer links usually win over share buttons. */
export function extractSocials(links: string[]): Discovered["socials"] {
  const out: Discovered["socials"] = {};
  for (const link of links) {
    for (const [platform, re] of SOCIAL_RULES) {
      if (out[platform]) continue;
      const m = link.match(re);
      if (m?.[1]) out[platform] = decodeURIComponent(m[1]).replace(/\/$/, "");
    }
  }
  return out;
}

export function extractPeople(links: string[]): string[] {
  const out = new Set<string>();
  for (const l of links) {
    const m = l.match(/linkedin\.com\/in\/([A-Za-z0-9_%-]{2,100})/i);
    if (m?.[1]) out.add(`https://www.linkedin.com/in/${m[1].replace(/\/$/, "")}`);
  }
  return [...out].slice(0, 10);
}

export function extractAppIds(links: string[]): { apple: string[]; play: string[] } {
  const apple = new Set<string>();
  const play = new Set<string>();
  for (const l of links) {
    const a = l.match(/apps\.apple\.com\/.*\/id(\d{6,})/i);
    if (a?.[1]) apple.add(a[1]);
    const p = l.match(/play\.google\.com\/store\/apps\/details\?id=([A-Za-z0-9._]+)/i);
    if (p?.[1]) play.add(p[1]);
  }
  return { apple: [...apple], play: [...play] };
}

/** utm_* tags on outbound and internal links reveal campaign naming and partner deals. */
export function extractUtms(links: string[]): { url: string; source?: string; medium?: string; campaign?: string }[] {
  const out: { url: string; source?: string; medium?: string; campaign?: string }[] = [];
  for (const l of links) {
    try {
      const u = new URL(l);
      if (![...u.searchParams.keys()].some(k => k.startsWith("utm_") || k === "ref" || k === "via")) continue;
      out.push({
        url: `${u.origin}${u.pathname}`,
        source: u.searchParams.get("utm_source") ?? u.searchParams.get("ref") ?? u.searchParams.get("via") ?? undefined,
        medium: u.searchParams.get("utm_medium") ?? undefined,
        campaign: u.searchParams.get("utm_campaign") ?? undefined,
      });
    } catch {
      // ignore
    }
  }
  return out.slice(0, 20);
}

const KEY_PAGES: [string, RegExp][] = [
  ["pricing", /\/(pricing|plans|price|upgrade)(\/|$)/i],
  ["about", /\/(about|about-us|company|team|our-story|founders?)(\/|$)/i],
  ["affiliate", /\/(affiliates?|partners?|referral|refer|ambassadors?|creators?-program|partner-program)(\/|$)/i],
  ["customers", /\/(customers|case-studies|stories|testimonials|wall-of-love|love)(\/|$)/i],
  ["blog", /\/(blog|articles|resources|insights|news)(\/|$)/i],
  ["careers", /\/(careers|jobs|hiring)(\/|$)/i],
  ["changelog", /\/(changelog|releases|whats-new|updates)(\/|$)/i],
  ["compare", /\/(vs|compare|alternatives?|comparison)(\/|-|$)/i],
  ["integrations", /\/(integrations|apps|marketplace)(\/|$)/i],
  ["templates", /\/(templates|gallery|examples|showcase)(\/|$)/i],
  ["demo", /\/(demo|book-a-demo|contact-sales|talk-to-sales|get-a-demo)(\/|$)/i],
];

/** Same-site key pages, one per kind. */
export function pickKeyPages(home: string, links: string[]): Record<string, string> {
  const base = new URL(home);
  const host = base.hostname.replace(/^www\./, "");
  const out: Record<string, string> = {};
  for (const raw of links) {
    let u: URL;
    try {
      u = new URL(raw, base);
    } catch {
      continue;
    }
    if (u.hostname.replace(/^www\./, "") !== host && !u.hostname.endsWith(`.${host}`)) continue;
    for (const [kind, re] of KEY_PAGES) {
      if (out[kind] || !re.test(`${u.pathname}/`)) continue;
      out[kind] = `${u.origin}${u.pathname}`;
    }
  }
  return out;
}

export interface PricingSignals {
  prices: string[];
  freePlan: boolean;
  freeTrial: boolean;
  trialDays?: number;
  moneyBack: boolean;
  contactSales: boolean;
  perSeat: boolean;
  annualDiscount: boolean;
  lifetimeDeal: boolean;
  usageBased: boolean;
}

export function pricingSignals(text: string): PricingSignals {
  const t = text.replace(/\s+/g, " ");
  const prices = [...new Set([...t.matchAll(/(?:[$€£]\s?\d{1,4}(?:[.,]\d{2})?)(?:\s?\/\s?(?:mo|month|yr|year|user|seat|week))?/gi)].map(m => m[0].trim()))].slice(0, 12);
  const trial = t.match(/(\d{1,2})[- ]day (?:free )?trial/i);
  return {
    prices,
    freePlan: /\bfree (?:plan|forever|tier)\b|\$0\b/i.test(t),
    freeTrial: /free trial|try (?:it )?free|start free/i.test(t),
    trialDays: trial?.[1] ? Number(trial[1]) : undefined,
    moneyBack: /money[- ]back|refund guarantee/i.test(t),
    contactSales: /contact sales|talk to sales|book a demo|get a demo|request a demo|enterprise/i.test(t),
    perSeat: /per (?:user|seat|member)|\/\s?(?:user|seat)/i.test(t),
    annualDiscount: /billed annually|save \d{1,2}%|annual(?:ly)? .{0,20}(?:save|off|discount)/i.test(t),
    lifetimeDeal: /lifetime (?:deal|access|plan)|one[- ]time payment|pay once/i.test(t),
    usageBased: /pay as you go|usage[- ]based|per (?:credit|request|minute|token|call)|credits/i.test(t),
  };
}

export function visibleText(html: string): string {
  const root = parse(html, { comment: false, blockTextElements: { script: false, style: false, noscript: false } });
  return (root.querySelector("body") ?? root).text.replace(/\s+/g, " ").trim();
}

// --- Bot walls -------------------------------------------------------------

/** A page as the collector saw it: enough to tell a challenge page from a real page. */
export interface BotWallPage {
  status: number;
  body: string;
  contentType?: string;
}

/**
 * Challenge pages we can recognise. A hit means "the site answered with a wall,
 * not with the page" — the response is a block, not evidence about the company.
 */
const BOT_WALL_MARKERS: [RegExp, string][] = [
  [/robot\s*check|api-services-support@amazon\.com|\/errors\/validateCaptcha/i, "Amazon robot check"],
  [/just a moment\b|cf-chl|challenge-platform|attention required!\s*\|\s*cloudflare/i, "Cloudflare challenge"],
  [/awswaf\.com|AwsWafIntegration|window\.gokuProps/, "AWS WAF challenge"],
  [/px-captcha|perimeterx/i, "PerimeterX challenge"],
  [/captcha-delivery\.com|datadome/i, "DataDome challenge"],
  [/_incapsula_resource|incapsula|imperva/i, "Imperva / Incapsula block"],
  [/verify (?:that )?you are (?:a )?human|verify (?:that )?you'?re not a robot|are you a robot|confirm (?:that )?you'?re (?:not a robot|human)|checking your browser/i, "human-verification challenge"],
];

/** Akamai serves "Access Denied" plus a reference number; the number is the tell. */
const AKAMAI_DENIED = /access denied/i;
const AKAMAI_REF = /reference\s*#\s*[\d.]+/i;

/** Titles a wall uses — none of them names a company, so a site title rules the wall out. */
const WALL_TITLES = /^(?:just a moment|access denied|access to this page has been denied|attention required|robot check|forbidden|error|403 forbidden|404 not found|security check|one more step|captcha|blocked|redirecting)/i;

const HTMLISH = /<\s*[a-z!/]/i;

/**
 * Is this response a bot wall / challenge page instead of the page we asked for?
 *
 * Conservative by design: a marker is proof. The stub-page rule only fires for a
 * 2xx HTML response with almost no text, no links and no site title — the shape
 * every JS-gate and WAF stub shares. A normal small site keeps its title and
 * links, so it is never mistaken for a wall.
 */
export function detectBotWall(page: BotWallPage): string | null {
  const body = page.body ?? "";
  if (!body.trim()) return null;
  const root = HTMLISH.test(body) ? parse(body, { comment: false, blockTextElements: { script: true, style: true, noscript: false } }) : null;
  const text = root ? (root.querySelector("body") ?? root).text.replace(/\s+/g, " ").trim() : body.trim();
  const title = (root?.querySelector("title")?.text ?? "").replace(/\s+/g, " ").trim();
  // Vendor scripts (Cloudflare challenge-platform, DataDome, Imperva, PerimeterX) also load on
  // normal pages, so a marker only proves a wall on a small page or one with a wall-style title.
  const wallShaped = text.length < 1500 || WALL_TITLES.test(title);
  if (wallShaped) {
    for (const [re, reason] of BOT_WALL_MARKERS) if (re.test(body)) return reason;
    if (AKAMAI_DENIED.test(body) && AKAMAI_REF.test(body)) return "Akamai block";
  }
  // A 4xx/5xx is a block by status, not by shape — that is the caller's business.
  if (page.status >= 400) return null;
  if (!root) return null;
  const ct = (page.contentType ?? "").toLowerCase();
  if (ct && !/text\/html|application\/xhtml|text\/plain|application\/xml|text\/xml/.test(ct)) return null;
  if (text.length >= 200) return null;
  if (root.querySelectorAll("a[href]").length > 0) return null;
  if (title && !WALL_TITLES.test(title)) return null; // a real site title: not a wall
  return "stub page (no text, no links)";
}

const NOT_NAME = new Set(
  "the our meet about team founder founders cofounder co-founder ceo cto coo cmo chief officer head of and inc llc ltd gmbh app apps ai labs studio studios company product products technologies technology software group partners capital ventures we us you my your his her their read more learn join contact today new free pro january february march april may june july august september october november december".split(" "),
);

/** "Zach Yadegari" yes; "Our Team", "Read More", "Cal AI" no. */
export function looksLikeName(s: string, brand = ""): boolean {
  const t = s.trim();
  if (t.length < 5 || t.length > 40 || /\d|@|\//.test(t)) return false;
  const words = t.split(/\s+/);
  if (words.length < 2 || words.length > 4) return false;
  if (!words.every(w => !w.endsWith("-") && (/^[A-ZÀ-Ý][a-zà-ÿ'’.]*(?:-[A-ZÀ-Ý]?[a-zà-ÿ'’.]+)*$/.test(w) || /^[A-Z]\.$/.test(w) || /^(?:van|de|von|der|da|di|le|la|bin|al)$/.test(w)))) return false;
  // Possessives and fragments ("AI's Teen" from "Cal AI's teen founder") are not names.
  if (words.some(w => /['’]s$/i.test(w) || (w.replace(/[^A-Za-zÀ-ÿ]/g, "").length < 2 && !/^[A-Z]\.$/.test(w)))) return false;
  if (words.some(w => NOT_NAME.has(w.toLowerCase().replace(/[.’']/g, "")))) return false;
  const b = brand.toLowerCase().replace(/[^a-z0-9]/g, "");
  return !b || !t.toLowerCase().replace(/[^a-z0-9]/g, "").includes(b);
}

const WORD_PART = "[A-ZÀ-Ý][a-zà-ÿ'’]+(?:-[A-ZÀ-Ý]?[a-zà-ÿ'’]+)*";
const NAME = `${WORD_PART}(?: (?:[A-Z]\\.|${WORD_PART})){1,2}`;
const ROLE = "(?:[Cc]o-?[Ff]ounder|[Ff]ounder|CEO|CTO|Chief Executive Officer)(?:\\s*(?:&|and|,|/)\\s*(?:CEO|CTO|COO|CPO|President|Chief [A-Z][a-z]+ Officer))?";

/** Founder names in free text ("founded by A and B", "A, Co-founder & CEO"). */
export function extractFounderNames(text: string, brand = ""): { name: string; role?: string }[] {
  const out = new Map<string, { name: string; role?: string }>();
  const add = (name: string, role?: string) => {
    const n = name.trim().replace(/[’']s$/, "");
    if (looksLikeName(n, brand) && !out.has(n.toLowerCase())) out.set(n.toLowerCase(), { name: n, role: role?.trim() });
  };
  const t = text.replace(/\s+/g, " ");
  for (const m of t.matchAll(new RegExp(`(?:[Ff]ounded|[Ss]tarted|[Cc]reated|[Bb]uilt) (?:in \\d{4} )?by ((?:${NAME})(?:(?:, | and | & |, and )(?:${NAME}))*)`, "g")))
    for (const n of m[1]!.split(/, and |, | and | & /)) add(n, "Founder");
  for (const m of t.matchAll(new RegExp(`(${NAME}),? (?:[-–—|·(] ?)?(?:the |our |is the |is our )?(${ROLE})`, "g"))) add(m[1]!, m[2]);
  for (const m of t.matchAll(new RegExp(`(${ROLE})(?: of [A-Z][\\w.]*(?: [A-Z][\\w.]*)?)?(?:,|:| -| –| —)? (${NAME})`, "g"))) add(m[2]!, m[1]);
  return [...out.values()].slice(0, 8);
}
