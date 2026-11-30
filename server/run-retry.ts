import type { RunRetryInput } from "../shared/runs.js";
import type { AuthenticatedConnection } from "./connection.js";
import type { DiscussionLifecycle } from "./discussion-lifecycle.js";
import { workspaces as readWorkspaces } from "./multica-api.js";
import type { IssueMapping, StateStore } from "./state.js";

const unconfirmed = "重试结果未确认（网络、服务端或登录上下文已变化）；请先在 Multica 核对是否已出现新的 Run，再决定是否重试。";

/** Rerun has no idempotency key: one request per confirmation, never replayed. */
export class RunRetries {
  private readonly pending = new Set<string>();
  constructor(private readonly store: StateStore, private readonly connection: () => Promise<AuthenticatedConnection>,
    private readonly lifecycle: DiscussionLifecycle, private readonly refresh: () => void | Promise<void>) {}

  async retry(input: RunRetryInput) {
    const key = JSON.stringify([input.connectionKey, input.runId]);
    if (this.pending.has(key)) throw new Error("此 Run 的重试请求正在提交，请等待结果。");
    this.pending.add(key);
    try { return await this.retryRun(input); }
    finally { this.pending.delete(key); }
  }

  private actionable(input: RunRetryInput, issue: IssueMapping | undefined) {
    const run = issue?.runs[input.runId];
    if (!issue || !run?.ownerRootId || run.ownerRootId !== "main" && !issue.threads[run.ownerRootId]) throw new Error("Run 或所属讨论不可用。");
    if (run.status !== "failed" && run.status !== "cancelled") throw new Error("仅失败或已取消的 Run 可以重试。");
    if (issue.archiveReason || issue.manualHidden.workspace || issue.manualHidden.discussions.includes(run.ownerRootId)
      || this.lifecycle.unavailable({ connectionKey: input.connectionKey, issueId: input.issueId, rootId: run.ownerRootId }))
      throw new Error("讨论已归档或正在归档，无法重试运行。");
    return issue;
  }

  private async retryRun(input: RunRetryInput) {
    const connection = await this.connection();
    if (connection.connectionKey !== input.connectionKey) throw new Error("登录身份已变化；请连接原 Multica 身份。");
    const issue = this.actionable(input, (await this.store.read()).connections[input.connectionKey]?.issues[input.issueId]);
    const workspace = (await readWorkspaces(connection)).find(item => item.id === issue.remoteWorkspaceId);
    if (!workspace) throw new Error("原 Multica 工作区不可用。");
    await connection.assertCurrent?.();
    this.actionable(input, (await this.store.read()).connections[input.connectionKey]?.issues[input.issueId]);
    let response: Response | undefined;
    let body: { id?: unknown; reason_code?: unknown } | null = null;
    try {
      response = await fetch(`${connection.apiUrl}/api/issues/${encodeURIComponent(input.issueId)}/rerun`, {
        method: "POST", headers: { Authorization: `Bearer ${connection.token}`, "X-Workspace-Slug": workspace.slug, "Content-Type": "application/json" },
        body: JSON.stringify({ task_id: input.runId }), redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(connection.signal ? [connection.signal] : [])]),
      });
      const text = await response.text();
      try { body = JSON.parse(text); } catch { /* Success does not require a response ID or JSON body. */ }
      await connection.assertCurrent?.();
    } catch { throw new Error(unconfirmed); }
    finally { await response?.body?.cancel().catch(() => {}); }
    if (response.status >= 500) throw new Error(unconfirmed);
    if (response.status === 403 && body?.reason_code === "invocation_not_allowed") throw new Error("未重试：你没有该智能体的使用权限。");
    if (!response.ok) throw new Error(`服务端拒绝重试（HTTP ${response.status}，例如智能体已归档或无可用运行时），请在 Multica 核对。`);
    // The serial sync pass owns discovery and terminal wakeups; refresh failure cannot undo acceptance.
    void Promise.resolve().then(() => this.refresh()).catch(() => {});
    return { runId: typeof body?.id === "string" && body.id ? body.id : null };
  }
}
