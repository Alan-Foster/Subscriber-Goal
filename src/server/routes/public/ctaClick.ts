import type { Router } from "express";
import { context, redis } from "@devvit/web/server";
import type { RecordCtaClickResponse } from "../../../shared/types/api";
import { apiRoutes } from "../../../shared/routes";
import { getSubGoalData } from "../../data/subGoalData";
import { isClickActivityPreset, recordCtaClick } from "../../data/ctaActivity";
import { getUtcDayStartMs } from "../../data/subscriberDailyStats";
import { logDiagnostic, logDiagnosticOnce } from "../../../shared/diagnostics";
import {
  createRequestRejecter,
  localizedError,
  visitorIdentity,
} from "./request";

const rejectCtaClick = createRequestRejecter(apiRoutes.ctaClick, "cta_click", {
  post_id_missing: [400, "errors.api.postIdRequired"],
  click_activity_unsupported: [400, "errors.api.ctaActivityUnsupported"],
});

export function registerCtaClickRoutes(router: Router): void {
  router.post(apiRoutes.ctaClick, async (req, res): Promise<void> => {
    const { postId } = context;
    if (!postId) {
      rejectCtaClick(res, "post_id_missing");
      return;
    }
    try {
      const subGoalData = await getSubGoalData(redis, postId, context.postData);
      if (
        subGoalData.afterSubscribeAction.type === "disabled" ||
        !isClickActivityPreset(subGoalData.afterSubscribePreset)
      ) {
        rejectCtaClick(res, "click_activity_unsupported", postId);
        return;
      }
      const identity = visitorIdentity(req);
      const nowMs = Date.now();
      const outcome = identity
        ? await recordCtaClick(
            redis,
            postId,
            context.userId
              ? `user:${context.userId}`
              : `visitor:${identity.toLowerCase()}`,
            { nowMs },
          )
        : { status: "not_counted" as const, reason: "no_identity" };
      if (outcome.status === "not_counted") {
        logDiagnosticOnce(
          `${postId}:${getUtcDayStartMs(nowMs)}:${outcome.reason}`,
          "info",
          "cta_click_not_counted",
          {
            route: apiRoutes.ctaClick,
            workflow: "cta_click",
            postId,
            reason: outcome.reason,
          },
        );
      }
      res.json({ status: "ok" } satisfies RecordCtaClickResponse);
    } catch (error) {
      logDiagnostic(
        "error",
        "api_request_failed",
        {
          route: apiRoutes.ctaClick,
          workflow: "cta_click",
          postId,
          status: 503,
        },
        error,
      );
      res.status(503).json(localizedError("errors.api.ctaActivityFailed"));
    }
  });
}
