import type { GitPlatformClient } from "./types.ts";
import type { GitFileOperation } from "../utils/git.ts";

interface GitHubOptions {
  token: string;
  owner: string;
  repo: string;
}

interface GitHubFile {
  path: string;
  mode: "100644" | "100755" | "040000" | "160000" | "120000";
  type: "blob" | "tree" | "commit";
  sha?: string | null;
  content?: string;
}

/**
 * Mode for a file written with regular content: keeps the executable bit, but
 * never the symlink mode, which would turn the content into a link target
 */
function to_file_mode(base_mode: GitHubFile["mode"] | undefined): GitHubFile["mode"] {
  return base_mode === "100755" ? "100755" : "100644";
}

/**
 * GitHub provider implementation using REST API
 */
export function github(options: GitHubOptions): GitPlatformClient {
  const { token, owner, repo } = options;
  const api_base = `https://api.github.com/repos/${owner}/${repo}`;

  async function api_request(endpoint: string, options: RequestInit = {}): Promise<any> {
    const url = `${api_base}${endpoint}`;
    const response = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github.v3+json",
        "Content-Type": "application/json",
        ...options.headers,
      },
    });

    if (!response.ok) {
      const error_text = await response.text();
      throw new Error(`GitHub API error: ${response.status} ${response.statusText}\n${error_text}`);
    }

    if (response.status === 204) {
      return null;
    }

    return await response.json();
  }

  /**
   * Get the modes of the given files in a tree. Missing files are left out.
   *
   * Lists only the directories leading to those files: GitHub truncates recursive
   * listings of large repositories, which would make existing files look missing.
   */
  async function get_file_modes(
    root_sha: string,
    paths: string[],
  ): Promise<Map<string, GitHubFile["mode"]>> {
    const directories = new Map<string, Map<string, GitHubFile>>();

    async function list_directory(sha: string): Promise<Map<string, GitHubFile>> {
      const cached = directories.get(sha);
      if (cached) return cached;

      const listing = await api_request(`/git/trees/${sha}`);
      if (listing.truncated) {
        throw new Error(`GitHub returned a truncated listing for tree ${sha} of ${owner}/${repo}`);
      }
      const entries = new Map<string, GitHubFile>(
        listing.tree.map((entry: GitHubFile) => [entry.path, entry]),
      );
      directories.set(sha, entries);
      return entries;
    }

    const modes = new Map<string, GitHubFile["mode"]>();

    for (const path of new Set(paths)) {
      const segments = path.split("/");
      const file_name = segments.pop()!;

      let directory_sha: string | null | undefined = root_sha;
      for (const segment of segments) {
        const entry: GitHubFile | undefined = (await list_directory(directory_sha)).get(segment);
        directory_sha = entry?.type === "tree" ? entry.sha : null;
        if (!directory_sha) break;
      }
      if (!directory_sha) continue;

      const file = (await list_directory(directory_sha)).get(file_name);
      if (file?.type === "blob") {
        modes.set(path, file.mode);
      }
    }

    return modes;
  }

  return {
    async create_or_update_branch(args: {
      branch_name: string;
      base_branch_name: string;
      file_operations: GitFileOperation[];
      commit_message: string;
    }): Promise<any> {
      const { branch_name, base_branch_name, file_operations, commit_message } = args;
      // Get base branch SHA
      const base_ref = await api_request(`/git/ref/heads/${base_branch_name}`);
      const base_sha = base_ref.object.sha;

      // Get base tree
      const base_commit = await api_request(`/git/commits/${base_sha}`);
      const base_tree_sha = base_commit.tree.sha;

      // Get modes of the existing files we touch, so changed files keep theirs
      const base_modes = await get_file_modes(
        base_tree_sha,
        file_operations.flatMap((op) =>
          op.type === "move" ? [op.file_path, op.previous_path] : [op.file_path],
        ),
      );

      // Track files to delete
      const files_to_delete = new Set(
        file_operations.filter((f) => f.type === "delete").map((f) => f.file_path),
      );

      // Track files to modify/add (including moves)
      const files_to_modify = new Map<string, { content: string; mode: GitHubFile["mode"] }>();

      for (const op of file_operations) {
        if (op.type === "create" || op.type === "update") {
          files_to_modify.set(op.file_path, {
            content: op.content,
            mode: to_file_mode(base_modes.get(op.file_path)),
          });
        } else if (op.type === "move") {
          files_to_modify.set(op.file_path, {
            content: op.content || "",
            mode: to_file_mode(base_modes.get(op.previous_path)),
          });
          // Also delete the old path
          files_to_delete.add(op.previous_path);
        }
      }

      // Only list changed files: everything else is inherited from `base_tree`
      const tree_entries: GitHubFile[] = [];

      for (const path of files_to_delete) {
        // GitHub rejects the deletion of a path that is not in the base tree
        if (base_modes.has(path) && !files_to_modify.has(path)) {
          tree_entries.push({ path, mode: "100644", type: "blob", sha: null });
        }
      }

      for (const [path, { content, mode }] of files_to_modify) {
        // Create blob
        const blob = await api_request("/git/blobs", {
          method: "POST",
          body: JSON.stringify({
            content,
            encoding: "utf-8",
          }),
        });
        tree_entries.push({ path, mode, type: "blob", sha: blob.sha });
      }

      // Create tree, or reuse the base one when nothing changed
      let tree_sha = base_tree_sha;
      if (tree_entries.length > 0) {
        const tree = await api_request("/git/trees", {
          method: "POST",
          body: JSON.stringify({
            base_tree: base_tree_sha,
            tree: tree_entries,
          }),
        });
        tree_sha = tree.sha;
      }

      // Create commit
      const commit = await api_request("/git/commits", {
        method: "POST",
        body: JSON.stringify({
          message: commit_message,
          tree: tree_sha,
          parents: [base_sha],
        }),
      });

      // Check if branch exists
      let branch_exists = false;
      try {
        await api_request(`/git/ref/heads/${branch_name}`);
        branch_exists = true;
      } catch (error: any) {
        if (!error.message.includes("404")) {
          throw error;
        }
      }

      // Create or force-update branch reference to reset it to base branch
      if (branch_exists) {
        // Force push to reset branch to the new commit based on base branch
        await api_request(`/git/refs/heads/${branch_name}`, {
          method: "PATCH",
          body: JSON.stringify({
            sha: commit.sha,
            force: true, // Force update to reset branch
          }),
        });
      } else {
        // Create new branch
        await api_request("/git/refs", {
          method: "POST",
          body: JSON.stringify({
            ref: `refs/heads/${branch_name}`,
            sha: commit.sha,
          }),
        });
      }

      return commit.sha;
    },

    async create_or_update_pull_request(args: {
      head_branch_name: string;
      base_branch_name: string;
      title: string;
      body: string;
      draft?: boolean;
    }): Promise<any> {
      const { head_branch_name, base_branch_name, title, body, draft = false } = args;

      // Check if PR already exists
      const prs = await api_request(`/pulls?head=${owner}:${head_branch_name}&state=open`);

      if (prs.length > 0) {
        // Update existing PR
        const pr = prs[0];
        await api_request(`/pulls/${pr.number}`, {
          method: "PATCH",
          body: JSON.stringify({
            title,
            body,
            draft,
          }),
        });
        return {
          number: pr.number,
          url: pr.html_url,
          head_branch: pr.head.ref,
          base_branch: pr.base.ref,
        };
      } else {
        // Create new PR
        const pr = await api_request("/pulls", {
          method: "POST",
          body: JSON.stringify({
            title,
            head: head_branch_name,
            base: base_branch_name,
            body,
            draft,
          }),
        });
        return {
          number: pr.number,
          url: pr.html_url,
          head_branch: pr.head.ref,
          base_branch: pr.base.ref,
        };
      }
    },

    async create_tag(args: { tag: string; commit_sha: string; message: string }): Promise<any> {
      const { tag, commit_sha, message } = args;
      // Create annotated tag
      const tag_obj = await api_request("/git/tags", {
        method: "POST",
        body: JSON.stringify({
          tag: tag,
          message: message,
          object: commit_sha,
          type: "commit",
        }),
      });

      // Create ref for tag
      await api_request("/git/refs", {
        method: "POST",
        body: JSON.stringify({
          ref: `refs/tags/${tag}`,
          sha: tag_obj.sha,
        }),
      });

      return tag_obj;
    },

    async get_tag(args: { tag: string }): Promise<{ commit_sha: string } | null> {
      const { tag } = args;
      try {
        // Get the tag ref
        const ref = await api_request(`/git/ref/tags/${tag}`);

        // Handle both annotated and lightweight tags
        if (ref.object.type === "tag") {
          // Annotated tag: need to get the tag object to find the commit SHA
          const tag_obj = await api_request(`/git/tags/${ref.object.sha}`);
          return { commit_sha: tag_obj.object.sha };
        } else if (ref.object.type === "commit") {
          // Lightweight tag: ref.object.sha is directly the commit SHA
          return { commit_sha: ref.object.sha };
        }

        return null;
      } catch (error: any) {
        // Tag doesn't exist (404) or other error
        if (error.message.includes("404")) {
          return null;
        }
        throw error;
      }
    },

    async create_release(args: {
      tag: string;
      release: {
        name: string;
        body: string;
      };
    }): Promise<any> {
      const { tag, release } = args;
      return await api_request("/releases", {
        method: "POST",
        body: JSON.stringify({
          tag_name: tag,
          name: release.name,
          body: release.body,
        }),
      });
    },
  };
}
