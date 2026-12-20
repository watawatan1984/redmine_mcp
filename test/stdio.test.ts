import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_KEY, FakeRedmine } from "./fake-redmine.js";

// Runs the built server (dist/index.js) the way Claude Code and Codex do: as a child process over stdio.
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

describe("built server over stdio (needs npm run build; npm test runs it first)", () => {
  it("has a build to run", () => expect(existsSync(entry)).toBe(true));

  let fake: FakeRedmine;

  beforeAll(async () => {
    fake = new FakeRedmine();
    await fake.start();
  });
  afterAll(async () => {
    await fake.stop();
  });

  it("starts, lists tools and calls one", async () => {
    let stderr = "";
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: { PATH: process.env.PATH ?? "", REDMINE_URL: `${fake.baseUrl}/`, REDMINE_API_KEY: API_KEY },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (c) => (stderr += String(c)));
    const client = new Client({ name: "stdio-test", version: "0.0.0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBe(9);
      fake.seedIssue({ subject: "stdio から見える課題" });
      const r = (await client.callTool({ name: "redmine_list_issues", arguments: {} })) as { content: { text: string }[]; isError?: boolean };
      expect(r.isError).toBeFalsy();
      expect(r.content[0]!.text).toContain("stdio から見える課題");
    } finally {
      await client.close();
    }
    expect(stderr).toContain("起動しました");
    expect(stderr).not.toContain(API_KEY);
  });

  it("sends the Cloudflare Access headers from CF_ACCESS_* and logs only their names", async () => {
    const id = "0123abcd.access";
    const secret = "stdio-cf-secret-0123456789";
    fake.options.cloudflareAccess = { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret };
    let stderr = "";
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: { PATH: process.env.PATH ?? "", REDMINE_URL: fake.baseUrl, REDMINE_API_KEY: API_KEY, CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (c) => (stderr += String(c)));
    const client = new Client({ name: "stdio-test", version: "0.0.0" });
    await client.connect(transport);
    try {
      const r = (await client.callTool({ name: "redmine_get_current_user", arguments: {} })) as { content: { text: string }[]; isError?: boolean };
      expect(r.isError, r.content[0]!.text).toBeFalsy();
      expect(r.content[0]!.text).not.toContain(secret);
    } finally {
      await client.close();
      fake.options.cloudflareAccess = undefined;
    }
    expect(stderr).toContain("CF-Access-Client-Id, CF-Access-Client-Secret");
    expect(stderr).not.toContain(secret);
    expect(stderr).not.toContain(id);
  });

  it("exits at once without showing a value when REDMINE_EXTRA_HEADERS is broken", () => {
    const r = spawnSync(process.execPath, [entry], {
      env: { PATH: process.env.PATH ?? "", REDMINE_URL: fake.baseUrl, REDMINE_API_KEY: API_KEY, REDMINE_EXTRA_HEADERS: '{"X-A":"secret-全角"}' },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("REDMINE_EXTRA_HEADERS");
    expect(r.stderr).not.toContain("secret-全角");
  });

  it("exits at once with a clear message when the variables are missing", () => {
    const r = spawnSync(process.execPath, [entry], { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8", timeout: 10_000 });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe(""); // stdout is reserved for the protocol
    expect(r.stderr).toContain("REDMINE_URL");
    expect(r.stderr).toContain("REDMINE_API_KEY");
  });
});
