import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'

export const run = promisify(execFile)

const INSTALL = '(installer="$(mktemp)" && trap \'rm -f "$installer"\' EXIT && curl -fsSL https://devkit.one-dot.io/install.sh -o "$installer" && sh "$installer")'

// Orca can start without the shell PATH, so the installer's own directories are the fallbacks.
function candidates(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME || homedir()
  const fallbacks = [join(home, '.local/bin/devkit'), join(home, '.onedot-devkit/current/bin/devkit')]
  return ['devkit', ...fallbacks.filter(isAbsolute)]
}

// A fallback inside the project folder (through symlinks too) is project code, not an installation.
// Returns the canonical path to launch, so a symlink swapped after this check cannot redirect it, or null.
async function outsideProject(bin: string, cwd?: string): Promise<string | null> {
  try {
    const real = await realpath(bin)
    if (!cwd) return real
    const path = relative(await realpath(cwd), real)
    const inside = path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
    return inside ? null : real
  } catch {
    return null
  }
}

export async function devkit(args: string[], timeout: number, cwd?: string, env = process.env): Promise<string> {
  for (const [index, candidate] of candidates(env).entries()) {
    const bin = index === 0 ? candidate : await outsideProject(candidate, cwd)
    if (!bin) continue
    try {
      return (await run(bin, args, { timeout, maxBuffer: 4 << 20, cwd, env })).stdout
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  // Node reports a missing cwd as ENOENT too, which would read as a missing devkit.
  if (cwd) {
    await stat(cwd).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error(`Ordner nicht gefunden: ${cwd}`)
    })
  }
  throw new Error(`devkit is not installed. Install it in a terminal: ${INSTALL}`)
}
