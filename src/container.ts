import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pack } from "tar-stream";

import { remaining } from "./deadline.js";
export const executables = Symbol("executable paths");
export type Tree = Record<string, string> & { [executables]?: Set<string> };
export function safePath(path: string) {
  return (
    path.length > 0 &&
    !path.startsWith("/") &&
    !/[\x00-\x1f\\]/.test(path) &&
    path
      .split("/")
      .every(
        (part) =>
          !!part &&
          ![
            "..",
            ".",
            ".git",
            "__proto__",
            "constructor",
            "prototype",
          ].includes(part.toLowerCase()),
      )
  );
}
export const nodeImage =
  "node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530";
export const semgrepImage =
  "semgrep/semgrep@sha256:b68f9b68483955b85042dac7b4533757779625a02dcf91e470da4c2df1b430be";
const hostEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  DOCKER_HOST: process.env.DOCKER_HOST,
  DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
};
export async function container(
  image: string,
  files: Tree,
  cmd: string[],
  timeout: number,
  privateFiles: Tree = {},
) {
  if (!/^[a-z0-9./_-]+@sha256:[0-9a-f]{64}$/.test(image) || !cmd.length)
    throw Error("Unpinned container");
  const name = "remediation-" + randomUUID();
  const args = [
    "run",
    "--pull=never",
    "--name",
    name,
    "-i",
    "--rm",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=256",
    "--cpus=2",
    "--memory=4g",
    "--user=10001:10001",
    // Build wrappers must be runnable. Keep scanner inputs on a non-executable mount.
    "--tmpfs=/tmp:rw,nosuid,nodev," +
      (image === semgrepImage || Object.keys(privateFiles).length
        ? "noexec"
        : "exec") +
      ",size=1g,mode=1777",
    "-e",
    "HOME=/tmp",
    "--entrypoint",
    "/bin/sh",
    image,
    "-ec",
    'umask 077; mkdir -p /tmp/work; cd /tmp; tar -xf -; cd work; exec "$@"',
    "run",
    ...cmd,
  ];
  timeout = remaining(timeout);
  const child = spawn("docker", args, { env: hostEnv });
  const archive = pack();
  let stdout = "",
    stderr = "",
    aborted = false;
  function stop() {
    if (aborted) return;
    aborted = true;
    child.kill("SIGKILL");
    spawnSync("docker", ["rm", "-f", name], {
      env: hostEnv,
      timeout: 10000,
      stdio: "ignore",
    });
  }
  const timer = setTimeout(stop, timeout);
  const closed = new Promise<number | null>((res, rej) => {
    child.once("error", () => rej(Error("Docker unavailable")));
    child.once("close", res);
  });
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
    if (stdout.length > 24_000_000) stop();
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
    if (stderr.length > 2_000_000) stop();
  });
  child.stdin.on("error", () => {});
  try {
    archive.pipe(child.stdin);
    for (const [prefix, entries] of [
      ["work", files],
      ["private", privateFiles],
    ] as const) {
      for (const [file, value] of Object.entries(entries)) {
        if (!safePath(file)) throw Error("Invalid archive path");
        archive.entry(
          {
            name: prefix + "/" + file,
            mode: entries[executables]?.has(file) ? 0o700 : 0o600,
          },
          value,
        );
      }
    }
    archive.finalize();
    const status = await closed;
    if (aborted || status === null || status >= 125)
      throw Error("Isolated execution unavailable or limit exceeded");
    return { status, stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && !child.signalCode) stop();
  }
}
