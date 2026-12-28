import { AutomaticGoalPrerequisiteError } from "./automaticGoalRetry";
import type { ServerAppSettings } from "../settings";
import type { RedditClient, RedisClient } from "../types";
import type { SubGoalLanguage } from "../../shared/subGoalPostI18n";
import {
  goalRefreshKey,
  reserveRefreshSubmission,
  verifyRefreshMarker,
} from "../data/goalRefresh";
import { isCrosspostDispatchResult } from "../data/crosspostDispatchResult";
import { parseStoredJson } from "../utils/runtimeValidation";
import { isLinkId } from "../types";
import {
  confirmPostDeleted,
  isPostAbsenceCandidate,
} from "./postDeletionConfirmation";
import { logDiagnostic } from "../../shared/diagnostics";
import { translate } from "../../shared/i18n/catalog";
import { ProhibitedSubredditError } from "../utils/subredditBlacklist";
import {
  CommunityGoalMutationInProgressError,
  moderatorFormLeaseRetry,
  withCommunityGoalMutationLease,
  type CommunityGoalMutationLease,
} from "./communityGoalMutation";
import {
  isSubscriberGoalPostRetired,
  retireSubscriberGoalPost,
} from "./postRetirement";
import { PostTemporarilyUnavailableError } from "../utils/postStatus";
import { getCurrentActorAuthority } from "../utils/actorAuthorization";
import { acquireRedisLock, releaseRedisLock } from "../utils/redisOwnedLock";
import { boundedLockTtlMs, userFacingLockTtlMs } from "../utils/lockTtl";

// Held for one creation run. A submission still unresolved when it expires is
// guarded by the operation's stored "submitting" status, not by this lock.
export const subscriberGoalCreationOperationLockTtlMs = boundedLockTtlMs(
  "subscriber_goal_creation_operation",
  userFacingLockTtlMs,
);
import {
  type CreateSubscriberGoalOptions,
  type CreateSubscriberGoalResult,
  SubscriberGoalModeratorPermissionError,
  SubscriberGoalCreationOutcomeUnknownError,
  submissionReconciliationDelayMs,
  type GoalPost,
  type CreationSubreddit,
  type GoalCreationInput,
  type GoalCreationRecoveryHooks,
  SubscriberGoalCreationInProgressError,
  canStartBudgetedCreationStep,
  createTerminalCreationResult,
  goalCreationRequestBudgetMs,
} from "./subscriberGoalCreationModel";
import { reconcileAmbiguousSubmissionUnderLock } from "../jobs/submissionReconciliation";
import { createSubscriberGoalInternal } from "./subscriberGoalCreationSteps";
import {
  operationScopeMatches,
  recoverCompletedCreation,
  recoverTerminalCreation,
  type StoredCreationOperation,
} from "./createSubscriberGoalRecovery";
export {
  SubscriberGoalModeratorPermissionError,
  SubscriberGoalCreationOutcomeUnknownError,
} from "./subscriberGoalCreationModel";
export type { CreateSubscriberGoalResult } from "./subscriberGoalCreationModel";

export { SubscriberGoalCreationInProgressError } from "./subscriberGoalCreationModel";

import {
  ensureTerminalCreationOperationExpiry,
  isTerminalAutomaticCreationStatus,
  terminalAutomaticCreationRetentionSeconds,
} from "../data/sourcePostDeletionPrune";
export { terminalAutomaticCreationRetentionSeconds };

export const subscriberGoalCreationOperationRetentionSeconds = 24 * 60 * 60;
export {
  getStoredTerminalSubscriberGoalCreation,
  recoverSubscriberGoalCreation,
} from "./createSubscriberGoalRecovery";
export type { SubscriberGoalCreationRecovery } from "./createSubscriberGoalRecovery";

function creationOperationRetentionSeconds(
  operationKey: string,
  status: string | undefined,
): number | undefined {
  if (operationKey.includes(":manual-v2:")) {
    return subscriberGoalCreationOperationRetentionSeconds;
  }
  if (isTerminalAutomaticCreationStatus(status)) {
    return terminalAutomaticCreationRetentionSeconds;
  }
  return undefined;
}

async function writeCreationOperation(
  redis: RedisClient,
  operationKey: string,
  fields: Record<string, string>,
): Promise<void> {
  await redis.hSet(operationKey, fields);
  const ttlSeconds = creationOperationRetentionSeconds(
    operationKey,
    fields.status,
  );
  if (ttlSeconds === undefined) return;
  try {
    await redis.expire(operationKey, ttlSeconds);
  } catch (error) {
    logDiagnostic(
      "warn",
      "goal_creation_retention_failed",
      { workflow: "create_subscriber_goal", phase: "operation_retention" },
      error,
    );
  }
}

export class SubscriberGoalActorAuthorizationError extends Error {
  constructor(status: "denied" | "inconclusive", language?: SubGoalLanguage) {
    super(
      translate(
        language,
        status === "denied"
          ? "moderator.authorization.managePostsRequired"
          : "moderator.authorization.retry",
      ),
    );
    this.name = "SubscriberGoalActorAuthorizationError";
  }
}

export async function createSubscriberGoal({
  reddit,
  redis,
  appSettings,
  options,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  appSettings: ServerAppSettings;
  options: CreateSubscriberGoalOptions;
}): Promise<CreateSubscriberGoalResult> {
  // #396: the deadline starts before the lease wait, so a long wait leaves
  // the later steps less time, not more.
  const requestDeadlineMs =
    options.requestDeadlineMs ?? Date.now() + goalCreationRequestBudgetMs;
  try {
    return await withCommunityGoalMutationLease(
      redis,
      (mutationLease) =>
        createSubscriberGoalUnderCommunityLease({
          reddit,
          redis,
          appSettings,
          options: { ...options, requestDeadlineMs, mutationLease },
        }),
      options.mutationLease,
      // #348 (R-S7-01): a moderator's form waits briefly, like Delete;
      // automatic creation and background recovery defer at once.
      options.manualActorUserId && !options.backgroundRecovery
        ? moderatorFormLeaseRetry
        : undefined,
      "goal_creation",
    );
  } catch (error) {
    if (error instanceof CommunityGoalMutationInProgressError) {
      throw new SubscriberGoalCreationInProgressError(options.language);
    }
    // With an operation ID, submission failures are converted into the
    // explicit unknown-outcome error before reaching this boundary. Other
    // unclassified API/Redis failures must not exhaust automatic creation.
    if (
      options.automaticPermissionCheck &&
      !(error instanceof SubscriberGoalCreationOutcomeUnknownError) &&
      // #396: a deadline deferral before submission is the same expected
      // wait as a busy lease, not a prerequisite failure.
      !(error instanceof SubscriberGoalCreationInProgressError) &&
      !(error instanceof PostTemporarilyUnavailableError) &&
      !(error instanceof SubscriberGoalModeratorPermissionError) &&
      !(error instanceof ProhibitedSubredditError)
    ) {
      throw new AutomaticGoalPrerequisiteError(error);
    }
    throw error;
  }
}

async function createSubscriberGoalUnderCommunityLease({
  reddit,
  redis,
  appSettings,
  options,
}: {
  reddit: RedditClient;
  redis: RedisClient;
  appSettings: ServerAppSettings;
  options: CreateSubscriberGoalOptions & {
    mutationLease: CommunityGoalMutationLease;
  };
}): Promise<CreateSubscriberGoalResult> {
  const operationId = options.operationId?.trim();
  if (
    options.reconciliationContext === "automatic_successor" ||
    options.reconciliationContext === "onboarding"
  ) {
    if (
      (await redis.hGet(goalRefreshKey, "source")) &&
      !(await redis.hGet(goalRefreshKey, "exhausted"))
    )
      throw new SubscriberGoalCreationInProgressError(options.language);
  }
  if (!operationId) {
    return createSubscriberGoalInternal({
      reddit,
      redis,
      appSettings,
      options,
    });
  }

  const operationKey = `subscriber_goal_creation_v1:${operationId}`;
  const lockKey = `${operationKey}:lock`;
  const existing = await redis.hGetAll(operationKey);
  const currentSubreddit = options.manualActorUserId
    ? await reddit.getCurrentSubreddit()
    : undefined;
  const expectedScope = {
    actorUserId: options.manualActorUserId,
    subredditId: currentSubreddit?.id,
    subredditName: currentSubreddit?.name,
  };
  const existingTerminal = recoverTerminalCreation(existing);
  if (existingTerminal) {
    if (operationScopeMatches(existing, expectedScope)) {
      await ensureTerminalCreationOperationExpiry(
        redis,
        operationKey,
        existing.status,
      );
      return existingTerminal;
    }
    throw new SubscriberGoalActorAuthorizationError(
      "inconclusive",
      options.language,
    );
  }
  const nowMs = Date.now();
  const lockToken = await acquireRedisLock(
    redis,
    lockKey,
    subscriberGoalCreationOperationLockTtlMs,
    { nowMs },
  );
  if (!lockToken) {
    // #348 (R-W4-01): name the busy lock; the operation record is untouched.
    logDiagnostic("info", "goal_creation_operation_busy", {
      workflow: "goal_creation",
      phase: "operation_lock",
      operationId,
      reason: "lock_busy",
    });
    throw new SubscriberGoalCreationInProgressError(options.language);
  }

  try {
    return await runCreationUnderOperationLock(
      { reddit, redis, appSettings, options },
      { operationKey, nowMs, currentSubreddit, expectedScope },
    );
  } finally {
    await releaseRedisLock(redis, lockKey, lockToken);
  }
}

async function runCreationUnderOperationLock(
  input: GoalCreationInput,
  {
    operationKey,
    nowMs,
    currentSubreddit,
    expectedScope,
  }: {
    operationKey: string;
    nowMs: number;
    currentSubreddit: CreationSubreddit | undefined;
    expectedScope: Parameters<typeof operationScopeMatches>[1];
  },
): Promise<CreateSubscriberGoalResult> {
  const { reddit, redis, options } = input;
  const reloaded = await redis.hGetAll(operationKey);
  const completed = await readFinishedOperation(
    input,
    operationKey,
    reloaded,
    expectedScope,
    currentSubreddit,
  );
  if (completed) return completed;
  const inSubmittedRecovery =
    reloaded.status === "submitting" ||
    reloaded.status === "submission_unknown" ||
    reloaded.status === "post_submitted" ||
    ((reloaded.status === "claimed" || reloaded.status === "registered") &&
      isLinkId(reloaded.postId ?? ""));
  if (options.backgroundRecovery && !inSubmittedRecovery) {
    throw new SubscriberGoalActorAuthorizationError("denied", options.language);
  }
  if (!(options.backgroundRecovery && inSubmittedRecovery)) {
    await verifyManualCreationActor(reddit, options, currentSubreddit);
  }
  let recoveredPost = await recoverUncertainSubmission(
    input,
    operationKey,
    reloaded,
  );
  const submissionMarker = reloaded.submissionMarker || crypto.randomUUID();
  await writeCreationOperation(redis, operationKey, {
    status: "claimed",
    startedAt: reloaded.startedAt || String(nowMs),
    updatedAt: String(nowMs),
    submissionMarker,
    ...(options.manualActorUserId && currentSubreddit
      ? {
          actorUserId: options.manualActorUserId,
          subredditId: currentSubreddit.id,
          subredditName: currentSubreddit.name,
        }
      : {}),
  });
  const submittedPostId = recoveredPost?.id ?? reloaded.postId ?? "";
  if (isLinkId(submittedPostId) && !recoveredPost) {
    const recovered = await recoverSubmittedPost(
      reddit,
      redis,
      operationKey,
      submittedPostId,
    );
    if (recovered.terminal) return recovered.terminal;
    recoveredPost = recovered.post;
  }
  // Recovered IDs can point at an unrelated post. Verify before registration,
  // approval or any highlight changes, even when the title and target match.
  if (options.refresh && recoveredPost)
    await verifyRefreshMarker(redis, reddit, recoveredPost.id);
  const result = await createSubscriberGoalInternal(
    input,
    creationRecoveryCallbacks(
      redis,
      operationKey,
      options,
      reloaded,
      submissionMarker,
      recoveredPost,
    ),
  );
  return persistCreationResult(redis, operationKey, result);
}

async function readFinishedOperation(
  { reddit, redis, options }: GoalCreationInput,
  operationKey: string,
  reloaded: StoredCreationOperation,
  expectedScope: Parameters<typeof operationScopeMatches>[1],
  currentSubreddit: CreationSubreddit | undefined,
): Promise<CreateSubscriberGoalResult | undefined> {
  const reloadedTerminal = recoverTerminalCreation(reloaded);
  if (reloadedTerminal) {
    if (operationScopeMatches(reloaded, expectedScope)) {
      await ensureTerminalCreationOperationExpiry(
        redis,
        operationKey,
        reloaded.status,
      );
      return reloadedTerminal;
    }
    throw new SubscriberGoalActorAuthorizationError(
      "inconclusive",
      options.language,
    );
  }
  if (reloaded.status === "complete") {
    if (operationScopeMatches(reloaded, expectedScope)) {
      const completed = await recoverCompletedCreation(
        reddit,
        redis,
        reloaded,
        currentSubreddit
          ? { id: currentSubreddit.id, name: currentSubreddit.name }
          : undefined,
      );
      if (completed.status === "complete") {
        await ensureTerminalCreationOperationExpiry(
          redis,
          operationKey,
          "complete",
        );
        return completed.result;
      }
      if (completed.status === "unknown") {
        throw new SubscriberGoalCreationOutcomeUnknownError(options.language);
      }
      if (completed.status === "retired") {
        if (completed.reason) {
          await retireSubscriberGoalPost(
            redis,
            completed.postId,
            completed.reason,
          );
        }
        const retired = createTerminalCreationResult(
          "retired",
          completed.postId,
        );
        await persistTerminalCreationOutcome(redis, operationKey, retired);
        return retired;
      }
    }
    throw new SubscriberGoalActorAuthorizationError(
      "inconclusive",
      options.language,
    );
  }
}

async function verifyManualCreationActor(
  reddit: RedditClient,
  options: CreateSubscriberGoalOptions,
  currentSubreddit: CreationSubreddit | undefined,
): Promise<void> {
  if (options.manualActorUserId) {
    if (!currentSubreddit) {
      throw new SubscriberGoalActorAuthorizationError(
        "inconclusive",
        options.language,
      );
    }
    const authority = await getCurrentActorAuthority({
      reddit,
      actorUserId: options.manualActorUserId,
      subredditName: currentSubreddit.name,
      requirement: "manage-posts",
    });
    if (authority.status !== "authorized") {
      throw new SubscriberGoalActorAuthorizationError(
        authority.status,
        options.language,
      );
    }
  }
}

async function recoverUncertainSubmission(
  { reddit, redis, options }: GoalCreationInput,
  operationKey: string,
  reloaded: StoredCreationOperation,
): Promise<GoalPost | undefined> {
  if (
    reloaded.status === "submitting" ||
    reloaded.status === "submission_unknown"
  ) {
    const reconciliation = await reconcileAmbiguousSubmissionUnderLock({
      reddit,
      raw: reloaded,
      language: options.language,
      nowMs: options.reconciliationNowMs ?? Date.now(),
      canStart: () => canStartBudgetedCreationStep(options),
      persist: (fields) => writeCreationOperation(redis, operationKey, fields),
    });
    const recoveredPost = reconciliation.post;
    try {
      await writeCreationOperation(redis, operationKey, {
        status: "post_submitted",
        postId: recoveredPost.id,
        updatedAt: String(Date.now()),
      });
    } catch (error) {
      logDiagnostic(
        "warn",
        "goal_creation_recovered_post_id_persistence_failed",
        {
          workflow: "create_subscriber_goal",
          phase: "recovered_post_id_persistence",
          postId: recoveredPost.id,
        },
        error,
      );
      const safeNextAt =
        reconciliation.reservation.nextAt ??
        (options.reconciliationNowMs ?? Date.now()) +
          submissionReconciliationDelayMs[0];
      throw new SubscriberGoalCreationOutcomeUnknownError(options.language, {
        status: "pending",
        attempts: reconciliation.reservation.attempts,
        nextAt: safeNextAt,
      });
    }
    logDiagnostic("info", "goal_creation_submission_adopted", {
      workflow: "create_subscriber_goal",
      phase: "submission_reconciliation",
      subredditName: reloaded.subredditName,
      attempts: reconciliation.reservation.attempts,
      postId: recoveredPost.id,
    });
    return recoveredPost;
  }
}

async function recoverSubmittedPost(
  reddit: RedditClient,
  redis: RedisClient,
  operationKey: string,
  submittedPostId: GoalPost["id"],
): Promise<
  | { post: GoalPost; terminal?: never }
  | { terminal: CreateSubscriberGoalResult; post?: never }
> {
  let recoveredPost: GoalPost;
  if (await isSubscriberGoalPostRetired(redis, submittedPostId)) {
    const retired = createTerminalCreationResult("retired", submittedPostId);
    await persistTerminalCreationOutcome(redis, operationKey, retired);
    return { terminal: retired };
  }
  try {
    recoveredPost = await reddit.getPostById(submittedPostId);
    if (!recoveredPost) {
      throw new PostTemporarilyUnavailableError(submittedPostId);
    }
  } catch (error) {
    if (isPostAbsenceCandidate(error, submittedPostId)) {
      // D13: keep the operation and post ID until a fresh read shows deletion.
      const confirmation = await confirmPostDeleted(reddit, submittedPostId);
      if (!confirmation.confirmed) {
        throw new PostTemporarilyUnavailableError(
          submittedPostId,
          confirmation.reason,
        );
      }
      await retireSubscriberGoalPost(
        redis,
        submittedPostId,
        `creation_retry_removed:${confirmation.category}`,
      );
      const retired = createTerminalCreationResult("retired", submittedPostId);
      await persistTerminalCreationOutcome(redis, operationKey, retired);
      return { terminal: retired };
    }
    throw error;
  }
  return { post: recoveredPost };
}

function creationRecoveryCallbacks(
  redis: RedisClient,
  operationKey: string,
  options: CreateSubscriberGoalOptions,
  reloaded: StoredCreationOperation,
  submissionMarker: string,
  recoveredPost: GoalPost | undefined,
): GoalCreationRecoveryHooks {
  const recoveredCrosspostDispatchResult = parseStoredJson(
    reloaded.crosspostDispatchResult,
    isCrosspostDispatchResult,
    {
      workflow: "create_subscriber_goal",
      phase: "registration_crosspost_result",
      postId: recoveredPost?.id,
    },
  );
  return {
    ...(recoveredPost ? { recoveredPost } : {}),
    ...(recoveredCrosspostDispatchResult
      ? { recoveredCrosspostDispatchResult }
      : {}),
    submissionMarker,
    onSubmissionStarted: async (subredditName, subredditId) => {
      const reconciliationNowMs = options.reconciliationNowMs ?? Date.now();
      const fields = {
        status: "submitting",
        subredditName,
        subredditId,
        updatedAt: String(reconciliationNowMs),
      };
      if (options.refresh) {
        await reserveRefreshSubmission(
          redis,
          operationKey,
          options.refresh.sourceId,
          submissionMarker,
          fields,
        );
      } else {
        await writeCreationOperation(redis, operationKey, fields);
      }
    },
    onPostSubmitted: async (postId) => {
      await writeCreationOperation(redis, operationKey, {
        status: "post_submitted",
        postId,
        updatedAt: String(Date.now()),
      });
    },
    onSubmissionUnknown: async () => {
      const reconciliationNowMs = options.reconciliationNowMs ?? Date.now();
      await writeCreationOperation(redis, operationKey, {
        status: "submission_unknown",
        reconciliationStatus: "pending",
        reconciliationAttempts: "0",
        reconciliationStartedAt: String(reconciliationNowMs),
        reconciliationNextAt: String(
          reconciliationNowMs + submissionReconciliationDelayMs[0],
        ),
        updatedAt: String(Date.now()),
      });
    },
    onRegistrationCompleted: async (postId, crosspostDispatchResult) => {
      await writeCreationOperation(redis, operationKey, {
        status: "registered",
        postId,
        crosspostDispatchResult: JSON.stringify(crosspostDispatchResult),
        updatedAt: String(Date.now()),
      });
    },
  };
}

async function persistCreationResult(
  redis: RedisClient,
  operationKey: string,
  result: CreateSubscriberGoalResult,
): Promise<CreateSubscriberGoalResult> {
  if (result.outcome !== "created") {
    await persistTerminalCreationOutcome(redis, operationKey, result);
    return result;
  }
  await writeCreationOperation(redis, operationKey, {
    status: "complete",
    postId: result.post.id,
    completedAt: String(Date.now()),
    updatedAt: String(Date.now()),
    crosspostDispatchResult: JSON.stringify(result.crosspostDispatchResult),
    highlightResult: JSON.stringify(result.highlightResult),
    flairResult: JSON.stringify(result.flairResult),
  });
  return result;
}

async function persistTerminalCreationOutcome(
  redis: RedisClient,
  operationKey: string,
  result: CreateSubscriberGoalResult,
): Promise<void> {
  await writeCreationOperation(redis, operationKey, {
    status: result.outcome,
    postId: result.post.id,
    supersedingPostId: result.supersedingPostId ?? "",
    completedAt: String(Date.now()),
    updatedAt: String(Date.now()),
  });
}
