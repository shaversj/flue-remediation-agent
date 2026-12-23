import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { settings } from "../src/config.js";
import { connect } from "../src/connect.js";
import type { Request } from "../src/github.js";
import { Store } from "../src/state.js";

const config = settings.parse(
  JSON.parse(readFileSync("docs/worker.example.json", "utf8")),
);
const project = {
  id: 200,
  name: config.repo,
  primaryBranchId: 300,
  scmType: "SCM_TYPE_GITHUB",
  isSemgrepArchived: false,
  isScmArchived: false,
};
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "discover-"));
  const store = new Store(dir);
  onTestFinished(() => {
    store.close();
    rmSync(dir, { force: true, recursive: true });
  });
  const state = {
    githubId: 987,
    projects: [project],
    branch: "refs/heads/main",
    truncated: false,
  };
  const sem = vi.fn(async (path: string, body?: Record<string, unknown>) => {
    if (path === "v2/deployments/100/projects/list") {
      expect(body?.filter).toEqual({
        names: [config.repo],
        statuses: ["PROJECT_STATUS_SETUP"],
      });
      return body?.pageToken
        ? { projects: state.projects }
        : {
            projects: [{ ...project, id: 201, isScmArchived: true }],
            pageToken: "next",
          };
    }
    if (path === "v2/deployments/100/projects/200/branches/300" && !body)
      return { branch: { id: "300", name: state.branch } };
    throw Error("Unexpected Semgrep request");
  });
  const files: Record<string, string> = {
    "src/index.js": "no source download",
    "test/service.test.js": "test",
    "package.json":
      '{"scripts":{"build":"dangerous command","test":"do not run"}}',
    ".github/CODEOWNERS": "/src/ @example/team @alice",
    ".github/workflows/ci.yml":
      "on: [pull_request]\njobs:\n  check:\n    name: Unit tests\n    steps:\n      - run: dangerous command",
  };
  const tree = Object.entries(files).map(([path, body], i) => ({
    path,
    type: "blob",
    mode: "100644",
    sha: String(i).repeat(40),
    size: body.length,
  }));
  const gh: Request = async (method, path) => {
    expect(method).toBe("GET");
    if (path === "repos/" + config.repo)
      return {
        id: state.githubId,
        default_branch: "main",
        full_name: config.repo,
      };
    if (path.endsWith("/git/trees/main?recursive=1"))
      return { tree, truncated: state.truncated };
    if (path.includes("/actions/workflows?"))
      return {
        total_count: 1,
        workflows: [
          { id: 456, path: ".github/workflows/ci.yml", state: "active" },
        ],
      };
    const blob = tree.find((x) => path.endsWith("/git/blobs/" + x.sha));
    if (!blob || blob.path.endsWith(".js"))
      throw Error("Unexpected repository content");
    return {
      encoding: "base64",
      content: Buffer.from(files[blob.path]).toString("base64"),
    };
  };
  return {
    store,
    state,
    files,
    go: (actions = true) =>
      connect(store, config.repo, "100", config.bot, actions, gh, sem),
  };
}
it("previews untrusted settings without executing, approving or scheduling them", async () => {
  const { store, go } = setup();
  const preview = await go();
  expect(preview.suggestions).toMatchObject({
    languages: ["javascript"],
    components: [
      {
        root: "src/",
        testRoots: ["test/"],
        reviewers: ["alice"],
        owners: ["example/team", "alice"],
        build: ["npm", "run", "build"],
        test: ["npm", "test"],
      },
    ],
    draftChecks: [
      { workflowId: 456, event: "pull_request", job: "Unit tests" },
    ],
  });
  expect(JSON.stringify(preview)).not.toMatch(/dangerous command|do not run/);
  expect(store.repository(config.repo)).toMatchObject({
    repo: config.repo,
    githubId: 987,
    branch: "main",
    project: "200",
    branchId: "300",
    mode: "inspect",
    sourceApproved: false,
    checksApproved: false,
    scheduled: false,
    components: [],
  });
  const approved = {
    ...config,
    githubId: 987,
    sourceApproved: true,
    checksApproved: true,
    mode: "verify" as const,
    scheduled: true,
  };
  store.configure(approved);
  const reconnect = await go(false);
  expect(reconnect.current).toEqual(approved);
  expect(reconnect.suggestions.draftChecks[0].workflowId).toBeUndefined();
  expect(store.repository(config.repo)).toEqual(approved);
});
it.each(["missing", "multiple", "branch", "truncated"] as const)(
  "does not save an ambiguous or incomplete connection (%s)",
  async (reason) => {
    const { store, state, go } = setup();
    if (reason === "missing") state.projects = [];
    if (reason === "multiple") state.projects.push({ ...project, id: 202 });
    if (reason === "branch") state.branch = "refs/heads/dev";
    if (reason === "truncated") state.truncated = true;
    await expect(go()).rejects.toThrow();
    expect(store.repositoryIds()).toEqual([]);
  },
);

it("does not preview credentials copied from untrusted metadata", async () => {
  const { files, go, store } = setup();
  files[".github/CODEOWNERS"] = "* @ghs_syntheticCredentialValue";
  await expect(go()).rejects.toThrow();
  expect(store.repositoryIds()).toEqual([]);
});
it("matches directory boundaries and flags dynamic workflow jobs for manual review", async () => {
  const { files, go } = setup();
  files[".github/CODEOWNERS"] = "* @alice\n/s @someone-else";
  files[".github/workflows/ci.yml"] =
    "on: pull_request\njobs:\n  test:\n    name: Test ${{ matrix.version }}";
  const { suggestions } = await go();
  expect(suggestions.components[0].reviewers).toEqual(["alice"]);
  expect(suggestions.draftChecks).toEqual([]);
  expect(suggestions).toMatchObject({
    unresolvedWorkflows: [".github/workflows/ci.yml"],
  });
});

it("keeps a replacement GitHub repository from inheriting the old connection at the same name", async () => {
  const { store, state, go } = setup();
  await go();
  state.githubId++;
  await expect(go()).rejects.toThrow();
  expect(() => store.configure({ ...config, githubId: undefined })).toThrow();
  expect(() =>
    store.configure({ ...config, githubId: state.githubId }),
  ).toThrow();
  expect(store.repository(config.repo)).toMatchObject({ githubId: 987 });
});
