import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { API_KEY, FakeRedmine } from "./fake-redmine.js";
import { connect, type Connected } from "./helpers.js";

let fake: FakeRedmine;
let mcp: Connected;

beforeEach(async () => {
  fake = new FakeRedmine();
  await fake.start();
  mcp = await connect(fake.baseUrl, API_KEY);
});

afterEach(async () => {
  await mcp.close();
  await fake.stop();
});

const writes = () => fake.requests.filter((r) => r.method !== "GET");

describe("tool list", () => {
  it("offers the expected tools with read-only hints on the read tools", async () => {
    const { tools } = await mcp.client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(
      [
        "redmine_add_comment",
        "redmine_create_issue",
        "redmine_get_current_user",
        "redmine_get_issue",
        "redmine_get_metadata",
        "redmine_list_issues",
        "redmine_list_project_members",
        "redmine_list_projects",
        "redmine_update_issue",
      ].sort(),
    );
    for (const n of ["redmine_get_current_user", "redmine_list_projects", "redmine_get_metadata", "redmine_list_project_members", "redmine_list_issues", "redmine_get_issue"]) {
      expect(byName[n]!.annotations?.readOnlyHint).toBe(true);
    }
    for (const n of ["redmine_create_issue", "redmine_update_issue", "redmine_add_comment"]) {
      expect(byName[n]!.annotations?.readOnlyHint).toBe(false);
    }
  });
});

describe("authentication", () => {
  it("does not quietly fall back to anonymous access with a wrong key", async () => {
    const bad = await connect(fake.baseUrl, "wrong-key");
    const r = await bad.call("redmine_list_issues", {});
    await bad.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("401");
    expect(fake.requests.some((q) => q.path === "/issues.json")).toBe(false);
  });

  it("get_current_user never returns the API key", async () => {
    const r = await mcp.call("redmine_get_current_user");
    expect(r.isError).toBe(false);
    expect(r.data.user.login).toBe("admin");
    expect(r.text).not.toContain(API_KEY);
    expect(r.data.user.api_key).toBeUndefined();
  });
});

describe("read tools", () => {
  it("lists projects with paging info", async () => {
    const r = await mcp.call("redmine_list_projects", {});
    expect(r.data.total_count).toBe(2);
    expect(r.data.next_offset).toBeNull();
    expect(r.data.projects.map((p: any) => p.identifier)).toEqual(["pest-ops", "web"]);
  });

  it("returns trackers, statuses and active priorities", async () => {
    const r = await mcp.call("redmine_get_metadata");
    expect(r.data.trackers.map((t: any) => t.name)).toEqual(["バグ", "機能", "サポート"]);
    expect(r.data.statuses.find((s: any) => s.name === "終了").is_closed).toBe(true);
    expect(r.data.priorities.map((p: any) => p.name)).not.toContain("廃止");
  });

  it("lists project members, groups included", async () => {
    const r = await mcp.call("redmine_list_project_members", { project: "害虫管理" });
    expect(r.data.project_id).toBe(1);
    expect(r.data.members.find((m: any) => m.name === "現場チーム").kind).toBe("group");
  });

  it("lists issues by project name, status name and assignee name, with next_offset", async () => {
    for (let i = 0; i < 30; i++) fake.seedIssue({ subject: `防鳥ネット点検 ${i}`, assigned_to: { id: 5, name: "山田 太郎" } });
    fake.seedIssue({ subject: "終わった件", status: { id: 5, name: "終了", is_closed: true } });
    const r = await mcp.call("redmine_list_issues", { project: "害虫管理", assigned_to: "太郎", limit: 25 });
    expect(r.isError).toBe(false);
    expect(r.data.total_count).toBe(30);
    expect(r.data.returned).toBe(25);
    expect(r.data.next_offset).toBe(25);
    expect(r.data.issues[0].url).toMatch(/\/issues\/\d+$/);
    const req = fake.requests.find((q) => q.path === "/issues.json")!;
    expect(req.query.get("project_id")).toBe("1");
    expect(req.query.get("assigned_to_id")).toBe("5");
    expect(req.query.get("status_id")).toBe("open");
    expect(req.query.get("sort")).toBe("updated_on:desc");

    const page2 = await mcp.call("redmine_list_issues", { project: "pest-ops", assigned_to: 5, offset: 25 });
    expect(page2.data.returned).toBe(5);
    expect(page2.data.next_offset).toBeNull();

    const closed = await mcp.call("redmine_list_issues", { status: "closed" });
    expect(closed.data.issues.map((i: any) => i.subject)).toEqual(["終わった件"]);
    const all = await mcp.call("redmine_list_issues", { status: "all", limit: 100 });
    expect(all.data.total_count).toBe(31);
  });

  it("passes subject_contains, updated_after and include_subprojects=false as Redmine filters", async () => {
    await mcp.call("redmine_list_issues", { project: 1, include_subprojects: false, subject_contains: "ネット", updated_after: "2026-12-01", tracker: "バグ" });
    const q = fake.requests.find((r) => r.path === "/issues.json")!.query;
    expect(q.get("subject")).toBe("~ネット");
    expect(q.get("updated_on")).toBe(">=2026-12-01");
    expect(q.get("subproject_id")).toBe("!*");
    expect(q.get("tracker_id")).toBe("1");
  });

  it("asks for a project when filtering by assignee name across all projects", async () => {
    const r = await mcp.call("redmine_list_issues", { assigned_to: "山田 太郎" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("project");
  });

  it("rejects a limit over 100 before calling Redmine", async () => {
    const r = await mcp.call("redmine_list_issues", { limit: 500 });
    expect(r.isError).toBe(true);
  });

  it("explains an unknown project and lists the real ones", async () => {
    const r = await mcp.call("redmine_list_issues", { project: "存在しない" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("害虫管理 (pest-ops, id 1)");
  });

  it("finds an archived project by identifier even though it is not listed", async () => {
    const r = await mcp.call("redmine_list_issues", { project: "archived-one" });
    expect(r.isError).toBe(false);
    expect(fake.requests.find((q) => q.path === "/issues.json")!.query.get("project_id")).toBe("99");
  });

  it("gets an issue with journals by default", async () => {
    const issue = fake.seedIssue({ subject: "罠の回収" });
    issue.journals.push({ id: 1, user: { id: 5, name: "山田 太郎" }, notes: "回収済み", created_on: "2026-12-01T00:00:00Z", private_notes: false, details: [] });
    const r = await mcp.call("redmine_get_issue", { issue_id: issue.id });
    expect(r.data.subject).toBe("罠の回収");
    expect(r.data.journals[0].notes).toBe("回収済み");
    expect(r.data.url).toBe(`${fake.baseUrl}/issues/${issue.id}`);
    expect(fake.requests.at(-1)!.query.get("include")).toBe("journals");
  });

  it("explains a missing issue", async () => {
    const r = await mcp.call("redmine_get_issue", { issue_id: 999 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("404");
  });
});

describe("create", () => {
  it("creates an issue using names, and returns what Redmine saved", async () => {
    const r = await mcp.call("redmine_create_issue", {
      project: "pest-ops",
      subject: "倉庫Aのハト対策",
      description: "1行目\n2行目",
      tracker: "機能",
      priority: "高め",
      assigned_to: "山田 花子",
      start_date: "2026-12-20",
      due_date: "2026-12-31",
      estimated_hours: 3.5,
      custom_fields: [{ id: 7, value: "倉庫A" }],
    });
    expect(r.isError).toBe(false);
    expect(r.data.created).toBe(true);
    expect(r.data.warnings).toEqual([]);
    expect(r.data.issue.assigned_to.name).toBe("山田 花子");
    const post = writes()[0]!;
    expect(post.path).toBe("/issues.json");
    expect(post.body).toEqual({
      issue: {
        project_id: 1,
        subject: "倉庫Aのハト対策",
        description: "1行目\n2行目",
        tracker_id: 2,
        priority_id: 3,
        assigned_to_id: 6,
        start_date: "2026-12-20",
        due_date: "2026-12-31",
        estimated_hours: 3.5,
        custom_fields: [{ id: 7, value: "倉庫A" }],
      },
    });
  });

  it('assigns to "me" as the API key user', async () => {
    const r = await mcp.call("redmine_create_issue", { project: 1, subject: "自分の件", assigned_to: "me" });
    expect(r.data.issue.assigned_to.id).toBe(1);
  });

  it("passes Redmine's validation errors back", async () => {
    const r = await mcp.call("redmine_create_issue", { project: 1, subject: "期日が逆", start_date: "2026-12-31", due_date: "2026-12-01" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("422");
    expect(r.text).toContain("Due date must be greater than start date");
  });

  it("rejects an empty subject and a bad date before calling Redmine", async () => {
    expect((await mcp.call("redmine_create_issue", { project: 1, subject: "   " })).isError).toBe(true);
    expect((await mcp.call("redmine_create_issue", { project: 1, subject: "x", due_date: "12/31" })).isError).toBe(true);
    expect(writes()).toHaveLength(0);
  });

  it("refuses an unknown tracker name and lists the valid ones, without writing", async () => {
    const r = await mcp.call("redmine_create_issue", { project: 1, subject: "x", tracker: "タスク" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("バグ (id 1)");
    expect(writes()).toHaveLength(0);
  });

  it("refuses an ambiguous assignee name", async () => {
    const r = await mcp.call("redmine_create_issue", { project: 1, subject: "x", assigned_to: "山田" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("複数");
    expect(writes()).toHaveLength(0);
  });

  it("warns when Redmine ignored a status or a custom field", async () => {
    fake.options.blockedStatusIds = [5];
    const r = await mcp.call("redmine_create_issue", { project: 1, subject: "x", status: "終了", custom_fields: [{ id: 42, value: "?" }] });
    expect(r.isError).toBe(false);
    expect(r.data.warnings.join("\n")).toContain("ステータス が反映されていません");
    expect(r.data.warnings.join("\n")).toContain("カスタムフィールド 42");
  });
});

describe("update", () => {
  it("updates fields and adds notes in one PUT, then reads the issue back", async () => {
    const issue = fake.seedIssue({ subject: "旧件名", assigned_to: { id: 5, name: "山田 太郎" }, due_date: "2026-12-01" });
    const r = await mcp.call("redmine_update_issue", {
      issue_id: issue.id,
      subject: "新件名",
      status: "進行中",
      assigned_to: null,
      due_date: null,
      done_ratio: 50,
      notes: "着手しました",
    });
    expect(r.isError).toBe(false);
    expect(r.data.warnings).toEqual([]);
    expect(r.data.issue.subject).toBe("新件名");
    expect(r.data.issue.status.name).toBe("進行中");
    expect(r.data.issue.assigned_to).toBeUndefined();
    const put = writes()[0]!;
    expect(put.method).toBe("PUT");
    expect(put.body).toEqual({
      issue: { status_id: 2, assigned_to_id: "", due_date: "", done_ratio: 50, subject: "新件名", notes: "着手しました" },
    });
    expect(issue.journals.at(-1)!.notes).toBe("着手しました");
  });

  it("resolves an assignee name against the issue's own project", async () => {
    const issue = fake.seedIssue({ subject: "web の件", project: { id: 2, name: "Webサイト" } });
    const r = await mcp.call("redmine_update_issue", { issue_id: issue.id, assigned_to: "山田 太郎" });
    expect(r.isError).toBe(false);
    expect(fake.requests.some((q) => q.path === "/projects/2/memberships.json")).toBe(true);
    // 山田 花子 is not a member of project 2
    const r2 = await mcp.call("redmine_update_issue", { issue_id: issue.id, assigned_to: "山田 花子" });
    expect(r2.isError).toBe(true);
  });

  it("warns instead of claiming success when the workflow blocks a status change", async () => {
    fake.options.blockedStatusIds = [5];
    const issue = fake.seedIssue({ subject: "閉じたい" });
    const r = await mcp.call("redmine_update_issue", { issue_id: issue.id, status: "終了" });
    expect(r.isError).toBe(false);
    expect(r.data.warnings).toHaveLength(1);
    expect(r.data.warnings[0]).toContain("指定: 5");
    expect(r.data.warnings[0]).toContain("新規");
  });

  it("does not treat Redmine's CRLF line endings as a failed description change", async () => {
    const issue = fake.seedIssue({ subject: "説明" });
    const r = await mcp.call("redmine_update_issue", { issue_id: issue.id, description: "a\nb\n" });
    expect(r.data.warnings).toEqual([]);
  });

  it("refuses an update with nothing to change", async () => {
    const issue = fake.seedIssue({ subject: "x" });
    const r = await mcp.call("redmine_update_issue", { issue_id: issue.id });
    expect(r.isError).toBe(true);
    expect(writes()).toHaveLength(0);
  });

  it("refuses private_notes without notes", async () => {
    const issue = fake.seedIssue({ subject: "x" });
    const r = await mcp.call("redmine_update_issue", { issue_id: issue.id, subject: "y", private_notes: true });
    expect(r.isError).toBe(true);
    expect(writes()).toHaveLength(0);
  });

  it("explains a missing issue", async () => {
    const r = await mcp.call("redmine_update_issue", { issue_id: 12345, notes: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("404");
  });
});

describe("member lookup without permission", () => {
  it("says to use a user id when the member list is forbidden", async () => {
    fake.options.forbidPath = "/projects/1/memberships.json";
    const r = await mcp.call("redmine_create_issue", { project: 1, subject: "x", assigned_to: "山田 花子" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("ユーザーID");
    expect(writes()).toHaveLength(0);
    const ok = await mcp.call("redmine_create_issue", { project: 1, subject: "x", assigned_to: 6 });
    expect(ok.isError, ok.text).toBe(false);
  });
});

describe("add_comment", () => {
  it("adds a comment and returns the journal id and link", async () => {
    const issue = fake.seedIssue({ subject: "コメント先" });
    const r = await mcp.call("redmine_add_comment", { issue_id: issue.id, notes: "現場確認しました\n写真は後で" });
    expect(r.isError).toBe(false);
    expect(r.data.commented).toBe(true);
    expect(r.data.journal_id).toBe(issue.journals[0]!.id);
    expect(r.data.url).toBe(`${fake.baseUrl}/issues/${issue.id}#change-${issue.journals[0]!.id}`);
    expect(writes()[0]!.body).toEqual({ issue: { notes: "現場確認しました\n写真は後で" } });
  });

  it("sends private_notes only when asked", async () => {
    const issue = fake.seedIssue({ subject: "x" });
    await mcp.call("redmine_add_comment", { issue_id: issue.id, notes: "内部メモ", private_notes: true });
    expect(writes()[0]!.body).toEqual({ issue: { notes: "内部メモ", private_notes: true } });
    expect(issue.journals[0]!.private_notes).toBe(true);
  });

  it("refuses an empty comment", async () => {
    const issue = fake.seedIssue({ subject: "x" });
    expect((await mcp.call("redmine_add_comment", { issue_id: issue.id, notes: "  " })).isError).toBe(true);
    expect(writes()).toHaveLength(0);
  });
});

describe("wrong REDMINE_URL", () => {
  it("explains an HTML page", async () => {
    fake.options.html = true;
    const r = await mcp.call("redmine_list_projects", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("REDMINE_URL");
  });

  it("does not follow a redirect to another host", async () => {
    fake.options.redirectTo = "https://evil.example.com/collect";
    const r = await mcp.call("redmine_list_projects", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("リダイレクト");
  });

  it("explains a server error", async () => {
    fake.options.failPath = "/projects.json";
    const r = await mcp.call("redmine_list_projects", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("500");
  });
});

describe("key handling", () => {
  it("never shows the key in any tool output, even in errors", async () => {
    const issue = fake.seedIssue({ subject: `件名に ${API_KEY} を含む` });
    const outputs = [
      await mcp.call("redmine_get_current_user"),
      await mcp.call("redmine_get_issue", { issue_id: issue.id }),
      await mcp.call("redmine_list_issues", {}),
      await mcp.call("redmine_get_issue", { issue_id: 999 }),
    ];
    for (const o of outputs) expect(o.text).not.toContain(API_KEY);
  });
});

describe("Redmine behind Cloudflare Access", () => {
  const TOKEN = { "CF-Access-Client-Id": "0123abcd.access", "CF-Access-Client-Secret": "cf-secret-value-0123456789" };

  it("works with the service-token headers and never shows them", async () => {
    fake.options.cloudflareAccess = TOKEN;
    const through = await connect(fake.baseUrl, API_KEY, 5000, TOKEN);
    fake.seedIssue({ subject: `秘密 ${TOKEN["CF-Access-Client-Secret"]} を含む件名` });
    const list = await through.call("redmine_list_issues", {});
    const created = await through.call("redmine_create_issue", { project: 1, subject: "Access 越しの作成" });
    await through.close();
    expect(list.isError, list.text).toBe(false);
    expect(created.isError, created.text).toBe(false);
    for (const r of [list, created]) {
      expect(r.text).not.toContain(TOKEN["CF-Access-Client-Secret"]);
      expect(r.text).not.toContain(TOKEN["CF-Access-Client-Id"]);
    }
    expect(fake.rawHeaders.every((h) => h["cf-access-client-secret"] === TOKEN["CF-Access-Client-Secret"])).toBe(true);
  });

  it("explains a missing token", async () => {
    fake.options.cloudflareAccess = TOKEN;
    const r = await mcp.call("redmine_list_projects", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Cloudflare Access");
    expect(r.text).toContain("CF_ACCESS_CLIENT_ID");
  });

  it("explains a wrong token without showing it", async () => {
    fake.options.cloudflareAccess = TOKEN;
    const wrong = { ...TOKEN, "CF-Access-Client-Secret": "wrong-secret-0123456789" };
    const c = await connect(fake.baseUrl, API_KEY, 5000, wrong);
    const r = await c.call("redmine_list_projects", {});
    await c.close();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Cloudflare が拒否");
    expect(r.text).not.toContain("wrong-secret-0123456789");
  });
});
