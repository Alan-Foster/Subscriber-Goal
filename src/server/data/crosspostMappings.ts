import { logDiagnostic } from "../../shared/diagnostics";
import type { RedisClient } from "../types";
import { execWatchedTransaction } from "../utils/watchedTransaction";

export const crosspostListKey = "crosspostList";
export const crosspostListByTimeKey = "crosspostListByTime";
export const crosspostMappingRetentionMs = 30 * 24 * 60 * 60 * 1000;

type Transaction = Awaited<ReturnType<RedisClient["watch"]>>;
type WriteMappings = (tx: Transaction) => Promise<void>;

class CrosspostMappingConflict extends Error {
  constructor() {
    super("Crosspost mapping transaction conflicted.");
    this.name = "CrosspostMappingConflict";
  }
}

export async function updateCrosspostMappings(
  redis: RedisClient,
  prepare: () => WriteMappings | undefined | Promise<WriteMappings | undefined>,
  extraKeys: string[] = [],
): Promise<void> {
  const tx = await redis.watch(
    crosspostListKey,
    crosspostListByTimeKey,
    ...extraKeys,
  );
  let inMulti = false;
  let closed = false;
  try {
    const write = await prepare();
    if (!write) {
      await tx.unwatch();
      return;
    }
    await tx.multi();
    inMulti = true;
    await write(tx);
    const result = await execWatchedTransaction(tx);
    closed = true;
    if (result.length === 0) throw new CrosspostMappingConflict();
  } catch (error) {
    if (!closed) {
      try {
        await (inMulti ? tx.discard() : tx.unwatch());
      } catch (cleanupError) {
        logDiagnostic(
          "warn",
          "crosspost_mapping_transaction_cleanup_failed",
          {
            workflow: "crosspost",
          },
          cleanupError,
        );
      }
    }
    throw error;
  }
}

async function writeMappingWithConflictRetry(
  redis: RedisClient,
  write: WriteMappings,
): Promise<void> {
  try {
    await updateCrosspostMappings(redis, () => write);
  } catch (error) {
    if (!(error instanceof CrosspostMappingConflict)) throw error;
    await updateCrosspostMappings(redis, () => write);
  }
}

export async function writeCrosspostMapping(
  tx: Transaction,
  sourcePostId: string,
  crosspostId: string,
  mappedAt: number,
): Promise<void> {
  await tx.hSet(crosspostListKey, { [sourcePostId]: crosspostId });
  await tx.zAdd(crosspostListByTimeKey, {
    member: sourcePostId,
    score: mappedAt,
  });
}

export async function storeCorrespondingPost(
  redis: RedisClient,
  postId: string,
  crosspostId: string,
): Promise<void> {
  const now = Date.now();
  await writeMappingWithConflictRetry(redis, (tx) =>
    writeCrosspostMapping(tx, postId, crosspostId, now),
  );
}

export async function removeCorrespondingPost(
  redis: RedisClient,
  postId: string,
): Promise<void> {
  await writeMappingWithConflictRetry(redis, async (tx) => {
    await tx.hDel(crosspostListKey, [postId]);
    await tx.zRem(crosspostListByTimeKey, [postId]);
  });
}
