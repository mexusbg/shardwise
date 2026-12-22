import { join } from 'path'
import { renamedMarks, withMark } from '@shared/marks'
import type { Mark, MarkTarget } from '@shared/marks'
import { JsonFile } from '../jsonFile'

/** Colours and notes of databases and collections. */
export class Marks {
  private file: JsonFile<{ marks: Mark[] }>

  constructor(userData: string) {
    this.file = new JsonFile(join(userData, 'marks.json'), () => ({ marks: [] }))
  }

  async list(): Promise<Mark[]> {
    return (await this.file.get()).marks
  }

  set(mark: Mark): Promise<Mark[]> {
    return this.change((l) => withMark(l, mark))
  }

  renamed(t: MarkTarget, name: string): Promise<Mark[]> {
    return this.change((l) => renamedMarks(l, t, name))
  }

  async forget(configId: string): Promise<void> {
    if ((await this.list()).some((m) => m.configId === configId)) await this.change((l) => l.filter((m) => m.configId !== configId))
  }

  private change(f: (list: Mark[]) => Mark[]): Promise<Mark[]> {
    return this.file.update((d) => (d.marks = f(d.marks)))
  }
}
