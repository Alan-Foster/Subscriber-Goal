import { logDiagnostic } from "../../shared/diagnostics";
import { isSubredditId, type RedditClient, type RedisClient } from "../types";
import { startupRefreshCoolingDown, type CronActionOutcome } from "./cronRun";
import { withTimeout } from "./redditUtils";

// Separate from the Cache Helper key used by explicit fresh refreshes.
export const savedIconKey = (id: string) => `subgoal:community-icon:v1:${id}`;
const hourMs = 60 * 60 * 1000;
export const fallbackSubredditIcon = "/reddit_temp_logo.jpg";

function decodeIcon(
  raw: string | undefined,
  subredditId: string,
  source: "viewer" | "cron",
) {
  if (raw === undefined) return;
  try {
    const value = JSON.parse(raw) as {
      icon?: unknown;
      checkedAt?: unknown;
    } | null;
    if (
      typeof value?.checkedAt === "number" &&
      Number.isSafeInteger(value.checkedAt) &&
      value.checkedAt > 0 &&
      value.checkedAt <= Date.now() &&
      typeof value.icon === "string" &&
      value.icon.trim()
    ) {
      return { icon: value.icon, checkedAt: value.checkedAt };
    }
    throw new Error("Invalid saved icon");
  } catch {
    // diagnostic-allow-silent: cron reports this shared record once per repair attempt, avoiding a warning per viewer.
    if (source === "cron")
      logDiagnostic("warn", "subreddit_icon_failed", {
        workflow: "post_view",
        phase: "decode",
        reason: "invalid_record",
        subredditId,
      });
    return;
  }
}

export async function getSavedSubredditIcon(
  redis: RedisClient,
  subreddit: { id: string; settings?: { communityIcon?: string | undefined } },
): Promise<string> {
  const { id, settings } = subreddit;
  if (!isSubredditId(id)) return fallbackSubredditIcon;
  if (settings?.communityIcon) return settings.communityIcon;
  try {
    const raw = await withTimeout(
      redis.get(savedIconKey(id)),
      250,
      "Saved icon read timed out",
    );
    return decodeIcon(raw, id, "viewer")?.icon ?? fallbackSubredditIcon;
  } catch (error) {
    logDiagnostic(
      "warn",
      "subreddit_icon_failed",
      { workflow: "post_view", phase: "saved_icon", subredditId: id },
      error,
    );
    return fallbackSubredditIcon;
  }
}

export async function refreshSubredditIcon(
  reddit: RedditClient,
  redis: RedisClient,
  subredditId: string | undefined,
  deadlineMs: number,
): Promise<CronActionOutcome> {
  if (!subredditId || !isSubredditId(subredditId))
    return { status: "skipped", reason: "missing_subreddit" };
  if (deadlineMs - Date.now() < 3250)
    return { status: "skipped", reason: "budget_exhausted" };
  const key = savedIconKey(subredditId);
  const saved = decodeIcon(
    await withTimeout(redis.get(key), 500, "Icon freshness read timed out"),
    subredditId,
    "cron",
  );
  if (saved && Date.now() - saved.checkedAt < hourMs) return { status: "idle" };

  if (await startupRefreshCoolingDown(redis, "icon_refresh"))
    return { status: "skipped", reason: "recent_failure" };
  // Bound each call separately so a late styles
  // response cannot start a write after the action has timed out.
  const checkedAt = Date.now();
  const styles = await withTimeout(
    reddit.getSubredditStyles(subredditId),
    2000,
    "Icon styles timed out",
  );
  const icon = styles.icon?.trim() || fallbackSubredditIcon;
  await withTimeout(
    redis.set(key, JSON.stringify({ checkedAt, icon }), {
      expiration: new Date(checkedAt + 7 * 24 * hourMs),
    }),
    500,
    "Icon save timed out",
  );
  return {
    status: "acted",
    detail: icon === fallbackSubredditIcon ? "fallback" : "updated",
  };
}
