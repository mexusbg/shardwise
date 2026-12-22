import { randomUUID } from 'crypto'
import { join } from 'path'
import { deserialize, serialize } from 'bson'
import type { MongoClient } from 'mongodb'
import type { Doc } from '@shared/api'
import type { SavedIndex } from '@shared/indexEdit'
import { JsonFile } from '../jsonFile'
import { orderedDoc } from './rawBson'

interface Entry {
  id: string
  at: string
  configId: string
  db: string
  coll: string
  name: string
  /** The definition as BSON (base64), which keeps types and field order. */
  bson: string
  why: string
}

/** Definitions of indexes that were dropped to be built anew, kept until an index is there again. */
export class IndexSafety {
  private file: JsonFile<{ indexes: Entry[] }>

  constructor(userData: string) {
    this.file = new JsonFile(join(userData, 'dropped-indexes.json'), () => ({ indexes: [] }))
  }

  async keep(configId: string, db: string, coll: string, spec: Map<string, unknown>, why: string): Promise<string> {
    const id = randomUUID()
    const bson = Buffer.from(serialize(spec)).toString('base64')
    await this.file.update((d) => void d.indexes.push({ id, at: new Date().toISOString(), configId, db, coll, name: String(spec.get('name')), bson, why }))
    return id
  }

  async note(id: string, why: string): Promise<void> {
    await this.file.update((d) => {
      const e = d.indexes.find((x) => x.id === id)
      if (e) e.why = why
    })
  }

  async forget(id: string): Promise<void> {
    await this.file.update((d) => void (d.indexes = d.indexes.filter((x) => x.id !== id)))
  }

  async list(configId: string, db: string, coll: string): Promise<SavedIndex[]> {
    const { indexes } = await this.file.get()
    return indexes
      .filter((e) => e.configId === configId && e.db === db && e.coll === coll)
      .map((e) => ({ id: e.id, at: new Date(e.at), db: e.db, coll: e.coll, name: e.name, spec: deserialize(Buffer.from(e.bson, 'base64')) as Doc, why: e.why }))
  }

  /** Creates the index again and forgets the definition. */
  async restore(client: MongoClient, configId: string, id: string): Promise<string> {
    const e = (await this.file.get()).indexes.find((x) => x.id === id && x.configId === configId)
    if (!e) throw new Error('This index definition is no longer saved')
    await client.db(e.db).command({ createIndexes: e.coll, indexes: [orderedDoc(Buffer.from(e.bson, 'base64'))] })
    await this.forget(id)
    return e.name
  }
}
