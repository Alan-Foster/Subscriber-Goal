import { useEffect } from "react";
import { logDiagnostic } from "../../../shared/diagnostics";
import { getGoalFrameHeight } from "../viewSelection";
import { context } from "@devvit/web/client";
import { resolveSubGoalPostHeight } from "../../../shared/subGoalPostHeight";
import type { SubGoalColorTheme } from "../../../shared/subGoalColorTheme";

import { getGoalPreview } from "../../hooks/subGoal/stateValidation";
import { formatLocalizedSubscriberCount } from "../../../shared/subGoalPostI18n";

type SkeletonPageProps = {
  previewPost?: boolean;
  postHeight?: unknown;
  colorTheme?: SubGoalColorTheme | undefined;
};

function useGoalPreview(enabled: boolean, height: unknown) {
  const data = enabled ? context?.postData : undefined;
  const preview = getGoalPreview(data, height === "tiny" || height === "cta");
  const goal = data?.goal;
  // Legacy posts have no snapshot. Future versions are normal during rollout.
  const invalid =
    !preview &&
    goal !== undefined &&
    !(
      goal &&
      typeof goal === "object" &&
      "v" in goal &&
      typeof goal.v === "number" &&
      goal.v > 1
    );
  useEffect(() => {
    if (invalid)
      logDiagnostic("warn", "client_invalid_goal_snapshot", {
        workflow: "init",
        phase: "post_data",
        reason: "invalid_snapshot",
      });
  }, [invalid]);
  return preview;
}

export const SkeletonPage = ({
  postHeight,
  colorTheme,
  previewPost = false,
}: SkeletonPageProps) => {
  const preview = useGoalPreview(previewPost, postHeight);
  const header =
    preview?.headerText ??
    (preview && context?.subredditName
      ? `r/${context.subredditName}`
      : undefined);
  const skeletonClass =
    "animate-pulse motion-reduce:animate-none rounded-full bg-[color:var(--sg-surface-muted)]";
  const resolvedPostHeight = resolveSubGoalPostHeight(
    preview?.postHeight ?? postHeight,
  );
  const isShort = resolvedPostHeight === "short";
  const isTiny = resolvedPostHeight === "tiny" || resolvedPostHeight === "cta";

  return (
    <div
      className={`sg-goal-frame relative flex ${
        resolvedPostHeight === "regular" ? "sg-full-outline" : ""
      } ${getGoalFrameHeight(
        resolvedPostHeight,
      )} w-full flex-col items-center justify-center gap-5 px-4 py-6`}
      lang={preview?.language}
      aria-busy="true"
      data-sg-theme={preview?.colorTheme ?? colorTheme ?? "loading"}
    >
      {isShort || isTiny ? null : (
        <div
          className={`sg-loading-logo h-[100px] w-[100px] ${skeletonClass}`}
        />
      )}
      {isTiny ? null : header ? (
        <div
          className="w-full truncate text-center font-bold text-[color:var(--sg-text-primary)]"
          dir="auto"
        >
          {header}
        </div>
      ) : (
        <div className={`h-5 w-48 ${skeletonClass}`} />
      )}
      {isTiny ? null : preview?.target ? (
        <div className="w-[70%] truncate rounded-md bg-[color:var(--sg-progress-track-bg)] text-center text-sm font-semibold text-[color:var(--sg-text-primary)]">
          … / {formatLocalizedSubscriberCount(preview.language, preview.target)}
        </div>
      ) : (
        <div className="h-5 w-[70%] rounded-md bg-[color:var(--sg-surface-muted)] animate-pulse motion-reduce:animate-none" />
      )}
      <div className={`h-9 w-56 ${skeletonClass}`} />
      {isTiny ? null : <div className={`h-4 w-40 ${skeletonClass}`} />}
    </div>
  );
};
