import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formNames, internalRoutes } from "../shared/routes";

describe("devvit.json route alignment", () => {
  const configPath = join(process.cwd(), "devvit.json");
  const devvitConfig = JSON.parse(readFileSync(configPath, "utf-8")) as {
    post: {
      entrypoints: Record<
        string,
        { entry: string; height?: string; styles?: { height?: number } }
      >;
    };
    forms: Record<string, string>;
    triggers: Record<string, string>;
    scheduler: {
      tasks: {
        "posts-updater-job": { endpoint: string; cron?: string };
        "app-account-recovery-job": { endpoint: string };
        "milestone-notification-job": { endpoint: string };
        [taskName: string]: { endpoint: string };
      };
    };
    menu: {
      items: Array<{ endpoint: string; label: string; forUserType?: string }>;
    };
    permissions: {
      reddit?: { enable?: boolean; asUser?: string[] };
      redis?: boolean;
    };
    settings?: { subreddit?: Record<string, unknown> };
  };

  it("maps forms to the same internal endpoints", () => {
    expect(devvitConfig.forms[formNames.createGoalSetup]).toBe(
      internalRoutes.forms.createGoalSetup,
    );
    expect(devvitConfig.forms[formNames.createSubscriberGoal]).toBe(
      internalRoutes.forms.createSubscriberGoal,
    );
    expect(devvitConfig.forms[formNames.createSubscribeOnly]).toBe(
      internalRoutes.forms.createSubscribeOnly,
    );
    expect(devvitConfig.forms[formNames.createCtaOnly]).toBe(
      internalRoutes.forms.createCtaOnly,
    );
    expect(devvitConfig.forms[formNames.createSubscriberGoalFollowUp]).toBe(
      internalRoutes.forms.createSubscriberGoalFollowUp,
    );
    expect(devvitConfig.forms[formNames.createSubscribeOnlyFollowUp]).toBe(
      internalRoutes.forms.createSubscribeOnlyFollowUp,
    );
    expect(devvitConfig.forms[formNames.createCtaOnlyFollowUp]).toBe(
      internalRoutes.forms.createCtaOnlyFollowUp,
    );
    expect(devvitConfig.forms[formNames.deleteGoal]).toBe(
      internalRoutes.forms.deleteGoal,
    );
    expect(devvitConfig.forms[formNames.eraseData]).toBe(
      internalRoutes.forms.eraseData,
    );
    expect(devvitConfig.forms[formNames.eraseMyData]).toBe(
      internalRoutes.forms.eraseMyData,
    );
  });

  it("keeps Tiny posts on a dedicated 100px entrypoint", () => {
    expect(devvitConfig.post.entrypoints.default).toMatchObject({
      entry: "app.html",
      height: "regular",
    });
    expect(devvitConfig.post.entrypoints["subscribe-only"]).toEqual({
      entry: "subscribe-only.html",
      styles: { height: 100 },
    });
  });

  it("maps triggers to the same internal endpoints", () => {
    expect(devvitConfig.triggers.onAppInstall).toBe(
      internalRoutes.triggers.onAppInstall,
    );
    expect(devvitConfig.triggers.onAppUpgrade).toBe(
      internalRoutes.triggers.onAppUpgrade,
    );
    expect(devvitConfig.triggers.onModAction).toBe(
      internalRoutes.triggers.onModAction,
    );
    expect(devvitConfig.triggers.onPostCreate).toBe(
      internalRoutes.triggers.onPostCreate,
    );
  });

  it("runs the posts updater every minute with Reddit and Redis access (#450)", () => {
    expect(devvitConfig.scheduler.tasks["posts-updater-job"].cron).toBe(
      "*/1 * * * *",
    );
    expect(devvitConfig.permissions.reddit?.enable).toBe(true);
    expect(devvitConfig.permissions.redis).toBe(true);
  });

  it("maps scheduler task endpoint to the same internal endpoint", () => {
    const retiredTaskPrefix = ["invite", "new", "subs"].join("-");
    expect(devvitConfig.scheduler.tasks["posts-updater-job"].endpoint).toBe(
      internalRoutes.scheduler.postsUpdaterJob,
    );
    expect(
      devvitConfig.scheduler.tasks["app-account-recovery-job"].endpoint,
    ).toBe(internalRoutes.scheduler.appAccountRecoveryJob);
    expect(
      devvitConfig.scheduler.tasks["milestone-notification-job"].endpoint,
    ).toBe(internalRoutes.scheduler.milestoneNotificationJob);
    expect(
      Object.keys(devvitConfig.scheduler.tasks).filter((taskName) =>
        taskName.includes(retiredTaskPrefix),
      ),
    ).toEqual([]);
    expect(
      Object.values(internalRoutes.scheduler).filter((endpoint) =>
        endpoint.includes(retiredTaskPrefix),
      ),
    ).toEqual([]);
  });

  it("includes expected menu endpoints", () => {
    const endpoints = new Set(
      devvitConfig.menu.items.map((item) => item.endpoint),
    );

    expect(endpoints.has(internalRoutes.menu.createGoal)).toBe(true);
    expect(endpoints.has(internalRoutes.menu.createCta)).toBe(true);
    expect(endpoints.has(internalRoutes.menu.deleteGoal)).toBe(true);
    expect(endpoints.has(internalRoutes.menu.eraseData)).toBe(true);
    expect(endpoints.has(internalRoutes.menu.eraseMyData)).toBe(true);
  });

  it("keeps moderator and self-erasure menu visibility distinct", () => {
    const createCtaItem = devvitConfig.menu.items.find(
      (item) => item.endpoint === internalRoutes.menu.createCta,
    );
    const moderatorEraseItem = devvitConfig.menu.items.find(
      (item) => item.endpoint === internalRoutes.menu.eraseData,
    );
    const selfEraseItem = devvitConfig.menu.items.find(
      (item) => item.endpoint === internalRoutes.menu.eraseMyData,
    );

    expect(createCtaItem).toMatchObject({
      label: "Sub Goal - Create an Action Button",
      description: "Create a new Call to Action Button Post",
      forUserType: "moderator",
    });
    expect(moderatorEraseItem).toMatchObject({
      label: "Sub Goal - Erase Another User's Data",
      forUserType: "moderator",
    });
    expect(selfEraseItem).toMatchObject({
      label: "Sub Goal - Remove My Own Data",
      description: "Remove your own Sub Goal user data",
      location: "subreddit",
      forUserType: "user",
    });
    expect(selfEraseItem).not.toHaveProperty("postFilter");
    expect(selfEraseItem).not.toHaveProperty("nsfw");
  });

  it("exposes only the default-on Refresh installation toggle with a deletion warning", () => {
    expect(devvitConfig.settings?.subreddit).toEqual({
      refresh: {
        type: "boolean",
        label: "Refresh",
        defaultValue: true,
        helpText: expect.stringContaining("Delete and repost"),
      },
    });
  });

  it("includes required runAs user scopes", () => {
    expect(devvitConfig.permissions.reddit?.asUser).toContain(
      "SUBSCRIBE_TO_SUBREDDIT",
    );
    expect(devvitConfig.permissions.reddit?.asUser).toContain("SUBMIT_POST");
  });
});
