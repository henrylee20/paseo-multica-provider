import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AttachmentCache, attachmentFilename, localAttachment } from "../server/attachment-cache.js";
import type { AuthenticatedConnection } from "../server/connection.js";
import { connectionState, issueSchema, StateStore } from "../server/state.js";

const cleanup: Array<() => void | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
const address = { connectionKey: "connection", issueId: "issue" };
const file = (overrides = {}) => ({ id: randomUUID(), filename: "笔记 #1% (2):12.md", content_type: "text/markdown", size_bytes: 100, issue_id: "issue", ...overrides });
const pause = () => new Promise(resolve => setTimeout(resolve, 50));
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "multica-attachment-cache-")), cwd = join(home, "issue");
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  await mkdir(cwd);
  const store = new StateStore(join(home, "state"));
  await store.update(state => {
    connectionState(state, address.connectionKey).issues.issue = issueSchema.parse({ remoteWorkspaceId: "remote", workspaceId: "native", cwd, title: "Issue", description: "" });
  });
  const requests: string[] = [];
  const remote = { current: true, download: ((_id: string, response: ServerResponse) => { response.end("# 附件内容\n"); }) as (id: string, response: ServerResponse) => void | Promise<void> };
  const http = createServer(async (request, response) => {
    const id = request.url!.split("/")[3];
    requests.push(id);
    expect(request.headers.authorization).toBe("Bearer synthetic-cache-secret");
    await remote.download(id, response);
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const connection: AuthenticatedConnection = { apiUrl: `http://127.0.0.1:${(http.address() as { port: number }).port}`, token: "synthetic-cache-secret", connectionKey: address.connectionKey, userId: "me",
    assertCurrent: async () => { if (!remote.current) throw new Error("Identity changed"); } };
  const cache = new AttachmentCache(store);
  cleanup.push(() => cache.reset());
  const path = (attachment: ReturnType<typeof file>) => join(cwd, localAttachment(attachment, "issue")!.path);
  return { home, cwd, store, remote, requests, cache, connection, path };
}

it.each([
  ["../../a\\b<>:\"|?*\x00\x1f\x7f.md", "_.._a_b__________.md"],
  ["  ...中文 # 100% (2):12.md  ", "中文 # 100% (2)_12.md"],
  ["", "attachment"], [".", "attachment"], ["..", "attachment"], ["  ...  ", "attachment"], [". .", "attachment"],
])("sanitizes filename %j without removing readable Unicode or Markdown punctuation", (name, expected) => {
  expect(attachmentFilename(name)).toBe(expected);
});

it("truncates a long UTF-8 stem on code point boundaries and preserves its extension", () => {
  const name = attachmentFilename("中文😀".repeat(60) + ".markdown");
  expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
  expect(name.endsWith(".markdown")).toBe(true);
  expect(name).not.toContain("�");
  expect(name.length).toBeLessThan(300);
  const tinyStem = attachmentFilename("中." + "a".repeat(198));
  expect(Buffer.byteLength(tinyStem)).toBe(200);
  expect(tinyStem).toBe("a." + "a".repeat(198));
});

it("encodes path segments once, including #, %, parentheses and a sanitized line-number suffix", () => {
  const attachment = file(), local = localAttachment(attachment, "issue")!;
  expect(local.path).toBe(`.multica/attachments/${attachment.id}/笔记 #1% (2)_12.md`);
  expect(local.href).toBe(`./.multica/attachments/${attachment.id}/%E7%AC%94%E8%AE%B0%20%231%25%20%282%29_12.md`);
  expect(decodeURIComponent(local.href)).toBe(`./${local.path}`);
});

const excluded = [
  { id: "../not-a-uuid" }, { filename: "" }, { filename: " " },
  { filename: "page.html" }, { filename: "page.HTM" }, { filename: "page.xhtml " }, { filename: "..html" },
  { content_type: "text/html; charset=utf-8" }, { content_type: "application/xhtml+xml" },
  { filename: "drawing.SVG" }, { filename: "..svg" }, { content_type: "image/svg+xml" },
  { filename: "askuser.json", content_type: "application/json; charset=utf-8" },
  { size_bytes: 10 * 1024 * 1024 + 1 }, { size_bytes: undefined }, { size_bytes: NaN }, { size_bytes: -1 },
  { issue_id: "other-issue" }, { filename: "document.pdf", content_type: "application/pdf" },
];
it.each(excluded)("excludes an attachment with %j from local links and downloads", overrides => {
  expect(localAttachment(file(overrides), "issue")).toBeUndefined();
});

it("accepts Markdown, plain text and raster images at the limit, including an unbound Issue", () => {
  for (const overrides of [{ filename: "README.md", content_type: "application/octet-stream" }, { filename: "data.json", content_type: "application/json" },
    { filename: "photo.png", content_type: " IMAGE/PNG; charset=binary " }])
    expect(localAttachment(file({ ...overrides, size_bytes: 10 * 1024 * 1024, issue_id: null }), "issue")).toBeDefined();
});

it("returns immediately, downloads only eligible files and atomically installs read-only content", async () => {
  const f = await fixture(), attachment = file(), target = f.path(attachment);
  const before = await readFile(join(f.store.directory, "state.json"), "utf8");
  expect(f.cache.ensure(f.connection, address, [...excluded.map(overrides => file(overrides)), attachment])).toBeUndefined();
  await expect.poll(() => readFile(target, "utf8")).toBe("# 附件内容\n");
  await f.cache.reset();
  expect(f.requests).toEqual([attachment.id]);
  expect((await stat(target)).mode & 0o777).toBe(0o444);
  expect((await stat(dirname(target))).mode & 0o777).toBe(0o700);
  expect(await readdir(dirname(target))).toEqual([attachmentFilename(attachment.filename)]);
  expect(await readFile(join(f.store.directory, "state.json"), "utf8")).toBe(before);
  f.cache.ensure(f.connection, address, [attachment]);
  await pause();
  expect(f.requests).toEqual([attachment.id]);
  await rm(target);
  f.cache.ensure(f.connection, address, [attachment]);
  await expect.poll(() => readFile(target, "utf8")).toBe("# 附件内容\n");
  expect(f.requests).toEqual([attachment.id, attachment.id]);
});

it("deduplicates queued and running IDs globally and limits downloads to two", async () => {
  const f = await fixture(), blocked = gate(), attachments = [file(), file(), file(), file()];
  let active = 0, peak = 0;
  f.remote.download = async (_id, response) => {
    peak = Math.max(peak, ++active);
    await blocked.promise;
    active--;
    response.end("downloaded");
  };
  f.cache.ensure(f.connection, address, attachments);
  f.cache.ensure(f.connection, address, attachments);
  try {
    await expect.poll(() => f.requests.length).toBe(2);
    expect(peak).toBe(2);
  } finally { blocked.release(); }
  for (const attachment of attachments) await expect.poll(() => readFile(f.path(attachment), "utf8")).toBe("downloaded");
  expect(new Set(f.requests).size).toBe(4);
  expect(f.requests).toHaveLength(4);
  expect(peak).toBe(2);
});

it.each([".multica", ".multica/attachments", "attachment-id"])("does not write through an existing %s symlink outside the Issue directory", async segment => {
  const f = await fixture(), attachment = file(), outside = join(f.home, "outside");
  await mkdir(outside);
  const link = join(f.cwd, segment === "attachment-id" ? `.multica/attachments/${attachment.id}` : segment);
  await mkdir(dirname(link), { recursive: true });
  await symlink(outside, link);
  f.cache.ensure(f.connection, address, [attachment]);
  await expect.poll(() => f.requests.length).toBe(1);
  await pause();
  await f.cache.reset();
  expect(await readdir(outside)).toEqual([]);
});

it.each(["length", "stream"])("rejects an oversized %s without leaving a partial file", async mode => {
  const f = await fixture(), attachment = file();
  f.remote.download = (_id, response) => {
    if (mode === "length") response.setHeader("Content-Length", 10 * 1024 * 1024 + 1);
    response.write(Buffer.alloc(10 * 1024 * 1024)); response.end("extra");
  };
  f.cache.ensure(f.connection, address, [attachment]);
  await expect.poll(() => f.requests.length).toBe(1);
  await pause();
  await f.cache.reset();
  await expect(stat(join(f.cwd, ".multica"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["identity", "connection-key", "removed", "moved"])("discards downloaded bytes when the %s changes", async change => {
  const f = await fixture(), attachment = file(), blocked = gate(), arrived = gate();
  f.remote.download = async (_id, response) => { arrived.release(); await blocked.promise; response.end("must not persist"); };
  f.cache.ensure(f.connection, address, [attachment]);
  try {
    await arrived.promise;
    if (change === "identity") f.remote.current = false;
    else if (change === "connection-key") f.connection.connectionKey = "other";
    else await f.store.update(state => {
      if (change === "removed") delete state.connections[address.connectionKey].issues.issue;
      else state.connections[address.connectionKey].issues.issue.cwd = join(f.home, "moved");
    });
  } finally { blocked.release(); }
  await pause();
  await f.cache.reset();
  await expect(stat(join(f.cwd, ".multica"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(f.home, "moved"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("reset aborts active streams, drops the queue and waits before allowing another ensure", async () => {
  const f = await fixture(), attachments = [file(), file(), file()], blocked = gate();
  f.remote.download = async (_id, response) => { response.write("prefix"); await blocked.promise; response.end("tail"); };
  f.cache.ensure(f.connection, address, attachments);
  await expect.poll(() => f.requests.length).toBe(2);
  try {
    const resetting = f.cache.reset();
    f.cache.ensure(f.connection, address, [file()]);
    await resetting;
    blocked.release();
    await pause();
    expect(f.requests).toHaveLength(2);
    await expect(stat(join(f.cwd, ".multica"))).rejects.toMatchObject({ code: "ENOENT" });
    f.remote.download = (_id, response) => { response.end("after reset"); };
    f.cache.ensure(f.connection, address, attachments);
    for (const attachment of attachments) await expect.poll(() => readFile(f.path(attachment), "utf8")).toBe("after reset");
  } finally { blocked.release(); }
});

it("pause aborts a download and keeps ensure disabled through reset until resumed", async () => {
  const f = await fixture(), attachment = file(), blocked = gate();
  f.remote.download = async (_id, response) => { response.write("prefix"); await blocked.promise; response.end("tail"); };
  f.cache.ensure(f.connection, address, [attachment]);
  await expect.poll(() => f.requests.length).toBe(1);
  try {
    await f.cache.pause();
    blocked.release();
    f.cache.ensure(f.connection, address, [attachment]);
    await f.cache.reset();
    f.cache.ensure(f.connection, address, [attachment]);
    await pause();
    expect(f.requests).toHaveLength(1);
    await expect(stat(join(f.cwd, ".multica"))).rejects.toMatchObject({ code: "ENOENT" });
    f.remote.download = (_id, response) => { response.end("resumed"); };
    f.cache.resume();
    f.cache.ensure(f.connection, address, [attachment]);
    await expect.poll(() => readFile(f.path(attachment), "utf8")).toBe("resumed");
  } finally { blocked.release(); }
});

it.each([401, 403, 404, 500])("backs off HTTP %i in memory and clears failures on reset", async status => {
  const f = await fixture(), attachment = file();
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  f.remote.download = (_id, response) => { response.statusCode = status; response.end("private error"); };
  f.cache.ensure(f.connection, address, [attachment]);
  await expect.poll(() => f.requests.length).toBe(1);
  await pause();
  f.cache.ensure(f.connection, address, [attachment]);
  await pause();
  expect(f.requests).toHaveLength(1);
  now += 5 * 60_000 - 1;
  f.cache.ensure(f.connection, address, [attachment]);
  await pause();
  expect(f.requests).toHaveLength(1);
  now += 2;
  f.cache.ensure(f.connection, address, [attachment]);
  if (status === 401 || status === 500) await expect.poll(() => f.requests.length).toBe(2);
  else { await pause(); expect(f.requests).toHaveLength(1); }
  await f.cache.reset();
  f.remote.download = (_id, response) => { response.end("retry"); };
  f.cache.ensure(f.connection, address, [attachment]);
  await expect.poll(() => readFile(f.path(attachment), "utf8")).toBe("retry");
});
