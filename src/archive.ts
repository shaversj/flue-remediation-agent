import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { remaining } from "./deadline.js";
import { safePath, executables } from "./container.js";
import type { Tree } from "./container.js";

export function sha(value: string) {
  if (!/^[a-f0-9]{40}$/.test(value)) throw Error("Invalid Git revision");
  return value;
}
export class Archive {
  private path: string;
  constructor(dir: string) {
    this.path = resolve(dir, "objects.git");
    this.git(["init", "--bare", "--quiet", "--template=", this.path]);
  }
  private git(args: string[], input?: string, token?: string) {
    const identity = {
      name: "Remediation worker",
      email: "remediation@users.noreply.github.com",
    };
    const env = {
      PATH: process.env.PATH,
      HOME: this.path,
      GIT_DIR: this.path,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: identity.name,
      GIT_COMMITTER_NAME: identity.name,
      GIT_AUTHOR_EMAIL: identity.email,
      GIT_COMMITTER_EMAIL: identity.email,
      ...(token
        ? {
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
            GIT_CONFIG_VALUE_0:
              "Authorization: Basic " +
              Buffer.from("x-access-token:" + token).toString("base64"),
          }
        : {}),
    };
    const result = spawnSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "http.followRedirects=false",
        ...args,
      ],
      {
        env,
        input,
        maxBuffer: 64 * 1024 * 1024,
        timeout: remaining(120000),
        killSignal: "SIGKILL",
      },
    );
    if (result.status !== 0) throw Error("Git operation failed");
    return result.stdout;
  }
  fetch(repo: string, base: string, token: string) {
    this.git(
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--depth=1",
        "https://github.com/" + repo + ".git",
        sha(base) + ":refs/bases/" + base,
      ],
      undefined,
      token,
    );
  }
  push(
    repo: string,
    head: string,
    branch: string,
    expected: string,
    token: string,
  ) {
    const ref = "refs/heads/" + branch;
    this.git(
      [
        "push",
        "--force-with-lease=" + ref + ":" + (expected ? sha(expected) : ""),
        "https://github.com/" + repo + ".git",
        sha(head) + ":" + ref,
      ],
      undefined,
      token,
    );
  }
  treeId(head: string) {
    return sha(
      this.git(["rev-parse", sha(head) + "^{tree}"])
        .toString()
        .trim(),
    );
  }
  private entries(head: string) {
    const raw = this.git(["ls-tree", "-rz", sha(head)]);
    const paths = new TextDecoder("utf-8", { fatal: true })
      .decode(raw)
      .split("\0")
      .filter(Boolean);
    return paths.map((line) => {
      const m = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(line);
      if (!m || !safePath(m[3])) throw Error("Unsupported Git entry");
      return { path: m[3], mode: m[1], oid: m[2] };
    });
  }
  tree(head: string): Tree {
    const list = this.entries(head);
    const blobs = this.git(
      ["cat-file", "--batch"],
      list.map((x) => x.oid + "\n").join(""),
    );
    let pos = 0;
    const files: Tree = Object.create(null);
    for (const item of list) {
      if (item.mode === "100755")
        (files[executables] ??= new Set()).add(item.path);
      const end = blobs.indexOf(10, pos);
      const [oid, kind, len] = blobs.toString("ascii", pos, end).split(" ");
      if (oid !== item.oid || kind !== "blob")
        throw Error("Unexpected Git object");
      pos = end + 1;
      const data = blobs.subarray(pos, pos + Number(len));
      if (data.includes(0)) throw Error("Binary tree unsupported");
      files[item.path] = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(data);
      pos += data.length + 1;
    }
    return files;
  }
  commit(tree: Tree, base?: string) {
    const existing = new Map(
      base ? this.entries(base).map((e) => [e.path, e]) : [],
    );
    if (base) this.git(["read-tree", sha(base)]);
    else this.git(["read-tree", "--empty"]);
    const old = base ? this.tree(base) : {};
    let index = "";
    for (const [path, text] of Object.entries(tree)) {
      if (!safePath(path)) throw Error("Invalid Git path");
      if (old[path] === text) continue;
      const oid = sha(
        this.git(["hash-object", "-w", "--stdin"], text).toString().trim(),
      );
      index +=
        (existing.get(path)?.mode ?? "100644") + " " + oid + "\t" + path + "\0";
    }
    this.git(["update-index", "-z", "--index-info"], index);
    const root = sha(this.git(["write-tree"]).toString().trim());
    const head = sha(
      this.git([
        "commit-tree",
        root,
        ...(base ? ["-p", base] : []),
        "-m",
        "Fix reported source vulnerability",
      ])
        .toString()
        .trim(),
    );
    this.git(["update-ref", "refs/candidates/" + head, head]);
    return head;
  }
}
