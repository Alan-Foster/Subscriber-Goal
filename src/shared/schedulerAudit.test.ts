import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

type AllowlistEntry = {
  name: string;
  manager: string;
  kind: "recurring" | "one-off";
  endpoint: string;
};

type DevvitTask = {
  endpoint: string;
  cron?: string;
};

type SourceEntry = {
  file: string;
  text: string;
};

const serverRoot = "src/server";

const getServerProductionFiles = (): SourceEntry[] =>
  ts.sys
    .readDirectory(join(globalThis.process.cwd(), serverRoot), [".ts", ".tsx"])
    .filter((file) => !file.includes(".test.") && !file.endsWith(".d.ts"))
    .map((file) => ({
      file: relative(globalThis.process.cwd(), file).replaceAll("\\", "/"),
      text: readFileSync(file, "utf8"),
    }));

function parseAllowlist(markdown: string): AllowlistEntry[] {
  const sectionMatch = /## Allowlist[\s\S]*?(?=\n## |$)/u.exec(markdown);
  if (!sectionMatch) return [];
  const entries: AllowlistEntry[] = [];
  for (const line of sectionMatch[0].split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cols = trimmed
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cols.length < 5) continue;
    const nameMatch = /^`([^`]+)`$/u.exec(cols[0] ?? "");
    const managerMatch = /^`([^`]+)`$/u.exec(cols[2] ?? "");
    const kind = cols[3];
    const endpointMatch = /^`([^`]+)`$/u.exec(cols[4] ?? "");
    if (
      !nameMatch ||
      !managerMatch ||
      (kind !== "recurring" && kind !== "one-off") ||
      !endpointMatch
    ) {
      continue;
    }
    entries.push({
      name: nameMatch[1]!,
      manager: managerMatch[1]!,
      kind,
      endpoint: endpointMatch[1]!,
    });
  }
  return entries;
}

type LegacyJobEntry = {
  name: string;
  manifestCron: boolean;
};

function parseLegacyNames(markdown: string): LegacyJobEntry[] {
  const sectionMatch = /## Known legacy names[\s\S]*?(?=\n## |$)/u.exec(
    markdown,
  );
  if (!sectionMatch) return [];
  const entries: LegacyJobEntry[] = [];
  for (const line of sectionMatch[0].split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cols = trimmed
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cols.length < 3) continue;
    const nameCol = cols[0] ?? "";
    const originCol = cols[1] ?? "";
    if (nameCol === "Name" || /^-+$/u.test(nameCol)) continue;
    const isManifestOrigin = originCol.includes("`devvit.json`");
    for (const match of nameCol.matchAll(/`([^`]+)`(\s*\(`[^`]+`\))?/gu)) {
      const token = match[1]!;
      // Skip bare cron expressions that appear inside parentheses.
      if (/[\s*]/u.test(token)) continue;
      entries.push({
        name: token,
        manifestCron: isManifestOrigin && Boolean(match[2]),
      });
    }
  }
  return entries;
}

function auditAllowlistWindDown({
  baseAllowlist,
  currentAllowlist,
  legacyNames,
  cleanupSource,
}: {
  baseAllowlist: AllowlistEntry[];
  currentAllowlist: AllowlistEntry[];
  legacyNames: LegacyJobEntry[];
  cleanupSource: string;
}): string[] {
  const errors: string[] = [];
  const currentNames = new Set(currentAllowlist.map((entry) => entry.name));
  const legacySet = new Set(legacyNames.map((entry) => entry.name));
  for (const baseEntry of baseAllowlist) {
    if (currentNames.has(baseEntry.name)) continue;
    if (!legacySet.has(baseEntry.name)) {
      errors.push(
        `removed or renamed scheduled job "${baseEntry.name}" must be added to "## Known legacy names" in audit/scheduled-jobs.md`,
      );
    }
    if (!cleanupSource.includes(`"${baseEntry.name}"`)) {
      errors.push(
        `removed or renamed scheduled job "${baseEntry.name}" requires a wind-down step in src/server/core/schedulerJobCleanup.ts`,
      );
    }
  }
  return errors;
}

function readBaseScheduledJobsDoc(root: string): string | undefined {
  const ref =
    globalThis.process.env.AUDIT_BASE ||
    (globalThis.process.env.GITHUB_EVENT_NAME === "pull_request"
      ? "HEAD^1"
      : "");
  if (!ref) return undefined;
  return execFileSync("git", ["show", `${ref}:audit/scheduled-jobs.md`], {
    cwd: root,
    encoding: "utf8",
  });
}

function collectStringConstants(files: SourceEntry[]): {
  byFile: Map<string, Map<string, string>>;
  exported: Map<string, string>;
} {
  const byFile = new Map<string, Map<string, string>>();
  const exported = new Map<string, string>();
  for (const { file, text } of files) {
    const locals = new Map<string, string>();
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (
        ts.isVariableStatement(node) &&
        node.declarationList.flags & ts.NodeFlags.Const
      ) {
        const isExported =
          node.modifiers?.some(
            (mod) => mod.kind === ts.SyntaxKind.ExportKeyword,
          ) ?? false;
        for (const decl of node.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            ts.isStringLiteralLike(decl.initializer)
          ) {
            locals.set(decl.name.text, decl.initializer.text);
            if (isExported) {
              exported.set(decl.name.text, decl.initializer.text);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    byFile.set(file, locals);
  }
  return { byFile, exported };
}

function auditScheduledJobs({
  tasks,
  allowlist,
  files,
}: {
  tasks: Record<string, DevvitTask>;
  allowlist: AllowlistEntry[];
  files: SourceEntry[];
}): string[] {
  const errors: string[] = [];
  const allowByName = new Map(allowlist.map((entry) => [entry.name, entry]));
  for (const [name, task] of Object.entries(tasks)) {
    const allowed = allowByName.get(name);
    if (!allowed) {
      errors.push(
        `devvit.json scheduler.tasks "${name}" is missing from audit/scheduled-jobs.md allowlist`,
      );
      continue;
    }
    if (allowed.endpoint !== task.endpoint) {
      errors.push(
        `scheduler task "${name}" endpoint "${task.endpoint}" does not match allowlist "${allowed.endpoint}"`,
      );
    }
    const kind = task.cron ? "recurring" : "one-off";
    if (allowed.kind !== kind) {
      errors.push(
        `scheduler task "${name}" is ${kind} in devvit.json but ${allowed.kind} in audit/scheduled-jobs.md`,
      );
    }
  }
  for (const entry of allowlist) {
    if (!Object.hasOwn(tasks, entry.name)) {
      errors.push(
        `audit/scheduled-jobs.md allowlist "${entry.name}" was removed from devvit.json without updating the allowlist and wind-down plan`,
      );
    }
  }

  const { byFile, exported } = collectStringConstants(files);
  for (const { file, text } of files) {
    const locals = byFile.get(file);
    const resolveIdent = (ident: string): string | undefined =>
      locals?.get(ident) ?? exported.get(ident);
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "runJob" &&
        node.arguments.length > 0
      ) {
        const line =
          sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const arg = node.arguments[0]!;
        if (!ts.isObjectLiteralExpression(arg)) {
          errors.push(
            `${file}:${line}: scheduler.runJob argument must be an object literal with a statically verifiable job name`,
          );
          return;
        }
        let resolvedName: string | undefined;
        let hasCron = false;
        for (const prop of arg.properties) {
          if (ts.isShorthandPropertyAssignment(prop)) {
            if (prop.name.text === "cron") hasCron = true;
            if (prop.name.text === "name") {
              resolvedName = resolveIdent(prop.name.text);
            }
            continue;
          }
          if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) {
            continue;
          }
          if (prop.name.text === "cron") hasCron = true;
          if (prop.name.text === "name") {
            if (ts.isStringLiteralLike(prop.initializer)) {
              resolvedName = prop.initializer.text;
            } else if (ts.isIdentifier(prop.initializer)) {
              resolvedName = resolveIdent(prop.initializer.text);
            }
          }
        }
        if (!resolvedName) {
          errors.push(
            `${file}:${line}: scheduler.runJob name could not be resolved to a static string`,
          );
        } else {
          if (!allowByName.has(resolvedName)) {
            errors.push(
              `${file}:${line}: scheduler.runJob name "${resolvedName}" is not in audit/scheduled-jobs.md allowlist`,
            );
          }
          if (!Object.hasOwn(tasks, resolvedName)) {
            errors.push(
              `${file}:${line}: scheduler.runJob name "${resolvedName}" is not declared in devvit.json scheduler.tasks`,
            );
          }
        }
        if (hasCron) {
          errors.push(
            `${file}:${line}: scheduler.runJob must not pass cron (recurring runtime jobs survive upgrades until cancelled)`,
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return errors;
}

const allowedCronLifecycleCalls = new Set([
  "startCronRun",
  "observeCronRunStart",
  "recordCronRunFinish",
]);

const allowedCronSyncCalls = new Set(["getAppSettings"]);
const allowedCronSyncMethods = new Set([
  "Date.now",
  "console.log",
  "toISOString",
]);

function auditCronJobHandler(
  file: string,
  sourceText: string,
  handlerName: string,
): string[] {
  const sf = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const functions = new Map<string, ts.FunctionDeclaration>();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      functions.set(stmt.name.text, stmt);
    }
  }
  const handler = functions.get(handlerName);
  if (!handler?.body) {
    return [`${file}: cron handler "${handlerName}" not found`];
  }

  let sawFinish = false;
  const findSetup = (node: ts.Node): string | undefined => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const init = ts.isAwaitExpression(node.initializer)
        ? node.initializer.expression
        : node.initializer;
      if (
        ts.isCallExpression(init) &&
        ts.isIdentifier(init.expression) &&
        init.expression.text === "startCronRun"
      ) {
        return node.name.text;
      }
    }
    return ts.forEachChild(node, findSetup);
  };
  const runVarName = findSetup(handler.body);

  const errors: string[] = [];
  if (!runVarName) {
    return [
      `${file}: cron handler "${handlerName}" must call startCronRun(...)`,
    ];
  }

  const visitedHelpers = new Set<string>();

  const checkBlock = (block: ts.Block, currentRunVar: string): void => {
    const isRunMethod = (
      call: ts.CallExpression,
      methods: ReadonlySet<string>,
    ): string | undefined => {
      if (!ts.isPropertyAccessExpression(call.expression)) return undefined;
      const target = call.expression.expression;
      const method = call.expression.name.text;
      return ts.isIdentifier(target) &&
        target.text === currentRunVar &&
        methods.has(method)
        ? method
        : undefined;
    };

    const isAllowedSyncCall = (call: ts.CallExpression): boolean => {
      if (isRunMethod(call, new Set(["annotate", "skip"]))) return true;
      if (
        ts.isIdentifier(call.expression) &&
        allowedCronSyncCalls.has(call.expression.text)
      ) {
        return true;
      }
      if (ts.isPropertyAccessExpression(call.expression)) {
        const full = call.expression.getText(sf);
        const method = call.expression.name.text;
        if (
          allowedCronSyncMethods.has(full) ||
          allowedCronSyncMethods.has(method)
        ) {
          return true;
        }
      }
      return false;
    };

    const report = (node: ts.Node, detail: string): void => {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      errors.push(`${file}:${line}: ${detail}`);
    };

    const visit = (node: ts.Node): void => {
      if (node !== block && ts.isFunctionLike(node)) return;
      if (ts.isVoidExpression(node)) {
        report(
          node,
          `fire-and-forget cron action "${node.getText(sf)}" bypasses ${currentRunVar}.action(...)`,
        );
        return;
      }
      if (ts.isAwaitExpression(node)) {
        const expr = node.expression;
        if (ts.isCallExpression(expr)) {
          const runMethod = isRunMethod(expr, new Set(["action", "finish"]));
          if (runMethod === "action") return;
          if (runMethod === "finish") {
            sawFinish = true;
            return;
          }
          if (ts.isIdentifier(expr.expression)) {
            const callee = expr.expression.text;
            if (allowedCronLifecycleCalls.has(callee)) {
              return;
            }
            const helper = functions.get(callee);
            const runArgIndex = expr.arguments.findIndex(
              (arg) => ts.isIdentifier(arg) && arg.text === currentRunVar,
            );
            if (helper?.body && runArgIndex !== -1) {
              const param = helper.parameters[runArgIndex];
              if (param && ts.isIdentifier(param.name)) {
                if (!visitedHelpers.has(callee)) {
                  visitedHelpers.add(callee);
                  checkBlock(helper.body, param.name.text);
                }
                return;
              }
            }
          }
        }
        report(
          node,
          `repeating cron action "${node.getText(sf)}" bypasses ${currentRunVar}.action(...)`,
        );
        return;
      }
      if (ts.isCallExpression(node)) {
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          ["then", "catch", "finally"].includes(node.expression.name.text)
        ) {
          report(
            node,
            `unawaited promise chain "${node.getText(sf)}" bypasses ${currentRunVar}.action(...)`,
          );
          return;
        }
        if (isAllowedSyncCall(node)) {
          ts.forEachChild(node, visit);
          return;
        }
        report(
          node,
          `unawaited cron call "${node.getText(sf)}" bypasses ${currentRunVar}.action(...)`,
        );
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(block);
  };

  checkBlock(handler.body, runVarName);
  if (!sawFinish) {
    errors.push(
      `${file}: cron handler "${handlerName}" must await ${runVarName}.finish()`,
    );
  }
  return errors;
}

// The scans parse every source file, which can pass 5 seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

describe("scheduled-job allowlist and cron-rule guards (#252)", () => {
  it("matches devvit.json scheduler.tasks and all runJob calls against audit/scheduled-jobs.md", () => {
    const root = globalThis.process.cwd();
    const devvit = JSON.parse(
      readFileSync(join(root, "devvit.json"), "utf8"),
    ) as { scheduler?: { tasks?: Record<string, DevvitTask> } };
    const allowlist = parseAllowlist(
      readFileSync(join(root, "audit/scheduled-jobs.md"), "utf8"),
    );
    expect(allowlist.length).toBeGreaterThan(0);
    const errors = auditScheduledJobs({
      tasks: devvit.scheduler?.tasks ?? {},
      allowlist,
      files: getServerProductionFiles(),
    });
    expect(errors, "Scheduled-job allowlist mismatches").toEqual([]);
  });

  it("keeps documented runtime legacy jobs covered and requires wind-down on allowlist removals", () => {
    const root = globalThis.process.cwd();
    const markdown = readFileSync(
      join(root, "audit/scheduled-jobs.md"),
      "utf8",
    );
    const cleanupSource = readFileSync(
      join(root, "src/server/core/schedulerJobCleanup.ts"),
      "utf8",
    );
    const legacyNames = parseLegacyNames(markdown);
    expect(legacyNames.map((entry) => entry.name)).toEqual([
      "postsUpdaterJob",
      "invite-new-subs-poll-job",
      "invite-new-subs-report-job",
      "invite-new-subs-delivery-job",
    ]);
    for (const entry of legacyNames.filter((item) => !item.manifestCron)) {
      expect(cleanupSource).toContain(`"${entry.name}"`);
    }
    const baseDoc = readBaseScheduledJobsDoc(root);
    if (baseDoc !== undefined) {
      const windDownErrors = auditAllowlistWindDown({
        baseAllowlist: parseAllowlist(baseDoc),
        currentAllowlist: parseAllowlist(markdown),
        legacyNames,
        cleanupSource,
      });
      expect(
        windDownErrors,
        "Missing wind-down for removed/renamed jobs",
      ).toEqual([]);
    }
    expect(
      auditAllowlistWindDown({
        baseAllowlist: [
          {
            name: "app-account-recovery-job",
            manager: "USER",
            kind: "one-off",
            endpoint: "/internal/scheduler/app-account-recovery-job",
          },
        ],
        currentAllowlist: [
          {
            name: "app-account-recovery-job-v2",
            manager: "USER",
            kind: "one-off",
            endpoint: "/internal/scheduler/app-account-recovery-job-v2",
          },
        ],
        legacyNames: [],
        cleanupSource: 'job.name === "postsUpdaterJob"',
      }),
    ).toEqual([
      'removed or renamed scheduled job "app-account-recovery-job" must be added to "## Known legacy names" in audit/scheduled-jobs.md',
      'removed or renamed scheduled job "app-account-recovery-job" requires a wind-down step in src/server/core/schedulerJobCleanup.ts',
    ]);
    expect(
      auditAllowlistWindDown({
        baseAllowlist: [
          {
            name: "app-account-recovery-job",
            manager: "USER",
            kind: "one-off",
            endpoint: "/internal/scheduler/app-account-recovery-job",
          },
        ],
        currentAllowlist: [
          {
            name: "app-account-recovery-job-v2",
            manager: "USER",
            kind: "one-off",
            endpoint: "/internal/scheduler/app-account-recovery-job-v2",
          },
        ],
        legacyNames: [
          { name: "app-account-recovery-job", manifestCron: false },
        ],
        cleanupSource: 'job.name === "app-account-recovery-job"',
      }),
    ).toEqual([]);
  });

  it("rejects unlisted, removed, or recurring runJob tasks in synthetic fixtures", () => {
    const allowlist: AllowlistEntry[] = [
      {
        name: "posts-updater-job",
        manager: "DEVVIT_JSON",
        kind: "recurring",
        endpoint: "/internal/scheduler/posts-updater-job",
      },
      {
        name: "app-account-recovery-job",
        manager: "USER",
        kind: "one-off",
        endpoint: "/internal/scheduler/app-account-recovery-job",
      },
    ];
    const baseTasks: Record<string, DevvitTask> = {
      "posts-updater-job": {
        endpoint: "/internal/scheduler/posts-updater-job",
        cron: "*/1 * * * *",
      },
      "app-account-recovery-job": {
        endpoint: "/internal/scheduler/app-account-recovery-job",
      },
    };
    expect(
      auditScheduledJobs({
        tasks: baseTasks,
        allowlist,
        files: [
          {
            file: "src/server/ok.ts",
            text: 'scheduler.runJob({ name: "app-account-recovery-job", runAt: new Date() });',
          },
        ],
      }),
    ).toEqual([]);
    expect(
      auditScheduledJobs({
        tasks: {
          ...baseTasks,
          "new-unlisted-job": { endpoint: "/internal/scheduler/new" },
        },
        allowlist,
        files: [],
      }),
    ).toEqual([
      'devvit.json scheduler.tasks "new-unlisted-job" is missing from audit/scheduled-jobs.md allowlist',
    ]);
    expect(
      auditScheduledJobs({
        tasks: { "posts-updater-job": baseTasks["posts-updater-job"]! },
        allowlist,
        files: [],
      }),
    ).toEqual([
      'audit/scheduled-jobs.md allowlist "app-account-recovery-job" was removed from devvit.json without updating the allowlist and wind-down plan',
    ]);
    expect(
      auditScheduledJobs({
        tasks: baseTasks,
        allowlist,
        files: [
          {
            file: "src/server/bad.ts",
            text: 'scheduler.runJob({ name: "rogue-job", runAt: new Date() });',
          },
        ],
      }),
    ).toEqual([
      'src/server/bad.ts:1: scheduler.runJob name "rogue-job" is not in audit/scheduled-jobs.md allowlist',
      'src/server/bad.ts:1: scheduler.runJob name "rogue-job" is not declared in devvit.json scheduler.tasks',
    ]);
    expect(
      auditScheduledJobs({
        tasks: baseTasks,
        allowlist,
        files: [
          {
            file: "src/server/cron.ts",
            text: 'const cron = "* * * * *"; scheduler.runJob({ name: "app-account-recovery-job", cron });',
          },
        ],
      }),
    ).toEqual([
      "src/server/cron.ts:1: scheduler.runJob must not pass cron (recurring runtime jobs survive upgrades until cancelled)",
    ]);
  });

  it("enforces the cron rule on every recurring task in devvit.json", () => {
    const root = globalThis.process.cwd();
    const devvit = JSON.parse(
      readFileSync(join(root, "devvit.json"), "utf8"),
    ) as { scheduler?: { tasks?: Record<string, DevvitTask> } };
    const cronHandlers: Record<string, { file: string; handler: string }> = {
      "posts-updater-job": {
        file: "src/server/triggers/scheduler.ts",
        handler: "onPostsUpdaterJob",
      },
    };
    const recurringTasks = Object.entries(devvit.scheduler?.tasks ?? {})
      .filter(([, task]) => Boolean(task.cron))
      .map(([name]) => name);
    expect(recurringTasks.sort()).toEqual(Object.keys(cronHandlers).sort());
    for (const { file, handler } of Object.values(cronHandlers)) {
      const sourceText = readFileSync(join(root, file), "utf8");
      expect(
        auditCronJobHandler(file, sourceText, handler),
        "Repeating cron actions must go through startCronRun / run.action",
      ).toEqual([]);
    }
  });

  it("rejects unwrapped repeating cron actions and missing run.finish in synthetic fixtures", () => {
    const good = `
      export async function onTick() {
        const run = await startCronRun(redis, "tick");
        await run.action("step_one", () => doWork(), typedOutcome);
        await runHelper(run);
        await run.finish();
      }
      async function runHelper(run) {
        await run.action("step_two", () => doMore(), typedOutcome);
      }
    `;
    expect(auditCronJobHandler("fixture.ts", good, "onTick")).toEqual([]);

    const bareAction = `
      export async function onTick() {
        const run = await startCronRun(redis, "tick");
        await doSilentWork();
        await run.finish();
      }
    `;
    expect(auditCronJobHandler("fixture.ts", bareAction, "onTick")).toEqual([
      'fixture.ts:4: repeating cron action "await doSilentWork()" bypasses run.action(...)',
    ]);

    const bareInHelper = `
      export async function onTick() {
        const run = await startCronRun(redis, "tick");
        await runHelper(run);
        await run.finish();
      }
      async function runHelper(run) {
        await doHiddenWork();
      }
    `;
    expect(auditCronJobHandler("fixture.ts", bareInHelper, "onTick")).toEqual([
      'fixture.ts:8: repeating cron action "await doHiddenWork()" bypasses run.action(...)',
    ]);

    const missingFinish = `
      export async function onTick() {
        const run = await startCronRun(redis, "tick");
        await run.action("step_one", () => doWork(), typedOutcome);
      }
    `;
    expect(auditCronJobHandler("fixture.ts", missingFinish, "onTick")).toEqual([
      'fixture.ts: cron handler "onTick" must await run.finish()',
    ]);

    const voidAction = `
      export async function onTick() {
        const run = await startCronRun(redis, "tick");
        void doFireAndForget();
        await run.finish();
      }
    `;
    expect(auditCronJobHandler("fixture.ts", voidAction, "onTick")).toEqual([
      'fixture.ts:4: fire-and-forget cron action "void doFireAndForget()" bypasses run.action(...)',
    ]);

    const catchChain = `
      export async function onTick() {
        const run = await startCronRun(redis, "tick");
        doFireAndForget().catch((error) => logDiagnostic("error", "x", {}, error));
        await run.finish();
      }
    `;
    expect(auditCronJobHandler("fixture.ts", catchChain, "onTick")).toEqual([
      'fixture.ts:4: unawaited promise chain "doFireAndForget().catch((error) => logDiagnostic("error", "x", {}, error))" bypasses run.action(...)',
    ]);

    const bareUnawaited = `
      export async function onTick() {
        const run = await startCronRun(redis, "tick");
        doFireAndForget();
        await run.finish();
      }
    `;
    expect(auditCronJobHandler("fixture.ts", bareUnawaited, "onTick")).toEqual([
      'fixture.ts:4: unawaited cron call "doFireAndForget()" bypasses run.action(...)',
    ]);
  });
});
