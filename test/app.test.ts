import { generateKeyPairSync, verify } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { githubApp, githubRequest } from "../src/github.js";
import { createModel } from "../src/model.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const repo = "example/service";
const full = {
  contents: "write",
  pull_requests: "write",
  actions: "read",
  checks: "read",
};
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function fixture(permissions: Record<string, string> = full) {
  const issued: Record<string, string>[] = [];
  const state = {
    githubId: 987,
    revoked: false,
    extra: false,
    wrong: false,
    extraRead: false,
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  const api = vi.fn(async (url: string, opts: RequestInit) => {
    const auth = new Headers(opts.headers).get("authorization")!;
    if (url.endsWith("/installation") || url.endsWith("/access_tokens")) {
      const [head, body, signature] = auth.slice(7).split(".");
      expect(
        verify(
          "RSA-SHA256",
          Buffer.from(head + "." + body),
          publicKey,
          Buffer.from(signature, "base64url"),
        ),
      ).toBe(true);
      expect(JSON.parse(Buffer.from(body, "base64url").toString()).iss).toBe(
        "17",
      );
      if (url.endsWith("/installation")) {
        expect(url.endsWith("repos/" + repo + "/installation")).toBe(true);
        return Response.json({
          id: 12,
          app_slug: "helper",
          permissions,
          suspended_at: null,
        });
      }
      expect(url.endsWith("app/installations/12/access_tokens")).toBe(true);
      const request = JSON.parse(String(opts.body));
      if (request.repository_ids) {
        expect(request.repository_ids).toEqual([987]);
        expect(request.repositories).toBeUndefined();
      } else expect(request.repositories).toEqual(["service"]);
      issued.push(request.permissions);
      if (state.revoked)
        return new Response("private details", { status: 403 });
      return Response.json({
        token: "installation-token-" + issued.length,
        expires_at: new Date(Date.now() + 3600000).toISOString(),
        repositories: [
          {
            id: state.githubId,
            full_name: state.wrong ? "other/service" : repo,
          },
        ],
        permissions: state.extra
          ? full
          : {
              ...request.permissions,
              metadata: "read",
              ...(state.extraRead ? { issues: "read" } : {}),
            },
      });
    }
    if (state.revoked) return new Response("private details", { status: 401 });
    return Response.json({ auth });
  });
  vi.stubGlobal("fetch", api);
  return { issued, state, api };
}
it("reports permission gaps and never grants writes to inspection or verification", async () => {
  const { issued } = fixture({ contents: "read" });
  const app = await githubApp(repo, "17", pem);
  expect(app.bot).toBe("helper[bot]");
  expect(app.missing.inspect).toEqual([]);
  expect(app.missing.verify).toEqual([]);
  expect(app.missing.publish).toEqual([
    "contents:write",
    "pull_requests:write",
    "actions:read",
    "checks:read",
  ]);
  for (const mode of ["inspect", "verify"] as const) {
    const access = await app.access(mode);
    expect(access.writer).toBeUndefined();
    await expect(
      githubRequest(access)("POST", "repos/" + repo + "/pulls"),
    ).rejects.toThrow();
  }
  await expect(app.access("publish")).rejects.toThrow();
  expect(issued).toEqual([{ contents: "read" }, { contents: "read" }]);
});
it("refreshes scoped read and write credentials for API and Git without leaking to model input", async () => {
  const { issued, state } = fixture();
  const protectedValues: string[] = [];
  const model = createModel({
    file: { MINIMAX_API_KEY: "secret" },
    env: {},
    protectedValues,
  });
  const app = await githubApp(repo, "17", pem);
  const access = await app.access("publish", protectedValues);
  const request = githubRequest(access);
  expect(issued).toEqual([
    {
      contents: "read",
      pull_requests: "read",
      actions: "read",
      checks: "read",
    },
    { contents: "write", pull_requests: "write" },
  ]);
  expect(await access.reader()).toBe("installation-token-1");
  expect(await request("POST", "repos/" + repo + "/pulls")).toEqual({
    auth: "Bearer installation-token-2",
  });
  vi.setSystemTime(Date.now() + 3600000);
  expect(await request("GET", "repos/" + repo)).toEqual({
    auth: "Bearer installation-token-3",
  });
  expect(await access.writer!()).toBe("installation-token-4");
  expect(
    model.source({ "src/a.js": "installation-token-4" }, ["src/"]),
  ).toEqual({});
  state.revoked = true;
  await expect(request("GET", "repos/" + repo)).rejects.toThrow(
    /^GitHub API unavailable$/,
  );
  vi.setSystemTime(Date.now() + 3600000);
  await expect(access.writer!()).rejects.toThrow(/^GitHub API unavailable$/);
});
it.each(["extra", "wrong", "extraRead"] as const)(
  "rejects an unexpectedly scoped token (%s)",
  async (flag) => {
    const { state } = fixture();
    state[flag] = true;
    const app = await githubApp(repo, "17", pem);
    await expect(app.access("inspect")).rejects.toThrow();
  },
);

it("checks the saved GitHub repository ID before issuing or refreshing credentials", async () => {
  const { state, api } = fixture();
  const app = await githubApp(repo, "17", pem, 987);
  const access = await app.access("publish");
  expect(JSON.parse(String(api.mock.calls.at(-1)![1].body))).toMatchObject({
    repository_ids: [987],
  });
  state.githubId++;
  vi.setSystemTime(Date.now() + 3600000);
  await expect(access.writer!()).rejects.toThrow();
  await expect(access.reader()).rejects.toThrow();
  await expect(app.access("inspect")).rejects.toThrow();
});
