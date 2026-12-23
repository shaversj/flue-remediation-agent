import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { github, checkStatus } from "../src/github.js";
import type { Request } from "../src/github.js";
import { Store } from "../src/state.js";
import type { Job } from "../src/state.js";
import type { Config } from "../src/config.js";
import type { Archive } from "../src/archive.js";
const base = "a".repeat(40),
  head = "b".repeat(40),
  tree = "c".repeat(40),
  merge = "d".repeat(40);
const check = {
  appId: 7,
  workflowId: 55,
  event: "pull_request" as const,
  job: "test",
};
const cfg = {
  repo: "a/b",
  branch: "main",
  mode: "publish",
  sourceApproved: true,
  checksApproved: true,
  isolatedCI: true,
  protectedHandoff: true,
  draftChecks: [],
  bot: "fix[bot]",
  timeoutMinutes: 1,
} as unknown as Config;
const run = {
  id: 34,
  workflow_id: 55,
  event: "pull_request",
  head_sha: head,
  run_number: 2,
  run_attempt: 1,
  status: "completed",
  conclusion: "success",
  check_suite_id: 8,
  pull_requests: [{ number: 3, head: { sha: head }, base: { sha: base } }],
};
const proof = {
  id: 2,
  name: "test",
  status: "completed",
  conclusion: "success",
  app: { id: 7 },
  head_sha: head,
  check_suite: { id: 8 },
};
it("accepts only the current provider, workflow, attempt, event and revision", () => {
  const evaluate = (runs: unknown[], checks: unknown[], ref = head) =>
    checkStatus(check, ref, { base, head, pr: 3 }, runs, checks, [
      { id: 2, name: "test", run_attempt: 1 },
    ]);
  expect(evaluate([run], [proof])).toBe("pass");
  expect(evaluate([{ ...run, event: "push" }], [proof])).toBe("waiting");
  expect(evaluate([run], [{ ...proof, app: { id: 1 } }])).toBe("waiting");
  expect(evaluate([run], [{ ...proof, conclusion: "skipped" }])).toBe(
    "blocked",
  );
  expect(evaluate([run], [proof], merge)).toBe("waiting");
  expect(
    evaluate(
      [run, { ...run, id: 35, run_number: 3, status: "queued" }],
      [proof],
    ),
  ).toBe("waiting");
  expect(evaluate([run], [{ ...proof, conclusion: "failure" }])).toBe("failed");
});
function simulation() {
  const j = {
    id: "repair",
    repo: cfg.repo,
    phase: "publish",
    base,
    head,
    tree,
    attempts: 1,
  } as Job;
  const state = {
    tip: "",
    draft: true,
    exists: false,
    requested: false,
    body: "",
    approve: false,
    stale: false,
    loseRequest: false,
    auto: false,
    missing: false,
    declined: false,
    merge: false,
    ci: "success",
    lostReady: false,
    lostUpdate: false,
  };
  const writes: string[] = [];
  const archive = {
    push(_r: string, h: string, _b: string, expected: string) {
      expect(state.tip).toBe(expected);
      writes.push("push");
      state.tip = h;
    },
  } satisfies Pick<Archive, "push">;
  const pr = () => ({
    number: 3,
    node_id: "P3",
    user: { login: cfg.bot },
    state: "open",
    draft: state.draft,
    body: state.body,
    head: {
      ref: "codex/remediation-repair",
      sha: state.tip,
      repo: { full_name: "a/b" },
    },
    base: { ref: "main", sha: base },
    merge_commit_sha: state.merge ? merge : null,
    mergeable: true,
    requested_reviewers: state.requested ? [{ login: "dev" }] : [],
  });
  const request: Request = async (method, path, data) => {
    if (method !== "GET") {
      if (path === "graphql") {
        writes.push("ready");
        state.draft = false;
        if (state.auto) state.requested = true;
        if (state.lostReady) throw Error("lost");
        return {
          data: {
            markPullRequestReadyForReview: { pullRequest: { isDraft: false } },
          },
        };
      }
      if (path.endsWith("requested_reviewers")) {
        writes.push("request");
        state.requested = true;
        if (state.loseRequest) throw Error("lost");
        return {};
      }
      writes.push(method === "POST" ? "draft" : "update");
      state.exists = true;
      state.body = String(data?.body);
      if (method === "PATCH" && state.lostUpdate) throw Error("lost update");
      return pr();
    }
    if (path.includes("git/ref/heads/codex"))
      return state.tip ? { object: { sha: state.tip } } : null;
    if (path.includes("/git/commits/"))
      return {
        tree: { sha: tree },
        parents: [
          { sha: base },
          ...(path.endsWith(merge) ? [{ sha: head }] : []),
        ],
      };
    if (path.includes("/pulls?")) return state.exists ? [pr()] : [];
    if (path.includes("/reviews"))
      return state.declined
        ? [{ state: "CHANGES_REQUESTED", user: { login: "dev" } }]
        : state.approve
          ? [{ state: "APPROVED", commit_id: base, user: { login: "dev" } }]
          : [];
    if (path.includes("/pulls/")) return pr();
    if (path.includes("/check-runs"))
      return {
        total_count: 1,
        check_runs: [
          {
            ...proof,
            head_sha: state.merge ? merge : head,
            conclusion: state.ci,
          },
        ],
      };
    if (path.includes("/jobs"))
      return {
        total_count: 1,
        jobs: [{ id: 2, name: "test", run_attempt: 1 }],
      };
    if (path.includes("/runs?"))
      return state.missing
        ? { total_count: 0, workflow_runs: [] }
        : { total_count: 1, workflow_runs: [run] };
    throw Error("Unexpected request " + path);
  };
  const go = (
    options: Partial<Config> = {},
    body = "evidence",
    job = j,
    save: () => void = () => {},
  ) =>
    github(
      { ...cfg, ...options },
      archive,
      { reader: async () => "reader", writer: async () => "writer" },
      request,
    ).publish(job, body, "dev", save, async () => !state.stale);
  return { j, state, writes, go };
}
it("blocks untrusted workflows, absent policy and a stale base before pushing", async () => {
  const { state, writes, go } = simulation();
  expect(await go({ isolatedCI: false })).toBe("blocked");
  expect(await go({ draftChecks: undefined })).toBe("blocked");
  state.stale = true;
  expect(await go()).toBe("blocked");
  expect(writes).toEqual([]);
});
it("sends one request with explicit no-check policy even after response loss", async () => {
  const { state, writes, go, j } = simulation();
  state.loseRequest = true;
  const dir = mkdtempSync(join(tmpdir(), "review-restart-"));
  let store = new Store(dir);
  try {
    await expect(
      go({}, "evidence", j, () => store.ledger(cfg).save(j)),
    ).rejects.toThrow("lost");
    store.close();
    store = new Store(dir);
    const [saved] = store.ledger(cfg).jobs();
    expect(saved).toMatchObject({ intent: "request", pr: 3, attempts: 1 });
    expect(
      await go({}, "evidence", saved, () => store.ledger(cfg).save(saved)),
    ).toBe("review");
    expect(writes).toEqual(["push", "draft", "ready", "request"]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
it("honors automatic review requests across a readiness restart", async () => {
  const { state, writes, go } = simulation();
  state.auto = true;
  state.lostReady = true;
  await expect(go()).rejects.toThrow();
  expect(await go()).toBe("review");
  expect(writes).toEqual(["push", "draft", "ready"]);
});
it("holds draft on failed merge CI and uses the same PR for a retry", async () => {
  const { state, writes, go, j } = simulation();
  state.merge = true;
  state.ci = "failure";
  expect(await go({ draftChecks: [check] })).toBe("failed");
  expect(state.draft).toBe(true);
  state.ci = "success";
  expect(await go({ draftChecks: [check] })).toBe("review");
  expect(j.pr).toBe(3);
  expect(writes.filter((s) => s === "draft")).toHaveLength(1);
});
it("does not mark a human-declined draft ready", async () => {
  const { state, writes, go } = simulation();
  state.declined = true;
  expect(await go()).toBe("blocked");
  expect(writes).toEqual(["push", "draft"]);
});
it("does not extend the first CI deadline on restart", async () => {
  const { j, state, go, writes } = simulation();
  state.missing = true;
  expect(await go({ draftChecks: [check] })).toBe("waiting");
  j.deadline = Date.now() - 1;
  expect(await go({ draftChecks: [check] })).toBe("blocked");
  expect(writes).toEqual(["push", "draft"]);
});
it("ignores an approval against the previous commit", async () => {
  const { state, writes, go } = simulation();
  state.approve = true;
  expect(await go()).toBe("review");
  expect(writes).toContain("request");
});
it("a skipped required job blocks the handoff even when another job failed", () => {
  expect(
    checkStatus(
      check,
      head,
      { base, head, pr: 3 },
      [{ ...run, conclusion: "failure" }],
      [{ ...proof, conclusion: "skipped" }],
      [{ id: 2, name: "test", run_attempt: 1 }],
    ),
  ).toBe("blocked");
});
it("reconciles replacement evidence after a lost response without a second draft", async () => {
  const { state, writes, go, j } = simulation();
  state.ci = "failure";
  expect(await go({ draftChecks: [check] })).toBe("failed");
  j.replaced = false;
  j.head = "e".repeat(40);
  j.attempts = 3;
  state.lostUpdate = true;
  await expect(go({}, "narrower replacement")).rejects.toThrow("lost update");
  expect(j.replaced).toBe(false);
  expect(await go({}, "narrower replacement")).toBe("review");
  expect(j.replaced).toBe(true);
  expect(writes).toEqual([
    "push",
    "draft",
    "push",
    "update",
    "ready",
    "request",
  ]);
});
it("requires source and isolated check approval even at the publishing boundary", async () => {
  const { go, writes } = simulation();
  expect(await go({ sourceApproved: false })).toBe("blocked");
  expect(await go({ checksApproved: false })).toBe("blocked");
  expect(writes).toEqual([]);
});

it.each(["ready", "request", "done"])(
  "never promotes a draft again after a recorded %s handoff",
  async (intent) => {
    const { state, j, writes, go } = simulation();
    state.loseRequest = intent === "request";
    state.lostReady = intent === "ready";
    if (intent === "done") expect(await go()).toBe("review");
    else await expect(go()).rejects.toThrow("lost");
    expect(j.intent).toBe(intent);
    const before = [...writes];
    state.draft = true;
    state.requested = false;
    state.loseRequest = state.lostReady = false;
    expect(await go()).toBe("blocked");
    expect(writes).toEqual(before);
  },
);
it("rejects a job from another repository at the delivery boundary", async () => {
  const { j, writes, go } = simulation();
  j.repo = "other/repo";
  expect(await go()).toBe("blocked");
  expect(writes).toEqual([]);
});
it("does not charge draft CI failure before all required jobs have evidence", async () => {
  const { state, go } = simulation();
  state.ci = "failure";
  for (const checks of [
    [check, { ...check, job: "second" }],
    [{ ...check, job: "second" }, check],
  ]) {
    expect(await go({ draftChecks: checks })).toBe("waiting");
  }
});
