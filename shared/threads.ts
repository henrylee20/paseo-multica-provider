import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const threadAddress = z.object({ connectionKey: z.string(), issueId: z.string(), rootId: z.string() });
export const commentDividerSchema = z.object({});
export const threadSummarySchema = threadAddress.extend({ title: z.string() });
export const threadOpen = defineRpc({ name: "thread.open", input: threadAddress, output: z.object({
  status: z.enum(["ready", "cached", "unavailable"]), message: z.string().optional(),
}) });

export const discussionList = defineRpc({ name: "discussion.list", input: z.object({ workspaceId: z.string() }), output: z.object({
  identifier: z.string().optional(), hiddenCount: z.number().int().nonnegative(),
  threads: z.array(z.object({ rootId: z.string(), title: z.string(), agentId: z.string().optional(), lastActivityAt: z.string().optional(),
    commentCount: z.number().int().nonnegative().optional(),
    running: z.boolean(), pendingAskuser: z.boolean() })),
}).nullable() });

export const commentEventSchema = threadAddress.extend({
  recordId: z.string(), commentId: z.string(), category: z.enum(["system", "correction", "deletion", "source"]),
  text: z.string(), truncated: z.boolean(), sourceCreatedAt: z.string().optional(), sourceUpdatedAt: z.string().optional(),
});
export const commentEventDetail = defineRpc({ name: "thread.event", input: threadAddress.extend({ recordId: z.string() }), output: z.object({ text: z.string() }) });
