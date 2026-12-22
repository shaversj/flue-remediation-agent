import { expect, it } from "vitest";
import { client, link, pending } from "../src/intake.js";
const app = {
  deployment: "17",
  project: "23",
  branch: "main",
  branchId: "2",
  repo: "a/b",
};
const base = "a".repeat(40);
const run = {
  id: "3",
  deploymentId: "17",
  projectId: "23",
  branchId: "2",
  isFullScan: true,
  status: "SCAN_STATUS_COMPLETED",
  commit: base,
  completeTime: "2026-01-01T00:00:00Z",
  enabledProducts: ["PRODUCT_SAST"],
  exitCode: 0,
};
const issue = {
  id: "8",
  status: "ISSUE_STATUS_OPEN",
  issueType: "ISSUE_TYPE_SAST",
  ref: "main",
  triageState: "FINDING_TRIAGE_STATE_UNTRIAGED",
  repository: { id: "23", name: "a/b" },
  lastSeenScan: { id: "3" },
  rulePath: "sql",
  filePath: "src/q.js",
  line: 1,
  endLine: 1,
  codeSnippet: "db.query(input)",
};
const hit = { rule: "sql", path: "src/q.js", line: 1, end: 1, signature: "x" };
const rules = [
  { id: "sql", metadata: { category: "security", subcategory: ["vuln"] } },
];
it("uses completion IDs, ignores feature branches, follows all pages and handles delayed scans", async () => {
  const late = { ...run, id: "1", completeTime: "2026-01-02T00:00:00Z" };
  const api = client(app, "test", async (_, body) =>
    body.cursor
      ? { scans: [late, run] }
      : { scans: [run, { ...run, id: "2", branchId: "4" }], cursor: "next" },
  );
  const list = await api.scans();
  expect(list).toHaveLength(2);
  expect(pending(list, false, () => false)).toEqual([late]);
  expect(pending(list, true, (id) => id === "3")).toEqual([late]);
});
it("blocks incomplete or malformed intake", async () => {
  await expect(
    client(app, "t", async () => ({ scans: [], cursor: "same" })).scans(),
  ).rejects.toThrow();
  await expect(
    client(app, "t", async () => ({ results: [] })).issues(),
  ).rejects.toThrow();
});
it("requires exact identity, rule metadata and current unignored status", () => {
  const files = { "src/q.js": "db.query(input)" };
  expect(link(issue, run, app, files, rules, [hit])).toMatchObject({
    id: "8",
    path: hit.path,
  });
  for (const change of [
    { status: "ISSUE_STATUS_IGNORED" },
    { lastSeenScan: { id: "other" } },
    { ref: "branch" },
    { issueType: "ISSUE_TYPE_SECRETS" },
    { codeSnippet: "other" },
  ]) {
    expect(() =>
      link({ ...issue, ...change }, run, app, files, rules, [hit]),
    ).toThrow();
  }
  expect(() => link(issue, run, app, files, [{ id: "sql" }], [hit])).toThrow();
  expect(() => link(issue, run, app, files, rules, [hit, hit])).toThrow();
});
it("allows completed partial default-branch scans to trigger a full local baseline", async () => {
  const partial = { ...run, isFullScan: false };
  const api = client(app, "test", async (_, body) => {
    expect(body.filters).not.toHaveProperty("types");
    return { scans: [partial] };
  });
  expect(await api.scans()).toEqual([partial]);
});
