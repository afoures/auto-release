import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { github } from "../src/lib/platforms/github.ts";
import type { GitFileOperation } from "../src/lib/utils/git.ts";

interface RecordedRequest {
  method: string;
  endpoint: string;
  body: any;
}

const API_BASE = "https://api.github.com/repos/acme/app";

const BASE_TREES: Record<string, unknown[]> = {
  "base-tree": [
    { path: ".changes", mode: "040000", type: "tree", sha: "changes-tree" },
    { path: "bin", mode: "040000", type: "tree", sha: "bin-tree" },
    { path: "docs", mode: "040000", type: "tree", sha: "docs-tree" },
    { path: "latest", mode: "120000", type: "blob", sha: "sha-latest" },
    { path: "package.json", mode: "100644", type: "blob", sha: "sha-package" },
  ],
  "changes-tree": [{ path: "app", mode: "040000", type: "tree", sha: "changes-app-tree" }],
  "changes-app-tree": [
    { path: "patch.1-fix.md", mode: "100644", type: "blob", sha: "sha-change-1" },
    { path: "patch.2-fix.md", mode: "100644", type: "blob", sha: "sha-change-2" },
  ],
  "bin-tree": [{ path: "run.sh", mode: "100755", type: "blob", sha: "sha-run" }],
};

let truncated: boolean;
let requests: RecordedRequest[];

function respond(method: string, endpoint: string, body: any): unknown {
  const tree = BASE_TREES[endpoint.replace("/git/trees/", "")];
  if (method === "GET" && tree) {
    return { tree, truncated };
  }

  switch (`${method} ${endpoint}`) {
    case "GET /git/ref/heads/main":
      return { object: { sha: "base-commit" } };
    case "GET /git/commits/base-commit":
      return { tree: { sha: "base-tree" } };
    case "POST /git/blobs":
      return { sha: `blob:${body.content}` };
    case "POST /git/trees":
      return { sha: "new-tree" };
    case "POST /git/commits":
      return { sha: "new-commit" };
    case "POST /git/refs":
      return {};
    default:
      return null;
  }
}

beforeEach(() => {
  requests = [];
  truncated = false;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? "GET";
    const endpoint = url.replace(API_BASE, "");
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    requests.push({ method, endpoint, body });

    const payload = respond(method, endpoint, body);
    return payload === null
      ? new Response("Not Found", { status: 404 })
      : new Response(JSON.stringify(payload), { status: 200 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function create_branch(file_operations: GitFileOperation[]): Promise<string> {
  const platform = github({ token: "token", owner: "acme", repo: "app" });
  return platform.create_or_update_branch({
    branch_name: "release/app",
    base_branch_name: "main",
    file_operations,
    commit_message: "release: app@1.0.1",
  });
}

function posted_body(endpoint: string): any {
  return requests.find((r) => r.method === "POST" && r.endpoint === endpoint)?.body;
}

describe("github create_or_update_branch", () => {
  it("only sends changed files, on top of the base tree", async () => {
    const sha = await create_branch([
      { type: "update", file_path: "package.json", content: "new" },
      { type: "create", file_path: "CHANGELOG.md", content: "log" },
      { type: "delete", file_path: ".changes/app/patch.1-fix.md" },
    ]);

    expect(sha).toBe("new-commit");
    expect(posted_body("/git/trees")).toEqual({
      base_tree: "base-tree",
      tree: [
        { path: ".changes/app/patch.1-fix.md", mode: "100644", type: "blob", sha: null },
        { path: "package.json", mode: "100644", type: "blob", sha: "blob:new" },
        { path: "CHANGELOG.md", mode: "100644", type: "blob", sha: "blob:log" },
      ],
    });
    expect(posted_body("/git/commits").tree).toBe("new-tree");
  });

  it("keeps the executable bit of an updated file", async () => {
    await create_branch([{ type: "update", file_path: "bin/run.sh", content: "new" }]);

    expect(posted_body("/git/trees").tree).toEqual([
      { path: "bin/run.sh", mode: "100755", type: "blob", sha: "blob:new" },
    ]);
  });

  it("keeps the executable bit of a moved file", async () => {
    await create_branch([
      { type: "move", file_path: "bin/start.sh", previous_path: "bin/run.sh", content: "new" },
    ]);

    expect(posted_body("/git/trees").tree).toEqual([
      { path: "bin/run.sh", mode: "100644", type: "blob", sha: null },
      { path: "bin/start.sh", mode: "100755", type: "blob", sha: "blob:new" },
    ]);
  });

  it("writes a regular file when a symlink is replaced by content", async () => {
    await create_branch([{ type: "update", file_path: "latest", content: "text" }]);

    expect(posted_body("/git/trees").tree).toEqual([
      { path: "latest", mode: "100644", type: "blob", sha: "blob:text" },
    ]);
  });

  it("ignores the deletion of a file missing from the base branch", async () => {
    await create_branch([
      { type: "delete", file_path: "unknown.md" },
      { type: "update", file_path: "package.json", content: "new" },
    ]);

    expect(posted_body("/git/trees").tree).toEqual([
      { path: "package.json", mode: "100644", type: "blob", sha: "blob:new" },
    ]);
  });

  it("lists each directory leading to a changed file once, and no other", async () => {
    await create_branch([
      { type: "delete", file_path: ".changes/app/patch.1-fix.md" },
      { type: "delete", file_path: ".changes/app/patch.2-fix.md" },
      { type: "update", file_path: "package.json", content: "new" },
      { type: "create", file_path: "new/nested/file.md", content: "file" },
    ]);

    const listings = requests.filter(
      (r) => r.method === "GET" && r.endpoint.startsWith("/git/trees/"),
    );
    expect(listings.map((r) => r.endpoint)).toEqual([
      "/git/trees/base-tree",
      "/git/trees/changes-tree",
      "/git/trees/changes-app-tree",
    ]);
    expect(posted_body("/git/trees").tree).toHaveLength(4);
  });

  it("fails without touching the branch when a directory listing is truncated", async () => {
    truncated = true;

    await expect(
      create_branch([{ type: "update", file_path: "package.json", content: "new" }]),
    ).rejects.toThrow("truncated listing");
    expect(requests.every((r) => r.method === "GET")).toBe(true);
  });

  it("reuses the base tree when nothing changed", async () => {
    await create_branch([]);

    expect(posted_body("/git/trees")).toBeUndefined();
    expect(posted_body("/git/commits").tree).toBe("base-tree");
  });
});
