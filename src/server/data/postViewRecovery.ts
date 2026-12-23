import { logDiagnosticOnce } from "../../shared/diagnostics";
import { getGoalPreview } from "../../shared/goalPreview";
import {
  resolveAfterSubscribeAction,
  resolveAfterSubscribePreset,
} from "../../shared/afterSubscribeAction";
import {
  resolvePostKindFromPostData,
  subscriberGoalPostKind,
} from "../../shared/postKind";

// Called only for a mounted post. The shared preview validates display fields,
// but a button also needs the server's label and HTTPS checks.
export function recoverPostView(data: unknown, postId: string) {
  if (!data || typeof data !== "object" || !("goal" in data)) return;
  const recovered = parsePostView(data);
  if (!recovered)
    logDiagnosticOnce(
      `${postId}:snapshot`,
      "warn",
      "post_view_snapshot_rejected",
      { workflow: "sub_goal_data", phase: "snapshot_validation", postId },
    );
  return recovered;
}
function parsePostView(data: unknown) {
  const kind = resolvePostKindFromPostData(data);
  if (!kind) return;
  const preview = getGoalPreview(data, kind !== subscriberGoalPostKind);
  if (!preview) return;
  const { afterSubscribeAction: raw, afterSubscribePreset: preset } = (
    data as {
      goal: {
        afterSubscribeAction: Record<string, unknown>;
        afterSubscribePreset: unknown;
      };
    }
  ).goal;
  const { action, invalidConfiguration } = resolveAfterSubscribeAction({
    type: raw.type,
    buttonText: raw.buttonText,
    url: raw.url,
    colorTheme: raw.colorTheme,
    fallbackColorTheme: preview.colorTheme,
  });
  if (invalidConfiguration || action.type !== raw.type) return;
  const resolved = resolveAfterSubscribePreset(preset, action);
  if (
    (action.type === "disabled" && preset !== null) ||
    (action.type === "link" &&
      (resolved === "newest-post" || resolved === "top-post-day")) ||
    (action.type !== "disabled" &&
      action.type !== "link" &&
      resolved !== action.type)
  )
    return;
  return {
    goal: preview.target ?? 0,
    headerText: preview.headerText,
    postHeight: preview.postHeight,
    language: preview.language,
    colorTheme: preview.colorTheme,
    afterSubscribeAction: action,
    afterSubscribePreset: resolved,
    fromSnapshot: true as const,
  };
}
