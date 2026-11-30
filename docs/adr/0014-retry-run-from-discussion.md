# 在所属讨论的父时间线提供重试运行

Multica 网页为每个 `failed` / `cancelled` Run 提供「重试运行」，Paseo 在 Run 所属讨论的父时间线用 `run-retry` 插件卡片提供同等入口（需 `session.subsession`），不限最新一次，成功后仍保留按钮。用户通过「重试运行 → 确认重试」二步操作调用 `POST /api/issues/{id}/rerun`，正文为 `{task_id: 源 Run ID}`。[网页按钮](https://github.com/multica-ai/multica/blob/33215cec572fd2a9859c702311dfb23b80bc8be5/packages/views/issues/components/retry-run-button.tsx#L15-L76)。

该接口无 `Idempotency-Key`，超时或 `5xx` 无法证明服务端未创建 Run，因此每次确认仅发 1 次请求、不自动重试，同一源 Run 在进程内防并发；结果不确定时提示先到 Multica 核对，不持久化重试记录或待核实状态。新建的独立 Run 继承源 Run 的智能体与触发／合并评论，交由串行同步发现，按 [ADR 0003](./0003-unique-run-display-ownership.md) 沿用评论归属落回同一讨论，无须新旧 Run 映射。[接口处理](https://github.com/multica-ai/multica/blob/33215cec572fd2a9859c702311dfb23b80bc8be5/server/internal/handler/task_lifecycle.go#L144-L277)、[新建与继承](https://github.com/multica-ai/multica/blob/33215cec572fd2a9859c702311dfb23b80bc8be5/server/internal/service/task.go#L6228-L6420)。

## 考虑过的替代方案

- **在 Run 子代理视图／位置标记加按钮**：两者使用宿主只读渲染，无公开按钮扩展点，沿用 [ADR 0011](./0011-run-as-provider-subagent.md) 的边界；自定义卡片使用公开 timeline renderer。[Renderer 契约](https://github.com/getpaseo/paseo/blob/1c00b365c9e0b74c1580eba33d905d693125ae21/packages/plugin/src/client/contracts.ts#L287-L292)。
- **用 timeline transformer 替换位置标记**：会破坏原生打开子代理所需的标记关联；保留 `toolCallId` 与静态标记，另发插件行。
- **Slash command**：入口离失败 Run 太远，不易发现；操作放在该 Run 对应的父时间线卡片中。
- **`/api/tasks/{id}/rerun`、`fresh` 或 CLI**：网页按钮使用 Issue 接口传入源 `task_id`；CLI `0.6.3` 仅有空 body 的旧 `issue rerun`（重跑当前负责人），没有本功能对应的源 Run 重试命令。[网页 API](https://github.com/multica-ai/multica/blob/33215cec572fd2a9859c702311dfb23b80bc8be5/packages/core/api/client.ts#L3519-L3524)、[旧 CLI 命令](https://github.com/multica-ai/multica/blob/18fa9f728a9e25f2465df2789631edb2a75442ad/server/cmd/multica/cmd_issue.go#L2946)。
- **自动重试或持久化待核实状态**：沿用 [ADR 0007](./0007-retry-comments-only-with-deduplication.md) 对副作用重放的取舍；本接口没有评论发送的幂等键，重复请求可能重复触发执行，交由用户核对后再次确认。[请求契约](https://github.com/multica-ai/multica/blob/33215cec572fd2a9859c702311dfb23b80bc8be5/server/internal/handler/task_lifecycle.go#L144-L277)。

## 影响与边界

- **显式远端副作用**：rerun 会先取消同 Issue、同智能体尚未开始的 `queued` / `dispatched` Run，`running` 不受影响；确认文案明示此后果。这是用户确认的远端操作，不改变纯关闭、归档、切换 profile 与数据重建不取消远端 Run 的约束（[ADR 0004](./0004-native-interrupt-stops-remote-run.md)）。[服务端取消范围](https://github.com/multica-ai/multica/blob/33215cec572fd2a9859c702311dfb23b80bc8be5/server/internal/service/task.go#L6228-L6420)。
- **刷新走串行同步队列**：成功后触发 `sync.reconcile()`（实现为 `SidebarSynchronizer.reconcile()`），刷新失败不影响 RPC 成功；不在队列外调用 `runs.discover`，以免提前消费排队 Run 的活跃→终态转变、丢弃 `settledRoots` 而漏掉所属讨论的无中断唤醒。
