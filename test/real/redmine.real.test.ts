import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { connect, type Connected } from "../helpers.js";

/**
 * End-to-end check against a real Redmine. It CREATES AND EDITS ISSUES, so use a test project.
 *
 *   REDMINE_URL=... REDMINE_API_KEY=... REDMINE_TEST_PROJECT=<identifier> npm run test:real
 *
 * Optional: REDMINE_TEST_LIMITED_API_KEY, the key of a non-admin member of that project whose role
 * may not create issues as "Closed" (Redmine's default Developer role), to check the warning.
 */
const project = process.env.REDMINE_TEST_PROJECT;
if (!process.env.REDMINE_URL || !process.env.REDMINE_API_KEY || !project) {
  throw new Error("REDMINE_URL, REDMINE_API_KEY and REDMINE_TEST_PROJECT are required for test:real");
}
const config = loadConfig();
const stamp = new Date().toISOString();

let mcp: Connected;
beforeAll(async () => {
  mcp = await connect(config.baseUrl, config.apiKey, config.timeoutMs, config.extraHeaders);
});
afterAll(async () => {
  await mcp.close();
});

describe("real Redmine", () => {
  let issueId: number;
  let statuses: { id: number; name: string; is_closed?: boolean }[];

  it("authenticates and never returns the key", async () => {
    const r = await mcp.call("redmine_get_current_user");
    expect(r.isError, r.text).toBe(false);
    expect(typeof r.data.user.id).toBe("number");
    expect(r.text).not.toContain(config.apiKey);
  });

  it("rejects a wrong key instead of reading as anonymous", async () => {
    const bad = await connect(config.baseUrl, "0000000000000000000000000000000000000000", config.timeoutMs, config.extraHeaders);
    const r = await bad.call("redmine_list_issues", {});
    await bad.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("401");
  });

  it("reads projects, metadata and members", async () => {
    const p = await mcp.call("redmine_list_projects", {});
    expect(p.isError, p.text).toBe(false);
    expect(p.data.projects.some((x: any) => x.identifier === project)).toBe(true);
    const m = await mcp.call("redmine_get_metadata");
    expect(m.data.trackers.length).toBeGreaterThan(0);
    statuses = m.data.statuses;
    const mem = await mcp.call("redmine_list_project_members", { project });
    expect(mem.isError, mem.text).toBe(false);
  });

  it("creates an issue by names", async () => {
    const m = await mcp.call("redmine_get_metadata");
    const r = await mcp.call("redmine_create_issue", {
      project,
      subject: `redmine-mcp test ${stamp}`,
      description: "1行目\n2行目",
      tracker: m.data.trackers[0].name,
      priority: m.data.priorities[0].name,
      assigned_to: "me",
      start_date: "2026-01-05",
      due_date: "2026-01-31",
      estimated_hours: 1.5,
    });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.warnings).toEqual([]);
    issueId = r.data.issue_id;
    expect(r.data.issue.description.replace(/\r\n/g, "\n")).toBe("1行目\n2行目");
  });

  it("finds it in the list with a subject filter", async () => {
    const r = await mcp.call("redmine_list_issues", { project, subject_contains: stamp, status: "all" });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.issues.map((i: any) => i.id)).toContain(issueId);
  });

  it("updates fields with a note, clears fields with null, and reports no false warnings", async () => {
    const open = statuses.filter((s) => !s.is_closed);
    const target = open[1] ?? open[0]!;
    const r = await mcp.call("redmine_update_issue", {
      issue_id: issueId,
      subject: `redmine-mcp test ${stamp} (updated)`,
      status: target.name,
      due_date: null,
      assigned_to: null,
      done_ratio: 30,
      description: "書き換え\n後",
      notes: "テストで更新しました",
    });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.warnings).toEqual([]);
    expect(r.data.issue.status.id).toBe(target.id);
    expect(r.data.issue.due_date ?? null).toBeNull();
    expect(r.data.issue.assigned_to ?? null).toBeNull();
  });

  it("adds a comment and finds its journal", async () => {
    const r = await mcp.call("redmine_add_comment", { issue_id: issueId, notes: `コメント ${stamp}\n2行目` });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.commented).toBe(true);
    expect(typeof r.data.journal_id).toBe("number");
    const g = await mcp.call("redmine_get_issue", { issue_id: issueId });
    expect(g.data.journals.some((j: any) => j.id === r.data.journal_id)).toBe(true);
  });

  it("passes Redmine's 422 message through", async () => {
    const r = await mcp.call("redmine_update_issue", { issue_id: issueId, start_date: "2026-02-10", due_date: "2026-02-01" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("422");
  });

  it("explains a missing issue", async () => {
    const r = await mcp.call("redmine_get_issue", { issue_id: 99_999_999 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("404");
  });

  it.skipIf(!process.env.REDMINE_TEST_LIMITED_API_KEY)("warns when the role may not set the status on create", async () => {
    const limited = await connect(config.baseUrl, process.env.REDMINE_TEST_LIMITED_API_KEY!, config.timeoutMs, config.extraHeaders);
    const closed = statuses.find((s) => s.is_closed)!;
    const r = await limited.call("redmine_create_issue", { project, subject: `redmine-mcp workflow test ${stamp}`, status: closed.name });
    await limited.close();
    expect(r.isError, r.text).toBe(false);
    expect(r.data.warnings.join("\n")).toContain("ステータス");
  });
});
