import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function git(cwd: string, args: string[]) {
  try {
    const { stdout } = await run('git', ['-C', cwd, ...args], { timeout: 3000, windowsHide: true });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** "owner/name" from a GitHub remote URL (https or ssh), else the raw URL. */
export function parseRepo(remote: string | null) {
  if (!remote) return null;
  const m = remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  return m ? m[1] : remote;
}

export async function gitInfo(cwd: string) {
  const [symbolic, remote] = await Promise.all([
    // Works on a branch with no commits yet; prints nothing when HEAD is detached.
    git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']),
    git(cwd, ['remote', 'get-url', 'origin']),
  ]);
  const branch = symbolic ?? (await git(cwd, ['rev-parse', '--short', 'HEAD']));
  return { branch, repo: parseRepo(remote) };
}
