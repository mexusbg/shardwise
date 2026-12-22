import { promises as fs } from 'fs'
import { dirname } from 'path'

/**
 * A small JSON file in the app's data folder. Changes are written one after the other and replace the file in one
 * step, so a crash leaves the old or the new content, never half of it. A file that cannot be read is an error:
 * starting over with an empty one would lose what the user saved.
 */
export class JsonFile<T> {
  private data: Promise<T> | null = null
  private writing: Promise<void> = Promise.resolve()

  constructor(
    private file: string,
    private empty: () => T
  ) {}

  get(): Promise<T> {
    this.data ??= fs.readFile(this.file, 'utf8').then(
      (text) => ({ ...this.empty(), ...(JSON.parse(text) as T) }),
      (e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return this.empty()
        throw e
      }
    )
    // The next call tries again.
    this.data.catch(() => (this.data = null))
    return this.data
  }

  /** Changes the data and resolves when it is on disk. */
  async update<R>(change: (data: T) => R): Promise<R> {
    const data = await this.get()
    const result = change(data)
    const text = JSON.stringify(data, null, 2)
    this.writing = this.writing
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(dirname(this.file), { recursive: true })
        const tmp = `${this.file}.tmp`
        await fs.writeFile(tmp, text, 'utf8')
        await fs.rename(tmp, this.file)
      })
    await this.writing
    return result
  }
}
