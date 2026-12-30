import { goalRefreshKey } from "../data/goalRefresh";
import { logDiagnostic } from "../../shared/diagnostics";
import {
  finishRetirementCleanup,
  retirementAttempts,
  startRetirementCleanup,
} from "../core/postRetirementCleanup";
import { autoCreateNextGoalSuccessorsKey } from "../data/autoCreateNextGoalSchedule";
import { ensureTerminalCreationOperationExpiry } from "../data/sourcePostDeletionPrune";
import {
  retirementTombstoneKey,
  retiredSubscriberGoalTtlSeconds,
} from "../data/postRetirementState";
import { isLinkId, type LinkId, type RedisClient } from "../types";
import type { CronFailureReporter } from "../utils/cronRun";
import { boundedLockTtlMs, perPostLockTtlMs } from "../utils/lockTtl";
import { runWatchedTransaction } from "../utils/watchedTransaction";
import { updateJobRecord, type JobStorage } from "./queue";
import {
  createJobCodec,
  jobRecordFields,
  textField,
  timeField,
  type JobRecord,
} from "./record";
import { defineDueJob } from "./runner";

const retirementDueKey = "post_retirement_due_v1";
const retirementLockTtlMs = boundedLockTtlMs(
  "post_retirement",
  perPostLockTtlMs,
);
const inlineRetirementBudgetMs = 5_000;
const maintenanceFinishReserveMs = 5_000;
const batchSize = 5;
const successorScanPageSize = 500;
const successorScanPagesPerClaim = 8;
const backoff = { delaysMs: [60_000, 300_000, 900_000, 3_600_000] };
type RetirementRecord = JobRecord & {
  reason: string;
  retiredAt: number | null;
  successorCursor: number | null;
};
const codec = createJobCodec<RetirementRecord>({
  ...jobRecordFields,
  reason: textField,
  retiredAt: timeField,
  successorCursor: timeField,
});

function retirementStorage(postId: LinkId): JobStorage<RetirementRecord> {
  return {
    id: postId,
    version: "1",
    stateKey: `post_retirement_state_v1:${postId}`,
    dueKey: retirementDueKey,
    codec,
    terminalTtlSeconds: retiredSubscriberGoalTtlSeconds,
  };
}

async function enqueueRetirement(
  redis: RedisClient,
  postId: LinkId,
  reason: string,
  nowMs: number,
): Promise<RetirementRecord["status"] | undefined> {
  let existingStatus: RetirementRecord["status"] | undefined;
  // Read first instead of SET NX in the transaction, which Devvit 0.15.8
  // rejects when the key exists (S12 in audit/error-shapes.md). If
  // another run creates it after this read, that run also wrote the watched job
  // record, so nothing is written here.
  const tombstoneKey = retirementTombstoneKey(postId);
  const hasTombstone = (await redis.get(tombstoneKey)) != null;
  await updateJobRecord(
    redis,
    retirementStorage(postId),
    (current) => {
      existingStatus = current.status;
      if (existingStatus) return undefined;
      return {
        version: "1",
        status: "pending",
        nextRunAt: nowMs,
        reason,
        retiredAt: nowMs,
      };
    },
    async (tx) => {
      if (hasTombstone) return;
      await tx.set(tombstoneKey, JSON.stringify({ reason, retiredAt: nowMs }), {
        expiration: new Date(
          Date.now() + retiredSubscriberGoalTtlSeconds * 1000,
        ),
      });
    },
  );
  return existingStatus;
}

export async function retireSubscriberGoalPost(
  redis: RedisClient,
  postId: LinkId,
  reason: string,
  nowMs = Date.now(),
): Promise<void> {
  try {
    if (
      reason !== "goal_refresh" &&
      (await redis.hGet(goalRefreshKey, "source")) === postId
    ) {
      logDiagnostic("info", "retirement_deferred_for_refresh", {
        workflow: "post_retirement",
        postId,
        reason: "refresh_pending",
      });
      return;
    }
    await enqueueRetirement(redis, postId, reason, nowMs);
    let failure: Error | undefined;
    const job = retirementJob(redis, postId, false, (error) => {
      failure = error instanceof Error ? error : new Error(String(error));
    });
    const result = await job.run(redis, {
      now: Date.now,
      deadlineMs: Date.now() + inlineRetirementBudgetMs,
    });
    if (failure !== undefined) throw failure;
    if (result !== "complete")
      logDiagnostic("info", "post_retirement_deferred", {
        workflow: "post_retirement",
        postId,
        reason: result,
      });
  } catch (error) {
    logDiagnostic(
      "warn",
      "post_retirement_request_failed",
      {
        workflow: "post_retirement",
        postId,
        reason,
      },
      error,
    );
    throw error;
  }
}

// Discovery imports pre-upgrade, half-retired posts into the durable queue.
export async function resumeIncompleteRetirement(
  redis: RedisClient,
  postId: LinkId,
  source: string,
  nowMs = Date.now(),
): Promise<void> {
  try {
    const status = await enqueueRetirement(
      redis,
      postId,
      "retirement_replay",
      nowMs,
    );
    if (status === "exhausted")
      logDiagnostic("info", "subscriber_goal_retirement_replay_skipped", {
        workflow: "post_retirement",
        postId,
        source,
        reason: "already_exhausted",
      });
  } catch (error) {
    logDiagnostic(
      "warn",
      "subscriber_goal_retirement_replay_failed",
      {
        workflow: "post_retirement",
        postId,
        source,
        record: "R-W5-19",
      },
      error,
    );
  }
}

function retirementJob(
  redis: RedisClient,
  postId: LinkId,
  allowScan: boolean,
  onFailure?: (error: unknown) => void,
) {
  return defineDueJob({
    storage: retirementStorage(postId),
    lockKey: `post_retirement_lock_v1:${postId}`,
    lockTtlMs: retirementLockTtlMs,
    backoff,
    async handle(record, startedAt, canStart) {
      try {
        return await runRetirementCleanup(
          redis,
          postId,
          record,
          startedAt,
          allowScan,
          canStart,
        );
      } catch (error) {
        onFailure?.(error);
        throw error;
      }
    },
  });
}

async function runRetirementCleanup(
  redis: RedisClient,
  postId: LinkId,
  record: Partial<RetirementRecord>,
  nowMs: number,
  allowScan: boolean,
  canStart: () => boolean,
) {
  const { reason, retiredAt, successorCursor } = record;
  if (reason === undefined || retiredAt == null)
    throw new Error("Retirement record is missing its reason or time");
  const tombstoneKey = retirementTombstoneKey(postId);
  const existingTombstone = await redis.get(tombstoneKey);
  await redis.set(
    tombstoneKey,
    existingTombstone ?? JSON.stringify({ reason, retiredAt }),
    { expiration: new Date(nowMs + retiredSubscriberGoalTtlSeconds * 1000) },
  );

  const { attempt, assertComplete } = retirementAttempts(postId);
  await startRetirementCleanup(redis, postId, attempt);
  assertComplete();

  const defer = { status: "defer" as const, nextRunAt: nowMs + 1 };
  if (!canStart()) return defer;
  if (allowScan && successorCursor !== null) {
    let finishedScanning = false;
    await attempt("successor_reverse", async () => {
      finishedScanning = await scanRetiredSuccessors(
        redis,
        postId,
        successorCursor ?? 0,
        canStart,
      );
    });
    assertComplete();
    if (!finishedScanning) return defer;
  } else if (
    !allowScan &&
    successorCursor !== null &&
    (await redis.hLen(autoCreateNextGoalSuccessorsKey)) !== 0
  ) {
    return defer;
  }

  if (!canStart()) return defer;
  await finishRetirementCleanup(redis, postId, nowMs, attempt, assertComplete);
  logDiagnostic("info", "subscriber_goal_retired", {
    workflow: "post_retirement",
    postId,
    reason,
    replay: record.startedAt != null || reason === "retirement_replay",
  });
  return { status: "complete" as const };
}

async function scanRetiredSuccessors(
  redis: RedisClient,
  postId: LinkId,
  firstCursor: number,
  canStart: () => boolean,
): Promise<boolean> {
  const { stateKey } = retirementStorage(postId);
  let cursor: number | null = firstCursor;
  for (
    let page = 0;
    page < successorScanPagesPerClaim && cursor !== null && canStart();
    page += 1
  ) {
    cursor = await pruneRetiredSuccessorPage(redis, postId, stateKey, cursor);
  }
  return cursor === null;
}

// The runner owns the per-post claim. Each page commits its cursor with the
// deletions, and WATCH prevents deleting a mapping changed since the scan read.
async function pruneRetiredSuccessorPage(
  redis: RedisClient,
  postId: LinkId,
  stateKey: string,
  cursor: number,
): Promise<number | null> {
  return runWatchedTransaction({
    redis,
    keys: [autoCreateNextGoalSuccessorsKey],
    attempts: 1,
    prepare: async () => {
      const page = await redis.hScan(
        autoCreateNextGoalSuccessorsKey,
        cursor,
        undefined,
        successorScanPageSize,
      );
      const reverseFields = page.fieldValues
        .filter(({ value }) => value === postId)
        .map(({ field }) => field);
      // #515: set expiry before removing the reverse mappings; throw on failure
      // so the cursor stays on this page and retirement retries until both the
      // expiry and mapping removal succeed.
      for (const sourcePostId of reverseFields) {
        const expiry = await ensureTerminalCreationOperationExpiry(
          redis,
          `subscriber_goal_creation_v1:auto-next:${sourcePostId}`,
        );
        if (expiry.outcome === "failed") {
          throw expiry.error instanceof Error
            ? expiry.error
            : new Error("Failed to set creation operation expiry.");
        }
      }
      const successorCursor = page.cursor === 0 ? null : page.cursor;
      return {
        result: successorCursor,
        write: async (tx) => {
          if (reverseFields.length)
            await tx.hDel(autoCreateNextGoalSuccessorsKey, reverseFields);
          await tx.hSet(stateKey, codec.serialize({ successorCursor }));
        },
      };
    },
    exhaustedError: () =>
      new Error("Successor mappings changed during retirement"),
  });
}

export async function processPostRetirements(
  redis: RedisClient,
  deadlineMs: number,
  fail: CronFailureReporter,
): Promise<
  { status: "acted"; detail: string } | { status: "skipped"; reason: string }
> {
  const workDeadline = deadlineMs - maintenanceFinishReserveMs;
  if (Date.now() >= workDeadline)
    return { status: "skipped", reason: "budget_exhausted" };
  const due = await redis.zRange(retirementDueKey, 0, Date.now(), {
    by: "score",
    limit: { offset: 0, count: batchSize },
  });
  if (due.length === 0) return { status: "skipped", reason: "nothing_due" };

  let processed = 0;
  for (const { member } of due) {
    if (Date.now() >= workDeadline) {
      logDiagnostic("info", "post_retirement_maintenance_deferred", {
        workflow: "post_retirement",
        reason: "budget_exhausted",
        remaining: due.length - processed,
      });
      break;
    }
    try {
      if (!isLinkId(member)) {
        await redis.zRem(retirementDueKey, [member]);
        throw new Error("Removed an invalid retirement queue member");
      }
      const job = retirementJob(redis, member, true, () => fail("cleanup"));
      const outcome = await job.run(redis, {
        now: Date.now,
        deadlineMs: workDeadline,
      });
      if (outcome === "exhausted") fail("exhausted");
      logDiagnostic("info", "post_retirement_maintenance_result", {
        workflow: "post_retirement",
        postId: member,
        reason: outcome,
      });
    } catch (error) {
      fail("record");
      logDiagnostic(
        "warn",
        "post_retirement_maintenance_failed",
        {
          workflow: "post_retirement",
          postId: member,
        },
        error,
      );
    }
    processed += 1;
  }
  return processed
    ? { status: "acted", detail: `processed=${processed}` }
    : { status: "skipped", reason: "budget_exhausted" };
}
