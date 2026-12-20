import { rejectNilReplies } from "./devvitTransaction";

export async function watchTestString(
  redis: {
    get(key: string): Promise<string | undefined>;
    set?(
      key: string,
      value: string,
      options?: { nx?: boolean; expiration?: Date },
    ): Promise<unknown>;
    del(key: string): Promise<unknown>;
  },
  key: string,
) {
  const snapshot = await redis.get(key);
  const commands: Array<() => Promise<unknown>> = [];
  return {
    multi: async () => undefined,
    discard: async () => undefined,
    unwatch: async () => undefined,
    set: async (
      targetKey: string,
      value: string,
      options?: { nx?: boolean; expiration?: Date },
    ) => {
      commands.push(async () => redis.set?.(targetKey, value, options));
    },
    del: async (targetKey: string) => {
      commands.push(() => redis.del(targetKey));
    },
    exec: async () => {
      if (!commands.length || (await redis.get(key)) !== snapshot) return [];
      const results = [];
      for (const command of commands) results.push(await command());
      rejectNilReplies(results);
      return [1];
    },
  };
}

export async function watchTestHash(
  redis: {
    set?(
      key: string,
      value: string,
      options?: { nx?: boolean; expiration?: Date },
    ): Promise<unknown>;
    hGetAll(key: string): Promise<Record<string, string>>;
    hSet(key: string, changes: Record<string, string>): Promise<unknown>;
    del?(key: string): Promise<unknown>;
    expire?(key: string, seconds: number): Promise<unknown>;
    hDel?(key: string, fields: string[]): Promise<unknown>;
    zAdd?(
      key: string,
      ...members: { member: string; score: number }[]
    ): Promise<unknown>;
    zRem?(key: string, members: string[]): Promise<unknown>;
  },
  key: string,
  beforeExec?: () => Promise<void> | undefined,
) {
  const snapshot = JSON.stringify(await redis.hGetAll(key));
  const commands: Array<() => Promise<unknown>> = [];
  return {
    multi: async () => undefined,
    discard: async () => undefined,
    unwatch: async () => undefined,
    del: async (targetKey: string) => {
      commands.push(async () => redis.del?.(targetKey));
    },
    expire: async (targetKey: string, seconds: number) => {
      commands.push(async () => redis.expire?.(targetKey, seconds));
    },
    set: async (
      targetKey: string,
      value: string,
      options?: { nx?: boolean; expiration?: Date },
    ) => {
      commands.push(async () => redis.set?.(targetKey, value, options));
    },
    hSet: async (targetKey: string, fields: Record<string, string>) => {
      commands.push(() => redis.hSet(targetKey, fields));
    },
    hDel: async (targetKey: string, fields: string[]) => {
      commands.push(async () => redis.hDel?.(targetKey, fields));
    },
    zAdd: async (
      key: string,
      ...members: { member: string; score: number }[]
    ) => {
      commands.push(async () => redis.zAdd?.(key, ...members));
    },
    zRem: async (key: string, members: string[]) => {
      commands.push(async () => redis.zRem?.(key, members));
    },
    exec: async () => {
      await beforeExec?.();
      // Devvit 0.15.7 throws on a WATCH conflict instead of returning [].
      if (JSON.stringify(await redis.hGetAll(key)) !== snapshot) {
        throw new Error("2 UNKNOWN: redis: transaction failed");
      }
      const results = [];
      for (const command of commands) results.push(await command());
      return rejectNilReplies(results);
    },
  };
}
