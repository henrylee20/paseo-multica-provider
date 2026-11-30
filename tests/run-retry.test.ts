import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { afterEach, expect, it, vi } from "vitest";
import { runRetry, runStatusSchema } from "../shared/runs.js";
import type { AuthenticatedConnection } from "../server/connection.js";
import { createServerContribution } from "../server/contribute.js";
import { DiscussionLifecycle } from "../server/discussion-lifecycle.js";
import { RunRetries } from "../server/run-retry.js";
import { connectionState, issueSchema, StateStore, type IssueMapping } from "../server/state.js";
import { FakeServer } from "./support/fake-server.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const apiUrl = "https://multica.test";
const connectionKey = createHash("sha256").update(JSON.stringify([apiUrl, "user"])).digest("hex");
const input = { connectionKey, issueId: "issue/encoded", runId: "run/encoded", confirmed: true as const };

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "multica-retry-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const store = new StateStore(directory);
  await store.update(state => {
    const local = connectionState(state, connectionKey);
    local.issues[input.issueId] = issueSchema.parse({ remoteWorkspaceId: "workspace", workspaceId: "native", cwd: directory, title: "Issue", description: "",
      runs: { [input.runId]: { agentId: "agent", agentName: "Agent", status: "failed", ownerRootId: "main", coalescedCommentIds: [], supplementCommentIds: [] } } });
  });
  const controller = new AbortController();
  const assertCurrent = vi.fn(async () => { if (controller.signal.aborted) throw new Error("private context"); });
  const connection: AuthenticatedConnection = { apiUrl, connectionKey, token: "secret-token", userId: "user", signal: controller.signal, assertCurrent };
  const resolve = vi.fn(async () => connection);
  const lifecycle = new DiscussionLifecycle();
  const refresh = vi.fn(async () => {});
  const remote = { status: 202, body: JSON.stringify({ id: "new-run" }), network: false,
    beforeWorkspaces: undefined as (() => Promise<void>) | undefined, beforePost: undefined as (() => Promise<void>) | undefined };
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/me")) return Response.json({ id: "user" });
    if (url.endsWith("/api/workspaces")) { await remote.beforeWorkspaces?.(); return Response.json([{ id: "workspace", slug: "product", name: "Product" }]); }
    if (url === `${apiUrl}/api/issues/issue%2Fencoded/rerun` && init?.method === "POST") {
      await remote.beforePost?.();
      if (remote.network) throw new Error("secret-token response lost");
      return new Response(remote.body, { status: remote.status });
    }
    throw new Error(`Unexpected remote read: ${url}`);
  });
  vi.stubGlobal("fetch", fetch);
  return { directory, store, connection, resolve, controller, assertCurrent, lifecycle, refresh, remote, fetch,
    retries: new RunRetries(store, resolve, lifecycle, refresh),
    posts: () => fetch.mock.calls.filter(([, init]) => init?.method === "POST"),
    change: (change: (issue: IssueMapping) => void) => store.update(state => change(state.connections[connectionKey].issues[input.issueId])),
  };
}

it.each(["failed", "cancelled"] as const)("retries a %s Run once with the issue endpoint and keeps its source state intact", async status => {
  const f = await fixture();
  await f.change(issue => { issue.runs[input.runId].status = status; });
  const before = await readFile(join(f.directory, "state.json"), "utf8");
  expect(await f.retries.retry(input)).toEqual({ runId: "new-run" });
  expect(f.posts()).toHaveLength(1);
  const [url, request] = f.posts()[0];
  expect(url).toBe(`${apiUrl}/api/issues/issue%2Fencoded/rerun`);
  expect(request).toMatchObject({ method: "POST", redirect: "error", headers: { Authorization: "Bearer secret-token", "X-Workspace-Slug": "product", "Content-Type": "application/json" } });
  expect(JSON.parse(request!.body as string)).toEqual({ task_id: input.runId });
  expect(new Headers(request!.headers).has("Idempotency-Key")).toBe(false);
  expect(request!.signal).toBeInstanceOf(AbortSignal);
  f.controller.abort(); expect(request!.signal!.aborted).toBe(true);
  expect(f.refresh).toHaveBeenCalledExactlyOnceWith();
  expect(await readFile(join(f.directory, "state.json"), "utf8")).toBe(before);
});

it.each(["sync", "async"])("keeps retry acceptance when the refresh callback fails (%s)", async mode => {
  const f = await fixture();
  if (mode === "sync") f.refresh.mockImplementation(() => { throw new Error("refresh unavailable"); });
  else f.refresh.mockRejectedValue(new Error("refresh unavailable"));
  await expect(f.retries.retry(input)).resolves.toEqual({ runId: "new-run" });
  expect(f.refresh).toHaveBeenCalledExactlyOnceWith();
  expect(f.posts()).toHaveLength(1);
});

it.each(["", "{}", "not JSON", '{"id":42}', "null"])("accepts success without a usable new Run ID: %j", async body => {
  const f = await fixture(); f.remote.body = body;
  expect(await f.retries.retry(input)).toEqual({ runId: null });
  expect(f.posts()).toHaveLength(1);
});

it.each(runStatusSchema.options.filter(status => status !== "failed" && status !== "cancelled"))("refuses a %s Run without sending a request", async status => {
  const f = await fixture(); await f.change(issue => { issue.runs[input.runId].status = status; });
  await expect(f.retries.retry(input)).rejects.toThrow("仅失败或已取消");
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.refresh).not.toHaveBeenCalled();
});

it.each(["unknown", "owner", "discussion", "archive", "workspace-hidden", "discussion-hidden", "held", "identity"])("rejects unavailable retry context (%s) before any request", async kind => {
  const f = await fixture();
  await f.change(issue => {
    if (kind === "unknown") delete issue.runs[input.runId];
    if (kind === "owner") delete issue.runs[input.runId].ownerRootId;
    if (kind === "discussion") issue.runs[input.runId].ownerRootId = "missing-thread";
    if (kind === "archive") issue.archiveReason = "filter_exit";
    if (kind === "workspace-hidden") issue.manualHidden.workspace = true;
    if (kind === "discussion-hidden") issue.manualHidden.discussions.push("main");
  });
  const release = kind === "held" ? await f.lifecycle.hold([{ ...input, rootId: "main" }]) : () => {};
  if (kind === "identity") f.connection.connectionKey = "other";
  try { await expect(f.retries.retry(input)).rejects.toThrow(); expect(f.fetch).not.toHaveBeenCalled(); expect(f.refresh).not.toHaveBeenCalled(); }
  finally { release(); }
});

it("rechecks local availability after resolving the Multica workspace", async () => {
  const f = await fixture();
  let release = () => {};
  f.remote.beforeWorkspaces = async () => { release = await f.lifecycle.hold([{ ...input, rootId: "main" }]); };
  try { await expect(f.retries.retry(input)).rejects.toThrow("归档"); expect(f.posts()).toEqual([]); expect(f.refresh).not.toHaveBeenCalled(); }
  finally { release(); }
});

it.each([
  [403, { reason_code: "invocation_not_allowed", error: "secret-token" }, "未重试：你没有该智能体的使用权限。"],
  [403, { reason_code: "other", error: "secret-token" }, "HTTP 403"],
  [400, { error: "secret-token" }, "HTTP 400"],
  [404, { error: "secret-token" }, "HTTP 404"],
  [500, { error: "secret-token" }, "重试结果未确认"],
  [503, { error: "secret-token" }, "重试结果未确认"],
] as const)("reports HTTP %s safely and never retries", async (status, body, message) => {
  const f = await fixture(); f.remote.status = status; f.remote.body = JSON.stringify(body);
  const error = await f.retries.retry(input).catch(error => error as Error);
  expect(error).toBeInstanceOf(Error);
  if (!(error instanceof Error)) throw new Error("Expected a retry failure");
  expect(error.message).toContain(message); expect(error.message).not.toContain("secret-token");
  if (status >= 500) expect(error.message).toContain("请先在 Multica 核对是否已出现新的 Run，再决定是否重试");
  expect(f.posts()).toHaveLength(1); expect(f.refresh).not.toHaveBeenCalled();
});

it("reports a network failure as unconfirmed and never replays it", async () => {
  const f = await fixture(); f.remote.network = true;
  await expect(f.retries.retry(input)).rejects.toThrow("请先在 Multica 核对是否已出现新的 Run，再决定是否重试");
  expect(f.posts()).toHaveLength(1); expect(f.refresh).not.toHaveBeenCalled();
});

it("uses a ten-second timeout and treats an aborted request as unconfirmed without replay", async () => {
  const f = await fixture();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new DOMException("timeout", "TimeoutError")));
  f.fetch.mockImplementation(async (_url, init) => {
    if (init?.method !== "POST") return Response.json([{ id: "workspace", slug: "product", name: "Product" }]);
    init.signal!.throwIfAborted();
    throw new Error("Expected aborted signal");
  });
  await expect(f.retries.retry(input)).rejects.toThrow("重试结果未确认");
  expect(timeout).toHaveBeenLastCalledWith(10_000);
  expect(f.posts()).toHaveLength(1);
  expect(f.refresh).not.toHaveBeenCalled();
});

it("rejects concurrent confirmations for the same source Run, then permits another explicit confirmation", async () => {
  const f = await fixture();
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; }), arrived = new Promise<void>(resolve => { entered = resolve; });
  f.remote.beforePost = async () => { entered(); await blocked; };
  const first = f.retries.retry(input);
  try {
    await arrived;
    await expect(f.retries.retry(input)).rejects.toThrow("正在提交");
    expect(f.posts()).toHaveLength(1);
  } finally { release(); }
  await expect(first).resolves.toEqual({ runId: "new-run" });
  await expect(f.retries.retry(input)).resolves.toEqual({ runId: "new-run" });
  expect(f.posts()).toHaveLength(2);
});

it.each(["before", "after"])("checks identity %s sending the retry request", async phase => {
  const f = await fixture();
  if (phase === "before") f.remote.beforeWorkspaces = async () => { f.controller.abort(); };
  else f.remote.beforePost = async () => { f.controller.abort(); };
  await expect(f.retries.retry(input)).rejects.toThrow(phase === "after" ? "重试结果未确认" : "private context");
  expect(f.posts()).toHaveLength(phase === "after" ? 1 : 0);
  expect(f.refresh).not.toHaveBeenCalled();
});

it("registers run.retry through the public contribution and requires explicit confirmation", async () => {
  const f = await fixture();
  const server = new FakeServer();
  const dispose = createServerContribution({ homeDirectory: f.directory, workingDirectory: f.directory, stateDirectory: f.directory,
    environment: { MULTICA_SERVER_URL: apiUrl, MULTICA_TOKEN: "secret-token" } })(server.context);
  cleanup.push(dispose);
  const paseo = {} as PaseoApi;
  await expect(server.rpc(runRetry, { ...input, confirmed: false } as unknown as typeof input, paseo)).rejects.toThrow();
  expect(f.posts()).toEqual([]);
  await expect(server.rpc(runRetry, input, paseo)).resolves.toEqual({ runId: "new-run" });
  expect(f.posts()).toHaveLength(1);
});

it("rejects the public RPC during profile cleanup before any remote request", async () => {
  const f = await fixture();
  await f.store.update(state => { state.owner = { profile: "previous" }; });
  const server = new FakeServer();
  cleanup.push(createServerContribution({ homeDirectory: f.directory, workingDirectory: f.directory, stateDirectory: f.directory,
    environment: { MULTICA_SERVER_URL: apiUrl, MULTICA_TOKEN: "secret-token" } })(server.context));
  await expect(server.rpc(runRetry, input, {} as PaseoApi)).rejects.toThrow("正在清理旧 profile");
  expect(f.fetch).not.toHaveBeenCalled();
});
