import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const run = promisify(execFile)

// Orca can start without the shell PATH, so the installer's own bin directory is the fallback.
export async function devkit(args: string[], timeout: number, cwd?: string, env = process.env): Promise<string> {
  for (const bin of ['devkit', join(homedir(), '.local/bin/devkit')]) {
    try {
      return (await run(bin, args, { timeout, maxBuffer: 4 << 20, cwd, env })).stdout
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  throw new Error('devkit is not installed')
}
