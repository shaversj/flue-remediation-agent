import { z } from "zod";
import { remaining } from "./deadline.js";
import type { Config } from "./config.js";
import type { Tree } from "./container.js";
import type { RuleSnapshot } from "./rules.js";
import { eligible } from "./repair.js";
import { match } from "./semgrep.js";
import type { Hit } from "./semgrep.js";
import { sourcePath } from "./verify.js";

const id = z.string().regex(/^[\w-]+$/);
const scanSchema = z.object({
  id,
  deploymentId: id,
  projectId: id,
  branchId: id,
  status: z.string(),
  isFullScan: z.boolean(),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  completeTime: z.iso.datetime({ offset: true }),
  enabledProducts: z.array(z.string()),
  exitCode: z.number().optional(),
  reportedFindingsCounts: z.object({ code: z.number() }).optional(),
});
export type Scan = z.infer<typeof scanSchema>;
const issueSchema = z.object({
  id,
  status: z.string(),
  issueType: z.string(),
  ref: z.string(),
  repository: z.object({ id, name: z.string() }),
  triageState: z.string().optional(),
  aggregateState: z.string().optional(),
  lastSeenScan: z.object({ id }).optional(),
  matchBasedId: z.string().optional(),
  filePath: z.string(),
  rulePath: z.string(),
  line: z.number().int(),
  endLine: z.number().int(),
  codeSnippet: z.string().optional(),
});
export type Issue = z.infer<typeof issueSchema>;
type Project = Pick<
  Config,
  "deployment" | "project" | "branchId" | "repo" | "branch"
>;
type Request = (url: string, body: Record<string, unknown>) => Promise<unknown>;
async function pages<T>(
  request: Request,
  url: string,
  body: Record<string, unknown>,
  field: string,
  schema: z.ZodType<T>,
  key: (row: T) => string,
) {
  const results = new Map<string, T>(),
    seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const response = await request(url, { ...body, limit: 100, cursor });
    const parsed = z
      .object({ cursor: z.string().nullish() })
      .passthrough()
      .parse(response);
    const rows = z.array(schema).parse(parsed[field]);
    for (const item of rows) {
      const k = key(item);
      if (
        results.has(k) &&
        JSON.stringify(results.get(k)) !== JSON.stringify(item)
      )
        throw Error("Inconsistent pagination");
      results.set(k, item);
    }
    cursor = parsed.cursor || undefined;
    if (cursor) {
      if (seen.has(cursor) || seen.size >= 1000)
        throw Error("Incomplete pagination");
      seen.add(cursor);
    }
  } while (cursor);
  return [...results.values()];
}
export function semgrepRequest(token: string) {
  return async (
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> => {
    const res = await fetch("https://semgrep.dev/api/" + path, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(remaining(30000)),
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw Error("Semgrep API unavailable");
    return res.json();
  };
}

const numericId = z
  .union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)])
  .transform(String);
export async function findProject(
  deployment: string,
  repo: string,
  branch: string,
  request: ReturnType<typeof semgrepRequest>,
) {
  const base = "v2/deployments/" + id.parse(deployment) + "/projects/";
  const matches: { id: string; primaryBranchId: string }[] = [];
  const seen = new Set<string>();
  let pageToken: string | undefined;
  do {
    const page = z
      .object({
        pageToken: z.string().nullish(),
        projects: z.array(
          z.object({
            name: z.string(),
            scmType: z.string(),
            id: numericId,
            isSemgrepArchived: z.boolean(),
            isScmArchived: z.boolean(),
            primaryBranchId: numericId.nullish(),
          }),
        ),
      })
      .parse(
        await request(base + "list", {
          pageSize: 100,
          pageToken,
          filter: { names: [repo], statuses: ["PROJECT_STATUS_SETUP"] },
        }),
      );
    for (const project of page.projects) {
      if (
        project.name !== repo ||
        project.scmType !== "SCM_TYPE_GITHUB" ||
        project.isSemgrepArchived ||
        project.isScmArchived
      )
        continue;
      if (!project.primaryBranchId) throw Error("Missing primary branch");
      matches.push({
        id: project.id,
        primaryBranchId: project.primaryBranchId,
      });
    }
    pageToken = page.pageToken || undefined;
    if (pageToken) {
      if (seen.has(pageToken) || seen.size >= 1000)
        throw Error("Incomplete pagination");
      seen.add(pageToken);
    }
  } while (pageToken);
  if (matches.length !== 1) throw Error("Expected one active Semgrep project");
  const { id: project, primaryBranchId: branchId } = matches[0];
  const primary = z
    .object({ branch: z.object({ id: numericId, name: z.string() }) })
    .parse(await request(base + project + "/branches/" + branchId)).branch;
  if (
    primary.id !== branchId ||
    ![branch, "refs/heads/" + branch].includes(primary.name)
  )
    throw Error("Primary branch mismatch");
  return { deployment, project, branchId };
}

export function client(
  app: Project,
  token: string,
  request: Request = semgrepRequest(token),
) {
  return {
    async scans() {
      const list = await pages(
        request,
        "v2/deployments/" +
          app.deployment +
          "/projects/" +
          app.project +
          "/scans/list",
        {
          filters: {
            branch: "refs/heads/" + app.branch,
            statuses: ["SCAN_STATUS_COMPLETED"],
            includeEnabledProducts: ["PRODUCT_SAST"],
          },
        },
        "scans",
        scanSchema,
        (s) => s.id,
      );
      return list.filter(
        (s) =>
          s.status === "SCAN_STATUS_COMPLETED" &&
          s.projectId === app.project &&
          s.deploymentId === app.deployment &&
          s.branchId === app.branchId &&
          s.enabledProducts.includes("PRODUCT_SAST") &&
          (s.exitCode === undefined || [0, 1].includes(s.exitCode)),
      );
    },
    async issues() {
      const list = await pages(
        request,
        "agent/deployments/" + app.deployment + "/issues",
        {
          filter: { repositoryIds: [app.project], onPrimaryBranch: true },
          issueTypes: ["ISSUE_TYPE_SAST"],
        },
        "issues",
        z.object({ issue: issueSchema }),
        (row) => row.issue.id,
      );
      return list.map((r) => r.issue);
    },
  };
}
export function pending(
  list: Scan[],
  initialized: boolean,
  seen: (id: string) => boolean,
) {
  const ordered = list
    .filter((s) => !seen(s.id))
    .sort((a, b) => Date.parse(b.completeTime) - Date.parse(a.completeTime));
  return initialized ? ordered : ordered.slice(0, 1);
}
export function open(issue: Issue, app: Project) {
  return (
    issue.issueType === "ISSUE_TYPE_SAST" &&
    issue.status === "ISSUE_STATUS_OPEN" &&
    issue.repository.name === app.repo &&
    issue.repository.id === app.project &&
    [app.branch, "refs/heads/" + app.branch].includes(issue.ref) &&
    issue.triageState === "FINDING_TRIAGE_STATE_UNTRIAGED" &&
    (!issue.aggregateState ||
      issue.aggregateState === "AGGREGATE_ISSUE_STATE_OPEN")
  );
}
export const reportSchema = z.object({
  scan: id,
  commit: z.string(),
  issues: z.array(
    z.object({
      id,
      matchBasedId: z.string().min(1),
      rule: z.string(),
      path: z.string(),
      line: z.number(),
      signature: z.string(),
    }),
  ),
});
export function link(
  i: Issue,
  s: Scan,
  app: Project,
  files: Tree,
  rules: RuleSnapshot["rules"],
  hits: Hit[],
  report?: z.infer<typeof reportSchema>,
) {
  if (!open(i, app) || !sourcePath(i.filePath))
    throw Error("Excluded status, branch or file");
  const rule = rules.find((r) => r.id === i.rulePath);
  if (!rule || !eligible(rule)) throw Error("Rule outside security/vuln");
  const hit = match(hits, { path: i.filePath, line: i.line, rule: i.rulePath });
  const exact =
    i.lastSeenScan?.id === s.id &&
    i.endLine === hit.end &&
    i.codeSnippet?.trim() ===
      files[i.filePath]
        .split("\n")
        .slice(i.line - 1, i.endLine)
        .join("\n")
        .trim();
  if (!exact) {
    const association = report?.issues.filter(
      (r) =>
        r.id === i.id &&
        r.matchBasedId === i.matchBasedId &&
        r.rule === hit.rule &&
        r.path === hit.path &&
        r.line === hit.line &&
        r.signature === hit.signature,
    );
    if (
      report?.scan !== s.id ||
      report.commit !== s.commit ||
      association?.length !== 1
    )
      throw Error("Scan association unavailable");
  }
  return { ...hit, id: i.id };
}
