/*
 * Names of export files: placeholders such as {date}, and names every system accepts.
 */

export const PLACEHOLDERS: { name: string; label: string }[] = [
  { name: 'date', label: 'Date, e.g. 2026-12-31' },
  { name: 'time', label: 'Time, e.g. 18-30-05' },
  { name: 'connection', label: 'Name of the connection' },
  { name: 'database', label: 'Database' },
  { name: 'collection', label: 'Collection' },
  { name: 'counter', label: 'First free number: 1, 2, 3 …' }
]

export interface NameContext {
  now: Date
  connection: string
  database: string
  collection: string
}

const RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i

/** File-system safe version of a collection, database or connection name. */
export function safeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const s = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '_') || '_'
  // Windows opens a device for names like "nul.json".
  return RESERVED.test(s) ? `_${s}` : s
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** Replaces every placeholder except {counter}; unknown ones stay as typed. */
export function expandNames(template: string, c: NameContext): string {
  const d = c.now
  const values: Record<string, string> = {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`,
    connection: safeFileName(c.connection),
    database: safeFileName(c.database),
    collection: safeFileName(c.collection)
  }
  return template.replace(/\{(date|time|connection|database|collection)\}/g, (_, k: string) => values[k])
}

export const hasCounter = (template: string): boolean => template.includes('{counter}')
export const withCounter = (template: string, n: number): string => template.replaceAll('{counter}', String(n))

/** Placeholders that give every run another name. */
export const changesPerRun = (template: string): boolean => hasCounter(template) || /\{time\}/.test(template)

/** "report.json" → "report (2).json"; the double ending of "x.archive.gz" stays together. */
export function numbered(path: string, n: number): string {
  const m = /^(.*?)((?:\.archive|\.bson)?\.[A-Za-z0-9]{1,8})?$/s.exec(path)
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  if (!m || !m[2] || m[1].length <= slash + 1) return `${path} (${n})`
  return `${m[1]} (${n})${m[2]}`
}
