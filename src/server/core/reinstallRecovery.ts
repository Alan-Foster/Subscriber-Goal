import { logDiagnostic } from "../../shared/diagnostics";
import { translate } from "../../shared/i18n/catalog";
import type { RedditClient, RedisClient, SubredditId } from "../types";
import type { OnboardingEligibility } from "./onboardingEligibility";
import { onboardingMinimumSubscriberCount } from "./onboardingConfig";

const noticeKey = "subscriberGoal:reinstallReviewNotice:v1";
const retentionMs = 30 * 24 * 60 * 60 * 1000;

export async function offerReinstallRecovery(
  reddit: RedditClient,
  redis: RedisClient,
  subreddit: { id: SubredditId; language: string },
  eligibility: OnboardingEligibility,
): Promise<void> {
  const context = {
    workflow: "app_changed",
    phase: "reinstall_review",
    reason: eligibility.reason ?? "post_data_only",
  };
  let step = "claim";
  try {
    // As in app account recovery, retain the receipt even on an uncertain
    // delivery. Redis is installation-scoped. This is not a renewable lock.
    const token = crypto.randomUUID();
    await redis.set(noticeKey, token, {
      nx: true,
      expiration: new Date(Date.now() + retentionMs),
    });
    const owner = await redis.get(noticeKey);
    if (!owner) throw new Error("Missing reinstall notice receipt");
    if (owner !== token) {
      logDiagnostic("info", "reinstall_review_skipped", {
        ...context,
        reason: "already_claimed",
      });
      return;
    }
    step = "notice";
    const { language } = subreddit;
    const explanation = eligibility.eligible
      ? translate(language, "outbound.reinstall.review")
      : eligibility.subscriberCountKnown &&
          eligibility.reason === "subscriber_count"
        ? translate(language, "outbound.reinstall.minimum", {
            minimum: String(onboardingMinimumSubscriberCount),
          })
        : translate(language, "outbound.reinstall.manual");
    const receipt = await reddit.modMail.createModNotification({
      subredditId: subreddit.id,
      subject: translate(language, "outbound.reinstall.subject"),
      bodyMarkdown: [
        translate(language, "outbound.reinstall.intro"),
        explanation,
        translate(language, "outbound.reinstall.steps"),
      ].join("\n\n"),
    });
    if (!receipt) throw new Error("Unconfirmed reinstall notice");
    logDiagnostic("info", "reinstall_review_sent", context);
  } catch (error) {
    logDiagnostic(
      "warn",
      "reinstall_review_failed",
      { ...context, step, action: "manual_review" },
      error,
    );
  }
}
