import { DataRebuild } from "./rebuild.js";
import { rebuildPreflight, rebuildStart, rebuildStatus } from "../shared/rebuild.js";
import { RunSynchronizer, sourceTime } from "./runs.js";
import { isActiveRun, runRetry } from "../shared/runs.js";
import { RunRetries } from "./run-retry.js";
import { RunDetails } from "./run-details.js";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContribution } from "@getpaseo/plugin/server";
import { multicaSettings, profileList, connectionStatus, syncBootstrap, workspaceList, workspaceEnable, workspaceRule, workspacePreview, workspaceCatalog, taskRuleSchema } from "../shared/contracts.js";
import { createConnectionResolver, listProfiles, type AuthenticatedConnection, type ConnectionDependencies, type ProfileListCache } from "./connection.js";
import { StateStore, importedIssues } from "./state.js";
import { SidebarSynchronizer } from "./sync.js";
import { connectNativeHost, type NativeHost } from "./native-host.js";
import { DiscussionMetadata } from "./discussion-metadata.js";
import { workspaceCatalogs } from "./catalogs.js";
import { workspaces as readWorkspaces } from "./multica-api.js";
import { createMulticaProvider } from "./provider.js";
import { DiscussionLifecycle } from "./discussion-lifecycle.js";
import { readText } from "./chunked-text.js";
import { readTaskDescription } from "../shared/description.js";
import { TaskDescriptions } from "./task-description.js";
import { projectionHistory, ThreadSynchronizer } from "./threads.js";
import { threadOpen, commentEventDetail, discussionList } from "../shared/threads.js";
import { ManualHiding } from "./hiding.js";
import { hiddenRestore } from "../shared/hiding.js";
import { StopCoordinator } from "./stops.js";
import { CommentDelivery } from "./delivery.js";
import { deliveryMentions } from "../shared/delivery.js";
import { attachmentPreview } from "../shared/attachments.js";
import { previewAttachment } from "./attachments.js";
import { AttachmentCache } from "./attachment-cache.js";
import { AskUsers } from "./askuser.js";
import { AskuserWakeups } from "./askuser-wakeup.js";
import { RunWakeups } from "./run-wakeup.js";
import { askuserObserve, askuserRead, askuserReopen, askuserSkip } from "../shared/askuser.js";

export interface ServerDependencies extends ConnectionDependencies {
  stateDirectory: string;
  connectHost: (paseoHome: string) => Promise<NativeHost>;
  syncIntervalMs: number;
  eventDebounceMs?: number;
  now: () => Date;
}

export function createServerContribution(dependencies: Partial<ServerDependencies> = {}): PluginServerContribution {
  return server => {
    const settings = server.registerSettings(multicaSettings);
    const connectionDependencies = { homeDirectory: dependencies.homeDirectory ?? homedir(),
      workingDirectory: dependencies.workingDirectory ?? process.cwd(), environment: dependencies.environment ?? process.env,
      currentProfile: async () => { const state = await settings.read(); return state.status === "ready" ? state.values.profile : undefined; } };
    const resolve = createConnectionResolver(connectionDependencies);
    const profileCache: ProfileListCache = new Map();
    server.handle(profileList, () => listProfiles(connectionDependencies, profileCache));
    server.handle(connectionStatus, async () => {
      const state = await settings.read();
      await store.observeProfile(state.status === "ready" ? state.values.profile : undefined);
      const local = await store.read();
      const connections = Object.values(local.connections);
      const issues = connections.flatMap(conn => Object.values(conn.issues));
      const details = { sync: synchronizer.status(), hidden: (await hiding.list()).objects,
        localData: { projects: connections.reduce((count, conn) => count + Object.values(conn.projects).filter(project => !project.removed).length, 0), issues: issues.length,
          discussions: issues.reduce((count, issue) => count + (issue.mainAgentId ? 1 : 0) + Object.values(issue.threads).filter(thread => thread.agentId).length, 0) } };
      if (state.status !== "ready") {
        resolve.invalidate();
        await askusers.connectionChanged();
        return { ...details, status: "invalid_settings", profile: "", source: { api: "none", credentials: "none", app: "none" },
        message: "Multica 插件设置无效，请重新选择 CLI profile。", loginCommand: "multica login" } as const;
      }
      return { ...await resolveStatus(state.values.profile), ...details };
    });
    async function connection(notifyIdentity = true, allowPendingPurge = false) {
      const state = await settings.read();
      if (state.status !== "ready") { resolve.invalidate(); if (notifyIdentity) await askusers.connectionChanged(); throw new Error("Multica settings unavailable"); }
      await store.observeProfile(state.values.profile);
      if (!allowPendingPurge) await synchronizer.assertNoPurge();
      let authenticated: AuthenticatedConnection | undefined;
      await (notifyIdentity ? resolveStatus : resolve)(state.values.profile, value => { authenticated = value; });
      if (!authenticated) throw new Error("Multica connection unavailable");
      return authenticated;
    }
    const environment = dependencies.environment ?? process.env;
    const owningHome = environment.PASEO_HOME ?? "";
    const store = new StateStore(dependencies.stateDirectory ?? join(owningHome || join(dependencies.homeDirectory ?? homedir(), ".paseo"), "multica-provider"));
    async function currentProfile() {
      const state = await settings.read();
      const profile = state.status === "ready" ? state.values.profile : undefined;
      await store.observeProfile(profile);
      return profile;
    }
    const watchedConnections = new WeakSet<AbortSignal>();
    const identityRefreshes = new Set<Promise<unknown>>();
    let resolvingIdentity = 0;
    let reconciledIdentity = 0;
    let shuttingDown = false;
    async function resolveStatus(profile: string, authenticated?: (connection: AuthenticatedConnection) => void) {
      const generation = ++resolvingIdentity;
      let context: AuthenticatedConnection | undefined;
      const status = await resolve(profile, value => { context = value; authenticated?.(value); });
      if (generation < reconciledIdentity || shuttingDown) return status;
      reconciledIdentity = generation;
      if (context?.signal && !watchedConnections.has(context.signal)) {
        const signal = context.signal;
        watchedConnections.add(signal);
        signal.addEventListener("abort", () => {
          if (shuttingDown) return;
          // Revocation also happens for same-account token rotation. Verify the
          // replacement identity before changing card permissions or collapse.
          const refresh = Promise.resolve().then(() => connection()).catch(() => {});
          identityRefreshes.add(refresh);
          void refresh.finally(() => { identityRefreshes.delete(refresh); });
        }, { once: true });
      }
      await askusers.connectionChanged(status.status === "ready" && status.connectionKey && status.user && !await synchronizer.purgePending() ? { connectionKey: status.connectionKey, userId: status.user.id } : undefined);
      return status;
    }
    const lifecycle = new DiscussionLifecycle();
    const askusers = new AskUsers(store, connection, lifecycle);
    server.handle(askuserObserve, input => askusers.observe(input));
    server.handle(askuserRead, input => askusers.read(input));
    const metadata = new DiscussionMetadata(store);
    const cache = new AttachmentCache(store);
    const threads = new ThreadSynchronizer(store, connection, metadata, askusers, cache);
    const wakeups = new AskuserWakeups(store, askusers, lifecycle, dependencies.now);
    const runWakeups = new RunWakeups(store, lifecycle, dependencies.now);
    server.handle(askuserReopen, async (input, context) => {
      await synchronizer.assertNoPurge();
      const card = await askusers.reopen(input, lifecycle);
      await synchronizer.withNativeHost(context.paseo, async host => {
        const current = await connection();
        if (current.connectionKey !== input.connectionKey) throw new Error("登录身份已变化；请连接原 Multica 身份。");
        await wakeups.reopen(current, card, host);
      });
      return card;
    });
    const hiding = new ManualHiding(store, lifecycle, metadata, () => synchronizer.purgePending());
    server.addHook("agent.archive.after", async ({ agent }) => { await hiding.archivedAgent(agent); });
    server.addHook("workspace.archive.after", async ({ workspace }) => { await hiding.archivedWorkspace(workspace.id); });
    const runs = new RunSynchronizer(store);
    const retries = new RunRetries(store, connection, lifecycle, () => synchronizer.reconcile());
    server.handle(runRetry, input => retries.retry(input));
    const runDetails = new RunDetails(store, connection);
    const stops = new StopCoordinator(store, connection, runs);
    server.handle(askuserSkip, input => askusers.skip(input, lifecycle));
    const deliveries = new CommentDelivery(store, connection, () => synchronizer.reconcile(), lifecycle,
      join(owningHome || join(dependencies.homeDirectory ?? homedir(), ".paseo"), "uploads"));
    threads.coordinateDeliveries(() => deliveries.waitForPosts());
    server.handle(deliveryMentions, async input => deliveries.mentions(input));
    server.handle(attachmentPreview, input => previewAttachment(store, connection, input));
    const descriptions = new TaskDescriptions(store);
    server.registerProvider(createMulticaProvider(store, threads, runs, stops, deliveries, descriptions, lifecycle, askusers, runDetails,
      () => { void synchronizer.reconcile().catch(() => {}); }, agentId => synchronizer.readNativeHost(async host => {
        const result = await host.listCommands(agentId);
        if (result?.error) throw new Error(result.error);
        return host;
      })));
    server.handle(readTaskDescription, async input => {
      // The host authenticates this RPC. Cached history belongs to its persisted
      // connection, even while the CLI is offline, logged out, or using another account.
      const issue = (await store.read()).connections[input.connectionKey]?.issues[input.issueId];
      if (!issue) throw new Error("Task description unavailable");
      return readText(issue.description, input);
    });
    server.handle(threadOpen, async input => threads.open(input));
    server.handle(discussionList, async ({ workspaceId }) => {
      // Like description.read, this observes cached mappings independently of the current CLI connection.
      const issue = Object.values((await store.read()).connections).flatMap(connection => Object.values(connection.issues))
        .find(issue => issue.workspaceId === workspaceId);
      if (!issue) return null;
      const activity = new Map<string, { time: bigint; value: string }>();
      for (const [commentId, rootId] of Object.entries(issue.commentRoots)) {
        const value = issue.commentCreatedAt[commentId], time = sourceTime(value);
        if (time !== undefined && (!activity.has(rootId) || time > activity.get(rootId)!.time)) activity.set(rootId, { time, value });
      }
      const hidden = new Set(issue.manualHidden.discussions);
      const threads = Object.entries(issue.threads).filter(([rootId]) => rootId !== "main" && !hidden.has(rootId)).map(([rootId, thread]) => ({
        rootId, title: thread.title, agentId: thread.agentId, lastActivityAt: activity.get(rootId)?.value,
        ...(thread.commentCount !== undefined ? { commentCount: thread.commentCount } : {}),
        running: Object.values(issue.runs).some(run => run.ownerRootId === rootId && isActiveRun(run.status)),
        pendingAskuser: Object.values(issue.askuserCards ?? {}).some(card => card.rootId === rootId && card.status === "pending" && !card.deleted),
      })).sort((a, b) => {
        const first = activity.get(a.rootId)?.time, second = activity.get(b.rootId)?.time;
        if (first !== second) return first === undefined ? 1 : second === undefined ? -1 : first > second ? -1 : 1;
        return a.title.localeCompare(b.title);
      });
      return { identifier: issue.overview?.identifier, threads, hiddenCount: [...hidden].filter(rootId => rootId !== "main").length };
    });
    server.handle(commentEventDetail, async input => {
      const issue = (await store.read()).connections[input.connectionKey]?.issues[input.issueId];
      const row = issue ? projectionHistory(issue, input.rootId)?.rows.find(row => row.id === input.recordId && row.role === "event") : undefined;
      if (!row) throw new Error("Comment event unavailable");
      return { text: row.text };
    });
    const synchronizer = new SidebarSynchronizer({ store, connection, lifecycle, metadata, currentProfile,
      invalidateConnection: () => resolve.invalidate(),
      drain: async () => {
        await deliveries.reset();
        await stops.close();
        await runDetails.reset();
        await threads.reset();
        await cache.reset();
        await wakeups.reset();
        await runWakeups.reset();
        await askusers.reset();
      },
      onCached: host => threads.reconcile(host),
      onIssue: async (connection, workspace, issueId, host) => {
        await descriptions.observe({ connectionKey: connection.connectionKey, issueId });
        await threads.discover(connection, workspace, issueId, host);
        const settled = await runs.discover(connection, workspace, issueId);
        await runDetails.refreshOpened();
        await wakeups.discover(connection, issueId, host);
        await runWakeups.discover(connection, issueId, host, settled);
      },
      connectHost: () => (dependencies.connectHost ?? connectNativeHost)(owningHome), intervalMs: dependencies.syncIntervalMs ?? 15_000, eventDebounceMs: dependencies.eventDebounceMs });
    let observedProfile: string | undefined;
    let settingsObserved = false;
    const observeSettings: Parameters<typeof settings.subscribe>[0] = async state => {
      if (shuttingDown) return;
      const first = !settingsObserved;
      settingsObserved = true;
      if (state.status === "ready") synchronizer.setIntervalMs(dependencies.syncIntervalMs ?? state.values.syncIntervalSeconds * 1_000);
      if (first) { observedProfile = state.status === "ready" ? state.values.profile : undefined; return; }
      if (state.status !== "ready") {
        resolve.invalidate(); await store.observeProfile(undefined); await askusers.connectionChanged(); return;
      }
      const changed = observedProfile !== state.values.profile;
      if (!changed) return;
      observedProfile = state.values.profile;
      resolve.invalidate();
      await store.observeProfile(state.values.profile);
      synchronizer.settingsChanged();
    };
    // Subscriptions report saves, resets and migrations; read the initial values separately.
    void settings.read().then(state => { if (!settingsObserved) return observeSettings(state); }).catch(() => {});
    const unsubscribeSettings = settings.subscribe(observeSettings);
    const rebuild = new DataRebuild(store, connection, synchronizer, lifecycle, runDetails, runs, cache);
    server.handle(rebuildPreflight, (input, context) => rebuild.preflight(input.connectionKey, context.paseo));
    server.handle(rebuildStart, (input, context) => rebuild.start(input.connectionKey, context.paseo, input.acknowledgedRunIds));
    server.handle(rebuildStatus, input => rebuild.status(input.connectionKey));
    server.handle(hiddenRestore, async (input, context) => {
      try {
        await synchronizer.assertNoPurge();
        await synchronizer.withNativeHost(context.paseo, host => hiding.restore(input, host));
        return { status: "ready" as const };
      }
      catch (error) { return { status: "unavailable" as const, message: error instanceof Error ? error.message : "隐藏对象恢复失败，请重试。" }; }
    });
    server.handle(syncBootstrap, async (_, context) => {
      // Backfill existing discussions once; imports write their own metadata.
      void metadata.mirror(context.paseo);
      try { await synchronizer.bootstrap(context.paseo); return { status: "ready" as const }; }
      catch { return { status: "unavailable" as const, message: "Multica 同步暂不可用，请检查 CLI 连接和 daemon。" }; }
    });
    server.handle(workspaceList, async () => {
      const context = await connection(true, true);
      const workspaces = await readWorkspaces(context);
      const local = await synchronizer.purgePending() ? undefined : (await store.read()).connections[context.connectionKey];
      return { connectionKey: context.connectionKey, workspaces: workspaces.map(workspace => ({
        id: workspace.id, name: workspace.name, enabled: local?.rules[workspace.id]?.enabled ?? false,
        rule: taskRuleSchema.parse(local?.rules[workspace.id] ?? {}), importedCount: importedIssues(local, workspace.id).length
      })) };
    });
    server.handle(workspacePreview, input => synchronizer.preview(input.workspaceId, input.rule, input.connectionKey));
    server.handle(workspaceEnable, async (input, context) => {
      try { await synchronizer.enable(context.paseo, input.workspaceId, input.enabled, input.connectionKey); return { status: "saved" as const, sync: synchronizer.status() }; }
      catch { return { status: "unavailable" as const, message: "Multica 工作区规则保存失败，请检查连接后重试。" }; }
    });
    server.handle(workspaceCatalog, async input => {
      const authenticated = await connection();
      if (input.connectionKey && input.connectionKey !== authenticated.connectionKey) throw new Error("Connection identity changed");
      const workspace = (await readWorkspaces(authenticated)).find(item => item.id === input.workspaceId);
      if (!workspace) throw new Error("Multica workspace unavailable");
      return workspaceCatalogs(authenticated, workspace);
    });
    server.handle(workspaceRule, async (input, context) => {
      try { await synchronizer.rule(context.paseo, input.workspaceId, input.rule, input.connectionKey); return { status: "saved" as const, sync: synchronizer.status() }; }
      catch { return { status: "unavailable" as const, message: "筛选规则保存失败，请检查连接后重试。" }; }
    });
    return async () => {
      shuttingDown = true;
      unsubscribeSettings();
      await Promise.allSettled(identityRefreshes);
      await rebuild.close();
      await deliveries.close();
      await synchronizer.close();
      await metadata.close();
      await stops.close();
      await threads.close();
      await cache.reset();
      await askusers.close();
      await runDetails.close();
      await runWakeups.reset();
      runs.close();
      descriptions.close();
    };
  };
}
