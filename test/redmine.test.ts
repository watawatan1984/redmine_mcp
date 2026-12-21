import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { RedmineClient, RedmineError } from "../src/redmine.js";

const KEY = "client-test-key-123";

let server: Server | undefined;
let seen: { method?: string; url?: string; headers: Record<string, unknown>; body: string }[] = [];

async function serve(handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, body: string) => void): Promise<string> {
  seen = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
  }
});

const json = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};

async function expectError(p: Promise<unknown>): Promise<RedmineError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(RedmineError);
    expect((err as Error).message).not.toContain(KEY);
    return err as RedmineError;
  }
  throw new Error("expected an error");
}

describe("RedmineClient", () => {
  it("sends the key only in the X-Redmine-API-Key header, never in the URL", async () => {
    const base = await serve((_req, res) => json(res, 200, { ok: true }));
    const c = new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 });
    await c.get("/issues.json", { status_id: "*", skip: undefined, empty: "" });
    expect(seen[0]!.headers["x-redmine-api-key"]).toBe(KEY);
    expect(seen[0]!.url).toBe("/issues.json?status_id=*");
    expect(seen[0]!.url).not.toContain(KEY);
  });

  it("keeps a sub-path in the base URL", async () => {
    const base = await serve((_req, res) => json(res, 200, {}));
    const c = new RedmineClient({ baseUrl: `${base}/redmine`, apiKey: KEY, timeoutMs: 5000 });
    await c.get("/projects.json");
    expect(seen[0]!.url).toBe("/redmine/projects.json");
  });

  it("encodes filter operators such as ~ and >=", async () => {
    const base = await serve((_req, res) => json(res, 200, {}));
    const c = new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 });
    await c.get("/issues.json", { subject: "~防鳥 ネット&1", updated_on: ">=2026-01-01" });
    const q = new URL(seen[0]!.url!, base).searchParams;
    expect(q.get("subject")).toBe("~防鳥 ネット&1");
    expect(q.get("updated_on")).toBe(">=2026-01-01");
  });

  it("sends JSON bodies and accepts 204 No Content", async () => {
    const base = await serve((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    const c = new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 });
    expect(await c.put("/issues/1.json", { issue: { notes: "こんにちは" } })).toBeUndefined();
    expect(seen[0]!.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(seen[0]!.body)).toEqual({ issue: { notes: "こんにちは" } });
  });

  it("explains 401", async () => {
    const base = await serve((_req, res) => {
      res.writeHead(401);
      res.end();
    });
    const err = await expectError(new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 }).get("/issues.json"));
    expect(err.kind).toBe("auth");
    expect(err.message).toContain("REDMINE_API_KEY");
    expect(err.message).toContain("RESTによるWebサービス");
  });

  it("passes Redmine's 422 messages through", async () => {
    const base = await serve((_req, res) => json(res, 422, { errors: ["Subject cannot be blank", "Tracker is invalid"] }));
    const err = await expectError(new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 }).post("/issues.json", { issue: {} }));
    expect(err.kind).toBe("validation");
    expect(err.errors).toEqual(["Subject cannot be blank", "Tracker is invalid"]);
    expect(err.message).toContain("Subject cannot be blank / Tracker is invalid");
  });

  it("explains 403 and 404 and 500", async () => {
    let status = 403;
    const base = await serve((_req, res) => json(res, status, { errors: ["You are not authorized"] }));
    const c = new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 });
    expect((await expectError(c.get("/x.json"))).kind).toBe("forbidden");
    status = 404;
    expect((await expectError(c.get("/x.json"))).kind).toBe("not_found");
    status = 503;
    expect((await expectError(c.get("/x.json"))).kind).toBe("server");
  });

  it("refuses to follow redirects and says why (http to https)", async () => {
    const base = await serve((_req, res) => {
      res.writeHead(301, { Location: "https://redmine.example.com/issues.json" });
      res.end();
    });
    const err = await expectError(new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 }).post("/issues.json", { issue: {} }));
    expect(err.kind).toBe("redirect");
    expect(err.message).toContain("https://");
    expect(seen).toHaveLength(1); // nothing was sent to the Location
  });

  it("recognises a redirect to a login page", async () => {
    const base = await serve((_req, res) => {
      res.writeHead(302, { Location: "/login?back_url=x" });
      res.end();
    });
    const err = await expectError(new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 }).get("/issues.json"));
    expect(err.message).toContain("ログイン画面");
  });

  it("rejects an HTML page with a hint about REDMINE_URL", async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html></html>");
    });
    const err = await expectError(new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 }).get("/issues.json"));
    expect(err.kind).toBe("not_json");
    expect(err.message).toContain("REDMINE_URL");
  });

  it("times out, and warns that a write may already have happened", async () => {
    const base = await serve(() => {
      /* never answer */
    });
    const c = new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 1000 });
    const read = await expectError(c.get("/issues.json"));
    expect(read.kind).toBe("timeout");
    expect(read.message).not.toContain("反映済み");
    const write = await expectError(c.post("/issues.json", { issue: {} }));
    expect(write.kind).toBe("timeout");
    expect(write.message).toContain("反映済みの可能性");
  });

  it("reports a refused connection as a network error", async () => {
    const c = new RedmineClient({ baseUrl: "http://127.0.0.1:1", apiKey: KEY, timeoutMs: 5000 });
    const err = await expectError(c.get("/issues.json"));
    expect(err.kind).toBe("network");
    expect(err.message).toContain("REDMINE_URL");
  });

  it("ensureAuthenticated checks once, and checks again after a failure", async () => {
    let ok = false;
    const base = await serve((_req, res) => (ok ? json(res, 200, { user: { id: 3, login: "a" } }) : (res.writeHead(401), res.end())));
    const c = new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 });
    expect((await expectError(c.ensureAuthenticated())).kind).toBe("auth");
    ok = true;
    expect((await c.ensureAuthenticated()).id).toBe(3);
    await c.ensureAuthenticated();
    expect(seen.filter((s) => s.url === "/users/current.json")).toHaveLength(2);
  });

  it("redact removes the key from any text", () => {
    const c = new RedmineClient({ baseUrl: "http://x", apiKey: KEY, timeoutMs: 5000 });
    expect(c.redact(`a ${KEY} b ${KEY}`)).toBe("a [REDACTED] b [REDACTED]");
  });
});

describe("RedmineClient TLS hint", () => {
  it("suggests NODE_EXTRA_CA_CERTS for a certificate error", async () => {
    const failing = async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "SELF_SIGNED_CERT_IN_CHAIN" } });
    };
    const c = new RedmineClient({ baseUrl: "https://redmine.internal", apiKey: KEY, timeoutMs: 5000 }, failing);
    const err = await expectError(c.get("/issues.json"));
    expect(err.kind).toBe("network");
    expect(err.message).toContain("NODE_EXTRA_CA_CERTS");
  });
});

describe("RedmineClient extra headers", () => {
  const EXTRA = { "CF-Access-Client-Id": "abc.access", "CF-Access-Client-Secret": "cf-secret-0123456789" };

  it("sends extra headers and a default User-Agent", async () => {
    const base = await serve((_req, res) => json(res, 200, {}));
    await new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000, extraHeaders: EXTRA }).get("/projects.json");
    expect(seen[0]!.headers["cf-access-client-id"]).toBe("abc.access");
    expect(seen[0]!.headers["cf-access-client-secret"]).toBe("cf-secret-0123456789");
    expect(seen[0]!.headers["user-agent"]).toMatch(/^redmine-mcp\//);
    expect(seen[0]!.headers["x-redmine-api-key"]).toBe(KEY);
  });

  it("lets an extra User-Agent replace the default", async () => {
    const base = await serve((_req, res) => json(res, 200, {}));
    await new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000, extraHeaders: { "user-agent": "my-client/1.0" } }).get("/projects.json");
    expect(seen[0]!.headers["user-agent"]).toBe("my-client/1.0");
  });

  it("scrubs header values from text, but not short ones", () => {
    const c = new RedmineClient({ baseUrl: "http://x", apiKey: KEY, timeoutMs: 5000, extraHeaders: { ...EXTRA, "X-Short": "ab" } });
    expect(c.redact("id abc.access / secret cf-secret-0123456789 / ab")).toBe("id [REDACTED] / secret [REDACTED] / ab");
  });

  it("explains a redirect to the Cloudflare Access login, and does not follow it", async () => {
    const base = await serve((_req, res) => {
      res.writeHead(302, { Location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/r.example.com", "CF-Ray": "x" });
      res.end();
    });
    const without = await expectError(new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 }).get("/projects.json"));
    expect(without.message).toContain("CF_ACCESS_CLIENT_ID と CF_ACCESS_CLIENT_SECRET にサービストークンを設定");
    const withToken = await expectError(new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000, extraHeaders: EXTRA }).get("/projects.json"));
    expect(withToken.message).toContain("サービストークンが正しいか");
    expect(withToken.message).not.toContain("cf-secret-0123456789");
    expect(seen).toHaveLength(2);
  });

  it("tells Cloudflare's own 403 page apart from Redmine's 403", async () => {
    let fromCloudflare = true;
    const base = await serve((_req, res) => {
      if (fromCloudflare) {
        res.writeHead(403, { "Content-Type": "text/html", "CF-Ray": "x", Server: "cloudflare" });
        res.end("<html>Forbidden</html>");
      } else {
        res.writeHead(403, { "Content-Type": "application/json", "CF-Ray": "x", Server: "cloudflare" });
        res.end(JSON.stringify({ errors: ["You are not authorized"] }));
      }
    });
    const c = new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000, extraHeaders: EXTRA });
    expect((await expectError(c.get("/x.json"))).message).toContain("Redmine に届く前に Cloudflare が拒否");
    fromCloudflare = false;
    const redmine403 = await expectError(c.get("/x.json"));
    expect(redmine403.message).toContain("権限がありません");
    expect(redmine403.message).not.toContain("Cloudflare");
  });

  it("recognises a Cloudflare bot challenge", async () => {
    const base = await serve((_req, res) => {
      res.writeHead(403, { "Content-Type": "text/html", "CF-Ray": "x", "cf-mitigated": "challenge" });
      res.end("<html>Just a moment...</html>");
    });
    const err = await expectError(new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 }).get("/x.json"));
    expect(err.message).toContain("ボット対策");
  });
});

describe("RedmineClient: Redmine's own 401/403 behind Cloudflare", () => {
  // Shapes taken from a real Redmine 6: 401 has WWW-Authenticate "Redmine API", both are JSON with an empty body.
  const send = (status: number, headers: Record<string, string>, body = "") => async () => serve((_req, res) => {
    res.writeHead(status, headers);
    res.end(body);
  });

  it("treats a 401 with Redmine's realm as a wrong API key, not as Cloudflare", async () => {
    const base = await send(401, { "Content-Type": "application/json", "WWW-Authenticate": 'Basic realm="Redmine API"', "CF-Ray": "x", Server: "cloudflare" })();
    const err = await expectError(new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 }).get("/users/current.json"));
    expect(err.message).toContain("REDMINE_API_KEY");
    expect(err.message).not.toContain("Cloudflare が拒否");
  });

  it("treats an empty JSON 403 as Redmine's permission error", async () => {
    const base = await send(403, { "Content-Type": "application/json", "CF-Ray": "x", Server: "cloudflare" })();
    const err = await expectError(new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000 }).get("/users.json"));
    expect(err.message).toContain("権限がありません");
  });

  it("treats a 401 from Cloudflare (no Redmine realm) as Cloudflare, even if it is JSON", async () => {
    const base = await send(401, { "Content-Type": "application/json", "CF-Ray": "x", Server: "cloudflare" }, '{"error":"unauthorized"}')();
    const err = await expectError(
      new RedmineClient({ baseUrl: base, apiKey: KEY, timeoutMs: 5000, extraHeaders: { "CF-Access-Client-Id": "a.access", "CF-Access-Client-Secret": "secret-0123456789" } }).get("/users/current.json"),
    );
    expect(err.message).toContain("Cloudflare が拒否");
    expect(err.message).toContain("サービストークン");
  });
});
