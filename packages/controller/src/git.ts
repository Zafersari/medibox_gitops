import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await run("git", args, { cwd, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });
  return stdout.trim();
}

export interface GitSnapshot {
  commit: string;
  subject: string;
  /** Checkout directory that contains exactly the committed state of the branch. */
  dir: string;
}

/**
 * Read-only view of one branch of the GitOps repository.
 * The controller only ever looks at COMMITTED state – a local edit that was not
 * committed (and pushed, for a remote repository) never reaches the devices.
 *
 * repo: a URL (https://github.com/…) or a local path to a Git repository.
 */
export class GitSource {
  constructor(
    private readonly repo: string,
    private readonly branch: string,
    private readonly workdir: string,
  ) {}

  async sync(): Promise<GitSnapshot> {
    if (!existsSync(path.join(this.workdir, ".git"))) {
      await git(["clone", "--quiet", "--branch", this.branch, this.repo, this.workdir]);
    } else {
      await git(["fetch", "--quiet", "origin", this.branch], this.workdir);
      await git(["reset", "--quiet", "--hard", "FETCH_HEAD"], this.workdir);
    }
    const [commit, subject] = (await git(["log", "-1", "--format=%H%n%s"], this.workdir)).split("\n");
    return { commit: commit!, subject: subject ?? "", dir: this.workdir };
  }
}
