import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  activeFaultWorld,
  createFaultWorld,
  devvitServerMock,
  Gate,
} from "../testing/faultHarness";

vi.mock("@devvit/web/server", () => devvitServerMock());

import {
  createSubscriberGoal,
  SubscriberGoalCreationOutcomeUnknownError,
} from "../core/createSubscriberGoal";
import { submissionReconciliationDelayMs } from "../core/subscriberGoalCreationModel";
import {
  saveCreateGoalDraft,
  getCreateGoalDraft,
} from "../data/createGoalDraft";
import { subscriberGoalsKey } from "../data/subGoalData";
import type { ServerAppSettings } from "../settings";
import {
  clearManualCreationRecovery,
  clearManualCreationRecoveryIfNotSubmitted,
  enqueueManualCreationRecovery,
  findMatchingPendingManualCreation,
  getActivePendingManualCreation,
  hasActivePendingManualCreation,
  manualGoalCreationPendingByUserKey,
  manualGoalCreationPendingMatchKey,
  manualGoalCreationRecoveryDueKey,
  manualGoalCreationRecoveryPayloadKey,
  type ManualCreationRecoveryPayload,
} from "./manualCreationRecovery";
import { communityGoalMutationLockKey } from "../core/communityGoalMutation";
import { temporarilyRemovedPostRecheckDelayMs } from "../utils/postStatus";
import { dispatchScheduledJobs } from "./scheduled";

const appSettings: ServerAppSettings = {
  promoSubreddit: "SubGoal",
  crosspostAuthoritySubreddit: "SubGoal",
  crosspostMaxSourcePostAgeMinutes: 10,
  crosspostIngestionEnabled: true,
  crosspostMaxRevisionAgeMinutes: 10,
  maxCrosspostsPerRun: 2,
  maxCrosspostsPerHour: 10,
  crosspostRetryWindowMinutes: 1440,
  crosspostRetryBaseDelaySeconds: 60,
  crosspostRetryMaxDelayMinutes: 30,
  crosspostPendingBatchSize: 25,
};

function makePayload(
  operationId: string,
  creationAttemptId = "attempt-208",
): ManualCreationRecoveryPayload {
  return {
    operationId,
    userId: "t2_mod",
    creationAttemptId,
    options: {
      title: "Road to 2,000",
      goal: 2000,
      subredditDisplayName: "r/TestSub",
      crosspost: false,
      colorTheme: "blue",
      postHeight: "regular",
      autoCreateNextGoal: true,
      language: "en",
      cancelPendingAutoCreateGoals: true,
      operationId,
      manualActorUserId: "t2_mod",
    },
  };
}

function setupHarness() {
  const world = createFaultWorld({
    id: "t5_test",
    name: "TestSub",
    numberOfSubscribers: 1500,
  });
  activeFaultWorld.current = world;
  onTestFinished(() => {
    delete activeFaultWorld.current;
  });
  world.redditImpl.moderators.push(
    {
      id: "t2_mod",
      username: "mod_user",
      permissions: ["all"],
    },
    {
      id: "t2_app",
      username: "subscriber-goal",
      permissions: ["all"],
    },
  );
  world.redditImpl.currentUser = { id: "t2_mod", username: "mod_user" };
  return {
    reddit: world.reddit,
    redis: world.redis,
    rawReddit: world.redditImpl,
    rawRedis: world.redisImpl,
    plan: world.plan,
  };
}

describe("manualCreationRecovery (#208 F-01-1)", () => {
  it("recovers a lost-response goal past 100 newer posts (and newly arriving posts) without another moderator action", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    });

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-100-newer";
    const payload = makePayload(operationId, "attempt-100-newer");

    await saveCreateGoalDraft(redis as never, payload.userId, {
      stage: "follow-up",
      creationAttemptId: payload.creationAttemptId,
      language: "en",
      postHeight: "regular",
      subredditDisplayName: "r/TestSub",
      customDeveloperField: "",
      details: {
        kind: "subscriber-goal",
        postTitle: "Road to 2,000",
        subscriberGoal: 2000,
        colorTheme: "blue",
        crosspost: false,
        afterSubscribePreset: "top-post-day",
      },
    });
    await enqueueManualCreationRecovery(
      redis as never,
      payload,
      t0 + submissionReconciliationDelayMs[0],
      t0,
    );

    // Reddit creates the post, then the response is lost.
    plan.add({
      target: "reddit",
      method: "submitCustomPost",
      mode: "commit-then-throw",
      error: new Error("connection reset after submit"),
    });
    await expect(
      createSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings,
        options: { ...payload.options, requestDeadlineMs: t0 + 25_000 },
      }),
    ).rejects.toBeInstanceOf(SubscriberGoalCreationOutcomeUnknownError);

    expect(rawReddit.posts.size).toBe(1);
    const createdPost = [...rawReddit.posts.values()][0]!;
    createdPost.createdAt = new Date(t0);

    expect(createdPost.postData).toMatchObject({
      submissionMarker: expect.any(String),
      goal: { v: 1, target: 2000, postHeight: "regular" },
    });
    // Keep the lookalike older: a newer classic goal legitimately supersedes this one.
    rawReddit.addPost({
      id: "t3_lookalike",
      createdAt: new Date(t0 - 1000),
      postData: {
        ...createdPost.postData,
        submissionMarker: "other-operation",
      },
    });

    // 100 newer posts push the created goal off page 1 of /new.
    for (let i = 1; i <= 100; i += 1) {
      rawReddit.addPost({
        id: `t3_newer${i}`,
        createdAt: new Date(t0 + i * 1_000),
      });
    }

    // Simulate cron environment: no interactive user session during background recovery.
    rawReddit.currentUser = undefined;

    // Pass 1 (no moderator action): scans page 1 (newest 100), saves cursor.
    const t1 = t0 + submissionReconciliationDelayMs[0] + 1_000;
    vi.setSystemTime(t1);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t1 + 25_000,
    );

    const opAfterPass1 = await rawRedis.hGetAll(
      `subscriber_goal_creation_v1:${operationId}`,
    );
    expect(opAfterPass1.status).toBe("submission_unknown");
    expect(opAfterPass1.reconciliationScanAfter).toBe("t3_newer1");
    expect(opAfterPass1.reconciliationScanPages).toBe("1");
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(1);

    // 25 more new posts arrive at the top of /new before pass 2 runs.
    for (let i = 101; i <= 125; i += 1) {
      rawReddit.addPost({
        id: `t3_newer${i}`,
        createdAt: new Date(t0 + i * 1_000),
      });
    }

    // Pass 2: resumes from after="t3_newer1", finds the unique verified goal,
    // registers & finishes managing it once, and cleans up the queue + draft.
    const t2 = Number(opAfterPass1.reconciliationNextAt) + 1_000;
    vi.setSystemTime(t2);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t2 + 25_000,
    );

    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(1);
    const opAfterPass2 = await rawRedis.hGetAll(
      `subscriber_goal_creation_v1:${operationId}`,
    );
    expect(opAfterPass2.status).toBe("complete");
    expect(opAfterPass2.postId).toBe(createdPost.id);
    expect(
      await rawRedis.hGet(subscriberGoalsKey, `${createdPost.id}_goal`),
    ).toBe("2000");
    expect(
      await rawRedis.zScore(manualGoalCreationRecoveryDueKey, operationId),
    ).toBeUndefined();
    expect(
      await rawRedis.get(manualGoalCreationRecoveryPayloadKey(operationId)),
    ).toBeUndefined();
    expect(
      await getCreateGoalDraft(
        redis as never,
        payload.userId,
        payload.creationAttemptId,
      ),
    ).toBeNull();

    // Running the job a second time is a no-op with still only 1 submission.
    vi.setSystemTime(t2 + 60_000);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t2 + 85_000,
    );
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(1);
  });

  it("serializes concurrent recovery runs and submits only once", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    });

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-concurrent";
    const payload = makePayload(operationId, "attempt-concurrent");

    await enqueueManualCreationRecovery(
      redis as never,
      payload,
      t0 + submissionReconciliationDelayMs[0],
      t0,
    );
    plan.add({
      target: "reddit",
      method: "submitCustomPost",
      mode: "commit-then-throw",
      error: new Error("timeout"),
    });
    await expect(
      createSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings,
        options: { ...payload.options, requestDeadlineMs: t0 + 25_000 },
      }),
    ).rejects.toBeInstanceOf(SubscriberGoalCreationOutcomeUnknownError);

    const gate = new Gate();
    plan.add({
      target: "reddit",
      method: "getPostData",
      mode: "pause",
      gate,
    });

    const t1 = t0 + submissionReconciliationDelayMs[0] + 1_000;
    vi.setSystemTime(t1);
    const first = dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t1 + 25_000,
    );
    await gate.reached;

    const second = dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t1 + 25_000,
    );
    const secondResults = await second;
    expect(secondResults.get("manual_goal_creation_recovery")).toBe("busy");

    gate.release();
    await first;

    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(1);
    const op = await rawRedis.hGetAll(
      `subscriber_goal_creation_v1:${operationId}`,
    );
    expect(op.status).toBe("complete");
    expect(op.postId).toBe([...rawReddit.posts.values()][0]!.id);
  });

  it("preserves cursor and adopts nothing on incomplete marker reads, then recovers on retry", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    });

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-incomplete";
    const payload = makePayload(operationId, "attempt-incomplete");
    await enqueueManualCreationRecovery(
      redis as never,
      payload,
      t0 + submissionReconciliationDelayMs[0],
      t0,
    );
    plan.add({
      target: "reddit",
      method: "submitCustomPost",
      mode: "commit-then-throw",
      error: new Error("lost"),
    });
    await expect(
      createSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings,
        options: { ...payload.options, requestDeadlineMs: t0 + 25_000 },
      }),
    ).rejects.toBeInstanceOf(SubscriberGoalCreationOutcomeUnknownError);

    const createdPost = [...rawReddit.posts.values()][0]!;
    createdPost.createdAt = new Date(t0);
    rawReddit.addPost({ id: "t3_first", createdAt: new Date(t0 + 2_000) });

    // Reading the created post's marker fails on pass 1.
    plan.add({
      target: "reddit",
      method: "getPostData",
      match: ([postId]) => postId === createdPost.id,
      error: new Error("post data read failed"),
    });

    const t1 = t0 + submissionReconciliationDelayMs[0] + 1_000;
    vi.setSystemTime(t1);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t1 + 25_000,
    );

    const opAfterFail = await rawRedis.hGetAll(
      `subscriber_goal_creation_v1:${operationId}`,
    );
    expect(opAfterFail.status).toBe("submission_unknown");
    // Cursor stopped at t3_first (did NOT advance past the failed post).
    expect(opAfterFail.reconciliationScanAfter).toBe("t3_first");
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(1);
    expect(
      await rawRedis.hGet(subscriberGoalsKey, createdPost.id),
    ).toBeUndefined();

    // Pass 2 resumes after t3_first and recovers createdPost.
    const t2 = Number(opAfterFail.reconciliationNextAt) + 1_000;
    vi.setSystemTime(t2);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t2 + 25_000,
    );

    const opRecovered = await rawRedis.hGetAll(
      `subscriber_goal_creation_v1:${operationId}`,
    );
    expect(opRecovered.status).toBe("complete");
    expect(opRecovered.postId).toBe(createdPost.id);
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(1);
  });

  it("refuses to adopt conflicting marker matches, preserves evidence, and caps retries", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    });

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-conflict";
    const payload = makePayload(operationId, "attempt-conflict");
    await enqueueManualCreationRecovery(
      redis as never,
      payload,
      t0 + submissionReconciliationDelayMs[0],
      t0,
    );
    plan.add({
      target: "reddit",
      method: "submitCustomPost",
      mode: "commit-then-throw",
      error: new Error("lost"),
    });
    await expect(
      createSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings,
        options: { ...payload.options, requestDeadlineMs: t0 + 25_000 },
      }),
    ).rejects.toBeInstanceOf(SubscriberGoalCreationOutcomeUnknownError);

    const opKey = `subscriber_goal_creation_v1:${operationId}`;
    const opInitial = await rawRedis.hGetAll(opKey);
    // Add a second conflicting post with the exact same submissionMarker.
    rawReddit.addPost({
      id: "t3_conflict",
      createdAt: new Date(t0 + 500),
      postData: { submissionMarker: opInitial.submissionMarker },
    });

    // Drive through all capped reconciliation attempts.
    let now = t0 + submissionReconciliationDelayMs[0] + 1_000;
    for (let i = 0; i < submissionReconciliationDelayMs.length; i += 1) {
      vi.setSystemTime(now);
      await dispatchScheduledJobs(
        reddit as never,
        redis as never,
        appSettings,
        now + 25_000,
      );
      const op = await rawRedis.hGetAll(opKey);
      if (op.reconciliationStatus === "exhausted") break;
      now = Number(op.reconciliationNextAt) + 1_000;
    }

    const opFinal = await rawRedis.hGetAll(opKey);
    expect(opFinal.status).toBe("submission_unknown");
    expect(opFinal.reconciliationStatus).toBe("exhausted");
    expect(opFinal.reconciliationReason).toBe("ambiguous_matches");
    expect(opFinal.reconciliationMatchPostIds).toContain("t3_conflict");
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(1);
    expect(await rawRedis.hGetAll(subscriberGoalsKey)).toEqual({});
    expect(
      await rawRedis.zScore(manualGoalCreationRecoveryDueKey, operationId),
    ).toBeUndefined();
    expect(
      warnSpy.mock.calls.some(([line]) =>
        String(line).includes("manual_creation_recovery_exhausted"),
      ),
    ).toBe(true);
  });

  it("never initiates a new submission when the operation did not reach submitting", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => infoSpy.mockRestore());

    const { reddit, redis, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-never-submitted";
    const payload = makePayload(operationId, "attempt-never-submitted");
    await enqueueManualCreationRecovery(redis as never, payload, t0, t0);

    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t0 + 25_000,
    );

    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(0);
    expect(
      await rawRedis.zScore(manualGoalCreationRecoveryDueKey, operationId),
    ).toBeUndefined();
    expect(
      infoSpy.mock.calls.some(
        ([line]) =>
          String(line).includes("manual_creation_recovery_skipped") &&
          String(line).includes('"reason":"not_submitted"'),
      ),
    ).toBe(true);
  });

  it("retries transient recovery errors with backoff and caps at exhaustion", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    const { reddit, redis, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-transient-cap";
    const payload = makePayload(operationId, "attempt-transient-cap");
    await rawRedis.hSet(`subscriber_goal_creation_v1:${operationId}`, {
      status: "submission_unknown",
      submissionMarker: "marker-transient",
      subredditId: "t5_test",
      subredditName: "TestSub",
      actorUserId: "t2_mod",
      reconciliationStatus: "pending",
      reconciliationNextAt: String(t0),
    });
    await enqueueManualCreationRecovery(redis as never, payload, t0, t0);

    // Every recovery attempt fails with a transient subreddit lookup error.
    plan.add({
      target: "reddit",
      method: "getCurrentSubreddit",
      times: 10,
      error: new Error("reddit 503"),
    });

    const fail = vi.fn();
    let now = t0;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      vi.setSystemTime(now);
      await dispatchScheduledJobs(
        reddit as never,
        redis as never,
        appSettings,
        now + 25_000,
        undefined,
        fail,
      );
      const nextDue = await rawRedis.zScore(
        manualGoalCreationRecoveryDueKey,
        operationId,
      );
      if (attempt < 6) {
        expect(nextDue).toBeGreaterThan(now);
        now = nextDue! + 1_000;
      } else {
        expect(nextDue).toBeUndefined();
      }
    }

    expect(fail).toHaveBeenCalledWith("manual_goal_creation_recovery");
    expect(
      errorSpy.mock.calls.some(
        ([line]) =>
          String(line).includes("manual_creation_recovery_failed") &&
          String(line).includes('"exhausted":true'),
      ),
    ).toBe(true);
    // Durable operation hash is preserved even after recovery exhausts.
    expect(
      (await rawRedis.hGetAll(`subscriber_goal_creation_v1:${operationId}`))
        .status,
    ).toBe("submission_unknown");
  });

  it("does not skip an earlier match on the same page when a later getPostData throws", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    });

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-match-then-fail";
    const payload = makePayload(operationId, "attempt-match-then-fail");
    await enqueueManualCreationRecovery(
      redis as never,
      payload,
      t0 + submissionReconciliationDelayMs[0],
      t0,
    );
    plan.add({
      target: "reddit",
      method: "submitCustomPost",
      mode: "commit-then-throw",
      error: new Error("lost"),
    });
    await expect(
      createSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings,
        options: { ...payload.options, requestDeadlineMs: t0 + 25_000 },
      }),
    ).rejects.toBeInstanceOf(SubscriberGoalCreationOutcomeUnknownError);

    const createdPost = [...rawReddit.posts.values()][0]!;
    createdPost.createdAt = new Date(t0 + 2_000);
    // An older post on the same page fails getPostData AFTER createdPost matched.
    rawReddit.addPost({ id: "t3_older_fail", createdAt: new Date(t0) });
    plan.add({
      target: "reddit",
      method: "getPostData",
      match: ([postId]) => postId === "t3_older_fail",
      error: new Error("post data unavailable"),
    });

    const t1 = t0 + submissionReconciliationDelayMs[0] + 1_000;
    vi.setSystemTime(t1);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t1 + 25_000,
    );

    const opAfterFail = await rawRedis.hGetAll(
      `subscriber_goal_creation_v1:${operationId}`,
    );
    expect(opAfterFail.status).toBe("submission_unknown");
    // Must stay at page start ("") rather than advancing past createdPost.
    expect(opAfterFail.reconciliationScanAfter).toBe("");

    // Pass 2 re-scans the page cleanly and adopts createdPost.
    const t2 = Number(opAfterFail.reconciliationNextAt) + 1_000;
    vi.setSystemTime(t2);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t2 + 25_000,
    );

    const opRecovered = await rawRedis.hGetAll(
      `subscriber_goal_creation_v1:${operationId}`,
    );
    expect(opRecovered.status).toBe("complete");
    expect(opRecovered.postId).toBe(createdPost.id);
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(1);
  });

  it("retries and finishes when getAppUser fails after the post is found (claimed with postId)", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    });

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-claimed-postid";
    const payload = makePayload(operationId, "attempt-claimed-postid");
    const post = rawReddit.addPost({ id: "t3_found", createdAt: new Date(t0) });
    await rawRedis.hSet(`subscriber_goal_creation_v1:${operationId}`, {
      status: "claimed",
      postId: post.id,
      startedAt: String(t0),
      submissionMarker: "marker-claimed",
      subredditId: "t5_test",
      subredditName: "TestSub",
      actorUserId: "t2_mod",
    });
    await enqueueManualCreationRecovery(redis as never, payload, t0, t0);

    // First run fails permission lookup (getAppUser); status stays claimed with postId.
    plan.add({
      target: "reddit",
      method: "getAppUser",
      error: new Error("reddit app user lookup down"),
    });
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t0 + 25_000,
    );
    const nextDue = await rawRedis.zScore(
      manualGoalCreationRecoveryDueKey,
      operationId,
    );
    expect(nextDue).toBeGreaterThan(t0);

    // Second run succeeds and registers the post without submitting a new one.
    vi.setSystemTime(nextDue! + 1_000);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      nextDue! + 26_000,
    );
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(0);
    expect(
      (await rawRedis.hGetAll(`subscriber_goal_creation_v1:${operationId}`))
        .status,
    ).toBe("complete");
    expect(await rawRedis.hGet(subscriberGoalsKey, `${post.id}_goal`)).toBe(
      "2000",
    );
  });

  it("retries and finishes when post.approve fails after registration (registered with postId)", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    });

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-registered-approve";
    const payload = makePayload(operationId, "attempt-registered-approve");
    const post = rawReddit.addPost({
      id: "t3_reg",
      createdAt: new Date(t0),
    });
    let failApproveOnce = true;
    const origApprove = post.approve;
    post.approve = async () => {
      if (failApproveOnce) {
        failApproveOnce = false;
        throw new Error("approve temporary failure");
      }
      return origApprove();
    };
    await rawRedis.hSet(`subscriber_goal_creation_v1:${operationId}`, {
      status: "registered",
      postId: post.id,
      startedAt: String(t0),
      submissionMarker: "marker-reg",
      subredditId: "t5_test",
      subredditName: "TestSub",
      actorUserId: "t2_mod",
    });
    await enqueueManualCreationRecovery(redis as never, payload, t0, t0);

    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t0 + 25_000,
    );
    const nextDue = await rawRedis.zScore(
      manualGoalCreationRecoveryDueKey,
      operationId,
    );
    expect(nextDue).toBeGreaterThan(t0);
    expect(rawReddit.approvals).toEqual([]);

    vi.setSystemTime(nextDue! + 1_000);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      nextDue! + 26_000,
    );
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(0);
    expect(rawReddit.approvals).toEqual([post.id]);
    expect(
      (await rawRedis.hGetAll(`subscriber_goal_creation_v1:${operationId}`))
        .status,
    ).toBe("complete");
  });

  it("retries and finishes when a submitted post is temporarily spam-filtered then approved", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    });

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-spam-filtered";
    const payload = makePayload(operationId, "attempt-spam-filtered");
    const post = rawReddit.addPost({
      id: "t3_spam",
      createdAt: new Date(t0),
      removedByCategory: "reddit",
    });
    await rawRedis.hSet(`subscriber_goal_creation_v1:${operationId}`, {
      status: "post_submitted",
      postId: post.id,
      startedAt: String(t0),
      submissionMarker: "marker-spam",
      subredditId: "t5_test",
      subredditName: "TestSub",
      actorUserId: "t2_mod",
    });
    await enqueueManualCreationRecovery(redis as never, payload, t0, t0);

    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t0 + 25_000,
    );
    const nextDue = await rawRedis.zScore(
      manualGoalCreationRecoveryDueKey,
      operationId,
    );
    expect(nextDue).toBeGreaterThan(t0);

    // Moderator approves the post before the retry runs.
    delete post.removedByCategory;
    vi.setSystemTime(nextDue! + 1_000);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      nextDue! + 26_000,
    );
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(0);
    expect(
      (await rawRedis.hGetAll(`subscriber_goal_creation_v1:${operationId}`))
        .status,
    ).toBe("complete");
    expect(await rawRedis.hGet(subscriberGoalsKey, `${post.id}_goal`)).toBe(
      "2000",
    );
  });

  it("skips claimed without a saved postId and never submits", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => infoSpy.mockRestore());

    const { reddit, redis, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-claimed-no-postid";
    const payload = makePayload(operationId, "attempt-claimed-no-postid");
    await rawRedis.hSet(`subscriber_goal_creation_v1:${operationId}`, {
      status: "claimed",
      startedAt: String(t0),
    });
    await enqueueManualCreationRecovery(redis as never, payload, t0, t0);

    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t0 + 25_000,
    );
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(0);
    expect(
      await rawRedis.zScore(manualGoalCreationRecoveryDueKey, operationId),
    ).toBeUndefined();
  });

  it("finds a delayed post on the next pass even with 200+ older posts created before submission", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    });

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-listing-delay";
    const payload = makePayload(operationId, "attempt-listing-delay");

    // 250 older posts from hours before the submission.
    for (let i = 1; i <= 250; i += 1) {
      rawReddit.addPost({
        id: `t3_old${i}`,
        createdAt: new Date(t0 - (i + 10) * 60_000),
      });
    }
    await enqueueManualCreationRecovery(
      redis as never,
      payload,
      t0 + submissionReconciliationDelayMs[0],
      t0,
    );
    plan.add({
      target: "reddit",
      method: "submitCustomPost",
      mode: "commit-then-throw",
      error: new Error("lost"),
    });
    await expect(
      createSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings,
        options: { ...payload.options, requestDeadlineMs: t0 + 25_000 },
      }),
    ).rejects.toBeInstanceOf(SubscriberGoalCreationOutcomeUnknownError);

    const createdPost = [...rawReddit.posts.values()].find(
      (p) => !p.id.startsWith("t3_old"),
    )!;
    createdPost.createdAt = new Date(t0);
    // Hide the goal during pass 1 (listing delay / spam filter).
    rawReddit.hiddenFromListing.add(createdPost.id);

    const t1 = t0 + submissionReconciliationDelayMs[0] + 1_000;
    vi.setSystemTime(t1);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t1 + 25_000,
    );
    const opAfterPass1 = await rawRedis.hGetAll(
      `subscriber_goal_creation_v1:${operationId}`,
    );
    expect(opAfterPass1.status).toBe("submission_unknown");
    // Stopped at the startedAt cutoff instead of advancing into older posts.
    expect(opAfterPass1.reconciliationScanAfter).toBe("");

    // Goal appears in /new before pass 2 -> found immediately on pass 2!
    rawReddit.hiddenFromListing.delete(createdPost.id);
    const t2 = Number(opAfterPass1.reconciliationNextAt) + 1_000;
    vi.setSystemTime(t2);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t2 + 25_000,
    );
    const opAfterPass2 = await rawRedis.hGetAll(
      `subscriber_goal_creation_v1:${operationId}`,
    );
    expect(opAfterPass2.status).toBe("complete");
    expect(opAfterPass2.postId).toBe(createdPost.id);
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(1);
  });

  it("logs budget_deferred with repeatCount and firstSeenAt and caps exhaustion", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    });

    const { reddit, redis, rawRedis } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-budget-cap";
    const payload = makePayload(operationId, "attempt-budget-cap");
    await rawRedis.hSet(`subscriber_goal_creation_v1:${operationId}`, {
      status: "submission_unknown",
      submissionMarker: "marker-budget",
      subredditId: "t5_test",
      subredditName: "TestSub",
      actorUserId: "t2_mod",
      reconciliationStatus: "pending",
      reconciliationNextAt: String(t0),
    });
    await enqueueManualCreationRecovery(redis as never, payload, t0, t0);

    const fail = vi.fn();
    let now = t0;
    for (let i = 1; i <= 20; i += 1) {
      vi.setSystemTime(now);
      // Only 11 seconds left (< 12s goalCreationFinishReserveMs).
      await dispatchScheduledJobs(
        reddit as never,
        redis as never,
        appSettings,
        now + 11_000,
        undefined,
        fail,
      );
      const nextDue = await rawRedis.zScore(
        manualGoalCreationRecoveryDueKey,
        operationId,
      );
      if (i < 20) {
        expect(nextDue).toBeGreaterThan(now);
        now = nextDue! + 1_000;
      } else {
        expect(nextDue).toBeUndefined();
      }
    }

    expect(
      infoSpy.mock.calls.some(
        ([line]) =>
          String(line).includes("manual_creation_recovery_deferred") &&
          String(line).includes('"reason":"budget_deferred"') &&
          String(line).includes('"repeatCount":1') &&
          String(line).includes(
            `"firstSeenAt":"${new Date(t0).toISOString()}"`,
          ),
      ),
    ).toBe(true);
    expect(
      warnSpy.mock.calls.some(
        ([line]) =>
          String(line).includes("manual_creation_recovery_exhausted") &&
          String(line).includes('"reason":"budget_deferred_exhausted"'),
      ),
    ).toBe(true);
    expect(fail).toHaveBeenCalledWith("manual_goal_creation_recovery");
  });

  it.each([
    ["tiny", { postHeight: "tiny" as const, autoCreateNextGoal: false }],
    [
      "cta",
      {
        postHeight: "cta" as const,
        autoCreateNextGoal: false,
        afterSubscribeAction: {
          type: "newest-post" as const,
          buttonText: "See Newest",
          colorTheme: "blue" as const,
        },
      },
    ],
  ])(
    "recovers a lost-response %s post in the background without moderator action",
    async (kind, optionOverrides) => {
      vi.useFakeTimers();
      const t0 = Date.parse("2026-09-01T12:00:00.000Z");
      vi.setSystemTime(t0);
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      onTestFinished(() => {
        infoSpy.mockRestore();
        warnSpy.mockRestore();
      });

      const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
      const operationId = `manual-v2:t5_test:t2_mod:attempt-${kind}`;
      const basePayload = makePayload(operationId, `attempt-${kind}`);
      const { goal: _goal, ...baseOptionsWithoutGoal } = basePayload.options;
      const payload: ManualCreationRecoveryPayload = {
        ...basePayload,
        options: {
          ...baseOptionsWithoutGoal,
          ...optionOverrides,
        },
      };
      await enqueueManualCreationRecovery(
        redis as never,
        payload,
        t0 + submissionReconciliationDelayMs[0],
        t0,
      );
      plan.add({
        target: "reddit",
        method: "submitCustomPost",
        mode: "commit-then-throw",
        error: new Error("lost"),
      });
      await expect(
        createSubscriberGoal({
          reddit: reddit as never,
          redis: redis as never,
          appSettings,
          options: { ...payload.options, requestDeadlineMs: t0 + 25_000 },
        }),
      ).rejects.toBeInstanceOf(SubscriberGoalCreationOutcomeUnknownError);

      rawReddit.currentUser = undefined;
      const t1 = t0 + submissionReconciliationDelayMs[0] + 1_000;
      vi.setSystemTime(t1);
      await dispatchScheduledJobs(
        reddit as never,
        redis as never,
        appSettings,
        t1 + 25_000,
      );

      expect(
        plan.log.filter((c) => c.method === "submitCustomPost"),
      ).toHaveLength(1);
      const op = await rawRedis.hGetAll(
        `subscriber_goal_creation_v1:${operationId}`,
      );
      expect(op.status).toBe("complete");
      expect(op.postId).toBe([...rawReddit.posts.values()][0]!.id);
    },
  );

  it("pauses a spam-filtered post for 45+ minutes without burning error attempts, then finishes on approval (Wave 2 #1)", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    });

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-filtered-45m";
    const payload = makePayload(operationId, "attempt-filtered-45m");
    const post = rawReddit.addPost({
      id: "t3_filtered_45m",
      createdAt: new Date(t0),
      removedByCategory: "reddit",
    });
    await rawRedis.hSet(`subscriber_goal_creation_v1:${operationId}`, {
      status: "post_submitted",
      postId: post.id,
      startedAt: String(t0),
      submissionMarker: "marker-filtered-45m",
      subredditId: "t5_test",
      subredditName: "TestSub",
      actorUserId: "t2_mod",
    });
    await enqueueManualCreationRecovery(redis as never, payload, t0, t0);

    // Stay filtered across 4 rechecks (~60 minutes, well past the old 31m cap).
    let now = t0;
    for (let i = 1; i <= 4; i += 1) {
      vi.setSystemTime(now);
      await dispatchScheduledJobs(
        reddit as never,
        redis as never,
        appSettings,
        now + 25_000,
      );
      const nextDue = await rawRedis.zScore(
        manualGoalCreationRecoveryDueKey,
        operationId,
      );
      expect(nextDue).toBe(now + temporarilyRemovedPostRecheckDelayMs);
      now = nextDue! + 1_000;
    }
    expect(
      infoSpy.mock.calls.some(
        ([line]) =>
          String(line).includes("manual_creation_recovery_post_paused") &&
          String(line).includes('"repeatCount":4'),
      ),
    ).toBe(true);

    // Approved after 60 minutes -> finishes managing without a new submission.
    delete post.removedByCategory;
    vi.setSystemTime(now);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      now + 25_000,
    );
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(0);
    expect(
      (await rawRedis.hGetAll(`subscriber_goal_creation_v1:${operationId}`))
        .status,
    ).toBe("complete");
    expect(await rawRedis.hGet(subscriberGoalsKey, `${post.id}_goal`)).toBe(
      "2000",
    );
  });

  it("caps paused filtered-post recovery after the 24-hour operation window (Wave 2 #1)", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warnSpy.mockRestore());

    const { reddit, redis, rawReddit, rawRedis } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-filtered-24h";
    const payload: ManualCreationRecoveryPayload = {
      ...makePayload(operationId, "attempt-filtered-24h"),
      pausedCount: 95,
      firstPausedAtMs: t0 - 24 * 60 * 60 * 1000,
    };
    const post = rawReddit.addPost({
      id: "t3_filtered_24h",
      createdAt: new Date(t0 - 24 * 60 * 60 * 1000),
      removedByCategory: "reddit",
    });
    await rawRedis.hSet(`subscriber_goal_creation_v1:${operationId}`, {
      status: "post_submitted",
      postId: post.id,
      startedAt: String(t0 - 24 * 60 * 60 * 1000),
      submissionMarker: "marker-filtered-24h",
      subredditId: "t5_test",
      subredditName: "TestSub",
      actorUserId: "t2_mod",
    });
    await enqueueManualCreationRecovery(redis as never, payload, t0, t0);

    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t0 + 25_000,
    );
    expect(
      await rawRedis.zScore(manualGoalCreationRecoveryDueKey, operationId),
    ).toBeUndefined();
    expect(
      warnSpy.mock.calls.some(
        ([line]) =>
          String(line).includes("manual_creation_recovery_exhausted") &&
          String(line).includes('"reason":"post_unavailable_window_expired"') &&
          String(line).includes('"repeatCount":96'),
      ),
    ).toBe(true);
  });

  it("finishes a post found on the 6th attempt even when reconciliationStatus is exhausted (Wave 2 #2)", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => infoSpy.mockRestore());

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-sixth-found";
    const payload = makePayload(operationId, "attempt-sixth-found");
    const post = rawReddit.addPost({
      id: "t3_sixth_found",
      createdAt: new Date(t0),
    });
    await rawRedis.hSet(`subscriber_goal_creation_v1:${operationId}`, {
      status: "claimed",
      postId: post.id,
      startedAt: String(t0),
      submissionMarker: "marker-sixth",
      subredditId: "t5_test",
      subredditName: "TestSub",
      actorUserId: "t2_mod",
      reconciliationStatus: "exhausted",
      reconciliationAttempts: "6",
    });
    await enqueueManualCreationRecovery(redis as never, payload, t0, t0);

    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t0 + 25_000,
    );
    expect(
      plan.log.filter((c) => c.method === "submitCustomPost"),
    ).toHaveLength(0);
    expect(
      (await rawRedis.hGetAll(`subscriber_goal_creation_v1:${operationId}`))
        .status,
    ).toBe("complete");
    expect(await rawRedis.hGet(subscriberGoalsKey, `${post.id}_goal`)).toBe(
      "2000",
    );
  });

  it("uses the newest-page check to find a late-appearing goal even after advancing past 100 newer posts (Wave 2 #3)", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    });

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-newest-page-check";
    const payload = makePayload(operationId, "attempt-newest-page-check");
    await enqueueManualCreationRecovery(
      redis as never,
      payload,
      t0 + submissionReconciliationDelayMs[0],
      t0,
    );
    plan.add({
      target: "reddit",
      method: "submitCustomPost",
      mode: "commit-then-throw",
      error: new Error("lost"),
    });
    await expect(
      createSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings,
        options: { ...payload.options, requestDeadlineMs: t0 + 25_000 },
      }),
    ).rejects.toBeInstanceOf(SubscriberGoalCreationOutcomeUnknownError);

    const createdPost = [...rawReddit.posts.values()][0]!;
    // Hide the goal during pass 1 while 110 newer posts fill page 1.
    rawReddit.hiddenFromListing.add(createdPost.id);
    for (let i = 1; i <= 110; i += 1) {
      rawReddit.addPost({
        id: `t3_busy${i}`,
        createdAt: new Date(t0 + i * 1_000),
      });
    }

    const t1 = t0 + submissionReconciliationDelayMs[0] + 1_000;
    vi.setSystemTime(t1);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t1 + 25_000,
    );
    const opAfterPass1 = await rawRedis.hGetAll(
      `subscriber_goal_creation_v1:${operationId}`,
    );
    expect(opAfterPass1.reconciliationScanAfter).toBe("t3_busy11");

    // Goal now appears at the top of /new (newer than all 110 posts) -> only
    // the newest-page check can find it on pass 2!
    createdPost.createdAt = new Date(t0 + 200_000);
    rawReddit.hiddenFromListing.delete(createdPost.id);

    const t2 = Number(opAfterPass1.reconciliationNextAt) + 1_000;
    vi.setSystemTime(t2);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t2 + 25_000,
    );
    const opAfterPass2 = await rawRedis.hGetAll(
      `subscriber_goal_creation_v1:${operationId}`,
    );
    expect(opAfterPass2.status).toBe("complete");
    expect(opAfterPass2.postId).toBe(createdPost.id);
  });

  it("caps newest-page check to half budget so slow reads still reach the older page (Wave 2 #3)", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    });

    const { reddit, redis, rawReddit, rawRedis, plan } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-slow-reads";
    const payload = makePayload(operationId, "attempt-slow-reads");
    await enqueueManualCreationRecovery(
      redis as never,
      payload,
      t0 + submissionReconciliationDelayMs[0],
      t0,
    );
    plan.add({
      target: "reddit",
      method: "submitCustomPost",
      mode: "commit-then-throw",
      error: new Error("lost"),
    });
    await expect(
      createSubscriberGoal({
        reddit: reddit as never,
        redis: redis as never,
        appSettings,
        options: { ...payload.options, requestDeadlineMs: t0 + 25_000 },
      }),
    ).rejects.toBeInstanceOf(SubscriberGoalCreationOutcomeUnknownError);

    const createdPost = [...rawReddit.posts.values()][0]!;
    createdPost.createdAt = new Date(t0);
    for (let i = 1; i <= 105; i += 1) {
      rawReddit.addPost({
        id: `t3_slow${i}`,
        createdAt: new Date(t0 + i * 1_000),
      });
    }

    // Seed pass 1 cursor as if page 1 was already scanned.
    await rawRedis.hSet(`subscriber_goal_creation_v1:${operationId}`, {
      reconciliationScanAfter: "t3_slow6",
      reconciliationScanPages: "1",
    });

    // Simulate slow getPostData (100ms per read -> 60 reads > 5s half-budget,
    // which used to starve the older page before capping newest-page budget).
    const origGetPostData = rawReddit.getPostData.bind(rawReddit);
    rawReddit.getPostData = async (id: string) => {
      vi.advanceTimersByTime(100);
      return origGetPostData(id);
    };

    const t1 = t0 + submissionReconciliationDelayMs[0] + 1_000;
    vi.setSystemTime(t1);
    await dispatchScheduledJobs(
      reddit as never,
      redis as never,
      appSettings,
      t1 + 25_000,
    );

    const op = await rawRedis.hGetAll(
      `subscriber_goal_creation_v1:${operationId}`,
    );
    expect(op.status).toBe("complete");
    expect(op.postId).toBe(createdPost.id);
  });

  it("caps lock_busy deferrals and logs repeatCount and firstSeenAt, and clearManualCreationRecoveryIfNotSubmitted preserves submitted ops", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    });

    const { reddit, redis, rawRedis } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-lock-busy";
    const payload = makePayload(operationId, "attempt-lock-busy");
    await rawRedis.hSet(`subscriber_goal_creation_v1:${operationId}`, {
      status: "claimed",
      postId: "t3_busy_post",
      startedAt: String(t0),
    });
    await enqueueManualCreationRecovery(redis as never, payload, t0, t0);

    // Must NOT clear when operation is claimed with a saved postId.
    await clearManualCreationRecoveryIfNotSubmitted(
      redis as never,
      operationId,
    );
    expect(
      await rawRedis.zScore(manualGoalCreationRecoveryDueKey, operationId),
    ).toBe(t0);

    // Hold the community goal mutation lock so createSubscriberGoal throws InProgress.
    await rawRedis.set(communityGoalMutationLockKey, "other-owner");
    const fail = vi.fn();
    let now = t0;
    for (let i = 1; i <= 20; i += 1) {
      vi.setSystemTime(now);
      await dispatchScheduledJobs(
        reddit as never,
        redis as never,
        appSettings,
        now + 25_000,
        undefined,
        fail,
      );
      const nextDue = await rawRedis.zScore(
        manualGoalCreationRecoveryDueKey,
        operationId,
      );
      if (i < 20) {
        expect(nextDue).toBeGreaterThan(now);
        now = nextDue! + 1_000;
      } else {
        expect(nextDue).toBeUndefined();
      }
    }
    expect(
      infoSpy.mock.calls.some(
        ([line]) =>
          String(line).includes("manual_creation_recovery_deferred") &&
          String(line).includes('"reason":"lock_busy"') &&
          String(line).includes('"repeatCount":1'),
      ),
    ).toBe(true);
    expect(
      warnSpy.mock.calls.some(
        ([line]) =>
          String(line).includes("manual_creation_recovery_exhausted") &&
          String(line).includes('"reason":"lock_busy_exhausted"'),
      ),
    ).toBe(true);
    expect(fail).toHaveBeenCalledWith("manual_goal_creation_recovery");
  });

  it("tracks per-moderator pending attempts, matches identical retries, isolates other moderators, preserves independent goals, and excludes exhausted attempts (#444)", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const { reddit, redis, rawRedis, plan } = setupHarness();
    const redisClient = redis as never;
    const op1 = "manual-v2:t5_test:t2_mod:attempt-pending-1";
    const payload1 = makePayload(op1, "attempt-pending-1");

    // Trigger a real lost-response submission via the fault harness.
    plan.add({
      target: "reddit",
      method: "submitCustomPost",
      mode: "commit-then-throw",
      error: new Error("response lost"),
    });
    await enqueueManualCreationRecovery(
      redisClient,
      payload1,
      t0 + submissionReconciliationDelayMs[0],
      t0,
    );
    await expect(
      createSubscriberGoal({
        reddit: reddit as never,
        redis: redisClient,
        appSettings,
        options: { ...payload1.options, requestDeadlineMs: t0 + 25_000 },
      }),
    ).rejects.toBeInstanceOf(SubscriberGoalCreationOutcomeUnknownError);

    // Indexed for the acting moderator with TTL.
    expect(
      await rawRedis.zScore(manualGoalCreationPendingByUserKey("t2_mod"), op1),
    ).toBe(t0);
    expect(
      await hasActivePendingManualCreation(redisClient, {
        userId: "t2_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
      }),
    ).toBe(true);

    // Matching details find op1.
    const matched = await findMatchingPendingManualCreation(redisClient, {
      userId: "t2_mod",
      subredditId: "t5_test",
      subredditName: "TestSub",
      options: payload1.options,
    });
    expect(matched).toEqual(
      expect.objectContaining({
        status: "matched",
        payload: expect.objectContaining({ operationId: op1 }),
      }),
    );

    // Non-matching details (different goal, title, or postHeight) do NOT match.
    expect(
      await findMatchingPendingManualCreation(redisClient, {
        userId: "t2_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
        options: { ...payload1.options, goal: 3000 },
      }),
    ).toEqual({ status: "none" });
    expect(
      await findMatchingPendingManualCreation(redisClient, {
        userId: "t2_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
        options: { ...payload1.options, title: "Different Goal Title" },
      }),
    ).toEqual({ status: "none" });
    const { goal: _omittedGoal, ...ctaOptions } = payload1.options;
    expect(
      await findMatchingPendingManualCreation(redisClient, {
        userId: "t2_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
        options: { ...ctaOptions, postHeight: "cta" },
      }),
    ).toEqual({ status: "none" });

    // Another moderator does not see or match op1.
    expect(
      await hasActivePendingManualCreation(redisClient, {
        userId: "t2_other_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
      }),
    ).toBe(false);
    expect(
      await findMatchingPendingManualCreation(redisClient, {
        userId: "t2_other_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
        options: payload1.options,
      }),
    ).toEqual({ status: "none" });

    // Completing a separate deliberate goal (op2) clears only op2, keeping op1.
    const op2 = "manual-v2:t5_test:t2_mod:attempt-other-2";
    const payload2 = {
      ...makePayload(op2, "attempt-other-2"),
      options: { ...makePayload(op2, "attempt-other-2").options, goal: 5000 },
    };
    await enqueueManualCreationRecovery(
      redisClient,
      payload2,
      t0 + submissionReconciliationDelayMs[0],
      t0 + 1_000,
    );
    await clearManualCreationRecovery(redisClient, op2, "t2_mod");
    expect(
      await rawRedis.zScore(manualGoalCreationPendingByUserKey("t2_mod"), op2),
    ).toBeUndefined();
    expect(
      await rawRedis.zScore(manualGoalCreationPendingByUserKey("t2_mod"), op1),
    ).toBe(t0);

    // A post found on the 6th scan (status=post_submitted with
    // reconciliationStatus=exhausted) is still active pending recovery, not exhausted.
    await rawRedis.hSet(`subscriber_goal_creation_v1:${op1}`, {
      status: "post_submitted",
      postId: "t3_found_on_6th",
      reconciliationStatus: "exhausted",
    });
    expect(
      await getActivePendingManualCreation(redisClient, {
        operationId: op1,
        userId: "t2_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
      }),
    ).toEqual(expect.objectContaining({ status: "pending" }));

    // Exhausted submission_unknown attempt is excluded and pruned from the per-user index.
    await rawRedis.hSet(`subscriber_goal_creation_v1:${op1}`, {
      status: "submission_unknown",
      reconciliationStatus: "exhausted",
    });
    expect(
      await getActivePendingManualCreation(redisClient, {
        operationId: op1,
        userId: "t2_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
      }),
    ).toEqual({ status: "exhausted" });
    expect(
      await hasActivePendingManualCreation(redisClient, {
        userId: "t2_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
      }),
    ).toBe(false);
    expect(
      await rawRedis.zScore(manualGoalCreationPendingByUserKey("t2_mod"), op1),
    ).toBeUndefined();
  });

  it("finds matches past >10 stale user entries, handles pre-upgrade due-only layouts, repairs missing indexes under preserveExisting, and flags truncated due queues (#444 F2/F3)", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const { reddit, redis, rawRedis, plan } = setupHarness();
    const redisClient = redis as never;
    const op1 = "manual-v2:t5_test:t2_mod:attempt-f3-match";
    const payload1 = makePayload(op1, "attempt-f3-match");

    // Control: truly empty lookup returns confirmed "none".
    expect(
      await findMatchingPendingManualCreation(redisClient, {
        userId: "t2_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
        options: payload1.options,
      }),
    ).toEqual({ status: "none" });

    // Create a real pending submission.
    plan.add({
      target: "reddit",
      method: "submitCustomPost",
      mode: "commit-then-throw",
      error: new Error("response lost"),
    });
    await enqueueManualCreationRecovery(
      redisClient,
      payload1,
      t0 + submissionReconciliationDelayMs[0],
      t0,
    );
    await expect(
      createSubscriberGoal({
        reddit: reddit as never,
        redis: redisClient,
        appSettings,
        options: { ...payload1.options, requestDeadlineMs: t0 + 25_000 },
      }),
    ).rejects.toBeInstanceOf(SubscriberGoalCreationOutcomeUnknownError);

    // 1. Place 12 newer stale members in the per-user ZSET ahead of op1.
    // Direct O(1) match key still finds op1.
    for (let i = 1; i <= 12; i += 1) {
      await rawRedis.zAdd(manualGoalCreationPendingByUserKey("t2_mod"), {
        member: `manual-v2:t5_test:t2_mod:stale-${i}`,
        score: t0 + i * 1_000,
      });
    }
    expect(
      await findMatchingPendingManualCreation(redisClient, {
        userId: "t2_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
        options: payload1.options,
      }),
    ).toEqual(
      expect.objectContaining({
        status: "matched",
        payload: expect.objectContaining({ operationId: op1 }),
      }),
    );

    // 2. Pre-upgrade layout: remove both the per-user index and the match key
    // while keeping the due-queue entry, payload, and operation hash intact.
    const matchKey = manualGoalCreationPendingMatchKey(
      { userId: "t2_mod", subredditId: "t5_test" },
      payload1.options,
    );
    await rawRedis.del(manualGoalCreationPendingByUserKey("t2_mod"));
    await rawRedis.del(matchKey);
    expect(
      await findMatchingPendingManualCreation(redisClient, {
        userId: "t2_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
        options: payload1.options,
      }),
    ).toEqual(
      expect.objectContaining({
        status: "matched",
        payload: expect.objectContaining({ operationId: op1 }),
      }),
    );

    // 3. preserveExisting: true still repairs missing user and match indexes
    // when the payload already exists (F2).
    await enqueueManualCreationRecovery(
      redisClient,
      payload1,
      t0 + submissionReconciliationDelayMs[0],
      t0 + 2_000,
      { preserveExisting: true },
    );
    expect(await rawRedis.get(matchKey)).toBe(op1);
    expect(
      await rawRedis.zScore(manualGoalCreationPendingByUserKey("t2_mod"), op1),
    ).toBe(t0 + 2_000);

    // 4. Truncated due queue (>=10 non-matching entries) returns "uncertain"
    // rather than falsely claiming absence (F3), while direct O(1) lookup STILL
    // finds op1 even when 10 earlier unrelated due entries push op1 past the
    // 10-entry due-queue fallback page (F9).
    for (let i = 1; i <= 10; i += 1) {
      await rawRedis.zAdd(manualGoalCreationRecoveryDueKey, {
        member: `manual-v2:t5_test:t2_other:other-${i}`,
        score: t0 - 20_000 + i,
      });
    }
    expect(
      await findMatchingPendingManualCreation(redisClient, {
        userId: "t2_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
        options: payload1.options,
      }),
    ).toEqual(
      expect.objectContaining({
        status: "matched",
        payload: expect.objectContaining({ operationId: op1 }),
      }),
    );
    expect(
      await findMatchingPendingManualCreation(redisClient, {
        userId: "t2_mod",
        subredditId: "t5_test",
        subredditName: "TestSub",
        options: { ...payload1.options, goal: 9999 },
      }),
    ).toEqual({ status: "uncertain", reason: "due_queue_truncated" });
  });

  it("defers incomplete due-only matches and contradictory direct matches but accepts goal-free posts (#444)", async () => {
    const { redis, rawRedis } = setupHarness();
    const operationId = "manual-v2:t5_test:t2_mod:attempt-incomplete";
    const payload = makePayload(operationId, "attempt-incomplete");
    const scope = {
      userId: "t2_mod",
      subredditId: "t5_test",
      subredditName: "TestSub",
    };
    const lookup = (options = payload.options) =>
      findMatchingPendingManualCreation(redis as never, { ...scope, options });
    const save = (options: Partial<typeof payload.options>) =>
      rawRedis.set(
        manualGoalCreationRecoveryPayloadKey(operationId),
        JSON.stringify({ ...payload, options }),
      );
    await rawRedis.hSet(`subscriber_goal_creation_v1:${operationId}`, {
      status: "submission_unknown",
      actorUserId: scope.userId,
      subredditId: scope.subredditId,
      subredditName: scope.subredditName,
    });
    await rawRedis.zAdd(manualGoalCreationRecoveryDueKey, {
      member: operationId,
      score: Date.now(),
    });
    for (const field of [
      "postHeight",
      "title",
      "goal",
      "subredditDisplayName",
      "language",
    ] as const) {
      const incomplete: Partial<typeof payload.options> = {
        ...payload.options,
      };
      delete incomplete[field];
      await save(incomplete);
      expect((await lookup()).status).toBe("uncertain");
    }
    const { goal: _goal, ...noGoal } = payload.options;
    for (const postHeight of ["cta", "tiny"] as const) {
      const options = { ...noGoal, postHeight };
      await save(options);
      expect((await lookup(options)).status).toBe("matched");
    }
    await save({ ...payload.options, goal: 3000 });
    expect((await lookup()).status).toBe("none");
    await rawRedis.set(
      manualGoalCreationPendingMatchKey(scope, payload.options),
      operationId,
    );
    expect((await lookup()).status).toBe("uncertain");
    await save(payload.options);
    expect((await lookup()).status).toBe("matched");
  });

  it("repairs a missing due-queue entry under preserveExisting without overwriting an existing deadline, and uses atomic watched cleanup for the match key (#444 F7/F8)", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-09-01T12:00:00.000Z");
    vi.setSystemTime(t0);
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const { redis, rawRedis, plan } = setupHarness();
    const redisClient = redis as never;
    const opA = "manual-v2:t5_test:t2_mod:attempt-f7-a";
    const opB = "manual-v2:t5_test:t2_mod:attempt-f8-b";
    const payloadA = makePayload(opA, "attempt-f7-a");
    const payloadB = makePayload(opB, "attempt-f8-b");
    const matchKey = manualGoalCreationPendingMatchKey(
      { userId: "t2_mod", subredditId: "t5_test" },
      payloadA.options,
    );

    // F7: Fail only the due-queue zAdd after the payload write.
    plan.add({
      target: "redis",
      method: "zAdd",
      mode: "throw",
      error: new Error("due queue write failed"),
    });
    await expect(
      enqueueManualCreationRecovery(redisClient, payloadA, t0 + 60_000, t0, {
        preserveExisting: true,
        strict: true,
      }),
    ).rejects.toThrow("due queue write failed");
    expect(
      await rawRedis.get(manualGoalCreationRecoveryPayloadKey(opA)),
    ).toBeTruthy();
    expect(
      await rawRedis.zScore(manualGoalCreationRecoveryDueKey, opA),
    ).toBeUndefined();

    // Retry with preserveExisting: repairs the missing due entry.
    await enqueueManualCreationRecovery(
      redisClient,
      payloadA,
      t0 + 120_000,
      t0 + 1_000,
      { preserveExisting: true, strict: true },
    );
    expect(await rawRedis.zScore(manualGoalCreationRecoveryDueKey, opA)).toBe(
      t0 + 120_000,
    );

    // Subsequent preserveExisting call preserves the existing later deadline.
    await enqueueManualCreationRecovery(
      redisClient,
      payloadA,
      t0 + 60_000,
      t0 + 2_000,
      { preserveExisting: true, strict: true },
    );
    expect(await rawRedis.zScore(manualGoalCreationRecoveryDueKey, opA)).toBe(
      t0 + 120_000,
    );

    // F8: Interleave a replacement write for opB after clearManualCreationRecovery(opA)
    // reads matchKey and before EXEC; watched transaction must abort and keep opB.
    rawRedis.detectConflicts = true;
    await rawRedis.set(
      manualGoalCreationRecoveryPayloadKey(opB),
      JSON.stringify(payloadB),
    );
    let interleaved = false;
    const origWatch = rawRedis.watch.bind(rawRedis);
    vi.spyOn(rawRedis, "watch").mockImplementation(
      async (...keys: string[]) => {
        const tx = await origWatch(...keys);
        const origExec = tx.exec.bind(tx);
        tx.exec = async () => {
          if (!interleaved && keys.includes(matchKey)) {
            interleaved = true;
            await rawRedis.set(matchKey, opB);
          }
          return origExec();
        };
        return tx;
      },
    );

    await clearManualCreationRecovery(redisClient, opA, "t2_mod");
    expect(interleaved).toBe(true);
    expect(await rawRedis.get(matchKey)).toBe(opB);

    // Clearing unchanged opB removes matchKey cleanly.
    await clearManualCreationRecovery(redisClient, opB, "t2_mod");
    expect(await rawRedis.get(matchKey)).toBeUndefined();
  });
});
