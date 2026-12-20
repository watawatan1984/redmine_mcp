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

describe("extra headers", () => {
  const base = { REDMINE_URL: "https://redmine.example.com", REDMINE_API_KEY: KEY };
  const ID = "0123456789abcdef.access";
  const SECRET = "s3cr3t-value-0123456789abcdef";

  it("has no extra headers by default", () => {
    expect(loadConfig(base).extraHeaders).toEqual({});
  });

  it("turns CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET into Cloudflare Access headers", () => {
    const c = loadConfig({ ...base, CF_ACCESS_CLIENT_ID: ` ${ID} `, CF_ACCESS_CLIENT_SECRET: SECRET });
    expect(c.extraHeaders).toEqual({ "CF-Access-Client-Id": ID, "CF-Access-Client-Secret": SECRET });
    expect(c.warnings).toEqual([]);
  });

  it.each([
    [{ CF_ACCESS_CLIENT_ID: ID }, "CF_ACCESS_CLIENT_SECRET がありません"],
    [{ CF_ACCESS_CLIENT_SECRET: SECRET }, "CF_ACCESS_CLIENT_ID がありません"],
  ])("needs both Cloudflare variables (%o)", (env, expected) => {
    expect(() => loadConfig({ ...base, ...env })).toThrow(expected);
  });

  it("warns when the Client ID does not look like one (swapped with the secret), without showing either", () => {
    const c = loadConfig({ ...base, CF_ACCESS_CLIENT_ID: SECRET, CF_ACCESS_CLIENT_SECRET: ID });
    expect(c.warnings.join("\n")).toContain("取り違え");
    expect(c.warnings.join("\n")).not.toContain(SECRET);
    expect(c.warnings.join("\n")).not.toContain(ID);
  });

  it("reads REDMINE_EXTRA_HEADERS as a JSON object", () => {
    const c = loadConfig({ ...base, REDMINE_EXTRA_HEADERS: JSON.stringify({ "X-Proxy-Token": "abcdefgh", "User-Agent": "my-client/1.0" }) });
    expect(c.extraHeaders).toEqual({ "X-Proxy-Token": "abcdefgh", "User-Agent": "my-client/1.0" });
  });

  it.each([
    ["{not json", "JSON のオブジェクト"],
    ['["a"]', "JSON のオブジェクト"],
    ['"text"', "JSON のオブジェクト"],
    ['{"X-A": 1}', "文字列"],
    ['{"X-Redmine-API-Key": "abcdefgh"}', "REDMINE_API_KEY で渡します"],
    ['{"Host": "evil.example.com"}', "指定できません"],
    ['{"Content-Type": "text/plain"}', "指定できません"],
    ['{"Bad Name": "v"}', "使えない文字"],
    ['{"X-A": ""}', "値が空"],
    ['{"X-A": "a\\r\\nX-Injected: 1"}', "制御文字"],
    ['{"X-A": "全角の値"}', "送れない文字"],
  ])("rejects REDMINE_EXTRA_HEADERS=%s", (raw, expected) => {
    expect(() => loadConfig({ ...base, REDMINE_EXTRA_HEADERS: raw })).toThrow(expected);
  });

  it("rejects the same header from two places, case-insensitively", () => {
    expect(() =>
      loadConfig({ ...base, CF_ACCESS_CLIENT_ID: ID, CF_ACCESS_CLIENT_SECRET: SECRET, REDMINE_EXTRA_HEADERS: '{"cf-access-client-id":"other.access"}' }),
    ).toThrow("両方");
  });

  it("never puts a header value in an error message", () => {
    const secret = "very-secret-value-全角";
    try {
      loadConfig({ ...base, REDMINE_EXTRA_HEADERS: JSON.stringify({ "X-A": secret }) });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain(secret);
    }
  });

  it("warns when the headers would go over plain http to a remote host", () => {
    const c = loadConfig({ REDMINE_URL: "http://redmine.example.com", REDMINE_API_KEY: KEY, CF_ACCESS_CLIENT_ID: ID, CF_ACCESS_CLIENT_SECRET: SECRET });
    expect(c.warnings.some((w) => w.includes("追加ヘッダー"))).toBe(true);
  });
});
