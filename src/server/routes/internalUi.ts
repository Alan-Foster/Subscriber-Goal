import { registerPostDataProbe } from "./internalUi.postDataProbe";
import type { Router } from "express";
import { registerCreateGoalRoutes } from "./internalUi.createGoal";
import { registerDeleteGoalRoutes } from "./internalUi.deleteGoal";
import { registerEraseDataRoutes } from "./internalUi.eraseData";

export function registerInternalUiRoutes(router: Router): void {
  registerPostDataProbe(router);
  registerCreateGoalRoutes(router);
  registerDeleteGoalRoutes(router);
  registerEraseDataRoutes(router);
}
