import { randomBytes } from 'crypto'
import { promises as fs, rmSync } from 'fs'
import { basename, dirname, join } from 'path'
import type { IfExists } from '@shared/api'
import { hasCounter, numbered, withCounter } from '@shared/fileNames'

/*
 * Where exports are written. A file grows under a temporary name next to its place and gets its final name when it
 * is complete, so a failed run never leaves half a file, and an older file survives until then.
 */

export async function pathExists(path: string): Promise<boolean> {
  return fs.lstat(path).then(
    () => true,
    () => false
  )
}

/** Windows and macOS do not tell "Users" from "users". */
const key = (path: string): string => path.toLowerCase()

const MAX_NUMBER = 100_000

/** Another program has the file open (Excel locks open workbooks). */
const isLocked = (e: unknown): boolean => ['EPERM', 'EBUSY', 'EACCES'].includes((e as { code?: string }).code ?? '')

export interface OutputFile {
  /** Write here. */
  temp: string
  /** Name it should get. */
  path: string
}

export class OutputFiles {
  /** Final names taken by this job. */
  private taken = new Set<string>()
  private temps = new Set<string>()

  constructor(
    private ifExists: IfExists,
    private log: (line: string, problem?: boolean) => void = () => {}
  ) {}

  /**
   * The name a file will get: {counter} filled in, and for `number` the first free one. Names this job uses twice
   * ("a:b" and "a_b", "Users" and "users") are numbered whatever the choice is.
   */
  async claim(template: string): Promise<string> {
    const free = async (p: string): Promise<boolean> => !this.taken.has(key(p)) && !(await pathExists(p))
    let path = template
    if (hasCounter(template)) {
      let n = 1
      while (n < MAX_NUMBER && !(await free(withCounter(template, n)))) n++
      path = withCounter(template, n)
    } else if (this.taken.has(key(path)) || (this.ifExists === 'number' && !(await free(path)))) {
      path = await this.nextFree(path)
    } else if (this.ifExists === 'fail' && (await pathExists(path))) {
      throw new Error(`${path} already exists`)
    }
    this.taken.add(key(path))
    return path
  }

  private async nextFree(path: string): Promise<string> {
    for (let n = 2; n < MAX_NUMBER; n++) {
      const p = numbered(path, n)
      if (!this.taken.has(key(p)) && !(await pathExists(p))) return p
    }
    throw new Error(`No free name for ${path}`)
  }

  async open(path: string): Promise<OutputFile> {
    await fs.mkdir(dirname(path), { recursive: true })
    const temp = join(dirname(path), `.${basename(path).slice(0, 80)}.${randomBytes(4).toString('hex')}.partial`)
    this.temps.add(temp)
    return { temp, path }
  }

  /** Gives a finished file (or folder) its name; returns the name it got. */
  async commit(f: OutputFile): Promise<string> {
    let path = f.path
    // Something else may have created the file while the export ran.
    if (this.ifExists !== 'overwrite' && (await pathExists(path))) path = await this.renamed(path, 'it was created by something else meanwhile')
    try {
      await fs.rename(f.temp, path)
    } catch (e) {
      if (!isLocked(e) || !(await pathExists(path))) throw e
      path = await this.renamed(path, 'it is open in another program or write-protected')
      await fs.rename(f.temp, path)
    }
    this.temps.delete(f.temp)
    return path
  }

  private async renamed(path: string, why: string): Promise<string> {
    const p = await this.nextFree(path)
    this.taken.add(key(p))
    this.log(`${path} could not be replaced (${why}): saved as ${basename(p)}`, true)
    return p
  }

  async discard(f: OutputFile): Promise<void> {
    await fs.rm(f.temp, { recursive: true, force: true, maxRetries: 3 }).then(
      () => this.temps.delete(f.temp),
      () => {}
    )
  }

  /** Removes unfinished files at once (the app is closing). */
  discardAllSync(): void {
    for (const t of this.temps) {
      try {
        rmSync(t, { recursive: true, force: true })
        this.temps.delete(t)
      } catch {
        // Still open: nothing more can be done while quitting.
      }
    }
  }
}

/** Moves every file below `from` to the same place below `to`, replacing files that exist. */
export async function moveTree(from: string, to: string): Promise<void> {
  await fs.mkdir(to, { recursive: true })
  for (const e of await fs.readdir(from, { withFileTypes: true })) {
    if (e.isDirectory()) await moveTree(join(from, e.name), join(to, e.name))
    else await fs.rename(join(from, e.name), join(to, e.name))
  }
}
