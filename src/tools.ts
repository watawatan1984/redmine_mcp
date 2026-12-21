import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { detailIssue, json, stripSecrets, summarizeIssue, type RawIssue, type RawJournal } from "./format.js";
import { RedmineClient, RedmineError } from "./redmine.js";
import { ResolveError, Resolver } from "./resolve.js";

export const SERVER_NAME = "redmine-mcp";
export const SERVER_VERSION = "0.2.0";

const INSTRUCTIONS = `Redmine の課題を扱うツールです。
- プロジェクト・トラッカー・ステータス・優先度・担当者は ID でも名前でも指定できます (名前は redmine_get_metadata / redmine_list_projects / redmine_list_project_members で確認できます)。
- 一覧は最大100件ずつです。next_offset が null でなければ offset に渡して続きを取れます。
- 作成・更新の後は Redmine が実際に保存した値を返します。warnings があれば、その項目は権限やワークフローで反映されていません。
- 作成や更新がタイムアウトしたときは、同じ操作をすぐ繰り返さず、一覧や課題の取得で反映済みか確かめてください。`;

const idSchema = z.number().int().positive();
const nameOrId = z.union([z.string().trim().min(1), z.number().int().positive()]);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD の形式で指定してください");

const customFieldsSchema = z
  .array(
    z.object({
      id: idSchema.describe("カスタムフィールドのID"),
      value: z.union([z.string(), z.array(z.string())]).describe("値。複数選択のフィールドは配列"),
    }),
  )
  .describe("カスタムフィールドの値");

/** Fields shared by create and update. In update, null clears the field. */
const issueFields = {
  description: z.string().nullable().optional().describe("説明 (Redmine の書式: Markdown か Textile)"),
  tracker: nameOrId.optional().describe("トラッカー名かID (例: バグ, Bug, 1)"),
  status: nameOrId.optional().describe("ステータス名かID (例: 新規, In Progress, 2)"),
  priority: nameOrId.optional().describe("優先度名かID (例: 通常, High, 3)"),
  assigned_to: z
    .union([nameOrId, z.null()])
    .optional()
    .describe('担当者。"me" (自分)、ユーザーID、またはプロジェクトメンバーの名前。null で担当者を外す'),
  parent_issue_id: idSchema.nullable().optional().describe("親課題のID。null で親を外す"),
  start_date: dateSchema.nullable().optional().describe("開始日 YYYY-MM-DD。null で空にする"),
  due_date: dateSchema.nullable().optional().describe("期日 YYYY-MM-DD。null で空にする"),
  estimated_hours: z.number().min(0).nullable().optional().describe("予定工数 (時間)。null で空にする"),
  done_ratio: z.number().int().min(0).max(100).optional().describe("進捗率 0〜100"),
  is_private: z.boolean().optional().describe("プライベート課題にするか"),
  custom_fields: customFieldsSchema.optional(),
};

type IssueFieldArgs = {
  description?: string | null;
  tracker?: string | number;
  status?: string | number;
  priority?: string | number;
  assigned_to?: string | number | null;
  parent_issue_id?: number | null;
  start_date?: string | null;
  due_date?: string | null;
  estimated_hours?: number | null;
  done_ratio?: number;
  is_private?: boolean;
  custom_fields?: { id: number; value: string | string[] }[];
};

type Payload = Record<string, unknown>;

export function createServer(client: RedmineClient): McpServer {
  const resolver = new Resolver(client);
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

  const ok = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: client.redact(json(value)) }] });
  const fail = (message: string): CallToolResult => ({ content: [{ type: "text", text: client.redact(message) }], isError: true });

  /** Every tool checks the key first and turns known errors into readable tool errors. */
  const run =
    <A>(fn: (args: A) => Promise<unknown>) =>
    async (args: A): Promise<CallToolResult> => {
      try {
        await client.ensureAuthenticated();
        return ok(await fn(args));
      } catch (err) {
        if (err instanceof RedmineError || err instanceof ResolveError) return fail(err.message);
        const message = err instanceof Error ? err.message : String(err);
        return fail(`想定外のエラー: ${message}`);
      }
    };

  async function buildPayload(args: IssueFieldArgs, projectId: () => Promise<number>): Promise<Payload> {
    const p: Payload = {};
    if (args.description !== undefined) p.description = args.description ?? "";
    if (args.tracker !== undefined) p.tracker_id = await resolver.trackerId(args.tracker);
    if (args.status !== undefined) p.status_id = await resolver.statusId(args.status);
    if (args.priority !== undefined) p.priority_id = await resolver.priorityId(args.priority);
    if (args.assigned_to !== undefined) p.assigned_to_id = await resolver.assigneeId(args.assigned_to, await projectId());
    if (args.parent_issue_id !== undefined) p.parent_issue_id = args.parent_issue_id ?? "";
    if (args.start_date !== undefined) p.start_date = args.start_date ?? "";
    if (args.due_date !== undefined) p.due_date = args.due_date ?? "";
    if (args.estimated_hours !== undefined) p.estimated_hours = args.estimated_hours ?? "";
    if (args.done_ratio !== undefined) p.done_ratio = args.done_ratio;
    if (args.is_private !== undefined) p.is_private = args.is_private;
    if (args.custom_fields !== undefined) p.custom_fields = args.custom_fields;
    return p;
  }

  async function getIssue(id: number, include?: string): Promise<RawIssue> {
    const r = await client.get<{ issue?: RawIssue }>(`/issues/${id}.json`, { include });
    if (!r?.issue) throw new RedmineError("not_json", `Redmine から課題 #${id} を読めませんでした。`);
    return r.issue;
  }

  // ---------------------------------------------------------------- read tools

  server.registerTool(
    "redmine_get_current_user",
    {
      title: "接続確認 (自分のユーザー情報)",
      description: "APIキーのユーザー情報を返します。接続と認証の確認に使います。",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    run(async () => {
      const user = await client.ensureAuthenticated();
      return { redmine_url: client.baseUrl, user: stripSecrets(user) };
    }),
  );

  server.registerTool(
    "redmine_list_projects",
    {
      title: "プロジェクト一覧",
      description: "このユーザーから見えるプロジェクトの一覧 (ID・識別子・名前) を返します。",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(100).describe("最大件数 (1〜100)"),
        offset: z.number().int().min(0).default(0).describe("読み飛ばす件数"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    run(async ({ limit, offset }: { limit: number; offset: number }) => {
      type P = { id: number; name: string; identifier: string; parent?: { id: number; name: string }; status?: number; description?: string | null };
      const r = await client.get<{ projects?: P[]; total_count?: number; offset?: number; limit?: number }>("/projects.json", { limit, offset });
      const projects = (r?.projects ?? []).map((p) => ({
        id: p.id,
        identifier: p.identifier,
        name: p.name,
        parent: p.parent ?? null,
        description: p.description ?? null,
      }));
      return page(projects, r?.total_count, offset, limit, "projects");
    }),
  );

  server.registerTool(
    "redmine_get_metadata",
    {
      title: "トラッカー・ステータス・優先度",
      description: "課題の作成・更新で使えるトラッカー、ステータス、優先度の名前とIDを返します。",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    run(async () => {
      resolver.invalidate("trackers");
      resolver.invalidate("statuses");
      resolver.invalidate("priorities");
      const [trackers, statuses, priorities] = await Promise.all([resolver.trackers(), resolver.statuses(), resolver.priorities()]);
      return { trackers, statuses, priorities };
    }),
  );

  server.registerTool(
    "redmine_list_project_members",
    {
      title: "プロジェクトのメンバー",
      description: "プロジェクトのメンバー (担当者にできるユーザーとグループ) を返します。",
      inputSchema: {
        project: nameOrId.describe("プロジェクトのID、識別子、または名前"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    run(async ({ project }: { project: string | number }) => {
      const projectId = await resolver.projectId(project);
      resolver.invalidate(`members:${projectId}`);
      return { project_id: projectId, members: await resolver.members(projectId) };
    }),
  );

  server.registerTool(
    "redmine_list_issues",
    {
      title: "課題一覧",
      description: "条件に合う課題の一覧を返します。既定は未完了の課題を更新日の新しい順に25件です。",
      inputSchema: {
        project: nameOrId.optional().describe("プロジェクトのID、識別子、または名前。省略時は見えるすべてのプロジェクト"),
        include_subprojects: z.boolean().default(true).describe("サブプロジェクトの課題も含めるか (project 指定時のみ)"),
        status: nameOrId
          .optional()
          .describe('"open" (未完了・既定)、"closed" (完了)、"all" (すべて)、またはステータス名かID'),
        assigned_to: nameOrId.optional().describe('"me"、ユーザーID、またはメンバー名 (名前のときは project も指定)'),
        tracker: nameOrId.optional().describe("トラッカー名かID"),
        subject_contains: z.string().trim().min(1).optional().describe("件名に含まれる文字列"),
        updated_after: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}Z)?$/, "YYYY-MM-DD か YYYY-MM-DDTHH:MM:SSZ で指定してください")
          .optional()
          .describe("この日時以降に更新された課題だけ (YYYY-MM-DD か YYYY-MM-DDTHH:MM:SSZ)"),
        sort: z
          .string()
          .regex(/^[a-z0-9_.]+(:(asc|desc))?(,[a-z0-9_.]+(:(asc|desc))?)*$/i, "例: updated_on:desc や priority:desc,id")
          .default("updated_on:desc")
          .describe("並び順 (例: updated_on:desc, due_date, priority:desc,id)"),
        limit: z.number().int().min(1).max(100).default(25).describe("最大件数 (1〜100)"),
        offset: z.number().int().min(0).default(0).describe("読み飛ばす件数"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    run(
      async (args: {
        project?: string | number;
        include_subprojects: boolean;
        status?: string | number;
        assigned_to?: string | number;
        tracker?: string | number;
        subject_contains?: string;
        updated_after?: string;
        sort: string;
        limit: number;
        offset: number;
      }) => {
        const projectId = args.project !== undefined ? await resolver.projectId(args.project) : undefined;
        const query: Record<string, string | number | undefined> = {
          project_id: projectId,
          subproject_id: projectId !== undefined && !args.include_subprojects ? "!*" : undefined,
          status_id: await resolver.statusFilter(args.status),
          assigned_to_id: await resolver.assigneeFilter(args.assigned_to, projectId),
          tracker_id: args.tracker !== undefined ? await resolver.trackerId(args.tracker) : undefined,
          subject: args.subject_contains !== undefined ? `~${args.subject_contains}` : undefined,
          updated_on: args.updated_after !== undefined ? `>=${args.updated_after}` : undefined,
          sort: args.sort,
          limit: args.limit,
          offset: args.offset,
        };
        const r = await client.get<{ issues?: RawIssue[]; total_count?: number }>("/issues.json", query);
        const issues = (r?.issues ?? []).map((i) => summarizeIssue(i, (id) => client.issueUrl(id)));
        return page(issues, r?.total_count, args.offset, args.limit, "issues");
      },
    ),
  );

  server.registerTool(
    "redmine_get_issue",
    {
      title: "課題の詳細",
      description: "課題1件の詳細を返します。既定でコメントと変更履歴 (journals) も含みます。",
      inputSchema: {
        issue_id: idSchema.describe("課題番号"),
        include_journals: z.boolean().default(true).describe("コメントと変更履歴を含めるか"),
        include_children: z.boolean().default(false).describe("子課題を含めるか"),
        include_relations: z.boolean().default(false).describe("関連する課題を含めるか"),
        include_attachments: z.boolean().default(false).describe("添付ファイルの情報を含めるか"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    run(
      async (args: {
        issue_id: number;
        include_journals: boolean;
        include_children: boolean;
        include_relations: boolean;
        include_attachments: boolean;
      }) => {
        const include = [
          args.include_journals && "journals",
          args.include_children && "children",
          args.include_relations && "relations",
          args.include_attachments && "attachments",
        ]
          .filter(Boolean)
          .join(",");
        const issue = await getIssue(args.issue_id, include || undefined);
        return detailIssue(issue, (id) => client.issueUrl(id));
      },
    ),
  );

  // ---------------------------------------------------------------- write tools

  server.registerTool(
    "redmine_create_issue",
    {
      title: "課題を作成",
      description: "課題を1件作成し、Redmine が保存した内容を返します。",
      inputSchema: {
        project: nameOrId.describe("プロジェクトのID、識別子、または名前"),
        subject: z.string().trim().min(1).max(255).describe("件名"),
        ...issueFields,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    run(async (args: IssueFieldArgs & { project: string | number; subject: string }) => {
      const projectId = await resolver.projectId(args.project);
      const fields = await buildPayload(args, async () => projectId);
      const payload = { project_id: projectId, subject: args.subject, ...fields };
      const r = await client.post<{ issue?: RawIssue }>("/issues.json", { issue: payload });
      if (!r?.issue?.id) {
        throw new RedmineError("not_json", "課題は作成された可能性がありますが、Redmine の応答に課題番号がありませんでした。一覧で確認してください。");
      }
      const issue = r.issue;
      return {
        created: true,
        issue_id: issue.id,
        url: client.issueUrl(issue.id),
        warnings: notApplied(payload, issue),
        issue: detailIssue(issue, (id) => client.issueUrl(id)),
      };
    }),
  );

  server.registerTool(
    "redmine_update_issue",
    {
      title: "課題を更新",
      description: "課題の項目を変更します。notes を付けるとコメントとして残ります。指定しない項目は変わりません。",
      inputSchema: {
        issue_id: idSchema.describe("課題番号"),
        project: nameOrId.optional().describe("別のプロジェクトへ移す場合の移動先"),
        subject: z.string().trim().min(1).max(255).optional().describe("件名"),
        ...issueFields,
        notes: z.string().trim().min(1).optional().describe("この更新に付けるコメント"),
        private_notes: z.boolean().optional().describe("コメントをプライベートにするか"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    run(
      async (
        args: IssueFieldArgs & {
          issue_id: number;
          project?: string | number;
          subject?: string;
          notes?: string;
          private_notes?: boolean;
        },
      ) => {
        let currentProjectId: number | undefined;
        const targetProjectId = args.project !== undefined ? await resolver.projectId(args.project) : undefined;
        const projectIdForMembers = async () => {
          if (targetProjectId !== undefined) return targetProjectId;
          if (currentProjectId === undefined) {
            const current = await getIssue(args.issue_id);
            if (!current.project?.id) throw new RedmineError("not_json", `課題 #${args.issue_id} のプロジェクトが分かりませんでした。`);
            currentProjectId = current.project.id;
          }
          return currentProjectId;
        };
        const payload: Payload = await buildPayload(args, projectIdForMembers);
        if (targetProjectId !== undefined) payload.project_id = targetProjectId;
        if (args.subject !== undefined) payload.subject = args.subject;
        if (args.notes !== undefined) payload.notes = args.notes;
        if (args.private_notes !== undefined) payload.private_notes = args.private_notes;
        if (Object.keys(payload).length === 0) {
          throw new ResolveError("変更する項目がありません。subject や status、notes などを指定してください。");
        }
        if (args.private_notes !== undefined && args.notes === undefined) {
          throw new ResolveError("private_notes は notes と一緒に指定してください。");
        }
        await client.put(`/issues/${args.issue_id}.json`, { issue: payload });
        const issue = await getIssue(args.issue_id);
        return {
          updated: true,
          issue_id: args.issue_id,
          url: client.issueUrl(args.issue_id),
          warnings: notApplied(payload, issue),
          issue: detailIssue(issue, (id) => client.issueUrl(id)),
        };
      },
    ),
  );

  server.registerTool(
    "redmine_add_comment",
    {
      title: "コメントを追加",
      description: "課題にコメント (注記) を追加します。項目は変更しません。",
      inputSchema: {
        issue_id: idSchema.describe("課題番号"),
        notes: z.string().trim().min(1).describe("コメント本文 (Redmine の書式: Markdown か Textile)"),
        private_notes: z.boolean().default(false).describe("プライベートコメントにするか"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    run(async (args: { issue_id: number; notes: string; private_notes: boolean }) => {
      const me = await client.ensureAuthenticated();
      const payload: Payload = { notes: args.notes };
      if (args.private_notes) payload.private_notes = true;
      await client.put(`/issues/${args.issue_id}.json`, { issue: payload });
      const issue = await getIssue(args.issue_id, "journals");
      const mine = (issue.journals ?? []).filter((j: RawJournal) => j.user?.id === me.id && normText(j.notes) === normText(args.notes));
      const journal = mine.at(-1);
      return {
        commented: Boolean(journal),
        issue_id: args.issue_id,
        url: journal ? `${client.issueUrl(args.issue_id)}#change-${journal.id}` : client.issueUrl(args.issue_id),
        journal_id: journal?.id ?? null,
        warnings: journal ? [] : ["Redmine は更新を受け付けましたが、追加したコメントが履歴に見つかりませんでした。課題を開いて確認してください。"],
      };
    }),
  );

  return server;
}

function page<T>(items: T[], total: number | undefined, offset: number, limit: number, key: string) {
  const totalCount = total ?? items.length;
  const next = offset + items.length < totalCount && items.length > 0 ? offset + items.length : null;
  return { total_count: totalCount, offset, limit, returned: items.length, next_offset: next, [key]: items };
}

function normText(s: string | null | undefined): string {
  return (s ?? "").replace(/\r\n?/g, "\n").trim();
}

/**
 * Redmine silently ignores attributes the user may not set (workflow, field permissions, read-only
 * fields). Compare what was asked with what was saved so the caller is not told "done" by mistake.
 */
export function notApplied(payload: Payload, issue: RawIssue): string[] {
  const warnings: string[] = [];
  const check = (wanted: unknown, actual: unknown, label: string, show?: string) => {
    if (wanted === undefined) return;
    const w = wanted === "" ? null : wanted;
    const a = actual === undefined ? null : actual;
    if (w !== a) {
      warnings.push(
        `${label} が反映されていません (指定: ${w === null ? "空" : String(w)} / 保存された値: ${a === null ? "空" : (show ?? String(a))})。権限やワークフローで変更できない可能性があります。`,
      );
    }
  };
  check(payload.project_id, issue.project?.id, "プロジェクト", issue.project?.name);
  check(payload.tracker_id, issue.tracker?.id, "トラッカー", issue.tracker?.name);
  check(payload.status_id, issue.status?.id, "ステータス", issue.status?.name);
  check(payload.priority_id, issue.priority?.id, "優先度", issue.priority?.name);
  check(payload.assigned_to_id, issue.assigned_to?.id ?? null, "担当者", issue.assigned_to?.name);
  check(payload.parent_issue_id, issue.parent?.id ?? null, "親課題");
  check(payload.subject, issue.subject, "件名");
  check(payload.start_date, issue.start_date ?? null, "開始日");
  check(payload.due_date, issue.due_date ?? null, "期日");
  check(payload.estimated_hours === "" ? "" : (payload.estimated_hours as number | undefined),
    issue.estimated_hours ?? null,
    "予定工数",
  );
  check(payload.done_ratio, issue.done_ratio, "進捗率");
  check(payload.is_private, issue.is_private, "プライベート");
  if (payload.description !== undefined) {
    const wanted = normText(payload.description as string);
    if (wanted !== normText(issue.description)) warnings.push("説明が指定どおりに保存されていません。権限で変更できない可能性があります。");
  }
  if (payload.custom_fields !== undefined && Array.isArray(issue.custom_fields)) {
    const saved = new Map((issue.custom_fields as { id: number; value?: unknown }[]).map((c) => [c.id, c.value]));
    for (const cf of payload.custom_fields as { id: number; value: string | string[] }[]) {
      if (!saved.has(cf.id)) {
        warnings.push(`カスタムフィールド ${cf.id} が課題にありません。このトラッカーやプロジェクトでは使えない可能性があります。`);
        continue;
      }
      const a = saved.get(cf.id);
      const same = Array.isArray(cf.value)
        ? Array.isArray(a) && [...cf.value].sort().join("\u0000") === [...(a as string[])].map(String).sort().join("\u0000")
        : String(a ?? "") === cf.value;
      if (!same) warnings.push(`カスタムフィールド ${cf.id} が指定どおりに保存されていません (保存された値: ${JSON.stringify(a ?? null)})。`);
    }
  }
  return warnings;
}
