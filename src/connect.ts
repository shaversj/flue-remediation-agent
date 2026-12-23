import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { appFor, readConfig, readEnv, repository, settings } from "./config.js";
import { safePath } from "./container.js";
import { githubRequest } from "./github.js";
import type { Request } from "./github.js";
import { findProject, semgrepRequest } from "./intake.js";
import { selectPacks } from "./rules.js";
import { directory, Store } from "./state.js";
import { sensitive } from "./tools.js";

const manifest =
  /(^|\/)(package\.json|pyproject\.toml|go\.mod|pom\.xml|Gemfile|composer\.json)$/;
const workflow = /^\.github\/workflows\/[\w.-]+\.ya?ml$/;
const ownership = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

async function suggest(
  get: (path: string) => Promise<unknown>,
  branch: string,
  actions: boolean,
) {
  const { tree } = z
    .object({
      truncated: z.literal(false),
      tree: z.array(
        z.object({
          path: z.string().refine(safePath),
          type: z.string(),
          mode: z.string(),
          sha: z.string().regex(/^[a-f0-9]{40}$/),
          size: z.number().optional(),
        }),
      ),
    })
    .parse(
      await get("/git/trees/" + encodeURIComponent(branch) + "?recursive=1"),
    );
  const files = tree.filter(
    (f) => f.type === "blob" && /^100(644|755)$/.test(f.mode),
  );
  const paths = files.map((f) => f.path);
  const names = paths.filter((p) => manifest.test(p));
  const owners = ownership.find((p) => paths.includes(p));
  const inputs = files.filter(
    (f) =>
      f.path === owners ||
      workflow.test(f.path) ||
      /(^|\/)package\.json$/.test(f.path),
  );
  if (inputs.length > 100) throw Error("Too many manifests or workflows");
  const documents = new Map<string, string>();
  for (const f of inputs) {
    if (!f.size || f.size > 256000) continue;
    const blob = z
      .object({
        encoding: z.literal("base64"),
        content: z.string().max(400000),
      })
      .parse(await get("/git/blobs/" + f.sha));
    documents.set(f.path, Buffer.from(blob.content, "base64").toString("utf8"));
  }
  const lines = (documents.get(owners ?? "") ?? "").split(/\r?\n/);
  const components = (names.length ? names : [""]).map((path) => {
    const dir = path.slice(0, path.lastIndexOf("/") + 1);
    const exists = (folder: string) =>
      paths.some((p) => p.startsWith(dir + folder));
    const root = dir + (exists("src/") ? "src/" : "");
    const testRoots = ["test/", "tests/", "__tests__/"]
      .filter(exists)
      .map((p) => dir + p);
    let owners: string[] = [];
    for (const line of lines) {
      const [pattern, ...entries] = line.split("#")[0].trim().split(/\s+/);
      const folder = pattern
        .replace(/^\//, "")
        .replace(/\/?\*+$/, "")
        .replace(/\/$/, "");
      if (pattern === "*" || (folder && root.startsWith(folder + "/")))
        owners = entries
          .filter((s) => /^@[\w-]+(\/[\w-]+)?$/.test(s))
          .map((s) => s.slice(1));
    }
    const reviewers = owners.filter((x) => !x.includes("/"));
    let build: string[] | undefined, test: string[] | undefined;
    // Suggest named entry points only. Never evaluate or copy arbitrary shell text.
    if (path.endsWith("package.json")) {
      const scripts = JSON.parse(documents.get(path) ?? "{}")?.scripts;
      if (typeof scripts?.build === "string") build = ["npm", "run", "build"];
      if (typeof scripts?.test === "string") test = ["npm", "test"];
      if (dir) {
        if (build) build.push("--prefix", dir);
        if (test) test.push("--prefix", dir);
      }
    } else if (path.endsWith("pyproject.toml")) {
      build = ["python", "-m", "compileall", root || "."];
      test = ["python", "-m", "pytest", dir || "."];
    } else if (path === "go.mod") {
      build = ["go", "build", "./..."];
      test = ["go", "test", "./..."];
    } else if (path === "pom.xml") {
      build = ["mvn", "-o", "compile"];
      test = ["mvn", "-o", "test"];
    }
    return { manifest: path, root, testRoots, owners, reviewers, build, test };
  });
  const ids = new Map<string, number>();
  if (actions && paths.some((p) => workflow.test(p))) {
    const page = z
      .object({
        total_count: z.number(),
        workflows: z.array(
          z.object({ path: z.string(), id: z.number(), state: z.string() }),
        ),
      })
      .parse(await get("/actions/workflows?per_page=100"));
    if (page.workflows.length === page.total_count)
      for (const w of page.workflows)
        if (w.state === "active") ids.set(w.path, w.id);
  }
  const draftChecks = [];
  const unresolvedWorkflows = new Set(
    paths.filter((p) => workflow.test(p) && !documents.has(p)),
  );
  for (const [path, body] of documents) {
    if (!workflow.test(path)) continue;
    const doc = parse(body, {
      schema: "core",
      maxAliasCount: 0,
      logLevel: "silent",
    });
    const on = doc?.on;
    if (!(
      on === "pull_request" ||
      (Array.isArray(on)
        ? on.includes("pull_request")
        : on && Object.hasOwn(on, "pull_request"))
    ))
      continue;
    for (const [name, job] of Object.entries(doc.jobs ?? {})) {
      const spec = z.looseObject({ name: z.string().optional() }).parse(job);
      const label = spec.name ?? name;
      if (spec.strategy || spec.uses || !/^[\w .()/-]{1,100}$/.test(label)) {
        unresolvedWorkflows.add(path);
        continue;
      }
      draftChecks.push({
        path,
        workflowId: ids.get(path),
        event: "pull_request",
        job: label,
      });
    }
  }
  return {
    languages: selectPacks(paths).languages,
    components,
    draftChecks,
    unresolvedWorkflows: [...unresolvedWorkflows],
  };
}

export async function connect(
  store: Store,
  repo: string,
  deployment: string,
  bot: string,
  actions: boolean,
  github: Request,
  semgrep: ReturnType<typeof semgrepRequest>,
) {
  const base = "repos/" + repository.parse(repo);
  const get = (path: string) => github("GET", base + path);
  const { id: githubId, default_branch: branch } = z
    .object({
      id: z.number().int().positive(),
      full_name: z.literal(repo),
      default_branch: z.string(),
    })
    .parse(await get(""));
  const current = store.repository(repo);
  if (current?.githubId && current.githubId !== githubId)
    throw Error("Repository identity changed");
  const project = await findProject(deployment, repo, branch, semgrep);
  const discovered = { repo, githubId, branch, ...project, bot };
  const defaults = settings.parse({
    ...discovered,
    components: [],
    policyFiles: [],
    timeoutMinutes: 45,
  });
  const suggestions = await suggest(get, branch, actions);
  if (sensitive.test(JSON.stringify(suggestions)))
    throw Error("Unsafe repository metadata");
  if (!current) store.configure(defaults);
  const selected = current ?? defaults;
  return {
    current: selected,
    discovered,
    suggestions,
    directory: directory(selected, store.dir),
  };
}

async function main(store: Store, [command, arg, repo, ...extra]: string[]) {
  if (extra.length) throw Error("Unexpected arguments");
  if (command === "configure" && arg === "--show") {
    const saved = store.repository(repo);
    if (!saved) throw Error("Unknown repository");
    console.log(JSON.stringify(saved, null, 2));
    return;
  }
  if (repo) throw Error("Unexpected arguments");
  if (command === "migrate") {
    store.migrate(readConfig(arg));
  } else if (command === "configure" && arg) {
    const c = readConfig(arg);
    if (!store.repositoryIds().includes(c.repo))
      throw Error("Unknown repository");
    store.configure(c);
    console.log(
      JSON.stringify({
        repo: c.repo,
        mode: c.mode,
        scheduled: c.scheduled,
        directory: directory(c),
      }),
    );
  } else if (command === "connect") {
    const name = repository.parse(arg);
    const env = readEnv();
    const deployment =
      process.env.SEMGREP_DEPLOYMENT_ID || env.SEMGREP_DEPLOYMENT_ID;
    const token =
      process.env.SEMGREP_API_TOKEN ||
      env.SEMGREP_API_TOKEN ||
      process.env.SEMGREP_APP_TOKEN ||
      env.SEMGREP_APP_TOKEN;
    if (!deployment || !token) throw Error("Missing Semgrep settings");
    const app = await appFor(name);
    console.log(JSON.stringify({ missingPermissions: app.missing }));
    const access = await app.access("connect");
    const result = await connect(
      store,
      name,
      deployment,
      app.bot,
      app.actions,
      githubRequest(access),
      semgrepRequest(token),
    );
    console.log(JSON.stringify(result, null, 2));
  } else throw Error("Invalid command");
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.umask(0o077);
  let store: Store | undefined;
  try {
    store = new Store();
    await main(store, process.argv.slice(2));
  } catch {
    console.error(
      "Setup stopped. Check the worker lock, settings, legacy data, App access and unique Semgrep project and primary branch.",
    );
    process.exitCode = 1;
  } finally {
    store?.close();
  }
}
