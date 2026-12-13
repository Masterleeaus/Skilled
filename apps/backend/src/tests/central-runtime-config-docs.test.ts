// Guards the documented Central runtime configuration: the example file and the doc must name the same keys the code
// reads, use placeholders for every id and secret, and name only the decided hosts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const lmsRoot = path.resolve(here, "../../../..");
const example = readFileSync(path.join(lmsRoot, "deploy/central/runtime.env.example"), "utf8");
const doc = readFileSync(path.join(lmsRoot, "docs/SKILLED-CENTRAL-RUNTIME-CONFIG.md"), "utf8");
const codeFiles = [
  "src/modules/auth/central-oidc-config.ts",
  "src/modules/auth/central-decision-transport.ts",
  "src/modules/auth/central-link-assertion.ts",
  "src/config/env.ts",
  "src/config/central-sso.ts",
  "src/modules/central/central-service-client.ts",
].map((f) => readFileSync(path.resolve(here, "../..", f), "utf8")).join("\n");

const entries = example
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line.length > 0 && !line.startsWith("#"))
  .map((line) => {
    const eq = line.indexOf("=");
    return { key: line.slice(0, eq), value: line.slice(eq + 1) };
  });

// Written by Central's provisioning tool for reference; Skilled discovers the same URL from the issuer.
const REFERENCE_ONLY = new Set(["TITAN_SERVICE_TOKEN_URL"]);
const DECIDED_ORIGINS = new Set(["https://app.skilledat.work", "https://titanzero.pro", "https://auth.titanzero.io"]);
const FIXED_VALUES = new Set(["lms", "academy", "openid profile email", "urn:titan-central:app:lms", "urn:titan-central:product:lms"]);

describe("Central runtime configuration documentation", () => {
  it("lists only keys that the code reads", () => {
    expect(entries.length).toBeGreaterThan(0);
    for (const { key } of entries) {
      if (REFERENCE_ONLY.has(key)) continue;
      expect(codeFiles, `${key} is not read by the Central modules`).toContain(key);
    }
  });

  it("documents every example key in the doc", () => {
    for (const { key } of entries) expect(doc).toContain(key);
  });

  it("uses placeholders for ids and secrets, and only the decided hosts", () => {
    for (const { key, value } of entries) {
      if (/^https:\/\//.test(value)) {
        expect(DECIDED_ORIGINS.has(new URL(value).origin), `${key} names an undecided host`).toBe(true);
        continue;
      }
      const ok = value === "" || value === "false" || /^<[A-Z0-9_]+>$/.test(value) || FIXED_VALUES.has(value);
      expect(ok, `${key} must be a placeholder, empty, or a fixed public value`).toBe(true);
      if (/SECRET|KEY$|CLIENT_ID/.test(key) && value !== "") expect(value, `${key} must be a placeholder`).toMatch(/^<[A-Z0-9_]+>$/);
    }
    expect(example).not.toMatch(/lms\.titanzero\.io|academy\.titanzero\.io/);
  });

  it("names the decided Skilled host and Central's redirect path", () => {
    expect(doc).toContain("https://app.skilledat.work");
    expect(entries.find((e) => e.key === "TITAN_OIDC_REDIRECT_URI")?.value).toBe("https://app.skilledat.work/auth/titan/academy/callback");
    expect(entries.find((e) => e.key === "TITAN_OIDC_POST_LOGOUT_REDIRECT_URI")?.value).toBe("https://app.skilledat.work/");
  });

  it("keeps the example off by default", () => {
    expect(entries.find((e) => e.key === "CENTRAL_SSO_ENABLED")?.value).toBe("false");
    expect(entries.find((e) => e.key === "SKILLED_CENTRAL_OIDC_ENABLED")?.value).toBe("false");
  });
});
