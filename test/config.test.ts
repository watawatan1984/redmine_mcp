import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const KEY = "abcdef0123456789";

describe("loadConfig", () => {
  it("reads REDMINE_URL and REDMINE_API_KEY and drops a trailing slash", () => {
    const c = loadConfig({ REDMINE_URL: "https://redmine.example.com/", REDMINE_API_KEY: KEY });
    expect(c.baseUrl).toBe("https://redmine.example.com");
    expect(c.apiKey).toBe(KEY);
    expect(c.timeoutMs).toBe(30_000);
    expect(c.warnings).toEqual([]);
  });

  it("keeps a sub-path for Redmine installed under a directory", () => {
    const c = loadConfig({ REDMINE_URL: "https://example.com/redmine//", REDMINE_API_KEY: KEY });
    expect(c.baseUrl).toBe("https://example.com/redmine");
  });

  it("trims spaces around values", () => {
    const c = loadConfig({ REDMINE_URL: "  https://r.example.com  ", REDMINE_API_KEY: `  ${KEY}\n` });
    expect(c.baseUrl).toBe("https://r.example.com");
    expect(c.apiKey).toBe(KEY);
  });

  it("fails with both problems listed when both variables are missing", () => {
    try {
      loadConfig({});
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const msg = (err as Error).message;
      expect(msg).toContain("REDMINE_URL");
      expect(msg).toContain("REDMINE_API_KEY");
    }
  });

  it("treats empty strings as missing", () => {
    expect(() => loadConfig({ REDMINE_URL: "", REDMINE_API_KEY: "" })).toThrow(/REDMINE_URL[\s\S]*REDMINE_API_KEY/);
  });

  it.each([
    ["redmine.example.com", "URL として読めません"],
    ["ftp://redmine.example.com", "http:// か https://"],
    ["https://user:pass@redmine.example.com", "ユーザー名やパスワード"],
    ["https://redmine.example.com/?key=abc", "? や #"],
  ])("rejects REDMINE_URL=%s", (url, expected) => {
    expect(() => loadConfig({ REDMINE_URL: url, REDMINE_API_KEY: KEY })).toThrow(expected);
  });

  it("rejects a key with whitespace inside (pasted with a line break)", () => {
    expect(() => loadConfig({ REDMINE_URL: "https://r.example.com", REDMINE_API_KEY: "abc def" })).toThrow("空白や改行");
  });

  it("never puts the key in its error message", () => {
    const secret = "secret value with space";
    try {
      loadConfig({ REDMINE_URL: "nope", REDMINE_API_KEY: secret });
    } catch (err) {
      expect((err as Error).message).not.toContain(secret);
    }
  });

  it("warns about plain http to a remote host but not to localhost", () => {
    expect(loadConfig({ REDMINE_URL: "http://redmine.example.com", REDMINE_API_KEY: KEY }).warnings).toHaveLength(1);
    expect(loadConfig({ REDMINE_URL: "http://localhost:3000", REDMINE_API_KEY: KEY }).warnings).toEqual([]);
    expect(loadConfig({ REDMINE_URL: "http://127.0.0.1:3000", REDMINE_API_KEY: KEY }).warnings).toEqual([]);
  });

  it("accepts REDMINE_TIMEOUT_MS within range and rejects others", () => {
    expect(loadConfig({ REDMINE_URL: "https://r.example.com", REDMINE_API_KEY: KEY, REDMINE_TIMEOUT_MS: "5000" }).timeoutMs).toBe(5000);
    expect(() => loadConfig({ REDMINE_URL: "https://r.example.com", REDMINE_API_KEY: KEY, REDMINE_TIMEOUT_MS: "abc" })).toThrow("REDMINE_TIMEOUT_MS");
    expect(() => loadConfig({ REDMINE_URL: "https://r.example.com", REDMINE_API_KEY: KEY, REDMINE_TIMEOUT_MS: "10" })).toThrow("REDMINE_TIMEOUT_MS");
  });
});
