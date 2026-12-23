import { context, redis } from "@devvit/web/server";
import { getSubGoalData } from "../../data/subGoalData";

// Only mounted public routes can use the current post's creation snapshot.
// Background discovery and automation must still use persisted state.
export function getPostViewData(postId: string) {
  return getSubGoalData(redis, postId, context.postData, "post_view");
}
