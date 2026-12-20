import { readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

const productionRoots = ["src/client", "src/server", "src/shared"];
const diagnosticLoggerPattern = /\blogDiagnostic\s*\(/;
const crosspostLoggerPattern = /\blogCrosspostEvent\s*\(/;
const expectedControlFlowAnnotation = "diagnostic-allow-silent:";

const getProductionFiles = (sourceRoot = globalThis.process.cwd()): string[] =>
  productionRoots
    .flatMap((root) =>
      ts.sys.readDirectory(join(sourceRoot, root), [".ts", ".tsx"]),
    )
    .filter((file) => !file.includes(".test.") && !file.endsWith(".d.ts"));

const caughtName = (clause: ts.CatchClause): string | null =>
  clause.variableDeclaration && ts.isIdentifier(clause.variableDeclaration.name)
    ? clause.variableDeclaration.name.text
    : null;

const hasCatchLocalAnnotation = (
  source: ts.SourceFile,
  clause: ts.CatchClause,
): boolean => {
  const firstStatement = clause.block.statements[0];
  const prefixEnd = firstStatement?.getStart(source) ?? clause.block.end;
  return source.text
    .slice(clause.block.getStart(source), prefixEnd)
    .includes(expectedControlFlowAnnotation);
};

const expressionCall = (
  expression: ts.Expression,
): ts.CallExpression | null => {
  const candidate = ts.isAwaitExpression(expression)
    ? expression.expression
    : expression;
  return ts.isCallExpression(candidate) ? candidate : null;
};

const callReportsError = (
  call: ts.CallExpression,
  source: ts.SourceFile,
  errorName: string | null,
): boolean => {
  const text = call.getText(source);
  return (
    crosspostLoggerPattern.test(text) ||
    (diagnosticLoggerPattern.test(text) &&
      (errorName === null || new RegExp(`\\b${errorName}\\b`).test(text)))
  );
};

const blockReportsError = (
  block: ts.Block,
  source: ts.SourceFile,
  errorName: string | null,
): boolean => {
  let reports = false;
  const visit = (node: ts.Node): void => {
    if (reports || (node !== block && ts.isFunctionLike(node))) return;
    if (
      errorName !== null &&
      ts.isThrowStatement(node) &&
      node.expression &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === errorName
    ) {
      reports = true;
      return;
    }
    if (
      ts.isCallExpression(node) &&
      callReportsError(node, source, errorName)
    ) {
      reports = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(block);
  return reports;
};

const auditSource = (file: string, sourceText: string): string[] => {
  const source = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const offenders: string[] = [];
  const report = (node: ts.Node, suffix = "") => {
    const line =
      source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    offenders.push(`${file}:${line}${suffix}`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node)) {
      const name = caughtName(node);
      if (
        !hasCatchLocalAnnotation(source, node) &&
        !blockReportsError(node.block, source, name)
      ) {
        report(node);
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "catch" &&
      node.arguments.length > 0
    ) {
      const handler = node.arguments[0]!;
      const parameter =
        (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) &&
        handler.parameters[0] &&
        ts.isIdentifier(handler.parameters[0].name)
          ? handler.parameters[0].name.text
          : null;
      const annotation = handler
        .getFullText(source)
        .includes(expectedControlFlowAnnotation);
      const reports =
        (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) &&
        (ts.isBlock(handler.body)
          ? blockReportsError(handler.body, source, parameter)
          : (() => {
              const call = expressionCall(handler.body);
              return call !== null && callReportsError(call, source, parameter);
            })());
      if (!annotation && !reports) {
        report(node, " (.catch)");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return offenders;
};

const lockKeyTokenPattern = /(?:^|[^a-zA-Z])lock(?:Key)?\b|Lock(?:Key)?\b/u;

const auditDirectLockDeletes = (file: string, sourceText: string): string[] => {
  if (!/\.\s*del\s*\(/u.test(sourceText)) return [];
  const source = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const offenders: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "del" &&
      node.arguments.some((arg) =>
        lockKeyTokenPattern.test(arg.getText(source)),
      )
    ) {
      const line =
        source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      offenders.push(`${file}:${line}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return offenders;
};

const hasUnmountedExpressApp = (file: string, sourceText: string): boolean => {
  if (!/\bexpress\s*\(/u.test(sourceText)) return false;
  const source = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  let createsExpressApp = false;
  let mountsErrorHandler = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "express" &&
        node.arguments.length === 0
      ) {
        createsExpressApp = true;
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "use" &&
        node.arguments.some(
          (arg) =>
            ts.isIdentifier(arg) && arg.text === "unhandledRequestErrorHandler",
        )
      ) {
        mountsErrorHandler = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return createsExpressApp && !mountsErrorHandler;
};

const collectSameFileLogHelpers = (source: ts.SourceFile): Set<string> => {
  const helpers = new Set<string>();
  for (const stmt of source.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      const bodyText = stmt.body.getText(source);
      if (
        diagnosticLoggerPattern.test(bodyText) ||
        crosspostLoggerPattern.test(bodyText)
      ) {
        helpers.add(stmt.name.text);
      }
    }
  }
  return helpers;
};

const textCallsLogger = (
  text: string,
  helpers: ReadonlySet<string>,
): boolean => {
  if (diagnosticLoggerPattern.test(text) || crosspostLoggerPattern.test(text)) {
    return true;
  }
  for (const helper of helpers) {
    if (new RegExp(`\\b${helper}\\s*\\(`, "u").test(text)) return true;
  }
  return false;
};

const auditRoute5xxDiagnostics = (
  file: string,
  sourceText: string,
): string[] => {
  if (!/\.\s*(?:status|sendStatus)\s*\(/u.test(sourceText)) return [];
  const source = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const helpers = collectSameFileLogHelpers(source);
  const offenders: string[] = [];
  const directBlockLogs = (block: ts.Block): boolean => {
    if (block.getFullText(source).includes(expectedControlFlowAnnotation)) {
      return true;
    }
    return block.statements.some((stmt) => {
      if (ts.isTryStatement(stmt)) return false;
      if (
        ts.isIfStatement(stmt) &&
        /\b(?:return|throw)\b/u.test(stmt.getText(source))
      ) {
        return false;
      }
      return textCallsLogger(stmt.getText(source), helpers);
    });
  };
  const visit = (node: ts.Node, scope: ts.Node | null): void => {
    let nextScope = scope;
    if (ts.isBlock(node)) {
      nextScope = node;
    } else if (
      node.parent &&
      ts.isIfStatement(node.parent) &&
      (node === node.parent.thenStatement ||
        node === node.parent.elseStatement) &&
      !ts.isBlock(node)
    ) {
      nextScope = node;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      (node.expression.name.text === "status" ||
        node.expression.name.text === "sendStatus") &&
      node.arguments[0]
    ) {
      const argText = node.arguments[0].getText(source).trim();
      const numeric = Number(argText);
      const isPossible5xx =
        (Number.isInteger(numeric) && numeric >= 500 && numeric < 600) ||
        /\b5\d\d\b/u.test(argText);
      if (isPossible5xx) {
        const logged =
          nextScope !== null &&
          (ts.isBlock(nextScope)
            ? directBlockLogs(nextScope)
            : nextScope
                .getFullText(source)
                .includes(expectedControlFlowAnnotation) ||
              textCallsLogger(nextScope.getText(source), helpers));
        if (!logged) {
          const line =
            source.getLineAndCharacterOfPosition(node.getStart(source)).line +
            1;
          offenders.push(
            `${file}:${line} ${node.expression.name.text}(${argText})`,
          );
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, nextScope));
  };
  visit(source, null);
  return offenders;
};

const auditWholeCollectionRedisReads = (
  file: string,
  sourceText: string,
): string[] => {
  if (!/\b(?:zScan|hScan|hGetAll|zRange)\s*\(/u.test(sourceText)) return [];
  const source = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const offenders: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      const method = node.expression.name.text;
      if (method === "zScan" || method === "hScan" || method === "hGetAll") {
        const line =
          source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        offenders.push(`${file}:${line} ${method}`);
      } else if (
        method === "zRange" &&
        node.arguments.some((arg) => {
          const text = arg.getText(source).trim();
          return text === "-1" || /^["'][+-]?inf["']$/iu.test(text);
        })
      ) {
        const line =
          source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        offenders.push(`${file}:${line} ${method}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return offenders;
};

const diffRatchetBaseline = (
  counts: Record<string, number>,
  baseline: Record<string, number>,
): string[] => {
  const files = new Set([...Object.keys(baseline), ...Object.keys(counts)]);
  const mismatches: string[] = [];
  for (const file of [...files].sort()) {
    const count = counts[file] ?? 0;
    const expected = baseline[file] ?? 0;
    if (count > expected) {
      mismatches.push(`${file}: ${count} > baseline ${expected}`);
    } else if (count < expected) {
      mismatches.push(
        `${file}: ${count} < baseline ${expected} (lower the baseline in diagnosticsAudit.test.ts)`,
      );
    }
  }
  return mismatches;
};

const auditSilentCatchEarlyReturns = (
  file: string,
  sourceText: string,
): number => {
  if (!/\bcatch\b/u.test(sourceText)) return 0;
  const source = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const helpers = collectSameFileLogHelpers(source);
  const stmtHasReturn = (stmt: ts.Node): boolean => {
    let hasReturn = false;
    const findReturn = (child: ts.Node): void => {
      if (child !== stmt && ts.isFunctionLike(child)) return;
      if (ts.isReturnStatement(child)) hasReturn = true;
      ts.forEachChild(child, findReturn);
    };
    findReturn(stmt);
    return hasReturn;
  };
  const countSilentBranchReturns = (stmt: ts.Statement): number => {
    if (stmt.getFullText(source).includes(expectedControlFlowAnnotation)) {
      return 0;
    }
    if (ts.isIfStatement(stmt)) {
      return (
        countSilentBranchReturns(stmt.thenStatement) +
        (stmt.elseStatement ? countSilentBranchReturns(stmt.elseStatement) : 0)
      );
    }
    if (ts.isBlock(stmt)) {
      let branchCount = 0;
      let branchSawLog = false;
      for (const inner of stmt.statements) {
        if (branchSawLog) break;
        if (ts.isIfStatement(inner)) {
          branchCount += countSilentBranchReturns(inner);
          continue;
        }
        if (textCallsLogger(inner.getText(source), helpers)) {
          branchSawLog = true;
          continue;
        }
        if (stmtHasReturn(inner)) branchCount += 1;
      }
      return branchCount;
    }
    if (textCallsLogger(stmt.getText(source), helpers)) return 0;
    return stmtHasReturn(stmt) ? 1 : 0;
  };
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCatchClause(node) &&
      !node.block.getFullText(source).includes(expectedControlFlowAnnotation)
    ) {
      count += countSilentBranchReturns(node.block);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return count;
};

// The scans parse every source file, which can pass 5 seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

describe("production error diagnostics", () => {
  it("does not contain unreported catch handlers", () => {
    // Stryker inserts branches ahead of catch-local annotations. Audit the
    // original files in the checkout, not those generated branches.
    const cwd = globalThis.process.cwd();
    const sourceRoot =
      globalThis.process.env.STRYKER_MUTATOR_WORKER &&
      basename(dirname(cwd)) === ".stryker-tmp"
        ? dirname(dirname(cwd))
        : cwd;
    const offenders = getProductionFiles(sourceRoot).flatMap((file) =>
      auditSource(relative(sourceRoot, file), readFileSync(file, "utf8")),
    );
    expect(offenders, "Unreported catch handlers").toEqual([]);
  });

  it("rejects misleading catch-handler patterns", () => {
    expect(
      auditSource(
        "fixture.ts",
        "try { run() } catch (error) { console.error(error) }",
      ),
    ).not.toEqual([]);
    expect(
      auditSource("fixture.ts", "try { run() } catch (error) { emit(error) }"),
    ).not.toEqual([]);
    expect(
      auditSource(
        "fixture.ts",
        "try { run() } catch (error) { (() => { throw error })() }",
      ),
    ).not.toEqual([]);
    expect(
      auditSource(
        "fixture.ts",
        "// diagnostic-allow-silent: elsewhere\ntry { run() } catch { return }",
      ),
    ).not.toEqual([]);
    expect(
      auditSource(
        "fixture.ts",
        "try { run() } catch (error) { logDiagnostic('error', 'failed', {}, error) }",
      ),
    ).toEqual([]);
    expect(
      auditSource(
        "fixture.ts",
        "try { run() } catch {\n// diagnostic-allow-silent: expected parser probe.\nreturn\n}",
      ),
    ).toEqual([]);
  });

  it("does not discard promise rejections", () => {
    const offenders: string[] = [];
    for (const file of getProductionFiles()) {
      const sourceText = readFileSync(file, "utf8");
      if (
        /\.catch\s*\(\s*\(?.*?\)?\s*=>\s*(?:undefined|\{\s*\})\s*\)/s.test(
          sourceText,
        )
      ) {
        offenders.push(relative(globalThis.process.cwd(), file));
      }
    }
    expect(offenders, "Discarded promise rejections").toEqual([]);
  });

  it("does not add Redis reads that silently fall back to a default", () => {
    // Silent-error audit (#237, area 5.01): a missing or unreadable Redis
    // value turned into 0, "" or [] looks like real data. New occurrences need
    // a `diagnostic-allow-silent:` reason on the same or previous line. The
    // baseline below is existing code, assessed by the S5 sweep (#241).
    const baseline: Record<string, number> = {
      "src/server/core/automaticGoalRetry.ts": 1,
      "src/server/data/statisticsReport.ts": 1,
      "src/server/data/recentSubscribers.ts": 1,
      "src/server/data/subscriberTracking.ts": 1,
      "src/server/triggers/postsUpdaterQueuedPosts.ts": 1,
    };
    const fallbackPattern =
      /await redis\.[A-Za-z]+\([^;\n]*\)\)?\s*\?\?\s*(?:0|\[\]|null|""|'')|Number\(\s*await redis\.(?:get|hGet)\b/u;
    const counts: Record<string, number> = {};
    for (const file of getProductionFiles()) {
      const relativeFile = relative(globalThis.process.cwd(), file).replaceAll(
        "\\",
        "/",
      );
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        if (!fallbackPattern.test(line)) return;
        const reasoned = `${lines[index - 1] ?? ""}\n${line}`.includes(
          expectedControlFlowAnnotation,
        );
        if (!reasoned) counts[relativeFile] = (counts[relativeFile] ?? 0) + 1;
      });
    }
    const offenders = Object.entries(counts)
      .filter(([file, count]) => count > (baseline[file] ?? 0))
      .map(
        ([file, count]) =>
          `${file}: ${count} (baseline ${baseline[file] ?? 0})`,
      );
    expect(offenders, "Unreasoned Redis read fallbacks").toEqual([]);
    expect(fallbackPattern.test("Number(await redis.get(key))")).toBe(true);
    expect(fallbackPattern.test("(await redis.hGet(k, f)) ?? 0")).toBe(true);
    expect(fallbackPattern.test("await redis.get(key)")).toBe(false);
  });

  it("routes operational warning and error logs through approved loggers", () => {
    const compatibilityLoggers = new Set([
      "src/shared/diagnostics.ts",
      "src/server/utils/crosspostLogs.ts",
    ]);
    const offenders = getProductionFiles()
      .map((file) => ({
        file,
        relativeFile: relative(globalThis.process.cwd(), file).replaceAll(
          "\\",
          "/",
        ),
      }))
      .filter(({ relativeFile }) => !compatibilityLoggers.has(relativeFile))
      .filter(({ file }) =>
        /console\.(?:error|warn)\s*\(/.test(readFileSync(file, "utf8")),
      )
      .map(({ relativeFile }) => relativeFile);
    expect(offenders, "Direct operational console calls").toEqual([]);
  });

  it("releases Redis locks only through releaseOwnedRedisLock", () => {
    const allowedFile = "src/server/utils/redisOwnedLock.ts";
    const offenders = getProductionFiles()
      .map((file) => ({
        file,
        relativeFile: relative(globalThis.process.cwd(), file).replaceAll(
          "\\",
          "/",
        ),
      }))
      .filter(({ relativeFile }) => relativeFile !== allowedFile)
      .flatMap(({ file, relativeFile }) =>
        auditDirectLockDeletes(relativeFile, readFileSync(file, "utf8")),
      );
    expect(offenders, "Direct *.del calls on lock keys").toEqual([]);
    expect(
      auditDirectLockDeletes(
        "fixture.ts",
        'await redis.del(\n  "community_goal_mutation_lock",\n);',
      ),
    ).toEqual(["fixture.ts:1"]);
    expect(
      auditDirectLockDeletes("fixture.ts", "await tx.del(mutationLockKey);"),
    ).toEqual(["fixture.ts:1"]);
    expect(
      auditDirectLockDeletes(
        "fixture.ts",
        'await redis.del("block_key"); await redis.del(clockKey);',
      ),
    ).toEqual([]);
    expect(
      auditDirectLockDeletes(
        "fixture.ts",
        "await releaseOwnedRedisLock(redis, lockKey, token);",
      ),
    ).toEqual([]);
  });

  it("mounts unhandledRequestErrorHandler on every Express app instance", () => {
    const offenders = getProductionFiles()
      .map((file) => ({
        relativeFile: relative(globalThis.process.cwd(), file).replaceAll(
          "\\",
          "/",
        ),
        text: readFileSync(file, "utf8"),
      }))
      .filter(({ relativeFile, text }) =>
        hasUnmountedExpressApp(relativeFile, text),
      )
      .map(({ relativeFile }) => relativeFile);
    expect(
      offenders,
      "Express apps missing app.use(unhandledRequestErrorHandler)",
    ).toEqual([]);
    expect(
      hasUnmountedExpressApp(
        "fixture.ts",
        'import { unhandledRequestErrorHandler } from "./x";\nconst app = express();',
      ),
    ).toBe(true);
    expect(
      hasUnmountedExpressApp(
        "fixture.ts",
        "const app = express(); app.use(unhandledRequestErrorHandler);",
      ),
    ).toBe(false);
  });

  it("logs every 5xx route failure branch through logDiagnostic", () => {
    const routeFiles = ts.sys
      .readDirectory(join(globalThis.process.cwd(), "src/server/routes"), [
        ".ts",
      ])
      .filter(
        (file) =>
          !file.includes(".test.") &&
          !file.endsWith(".d.ts") &&
          !file.endsWith(".testHelpers.ts"),
      );
    const offenders = routeFiles.flatMap((file) =>
      auditRoute5xxDiagnostics(
        relative(globalThis.process.cwd(), file).replaceAll("\\", "/"),
        readFileSync(file, "utf8"),
      ),
    );
    expect(offenders, "Unlogged 5xx route failure branches").toEqual([]);
    expect(
      auditRoute5xxDiagnostics(
        "fixture.ts",
        "function handle(res) { res.status(503).json({ status: 'error' }); }",
      ),
    ).toEqual(["fixture.ts:1 status(503)"]);
    expect(
      auditRoute5xxDiagnostics(
        "fixture.ts",
        "function handle(res) { if (bad) return res.sendStatus(503); try { run(); } catch (e) { logDiagnostic('error', 'x', {}, e); } }",
      ),
    ).toEqual(["fixture.ts:1 sendStatus(503)"]);
    expect(
      auditRoute5xxDiagnostics(
        "fixture.ts",
        "function handle(res, recorded) { res.status(recorded ? 200 : 503).json({}); }",
      ),
    ).toEqual(["fixture.ts:1 status(recorded ? 200 : 503)"]);
    expect(
      auditRoute5xxDiagnostics(
        "fixture.ts",
        "function handle(res) { logDiagnostic('error', 'route_failed', {}); res.status(503).json({}); }",
      ),
    ).toEqual([]);
    expect(
      auditRoute5xxDiagnostics(
        "fixture.ts",
        "function logFail() { logDiagnostic('warn', 'deferred', {}); }\nfunction handle(res) { logFail(); res.status(503).json({}); }",
      ),
    ).toEqual([]);
  });

  it("does not add new whole-collection Redis reads (hGetAll / hScan / zScan / unbounded zRange)", () => {
    // Lookups, not scans (AGENTS.md, #357): existing bounded/maintenance sites
    // are baselined below with an exact ratchet (drops must lower the baseline).
    const baseline: Record<string, number> = {
      "src/server/core/appAccountHealth.ts": 5,
      "src/server/core/appAccountModeratorEvents.ts": 3,
      "src/server/core/appAccountRecovery.ts": 4,
      "src/server/core/appAccountRecoveryState.ts": 1,
      "src/server/core/automaticGoalRetry.ts": 1,
      "src/server/core/createSubscriberGoal.ts": 2,
      "src/server/core/createSubscriberGoalRecovery.ts": 2,
      "src/server/core/goalHealth.ts": 1,
      "src/server/core/goalHealthInventory.ts": 1,
      "src/server/core/highlightReconciliation.ts": 1,
      "src/server/core/onboardingGoalState.ts": 1,
      "src/server/core/onboardingLegacyState.ts": 3,
      "src/server/core/onboardingLifecycle.ts": 2,
      "src/server/core/onboardingState.ts": 2,
      "src/server/core/onboardingSubscriberGoal.ts": 1,
      "src/server/core/scheduledPostDisplacement.ts": 1,
      "src/server/core/schedulerJobCleanup.ts": 1,
      "src/server/crosspost/bookkeeping.ts": 3,
      "src/server/crosspost/deletionMarkerCleanup.ts": 1,
      "src/server/crosspost/mappingCleanup.ts": 2,
      "src/server/crosspost/mappingRebuild.ts": 2,
      "src/server/data/appAccountHealthRetry.ts": 1,
      "src/server/data/autoCreateNextGoalSchedule.ts": 2,
      "src/server/data/crosspostActions.ts": 2,
      "src/server/data/crosspostData.ts": 1,
      "src/server/data/highlightContradiction.ts": 1,
      "src/server/data/legacyAfterSubscribeActionMigration.ts": 2,
      "src/server/data/postKindMigration.ts": 1,
      "src/server/data/postOperationalState.ts": 1,
      "src/server/data/recentSubscriberErasure.ts": 1,
      "src/server/data/recentSubscriberOrderBackfill.ts": 1,
      "src/server/data/scheduledPostDisplacementQueue.ts": 1,
      // #515: bounded, cursor-resumable maintenance sweeps (deletion intents + creation expiry backfill).
      "src/server/data/sourcePostDeletionPrune.ts": 2,
      "src/server/data/statisticsMarks.ts": 1,
      "src/server/data/statisticsReport.ts": 1,
      // #541: one hash, pruned to 8 days of daily counts. Growth needs every day in it.
      "src/server/data/subscriberDailyStats.ts": 3,
      "src/server/data/subscriberGoalCandidates.ts": 1,
      "src/server/data/subscriberGoalPostRegistry.ts": 1,
      "src/server/data/subscriberGoalRegistryBackfill.ts": 1,
      "src/server/data/subscriberStatsRemoval.ts": 1,
      "src/server/data/updaterData.ts": 1,
      "src/server/jobs/appAccountRecovery.ts": 4,
      "src/server/jobs/onboarding.ts": 1,
      "src/server/jobs/postRetirement.ts": 1,
      "src/server/jobs/queue.ts": 1,
      "src/server/utils/highlightFailureNotifications.ts": 2,
    };
    const serverFiles = ts.sys
      .readDirectory(join(globalThis.process.cwd(), "src/server"), [".ts"])
      .filter(
        (file) =>
          !file.includes(".test.") &&
          !file.endsWith(".d.ts") &&
          !file.replaceAll("\\", "/").includes("/testing/"),
      );
    const counts: Record<string, number> = {};
    for (const file of serverFiles) {
      const rel = relative(globalThis.process.cwd(), file).replaceAll(
        "\\",
        "/",
      );
      const found = auditWholeCollectionRedisReads(
        rel,
        readFileSync(file, "utf8"),
      );
      if (found.length > 0) counts[rel] = found.length;
    }
    expect(
      diffRatchetBaseline(counts, baseline),
      "Whole-collection Redis read baseline drift",
    ).toEqual([]);
    expect(
      auditWholeCollectionRedisReads(
        "fixture.ts",
        "await redis.zRange(key, 0, -1);",
      ),
    ).toEqual(["fixture.ts:1 zRange"]);
    expect(
      auditWholeCollectionRedisReads(
        "fixture.ts",
        'await redis.zRange(key, "-inf", "+inf", { by: "score" });',
      ),
    ).toEqual(["fixture.ts:1 zRange"]);
    expect(
      auditWholeCollectionRedisReads("fixture.ts", "await redis.hGetAll(key);"),
    ).toEqual(["fixture.ts:1 hGetAll"]);
    expect(
      auditWholeCollectionRedisReads(
        "fixture.ts",
        "await redis.hScan(key, 0); await redis.zScan(key, 0);",
      ),
    ).toEqual(["fixture.ts:1 hScan", "fixture.ts:1 zScan"]);
    expect(
      auditWholeCollectionRedisReads(
        "fixture.ts",
        "await redis.zRange(key, 0, 10); await redis.zScore(key, member); await redis.hGet(key, field);",
      ),
    ).toEqual([]);
    expect(diffRatchetBaseline({ "a.ts": 0 }, { "a.ts": 1 })).toEqual([
      "a.ts: 0 < baseline 1 (lower the baseline in diagnosticsAudit.test.ts)",
    ]);
  });

  it("does not add silent early returns inside catch blocks before logDiagnostic", () => {
    // Silent-error audit (#237 / #252): an early return before logDiagnostic
    // inside a catch block drops errors silently unless annotated.
    const baseline: Record<string, number> = {
      "src/client/utils/fetchWithRetry.ts": 1,
      "src/server/core/autoCreateNextGoal.ts": 1,
      "src/server/core/autoCreateNextGoalPrerequisites.ts": 1,
      "src/server/core/createSubscriberGoal.ts": 1,
      "src/server/core/createSubscriberGoalRecovery.ts": 1,
      "src/server/core/onboardingLifecycle.ts": 1,
      "src/server/core/onboardingSubscriberGoal.ts": 1,
      "src/server/core/onboardingWarning.ts": 1,
      "src/server/crosspost/mirrorLookup.ts": 1,
      "src/server/crosspost/moderation.ts": 1,
      "src/server/data/goalCompletionStatus.ts": 1,
      "src/server/routes/internalUi.createGoal.ts": 2,
      "src/server/routes/public/clientDiagnostic.ts": 1,
    };
    const counts: Record<string, number> = {};
    for (const file of getProductionFiles()) {
      const rel = relative(globalThis.process.cwd(), file).replaceAll(
        "\\",
        "/",
      );
      const count = auditSilentCatchEarlyReturns(
        rel,
        readFileSync(file, "utf8"),
      );
      if (count > 0) counts[rel] = count;
    }
    expect(
      diffRatchetBaseline(counts, baseline),
      "Silent early returns inside catch blocks baseline drift",
    ).toEqual([]);
    expect(
      auditSilentCatchEarlyReturns(
        "fixture.ts",
        "try { run(); } catch (error) { if (abort) return null; logDiagnostic('error', 'failed', {}, error); }",
      ),
    ).toBe(1);
    expect(
      auditSilentCatchEarlyReturns(
        "fixture.ts",
        "try { run(); } catch (error) { if (a) { logDiagnostic('warn', 'a', {}, error); return 1; } else { return 2; } }",
      ),
    ).toBe(1);
    expect(
      auditSilentCatchEarlyReturns(
        "fixture.ts",
        "try { run(); } catch (error) { logDiagnostic('error', 'failed', {}, error); if (abort) return null; }",
      ),
    ).toBe(0);
    expect(
      auditSilentCatchEarlyReturns(
        "fixture.ts",
        "try { run(); } catch (error) { // diagnostic-allow-silent: expected abort\n if (abort) return null; logDiagnostic('error', 'failed', {}, error); }",
      ),
    ).toBe(0);
  });
});
