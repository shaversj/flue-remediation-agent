import { sign } from "node:crypto";
import { z } from "zod";
import { remaining } from "./deadline.js";
import type { Archive } from "./archive.js";
import { sha } from "./archive.js";
import type { Config } from "./config.js";
import type { Job } from "./state.js";

export type Request = (
  method: "GET" | "POST" | "PATCH",
  path: string,
  data?: Record<string, unknown>,
) => Promise<unknown>;
type Expected = NonNullable<Config["draftChecks"]>[number];
type Refs = { pr: number; base: string; head: string };
type Status = "pass" | "waiting" | "blocked" | "failed";
const runSchema = z.object({
  id: z.number(),
  workflow_id: z.number(),
  head_sha: z.string(),
  event: z.string(),
  run_number: z.number(),
  run_attempt: z.number(),
  status: z.string(),
  conclusion: z.string().nullable(),
  check_suite_id: z.number(),
  pull_requests: z.array(
    z.object({
      number: z.number(),
      head: z.object({ sha: z.string() }),
      base: z.object({ sha: z.string() }),
    }),
  ),
});
const checkSchema = z.object({
  id: z.number(),
  name: z.string(),
  head_sha: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  app: z.object({ id: z.number() }),
  check_suite: z.object({ id: z.number() }),
});
const jobSchema = z.object({
  id: z.number(),
  name: z.string(),
  run_attempt: z.number(),
});
function latest(spec: Expected, refs: Refs, runs: unknown[]) {
  return z
    .array(runSchema)
    .parse(runs)
    .filter(
      (r) =>
        r.workflow_id === spec.workflowId &&
        r.event === spec.event &&
        r.head_sha === refs.head &&
        r.pull_requests.some(
          (pr) =>
            pr.number === refs.pr &&
            pr.head.sha === refs.head &&
            pr.base.sha === refs.base,
        ),
    )
    .sort(
      (a, b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt,
    )[0];
}
export function checkStatus(
  spec: Expected,
  ref: string,
  refs: Refs,
  runs: unknown[],
  checks: unknown[],
  jobs: unknown[],
): Status {
  const run = latest(spec, refs, runs);
  if (!run || run.status !== "completed") return "waiting";
  const attempts = z
    .array(jobSchema)
    .parse(jobs)
    .filter((j) => j.name === spec.job && j.run_attempt === run.run_attempt);
  if (attempts.length !== 1) return "waiting";
  const matches = z
    .array(checkSchema)
    .parse(checks)
    .filter(
      (h) =>
        h.head_sha === ref &&
        h.name === spec.job &&
        h.app.id === spec.appId &&
        h.check_suite.id === run.check_suite_id &&
        h.id === attempts[0].id,
    );
  if (matches.length !== 1 || matches[0].status !== "completed")
    return "waiting";
  const result = matches[0].conclusion;
  if (
    ![result, run.conclusion].every(
      (status) => status === "success" || status === "failure",
    )
  )
    return "blocked";
  if (result === "failure" || run.conclusion === "failure") return "failed";
  return "pass";
}
const actor = z.object({ login: z.string() });
const pull = z.object({
  number: z.number(),
  node_id: z.string(),
  state: z.string(),
  draft: z.boolean(),
  user: actor,
  body: z.string().nullable(),
  head: z.object({
    ref: z.string(),
    sha: z.string(),
    repo: z.object({ full_name: z.string() }),
  }),
  base: z.object({ ref: z.string(), sha: z.string() }),
  merge_commit_sha: z.string().nullable(),
  mergeable: z.boolean().nullable().optional(),
  requested_reviewers: z.array(actor),
});
const commit = z.object({
  tree: z.object({ sha: z.string() }),
  parents: z.array(z.object({ sha: z.string() })),
});
type Access = { reader: () => Promise<string>; writer?: () => Promise<string> };
async function api(
  token: string,
  method: string,
  path: string,
  data?: Record<string, unknown>,
) {
  const response = await fetch("https://api.github.com/" + path, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(remaining(30000)),
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: data && JSON.stringify(data),
  });
  if (
    method === "GET" &&
    path.includes("/git/ref/heads/codex/") &&
    response.status === 404
  )
    return null;
  if (!response.ok) throw Error("GitHub API unavailable");
  return response.json();
}

const permissions = z.record(z.string(), z.string());
export async function githubApp(
  repo: string,
  id: string,
  key: string,
  githubId?: number,
) {
  if (!/^[\w-]+$/.test(id) || !/^[\w-]+\/[\w.-]+$/.test(repo))
    throw Error("Invalid App settings");
  function jwt() {
    const now = Math.floor(Date.now() / 1000);
    const encode = (obj: object) =>
      Buffer.from(JSON.stringify(obj)).toString("base64url");
    const input =
      encode({ alg: "RS256", typ: "JWT" }) +
      "." +
      encode({ iat: now - 60, exp: now + 540, iss: id });
    return (
      input +
      "." +
      sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")
    );
  }
  const installation = z
    .object({
      id: z.number().int().positive(),
      app_slug: z.string().regex(/^[\w-]+$/),
      suspended_at: z.null(),
      permissions,
    })
    .parse(await api(jwt(), "GET", "repos/" + repo + "/installation"));
  const read = { contents: "read" };
  const write = { contents: "write", pull_requests: "write" };
  const checks = { actions: "read", checks: "read" };
  function gaps(required: Record<string, string>) {
    return Object.entries(required).flatMap(([name, level]) => {
      const has = installation.permissions[name];
      return has === "write" || has === level ? [] : [name + ":" + level];
    });
  }
  const missing = {
    inspect: gaps(read),
    verify: gaps(read),
    publish: gaps({ ...write, ...checks }),
  };
  const actions = gaps({ actions: "read" }).length === 0;
  const scope = githubId
    ? { repository_ids: [githubId] }
    : { repositories: [repo.split("/")[1]] };
  const installationToken = z.object({
    token: z.string().min(1),
    expires_at: z.iso.datetime({ offset: true }),
    permissions,
    repositories: z.tuple([
      z.object({
        full_name: z.literal(repo),
        id:
          githubId === undefined ? z.number().optional() : z.literal(githubId),
      }),
    ]),
  });
  return {
    bot: installation.app_slug + "[bot]",
    missing,
    actions,
    async access(
      mode: Config["mode"] | "connect",
      protectedValues: string[] = [],
    ): Promise<Access> {
      if (missing[mode === "connect" ? "inspect" : mode].length)
        throw Error("Missing GitHub permissions");
      const issued = new Set<string>();
      function credential(requested: Record<string, string>) {
        let token = "",
          expires = 0;
        return async () => {
          if (expires > Date.now() + 120000) return token;
          const result = installationToken.parse(
            await api(
              jwt(),
              "POST",
              "app/installations/" + installation.id + "/access_tokens",
              { ...scope, permissions: requested },
            ),
          );
          const expiry = Date.parse(result.expires_at);
          if (
            expiry <= Date.now() + 120000 ||
            Object.entries(requested).some(
              ([name, level]) => result.permissions[name] !== level,
            ) ||
            Object.entries(result.permissions).some(
              ([name, level]) =>
                requested[name] !== level &&
                !(name === "metadata" && level === "read"),
            ) ||
            issued.has(result.token)
          )
            throw Error("Unexpected installation credential");
          issued.add(result.token);
          protectedValues.push(result.token);
          expires = expiry;
          token = result.token;
          return token;
        };
      }
      const reader = credential(
        mode === "publish"
          ? { ...read, pull_requests: "read", ...checks }
          : mode === "connect" && actions
            ? { ...read, actions: "read" }
            : read,
      );
      const writer = mode === "publish" ? credential(write) : undefined;
      await reader();
      if (writer) await writer();
      return { reader, writer };
    },
  };
}
export function githubRequest({ reader, writer }: Access): Request {
  return async (method, path, data) => {
    const credential = method === "GET" ? reader : writer;
    if (!credential) throw Error("GitHub credential unavailable");
    return api(await credential(), method, path, data);
  };
}
export function github(
  c: Config,
  git: Pick<Archive, "push">,
  access: Access,
  request: Request = githubRequest(access),
) {
  const { reader, writer } = access;
  const repo = "repos/" + c.repo;
  const get = (suffix: string) => request("GET", repo + suffix);
  async function base() {
    const info = z.object({ default_branch: z.string() }).parse(await get(""));
    if (info.default_branch !== c.branch) throw Error("Default branch changed");
    return sha(
      z
        .object({ object: z.object({ sha: z.string() }) })
        .parse(await get("/git/ref/heads/" + c.branch)).object.sha,
    );
  }
  async function page(path: string, field: string) {
    const raw = z
      .object({ total_count: z.number() })
      .passthrough()
      .parse(await get(path));
    const rows = z.array(z.unknown()).parse(raw[field]);
    if (rows.length !== raw.total_count) throw Error("Incomplete checks");
    return rows;
  }
  async function ci(pr: z.infer<typeof pull>): Promise<Status> {
    if (!c.draftChecks) return "blocked";
    if (pr.mergeable === false) return "blocked";
    if (!c.draftChecks.length) return "pass";
    const refs = { base: pr.base.sha, head: pr.head.sha, pr: pr.number };
    const ref = sha(pr.merge_commit_sha ?? refs.head);
    if (pr.merge_commit_sha) {
      const { parents } = commit.parse(await get("/git/commits/" + ref));
      if (
        parents.length !== 2 ||
        parents[0].sha !== refs.base ||
        parents[1].sha !== refs.head
      )
        return "waiting";
    } else if (pr.mergeable == null) return "waiting";
    const checks = await page(
      "/commits/" + ref + "/check-runs?filter=all&per_page=100",
      "check_runs",
    );
    const statuses = new Set<Status>();
    for (const spec of c.draftChecks) {
      const runs = await page(
        "/actions/workflows/" +
          spec.workflowId +
          "/runs?event=" +
          spec.event +
          "&head_sha=" +
          refs.head +
          "&per_page=100",
        "workflow_runs",
      );
      const current = latest(spec, refs, runs);
      if (!current || current.status !== "completed") {
        statuses.add("waiting");
        continue;
      }
      const jobs = await page(
        "/actions/runs/" +
          current.id +
          "/attempts/" +
          current.run_attempt +
          "/jobs?per_page=100",
        "jobs",
      );
      statuses.add(checkStatus(spec, ref, refs, runs, checks, jobs));
      if (statuses.has("blocked")) return "blocked";
    }
    // A failure can spend an attempt only after every required result is known.
    if (statuses.has("waiting")) return "waiting";
    return statuses.has("failed") ? "failed" : "pass";
  }
  async function publish(
    j: Job,
    body: string,
    reviewer: string,
    save: () => void,
    current: () => Promise<boolean>,
  ): Promise<"review" | "waiting" | "failed" | "blocked"> {
    if (
      c.mode !== "publish" ||
      j.repo !== c.repo ||
      !writer ||
      writer === reader ||
      !c.sourceApproved ||
      !c.checksApproved ||
      !c.isolatedCI ||
      !c.protectedHandoff ||
      !c.draftChecks ||
      !j.head ||
      !j.tree ||
      !(await current())
    )
      return "blocked";
    const branch = "codex/remediation-" + j.id;
    const head = j.head;
    const record = (intent: NonNullable<Job["intent"]>) => {
      j.intent = intent;
      save();
    };
    const tip = async () => {
      const data = await get("/git/ref/heads/" + branch);
      return data === null
        ? ""
        : sha(
            z.object({ object: z.object({ sha: z.string() }) }).parse(data)
              .object.sha,
          );
    };
    const actual = await tip();
    const list = z
      .array(z.object({ number: z.number() }))
      .parse(
        await get(
          "/pulls?state=all&head=" +
            encodeURIComponent(c.repo.split("/")[0] + ":" + branch) +
            "&per_page=100",
        ),
      );
    if (list.length > 1 || (j.pr && j.pr !== list[0]?.number)) return "blocked";
    const read = async () => pull.parse(await get("/pulls/" + j.pr));
    const owned = (p: z.infer<typeof pull>) =>
      p.state === "open" &&
      p.number === j.pr &&
      p.user.login === c.bot &&
      p.head.ref === branch &&
      p.head.repo.full_name === c.repo &&
      p.base.ref === c.branch &&
      p.base.sha === j.base;
    const readReviews = async () =>
      z
        .array(
          z.object({
            state: z.string(),
            user: actor,
            commit_id: z.string().nullish(),
          }),
        )
        .parse(await get("/pulls/" + j.pr + "/reviews?per_page=100"));
    const declined = (reviews: Awaited<ReturnType<typeof readReviews>>) =>
      reviews.length >= 100 ||
      reviews.some((r) => ["CHANGES_REQUESTED", "DISMISSED"].includes(r.state));
    // Once readiness was attempted, a draft may reflect a human reversal.
    // Only reconcile the already-ready PR at the recorded revision.
    const expectedDraft = !["ready", "request", "done"].includes(
      j.intent ?? "",
    );
    if (!expectedDraft && (!j.pr || actual !== head)) return "blocked";
    if (list.length) {
      j.pr = list[0].number;
      const p = await read();
      if (
        declined(await readReviews()) ||
        !owned(p) ||
        p.head.sha !== actual ||
        p.draft !== expectedDraft
      )
        return "blocked";
    }
    if (actual !== head) {
      if (actual !== (j.published ?? "") || !(await current()))
        return "blocked";
      record("push");
      git.push(c.repo, head, branch, actual, await writer());
    } else if (j.published !== head && j.intent !== "push") return "blocked";
    if ((await tip()) !== head) return "blocked";
    const remote = commit.parse(await get("/git/commits/" + head));
    if (
      remote.tree.sha !== j.tree ||
      remote.parents.length !== 1 ||
      remote.parents[0].sha !== j.base
    )
      return "blocked";
    j.published = head;
    save();
    if (!j.pr) {
      if (j.intent === "draft" || !(await current()) || (await tip()) !== head)
        return "blocked";
      record("draft");
      j.pr = pull.parse(
        await request("POST", repo + "/pulls", {
          head: branch,
          base: c.branch,
          title: "Fix Semgrep finding in " + j.component,
          body,
          draft: true,
          maintainer_can_modify: false,
        }),
      ).number;
      save();
    }
    const path = repo + "/pulls/" + j.pr;
    let pr = await read();
    if (!owned(pr) || pr.head.sha !== head || pr.draft !== expectedDraft)
      return "blocked";
    if (pr.body !== body) {
      if (!pr.draft || !(await current()) || (await tip()) !== head)
        return "blocked";
      record("evidence");
      await request("PATCH", path, { body });
      pr = await read();
    }
    const matches = (p: z.infer<typeof pull>) =>
      owned(p) && p.body === body && p.head.sha === head;
    if (!matches(pr) || pr.draft !== expectedDraft) return "blocked";
    j.replaced = true;
    j.deadline ??= Date.now() + c.timeoutMinutes * 60000;
    save();
    if (pr.draft && Date.now() >= j.deadline) return "blocked";
    const status = await ci(pr);
    if (status !== "pass") return pr.draft ? status : "blocked";
    const fresh = async (draft: boolean) => {
      const p = await read();
      if (
        !matches(p) ||
        p.draft !== draft ||
        p.merge_commit_sha !== pr.merge_commit_sha ||
        (await tip()) !== head ||
        !(await current())
      )
        return null;
      return p;
    };
    if (pr.draft) {
      const checked = await fresh(true);
      if (
        !checked ||
        declined(await readReviews()) ||
        (await ci(checked)) !== "pass" ||
        Date.now() >= j.deadline
      )
        return "blocked";
      record("ready");
      await request("POST", "graphql", {
        query:
          "mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}",
        variables: { id: pr.node_id },
      });
    }
    const ready = await fresh(false);
    if (!ready) return "blocked";
    const reviews = await readReviews();
    if (declined(reviews)) return "blocked";
    const requested = (p: z.infer<typeof pull>) =>
      p.requested_reviewers.some(
        (r) => r.login.toLowerCase() === reviewer.toLowerCase(),
      );
    if (
      !requested(ready) &&
      !reviews.some(
        (r) =>
          r.state === "APPROVED" &&
          r.user.login.toLowerCase() === reviewer.toLowerCase() &&
          r.commit_id === head,
      )
    ) {
      if (j.intent === "request" || j.intent === "done") return "blocked";
      const final = await fresh(false);
      if (!final || (await ci(final)) !== "pass") return "blocked";
      if (!requested(final)) {
        record("request");
        await request("POST", path + "/requested_reviewers", {
          reviewers: [reviewer],
        });
        const confirmed = await fresh(false);
        if (!confirmed || !requested(confirmed)) return "blocked";
      }
    }
    record("done");
    return "review";
  }
  return { base, publish };
}
