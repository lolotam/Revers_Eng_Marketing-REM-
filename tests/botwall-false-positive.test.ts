
import { describe, expect, it } from "vitest";
import { detectBotWall } from "../src/sources/html.js";

describe("detectBotWall on real pages that load bot-protection vendor scripts", () => {
  const filler = "<p>" + "Shop our new collection of handmade bags and accessories. ".repeat(60) + "</p>";
  it("does not flag a normal Cloudflare-proxied page that loads challenge-platform", () => {
    const html = `<html><head><title>Acme Store</title></head><body><a href="/shop">Shop</a>${filler}<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></body></html>`;
    expect(detectBotWall({ status: 200, body: html, contentType: "text/html" })).toBeNull();
  });
  it("does not flag a normal page that loads DataDome", () => {
    const html = `<html><head><title>Acme</title><script src="https://js.datadome.co/tags.js"></script></head><body><a href="/">Home</a>${filler}</body></html>`;
    expect(detectBotWall({ status: 200, body: html })).toBeNull();
  });
  it("flags Amazon's AWS WAF challenge (HTTP 202, empty title)", () => {
    const html = `<!DOCTYPE html><html lang="en"><head><title></title><script>window.awsWafCookieDomainList = []; window.gokuProps = {"key":"x"};</script><script src="https://abc.ap-south-1.token.awswaf.com/abc/challenge.js"></script></head><body><div id="challenge-container"></div><script>AwsWafIntegration.saveReferrer();</script><noscript><h1>JavaScript is disabled</h1>In order to continue, we need to verify that you're not a robot.</noscript></body></html>`;
    expect(detectBotWall({ status: 202, body: html, contentType: "text/html; charset=UTF-8" })).toBe("AWS WAF challenge");
  });
  it("still flags a small Cloudflare challenge page", () => {
    const html = `<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>`;
    expect(detectBotWall({ status: 403, body: html })).toBe("Cloudflare challenge");
  });
});
