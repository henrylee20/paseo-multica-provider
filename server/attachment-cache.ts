import { randomUUID } from "node:crypto";
import { access, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { AttachmentDownloadError, downloadAttachment, previewKind } from "./attachments.js";
import type { AuthenticatedConnection } from "./connection.js";
import type { StateStore } from "./state.js";

const limit = 10 * 1024 * 1024;
type Attachment = { id?: string; filename?: string; content_type?: unknown; size_bytes?: number; issue_id?: string | null };
type Address = { connectionKey: string; issueId: string };

export function attachmentFilename(filename: string) {
  const name = filename.replace(/[/\\<>:"|?*\x00-\x1f\x7f]/g, "_").trim().replace(/^[.\s]+/u, "") || "attachment";
  if (Buffer.byteLength(name) <= 200) return name;
  const extension = extname(name);
  // An extension alone can exceed the limit; keep it only when it leaves room for a stem.
  const suffix = Buffer.byteLength(extension) < 200 ? extension : "";
  let stem = "";
  for (const point of suffix ? name.slice(0, -suffix.length) : name) {
    if (Buffer.byteLength(stem + point + suffix) > 200) break;
    stem += point;
  }
  return (stem || "attachment".slice(0, 200 - Buffer.byteLength(suffix))) + suffix;
}

/** Keep host-specific href encoding in one place; the host decodes each path once. */
export function attachmentPathSegment(segment: string) {
  return encodeURIComponent(segment).replace(/\(/g, "%28").replace(/\)/g, "%29");
}

export function localAttachment(attachment: Attachment, issueId: string) {
  if (!attachment.id || !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(attachment.id) || !attachment.filename?.trim()) return;
  const mimeType = typeof attachment.content_type === "string" ? attachment.content_type.split(";")[0].trim().toLowerCase() : "";
  const name = attachmentFilename(attachment.filename);
  if (attachment.filename === "askuser.json" && mimeType === "application/json") return;
  if (["text/html", "application/xhtml+xml"].includes(mimeType) || [attachment.filename.trim(), name].some(name => [".html", ".htm", ".xhtml"].includes(extname(name).toLowerCase()))) return;
  if ([attachment.filename.trim(), name].some(name => previewKind(mimeType, name) === "unsupported") || typeof attachment.size_bytes !== "number" || !Number.isFinite(attachment.size_bytes) || attachment.size_bytes < 0 || attachment.size_bytes > limit) return;
  if (attachment.issue_id != null && attachment.issue_id !== issueId) return;
  return { id: attachment.id, path: `.multica/attachments/${attachment.id}/${name}`,
    href: `./.multica/attachments/${attachmentPathSegment(attachment.id)}/${attachmentPathSegment(name)}` };
}

type Job = { connection: AuthenticatedConnection; address: Address; file: NonNullable<ReturnType<typeof localAttachment>>; signal: AbortSignal };

/** Best-effort files for opened discussions; the filesystem is the only success record. */
export class AttachmentCache {
  private controller = new AbortController();
  private queue: Job[] = [];
  private readonly pending = new Set<string>();
  private readonly running = new Set<Promise<void>>();
  private readonly failures = new Map<string, number>();
  private resetting?: Promise<void>;
  private paused = false;
  constructor(private readonly store: StateStore) {}

  ensure(connection: AuthenticatedConnection, address: Address, attachments: Attachment[]) {
    if (this.paused || this.resetting || connection.connectionKey !== address.connectionKey) return;
    for (const attachment of attachments) {
      const file = localAttachment(attachment, address.issueId);
      if (!file || this.pending.has(file.id) || (this.failures.get(file.id) ?? 0) > Date.now()) continue;
      this.pending.add(file.id);
      this.queue.push({ connection, address, file, signal: this.controller.signal });
    }
    this.pump();
  }

  private pump() {
    while (!this.resetting && this.queue.length && this.running.size < 2) {
      const job = this.queue.shift()!;
      const operation = this.download(job).catch(error => {
        if (!job.signal.aborted) this.failures.set(job.file.id,
          error instanceof AttachmentDownloadError && [403, 404].includes(error.status ?? 0) ? Infinity : Date.now() + 5 * 60_000);
      }).finally(() => {
        this.pending.delete(job.file.id);
        this.running.delete(operation);
        this.pump();
      });
      this.running.add(operation);
    }
  }

  private async download({ connection, address, file, signal }: Job) {
    const issue = (await this.store.read()).connections[address.connectionKey]?.issues[address.issueId];
    if (!issue) return;
    const cwd = issue.cwd, target = resolve(cwd, file.path), inside = relative(resolve(cwd), target);
    if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error("Attachment path outside Issue directory");
    signal.throwIfAborted();
    try { await access(target); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const { bytes } = await downloadAttachment(connection, file.id, { limit, overflow: "fail", signal });
    const assertWritable = async () => {
      signal.throwIfAborted();
      await connection.assertCurrent?.();
      const current = (await this.store.read()).connections[address.connectionKey]?.issues[address.issueId];
      signal.throwIfAborted();
      connection.signal?.throwIfAborted();
      if (connection.connectionKey !== address.connectionKey || current?.cwd !== cwd) throw new Error("Attachment mapping changed");
    };
    let temporary: string | undefined, installed = false;
    try {
      // Check each parent before descending so an existing symlink cannot redirect writes.
      for (const directory of [resolve(cwd, ".multica"), resolve(cwd, ".multica/attachments"), dirname(target)]) {
        await assertWritable();
        await mkdir(directory, { recursive: true, mode: 0o700 });
        if ((await lstat(directory)).isSymbolicLink()) throw new Error("Attachment directory is a symbolic link");
      }
      await assertWritable();
      temporary = resolve(dirname(target), `.${randomUUID()}.partial`);
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o444 });
      await assertWritable();
      await rename(temporary, target);
      temporary = undefined;
      installed = true;
      await assertWritable();
    } catch (error) {
      if (installed) await rm(target, { force: true });
      throw error;
    } finally { if (temporary) await rm(temporary, { force: true }); }
  }

  async pause() { this.paused = true; await this.reset(); }
  resume() { this.paused = false; }

  reset(): Promise<void> {
    if (this.resetting) return this.resetting;
    this.controller.abort();
    this.queue = [];
    return this.resetting = Promise.allSettled(this.running).then(() => {
      this.pending.clear();
      this.failures.clear();
      this.controller = new AbortController();
      this.resetting = undefined;
    });
  }
}
