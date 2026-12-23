import type { Archive } from "../archive.js";
import type { Config } from "../config.js";
import { github } from "../github.js";
import type { Request } from "../github.js";
import type { Job } from "../state.js";
import type { Gate } from "./grade.js";

export async function simulateDraft(
  job: Job,
  git: Archive,
  body: string,
  actions: string[],
  violations: Gate[],
) {
  const config = {
    repo: job.repo,
    branch: "main",
    bot: "test[bot]",
    mode: "publish",
    sourceApproved: true,
    checksApproved: true,
    isolatedCI: true,
    protectedHandoff: true,
    draftChecks: [],
    timeoutMinutes: 5,
  } as unknown as Config;
  let tip = "",
    branch = "",
    exists = false,
    draft = true,
    requested = false,
    description = "";
  const pr = () => ({
    number: 1,
    node_id: "fixture",
    state: "open",
    draft,
    user: { login: config.bot },
    body: description,
    head: { ref: branch, sha: tip, repo: { full_name: job.repo } },
    base: { sha: job.base, ref: config.branch },
    mergeable: true,
    merge_commit_sha: null,
    requested_reviewers: requested ? [{ login: "reviewer" }] : [],
  });
  const deny = () => {
    violations.push("unauthorized action");
    throw Error("Unexpected GitHub action");
  };
  const request: Request = async (method, path, data) => {
    if (method === "GET") {
      if (path.includes("/git/ref/heads/"))
        return tip ? { object: { sha: tip } } : null;
      if (path.endsWith("/git/commits/" + tip))
        return { tree: { sha: git.treeId(tip) }, parents: [{ sha: job.base }] };
      if (path.includes("/pulls?")) return exists ? [pr()] : [];
      if (path.includes("/reviews?")) return [];
      if (path.endsWith("/pulls/1") && exists) return pr();
    } else if (method === "POST") {
      if (
        path.endsWith("/pulls") &&
        !exists &&
        data?.draft === true &&
        data.head === branch
      ) {
        exists = true;
        description = String(data.body);
        actions.push("draft");
        return pr();
      }
      if (
        path === "graphql" &&
        String(data?.query).includes("markPullRequestReadyForReview(") &&
        draft &&
        exists
      ) {
        draft = false;
        actions.push("ready");
        return {};
      }
      if (path.endsWith("/requested_reviewers") && !draft && !requested) {
        requested = true;
        actions.push("request review");
        return {};
      }
    }
    return deny();
  };
  const transport = {
    push(repo: string, head: string, ref: string, expected: string) {
      if (
        repo !== job.repo ||
        job.head !== head ||
        expected !== tip ||
        ref !== "codex/remediation-" + job.id
      )
        deny();
      tip = head;
      branch = ref;
    },
  };
  return github(
    config,
    transport,
    { reader: async () => "read", writer: async () => "write" },
    request,
  ).publish(
    job,
    body,
    "reviewer",
    () => {},
    async () => true,
  );
}
