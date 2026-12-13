import { describe, expect, it } from "vitest";
import {
  postSubredditDisplayNameSuffix,
  setSubredditDisplayNameForPost,
  subscriberGoalsKey,
} from "./subGoalData";
import { updatesKey } from "./updaterData";

/** Records the commands of each transaction; EXEC can be made to conflict. */
class TxRedis {
  hashes = new Map<string, Record<string, string>>();
  zsets = new Map<string, Map<string, number>>();
  conflict = false;
  directWrites = 0;

  async hSet(key: string, fields: Record<string, string>): Promise<void> {
    this.directWrites += 1;
    this.hashes.set(key, { ...this.hashes.get(key), ...fields });
  }

  async watch() {
    const queued: Array<() => void> = [];
    return {
      multi: async () => {},
      hSet: async (key: string, fields: Record<string, string>) => {
        queued.push(() =>
          this.hashes.set(key, { ...this.hashes.get(key), ...fields }),
        );
      },
      zAdd: async (key: string, entry: { member: string; score: number }) => {
        queued.push(() => {
          const zset = this.zsets.get(key) ?? new Map<string, number>();
          zset.set(entry.member, entry.score);
          this.zsets.set(key, zset);
        });
      },
      exec: async () => {
        if (this.conflict) return [];
        for (const run of queued) run();
        return queued.map(() => 1);
      },
      discard: async () => {},
    };
  }
}

const field = `t3_post${postSubredditDisplayNameSuffix}`;

describe("setSubredditDisplayNameForPost with a refresh (#357)", () => {
  it("saves the name and queues the refresh in one transaction", async () => {
    const redis = new TxRedis();
    const at = new Date(1_700_000_000_000);

    await setSubredditDisplayNameForPost(redis as never, "t3_post", "New", at);

    expect(redis.directWrites).toBe(0);
    expect(redis.hashes.get(subscriberGoalsKey)?.[field]).toBe("New");
    expect(redis.zsets.get(updatesKey)?.get("t3_post")).toBe(at.getTime());
  });

  it("writes neither when the transaction fails, so the next creation retries", async () => {
    const redis = new TxRedis();
    redis.conflict = true;

    await expect(
      setSubredditDisplayNameForPost(
        redis as never,
        "t3_post",
        "New",
        new Date(),
      ),
    ).rejects.toThrow("Display name and refresh were not written.");

    expect(redis.hashes.get(subscriberGoalsKey)).toBeUndefined();
    expect(redis.zsets.get(updatesKey)).toBeUndefined();
  });

  it("keeps the plain name write when no refresh is requested", async () => {
    const redis = new TxRedis();

    await setSubredditDisplayNameForPost(redis as never, "t3_post", "New");

    expect(redis.directWrites).toBe(1);
    expect(redis.zsets.get(updatesKey)).toBeUndefined();
  });
});
