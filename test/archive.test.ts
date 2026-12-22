import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Archive } from "../src/archive.js";
import { executables } from "../src/container.js";
it("preserves tracked executable modes in exported snapshots", () => {
  const dir = mkdtempSync(join(tmpdir(), "tracked-"));
  try {
    const git = new Archive(dir);
    const head = git.commit({ run: "true", "a.js": "text" });
    const cmd = (...args: string[]) =>
      execFileSync("git", ["--git-dir", join(dir, "objects.git"), ...args], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.test",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.test",
        },
      }).trim();
    cmd("read-tree", head);
    cmd(
      "update-index",
      "--cacheinfo",
      "100755," + cmd("rev-parse", head + ":run") + ",run",
    );
    const tracked = cmd("commit-tree", cmd("write-tree"), "-m", "Test");
    const next = git.commit({ run: "true", "a.js": "fix" }, tracked);
    expect(git.tree(next)[executables]).toEqual(new Set(["run"]));
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
