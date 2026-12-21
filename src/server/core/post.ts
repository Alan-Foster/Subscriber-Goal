import { EntrypointHeight, reddit } from "@devvit/web/server";
import type { SubGoalPostHeight } from "../../shared/subGoalPostHeight";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  type AfterSubscribeAction,
  type AfterSubscribePreset,
  resolveAfterSubscribePreset,
} from "../../shared/afterSubscribeAction";
import type { SubGoalColorTheme } from "../../shared/subGoalColorTheme";
import { resolveAppLanguage, translate } from "../../shared/i18n/catalog";
import {
  resolveSubGoalPostHeight,
  shortSubGoalPostHeightPixels,
  tinySubGoalPostHeightPixels,
} from "../../shared/subGoalPostHeight";
import {
  ctaOnlyPostKind,
  subscriberGoalPostKind,
  subscribeOnlyPostKind,
} from "../../shared/postKind";

type SnapshotFields = {
  target: number | null;
  colorTheme: SubGoalColorTheme;
  headerText: string | null;
  afterSubscribeAction: AfterSubscribeAction;
  afterSubscribePreset: AfterSubscribePreset | null;
};

// Leave headroom under the documented 2 KB limit for the whole Post Data object.
const snapshotBudgetBytes = 1900;

function goalPostData(
  postHeight: SubGoalPostHeight,
  submissionMarker: string | undefined,
  language: unknown,
  snapshot: SnapshotFields | undefined,
) {
  const postKind =
    postHeight === "cta"
      ? ctaOnlyPostKind
      : postHeight === "tiny"
        ? subscribeOnlyPostKind
        : subscriberGoalPostKind;
  const base = { postKind, ...(submissionMarker ? { submissionMarker } : {}) };
  if (!snapshot) return base;

  // Only creation-time public fields. Never spread the input or the action
  // into Post Data, since either can acquire viewer-specific fields later.
  const isGoal = postKind === subscriberGoalPostKind;
  const action = snapshot.afterSubscribeAction;
  const afterSubscribeAction =
    action.type === "disabled"
      ? { type: action.type }
      : {
          type: action.type,
          buttonText: action.buttonText,
          colorTheme: action.colorTheme,
          ...(action.type === "link" ? { url: action.url } : {}),
        };
  const goal = {
    v: 1,
    target: isGoal ? snapshot.target : null,
    headerText: isGoal ? snapshot.headerText : null,
    postHeight,
    language: resolveAppLanguage(language),
    colorTheme: snapshot.colorTheme,
    afterSubscribeAction,
    afterSubscribePreset: resolveAfterSubscribePreset(
      snapshot.afterSubscribePreset,
      action,
    ),
  };
  const data = { ...base, goal };
  const bytes = new TextEncoder().encode(JSON.stringify(data)).length;
  if (bytes <= snapshotBudgetBytes) return data;
  logDiagnostic("warn", "goal_snapshot_omitted", {
    workflow: "create_subscriber_goal",
    phase: "submission",
    reason: "size_limit",
    postKind,
    bytes,
  });
  return base;
}

type CreateGoalPostParams = {
  title: string;
  subredditName: string;
  textFallback: string;
  postHeight?: SubGoalPostHeight;
  submitAsUser?: boolean;
  flairId?: string;
  language?: unknown;
  submissionMarker?: string;
  snapshot?: SnapshotFields;
};

export const createGoalPost = async ({
  title,
  subredditName,
  textFallback,
  postHeight = "regular",
  submitAsUser = false,
  flairId,
  language,
  submissionMarker,
  snapshot,
}: CreateGoalPostParams) => {
  const isCompactActionPost = postHeight === "tiny" || postHeight === "cta";
  return await reddit.submitCustomPost({
    title,
    subredditName,
    entry: isCompactActionPost ? "subscribe-only" : "default",
    postData: goalPostData(postHeight, submissionMarker, language, snapshot),
    styles: isCompactActionPost
      ? {
          height: EntrypointHeight.HEIGHT_UNSPECIFIED,
          heightPixels: tinySubGoalPostHeightPixels,
        }
      : { height: EntrypointHeight.REGULAR },
    textFallback: { text: textFallback },
    ...(flairId ? { flairId } : {}),
    ...(submitAsUser
      ? {
          runAs: "USER" as const,
          userGeneratedContent: {
            text: translate(language, "post.fallback.title", { title }),
          },
        }
      : {}),
  });
};

type CustomPostStyleTarget = {
  id?: string;
  setCustomPostStyles?: (styles: {
    height?: EntrypointHeight;
    heightPixels?: number;
  }) => Promise<void>;
};

export async function applyGoalPostFrameStyle(
  post: CustomPostStyleTarget,
  postHeight: SubGoalPostHeight,
): Promise<void> {
  const resolvedPostHeight = resolveSubGoalPostHeight(postHeight);
  if (resolvedPostHeight === "regular") {
    return;
  }
  const heightPixels =
    resolvedPostHeight === "tiny" || resolvedPostHeight === "cta"
      ? tinySubGoalPostHeightPixels
      : shortSubGoalPostHeightPixels;
  if (typeof post.setCustomPostStyles !== "function") {
    logDiagnostic("warn", "post_style_unavailable", {
      workflow: "post_style",
      phase: "set_height",
      postId: post.id,
      category: resolvedPostHeight,
    });
    return;
  }

  try {
    await post.setCustomPostStyles({
      height: EntrypointHeight.HEIGHT_UNSPECIFIED,
      heightPixels,
    });
  } catch (error) {
    logDiagnostic(
      "warn",
      "post_style_failed",
      { workflow: "post_style", phase: "set_height", postId: post.id },
      error,
    );
  }
}
