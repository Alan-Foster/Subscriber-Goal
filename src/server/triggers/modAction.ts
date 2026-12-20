import { reddit, redis, context, scheduler } from "@devvit/web/server";
import { getAppSettings, type ServerAppSettings } from "../settings";
import { dispatchPostAction, modToPostActionMap } from "../data/crosspostData";
import { isLinkId, type LinkId } from "../types";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  appAccountHealthStateKey,
  subscriberGoalAppUsername,
} from "../core/appAccountHealth";
import {
  clearMirrorRemoval,
  getMirrorRemovalMs,
} from "../data/crosspostActions";
import { handleAppAccountModeratorAction } from "../core/appAccountRecovery";
import { recordScheduledPostDisplacementCheck } from "../core/scheduledPostDisplacement";
import { resumePausedGoalUpdate } from "./postUpdateFailures";
import {
  toNormalizedSubredditName,
  getCrosspostAuthoritySubreddit,
} from "../crosspost/bookkeeping";
import { processCrosspostDispatchQueue } from "../crosspost/dispatch";
import type { ModActionEvent } from "./modActionEvent";

export type { ModActionEvent } from "./modActionEvent";

export async function onModAction(event: ModActionEvent): Promise<void> {
  const appSettings = getAppSettings();
  const currentSubreddit = context.subredditName
    ? undefined
    : await reddit.getCurrentSubreddit();
  const subredditName = context.subredditName ?? currentSubreddit!.name;
  const authoritySubreddit = getCrosspostAuthoritySubreddit(appSettings);

  await handleAppAccountHealthAction(event, subredditName, currentSubreddit);

  const isAuthority =
    toNormalizedSubredditName(subredditName) === authoritySubreddit;
  if (isAuthority) {
    if (event.action === "wikirevise") {
      await processCrosspostDispatchQueue(appSettings, "mod_action_wikirevise");
    }
    await keepHubModeratorDecision(event);
    if (event.action !== "approvelink") return;
  }

  await handleManagedPostModAction(event, appSettings, isAuthority);
}

async function handleAppAccountHealthAction(
  event: ModActionEvent,
  subredditName: string,
  currentSubreddit:
    Awaited<ReturnType<typeof reddit.getCurrentSubreddit>> | undefined,
): Promise<void> {
  const moderatorHealthActions = new Set([
    "removemoderator",
    "uninvitemoderator",
    "setpermissions",
    "addmoderator",
    "invitemoderator",
    "acceptmoderatorinvite",
  ]);
  const targetUsername = event.targetUser?.name
    ?.trim()
    .replace(/^u\//i, "")
    .toLowerCase();
  const isModeratorHealthAction = moderatorHealthActions.has(
    event.action ?? "",
  );
  const storedAppUsername = isModeratorHealthAction
    ? (await redis.hGet(appAccountHealthStateKey, "appUsername"))
        ?.trim()
        .toLowerCase()
    : undefined;
  if (
    isModeratorHealthAction &&
    targetUsername === (storedAppUsername || subscriberGoalAppUsername)
  ) {
    const healthSubreddit =
      currentSubreddit ??
      (!context.subredditId ? await reddit.getCurrentSubreddit() : undefined);
    await handleAppAccountModeratorAction({
      reddit,
      redis,
      scheduler,
      action: event.action!,
      ...(event.moderator?.name ? { moderatorName: event.moderator.name } : {}),
      ...(event.actionedAt ? { actionedAt: event.actionedAt } : {}),
      subredditName,
      ...((context.subredditId ?? healthSubreddit?.id)
        ? { subredditId: context.subredditId ?? healthSubreddit!.id }
        : {}),
      ...(healthSubreddit?.language
        ? { language: healthSubreddit.language }
        : {}),
    });
  }
}

// Reddit's clock and the app's may differ a little, and an unclear order must
// favor the moderator.
const modActionClockToleranceMs = 10 * 1000;

/**
 * F-14-2: once anyone but the app removes or approves a hub post, a source
 * approval must not undo it. A moderator whose name is hidden isn't the app.
 * Events can arrive late, so one from before the app's removal changes nothing.
 */
async function keepHubModeratorDecision(event: ModActionEvent): Promise<void> {
  if (!["removelink", "spamlink", "approvelink"].includes(event.action ?? ""))
    return;
  const postId = event.targetPost?.id;
  if (!postId || !isLinkId(postId)) {
    // approvelink without a post is logged by handleManagedPostModAction.
    if (event.action !== "approvelink")
      logDiagnostic("warn", "mod_action_validation_failed", {
        workflow: "mod_action",
        phase: "missing_target_post",
        category: event.action,
      });
    return;
  }
  const removedAtMs = await getMirrorRemovalMs(redis, postId);
  if (removedAtMs === undefined) return;
  // An event without a usable time counts as newer.
  const actionedAtMs = Date.parse(String(event.actionedAt ?? ""));
  if (actionedAtMs + modActionClockToleranceMs < removedAtMs) {
    logDiagnostic("info", "mod_action_skipped", {
      workflow: "mod_action",
      phase: "before_app_removal",
      category: event.action,
      postId,
    });
    return;
  }
  const moderator = event.moderator?.name?.trim().toLowerCase();
  if (moderator && moderator === (await getAppUsername())) return;
  await clearMirrorRemoval(redis, postId);
}

async function getAppUsername(): Promise<string> {
  let failure: unknown;
  try {
    const username = (await reddit.getAppUser())?.username;
    if (username) return username.toLowerCase();
  } catch (error) {
    // diagnostic-allow-silent: logged below with the empty answer.
    failure = error;
  }
  logDiagnostic(
    "warn",
    "mod_action_context_missing",
    { workflow: "mod_action", phase: "hub_app_account_lookup" },
    failure,
  );
  return subscriberGoalAppUsername;
}

async function handleManagedPostModAction(
  event: ModActionEvent,
  appSettings: ServerAppSettings,
  isAuthority: boolean,
): Promise<void> {
  if (event.action === "unsticky") {
    logDiagnostic("info", "scheduled_post_displacement_unpin_received", {
      workflow: "scheduled_post_displacement",
      postId: event.targetPost?.id,
      hasActionedAt: Boolean(event.actionedAt),
    });
  }

  if (
    event.action !== "unsticky" &&
    event.action !== "removelink" &&
    event.action !== "approvelink" &&
    event.action !== "spamlink"
  ) {
    return;
  }

  if (!event.targetPost) {
    logDiagnostic("warn", "mod_action_validation_failed", {
      workflow: "mod_action",
      phase: "missing_target_post",
      category: typeof event.action === "string" ? event.action : "unknown",
    });
    return;
  }

  const appAccount = await reddit.getAppUser();
  if (!appAccount) {
    logDiagnostic("warn", "mod_action_context_missing", {
      workflow: "mod_action",
      phase: "app_account_lookup",
      postId: event.targetPost.id,
    });
    return;
  }
  if (event.moderator?.name === appAccount.username) {
    return;
  }

  if (event.targetPost.authorId !== appAccount.id) {
    return;
  }

  if (event.action === "approvelink" && isLinkId(event.targetPost.id)) {
    await clearPostUpdateRecheck(event.targetPost.id);
  }
  if (isAuthority) return;

  if (event.action === "unsticky") {
    const moderator = event.moderator?.name?.trim().toLowerCase();
    if (
      moderator &&
      moderator !== appAccount.username.toLowerCase() &&
      isLinkId(event.targetPost.id)
    ) {
      await recordScheduledPostDisplacementCheck(
        redis,
        event.targetPost.id,
        event.actionedAt,
      );
    } else if (!moderator) {
      // Detection only (R-S9-10): an unpin with no moderator name is still
      // skipped, exactly as before.
      logDiagnostic("info", "scheduled_post_displacement_check_skipped", {
        workflow: "scheduled_post_displacement",
        phase: "unpin",
        postId: event.targetPost.id,
        reason: "moderator_missing",
        record: "R-S9-10",
      });
    }
    return;
  }

  const mappedAction = modToPostActionMap[event.action];
  if (!mappedAction) {
    return;
  }

  await dispatchPostAction(
    reddit,
    appSettings,
    event.targetPost.id,
    mappedAction,
  );
}

async function clearPostUpdateRecheck(postId: LinkId): Promise<void> {
  await resumePausedGoalUpdate(redis, postId, "approvelink");
}
