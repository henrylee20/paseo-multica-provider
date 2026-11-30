import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { runRetry, type RunRetryCardData } from "../shared/runs.js";
import { RuleButton } from "./ui-kit.js";

export function RunRetry({ item: { data }, theme }: PluginTimelineItemProps<RunRetryCardData>) {
  const retry = useRpc(runRetry);
  const [confirm, setConfirm] = useState(false);
  const [acting, setActing] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scope = useRef({ active: true, busy: false });
  useEffect(() => { scope.current.active = true; return () => { scope.current.active = false; }; }, [scope]);
  async function submit() {
    if (scope.current.busy) return;
    scope.current.busy = true; setActing(true); setConfirm(false); setSuccess(false); setError(null);
    try {
      await retry({ connectionKey: data.connectionKey, issueId: data.issueId, runId: data.runId, confirmed: true });
      if (scope.current.active) setSuccess(true);
    } catch (failure) { if (scope.current.active) setError(failure instanceof Error ? failure.message : "重试结果未确认，请先在 Multica 核对是否已出现新的 Run，再决定是否重试。"); }
    finally { scope.current.busy = false; if (scope.current.active) setActing(false); }
  }
  return <View style={{ gap: 8, padding: 12, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 12, backgroundColor: theme.colors.surface1 }}>
    <Text style={{ color: theme.colors.foreground }}>{data.agentName} 的 Run {data.status === "failed" ? "失败" : "已取消"}</Text>
    {confirm ? <View style={{ gap: 8 }}>
      <Text style={{ color: theme.colors.statusDanger }}>此操作会在 Multica 触发新的执行，并取消该智能体在此任务中尚未开始的排队 Run。确认继续？</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <RuleButton theme={theme} tone="primary" disabled={acting} onPress={() => { void submit(); }}>确认重试</RuleButton>
        <RuleButton theme={theme} disabled={acting} onPress={() => setConfirm(false)}>取消</RuleButton>
      </View>
    </View> : <View style={{ flexDirection: "row" }}>
      <RuleButton theme={theme} tone="primary" disabled={acting} onPress={() => setConfirm(true)}>{acting ? "正在提交…" : "重试运行"}</RuleButton>
    </View>}
    {success ? <Text style={{ color: theme.colors.foregroundMuted }}>已提交重试，新的 Run 将出现在本讨论中。</Text> : null}
    {error ? <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{error}</Text> : null}
  </View>;
}
