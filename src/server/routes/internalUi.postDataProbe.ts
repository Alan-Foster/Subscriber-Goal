import { createHash } from "node:crypto";
import type { Response, Router } from "express";
import type { UiResponse } from "@devvit/web/shared";
import { context, reddit } from "@devvit/web/server";
import { logDiagnostic } from "../../shared/diagnostics";
import { getGoalPreview, isObject } from "../../shared/goalPreview";
import {
  resolvePostKindFromPostData,
  subscriberGoalPostKind,
} from "../../shared/postKind";
import { isLinkId, type RedditClient } from "../types";
import { getCurrentActorAuthority } from "../utils/actorAuthorization";
import { getPostAvailability } from "../utils/postStatus";
import { isPrivateSubredditAccessError } from "../utils/redditPermissionErrors";
import { withTimeout } from "../utils/redditUtils";
import { subscriberGoalAppUsername } from "../core/appAccountHealth";

type ProbeContext = Pick<
  typeof context,
  "subredditId" | "subredditName" | "userId"
>;
type ProbeResult = {
  outcome:
    | "invalid_input"
    | "unauthorized"
    | "out_of_scope"
    | "unavailable"
    | "denied"
    | "read_failed"
    | "no_data"
    | "kind_only"
    | "invalid"
    | "unsupported"
    | "baseline"
    | "match"
    | "changed";
  layout?: string;
  code?: string;
};

// Stable across JSON key reordering. Compare only public creation fields, never the marker.
function compareSnapshot(
  data: unknown,
  id: string,
  baseline: string,
): ProbeResult {
  // Devvit 0.15.8 can return undefined for an unreadable response as well as absent data.
  if (
    data === undefined ||
    data === null ||
    (isObject(data) && Object.keys(data).length === 0)
  )
    return { outcome: "no_data" };
  const kind = resolvePostKindFromPostData(data);
  if (!kind || !isObject(data)) return { outcome: "invalid" };
  if (!("goal" in data)) return { outcome: "kind_only" };
  const goal = data.goal;
  if (!isObject(goal)) return { outcome: "invalid" };
  if (typeof goal.v === "number" && goal.v !== 1)
    return { outcome: "unsupported" };
  const preview = getGoalPreview(data, kind !== subscriberGoalPostKind);
  if (!preview || !isObject(goal.afterSubscribeAction))
    return { outcome: "invalid" };
  const action = goal.afterSubscribeAction;
  const fields = [
    id,
    kind,
    goal.v,
    preview.postHeight,
    preview.target,
    preview.headerText,
    preview.colorTheme,
    preview.language,
    goal.afterSubscribePreset,
    action.type,
    action.buttonText,
    action.colorTheme,
    action.url,
  ];
  const code = createHash("sha256")
    .update(JSON.stringify(fields))
    .digest("hex")
    .slice(0, 16);
  return {
    outcome: !baseline ? "baseline" : baseline === code ? "match" : "changed",
    layout: preview.postHeight,
    code,
  };
}

function parseInput(input: unknown) {
  if (!isObject(input) || typeof input.postId !== "string") return;
  const id = "t3_" + input.postId.trim().toLowerCase().replace(/^t3_/, "");
  const baseline =
    typeof input.baseline === "string"
      ? input.baseline.trim().toLowerCase()
      : (input.baseline ?? "");
  if (
    !isLinkId(id) ||
    !/^t3_[a-z0-9]{1,16}$/.test(id) ||
    typeof baseline !== "string" ||
    (baseline && !/^[0-9a-f]{16}$/.test(baseline))
  )
    return;
  return { id, baseline };
}

export async function inspectPostData(
  client: RedditClient,
  ctx: ProbeContext,
  input: unknown,
): Promise<ProbeResult> {
  const parsed = parseInput(input);
  if (!parsed) return { outcome: "invalid_input" };
  if (!ctx.userId) return { outcome: "unauthorized" };
  const { id, baseline } = parsed;
  let phase = "authority";
  try {
    const authority = await withTimeout(
      getCurrentActorAuthority({
        reddit: client,
        actorUserId: ctx.userId,
        subredditName: ctx.subredditName,
        requirement: "manage-posts",
      }),
      6000,
      "authority timeout",
    );
    if (authority.status === "inconclusive") return { outcome: "read_failed" };
    if (authority.status !== "authorized") return { outcome: "unauthorized" };
    phase = "post";
    const post = await withTimeout(
      client.getPostById(id),
      6000,
      "post timeout",
    );
    if (getPostAvailability(post).status !== "active")
      return { outcome: "unavailable" };
    if (
      post.id !== id ||
      post.subredditId !== ctx.subredditId ||
      post.authorName?.toLowerCase() !== subscriberGoalAppUsername
    )
      return { outcome: "out_of_scope" };
    phase = "post_data";
    const data = await withTimeout(
      client.getPostData(id),
      6000,
      "data timeout",
    );
    return compareSnapshot(data, id, baseline);
  } catch (error) {
    const outcome = isPrivateSubredditAccessError(error)
      ? "denied"
      : "read_failed";
    // Upstream errors can include the response body. Keep only the failure class.
    logDiagnostic("warn", "post_data_probe_failed", {
      workflow: "post_data_probe",
      phase,
      reason: outcome,
      errorType: error instanceof Error ? "Error" : typeof error,
    });
    return { outcome };
  }
}

function probeForm(
  description: string,
  postId = "",
  baseline = "",
): UiResponse {
  return {
    showForm: {
      name: "postDataProbe",
      form: {
        title: "Inspect Post Data",
        description,
        fields: [
          {
            type: "string",
            name: "postId",
            label: "Post ID (from /comments/ID/)",
            required: true,
            defaultValue: postId,
          },
          {
            type: "string",
            name: "baseline",
            label: "Comparison code (blank for first read)",
            defaultValue: baseline,
          },
        ],
      },
    },
  };
}

// Only the opt-in playtest manifest declares these internal actions.
export function registerPostDataProbe(router: Router) {
  router.post(
    "/internal/menu/post-data-probe",
    (_req, res: Response<UiResponse>) => {
      res.json(
        probeForm(
          "Read one Subscriber Goal post in this community. No data is changed.",
        ),
      );
    },
  );
  router.post(
    "/internal/form/post-data-probe",
    async (req, res: Response<UiResponse>) => {
      const result = await inspectPostData(reddit, context, req.body);
      const { outcome, layout, code } = result;
      logDiagnostic(code ? "info" : "warn", "post_data_probe_result", {
        workflow: "post_data_probe",
        phase: "result",
        outcome,
        layout,
      });
      if (!code) {
        res.json({
          showToast:
            outcome === "no_data"
              ? "Post Data — no_data (absent or unreadable)"
              : "Post Data — " + outcome,
        });
        return;
      }
      const input = parseInput(req.body);
      res.json(
        probeForm(
          `${layout} · v1 · ${outcome}. Current code ${code}. Keep the original ID and code for comparison.`,
          input?.id,
          input?.baseline || code,
        ),
      );
    },
  );
}
