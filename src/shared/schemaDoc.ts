import { cellText } from './bsonValue'
import { toDelimited } from './delimited'
import { flattenFields } from './schema'
import type { FieldReport, SchemaReport } from './schema'
import { pctText, typesText } from './schemaRun'

export type SchemaDocFormat = 'markdown' | 'html' | 'csv'

export interface SchemaDocOptions {
  db: string
  coll: string
  /** Which documents were read, in words. */
  source: string
  /** Written into the document as it is. */
  date: string
  notes: Readonly<Record<string, string>>
  /** Values from documents, which can be private. */
  examples: boolean
}

interface Row {
  path: string
  types: string
  presence: string
  required: string
  note: string
  examples: string
}

const MAX_EXAMPLE = 60
const short = (t: string): string => (t.length > MAX_EXAMPLE ? `${t.slice(0, MAX_EXAMPLE - 1)}…` : t)

const rowOf = (f: FieldReport, o: SchemaDocOptions): Row => ({
  path: f.path,
  types: typesText(f.types),
  presence: pctText(f.presence),
  required: f.isElement ? '' : f.always ? 'yes' : 'no',
  note: o.notes[f.path] ?? '',
  examples: o.examples ? f.samples.slice(0, 3).map((v) => short(cellText(v))).join(' | ') : ''
})

const escHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
/** Text in a Markdown table cell: nothing in it is taken for markup. */
const escMd = (s: string): string => s.replace(/[\\`*_{}[\]<>|#~&]/g, (c) => `&#${c.charCodeAt(0)};`).replace(/\r?\n/g, '<br>')

const intro = (r: SchemaReport, o: SchemaDocOptions): string => `${o.date}. Made from ${o.source} (${r.docCount.toLocaleString('en-US')} read). ${r.fieldCount.toLocaleString('en-US')} fields.`

/** Documentation of a collection's fields: every field with its types, how often it is there, and the user's notes. */
export function schemaDocument(r: SchemaReport, format: SchemaDocFormat, o: SchemaDocOptions): string {
  const rows = flattenFields(r.fields).map((f) => rowOf(f, o))
  const cols: [keyof Row, string][] = [
    ['path', 'Field'],
    ['types', 'Types'],
    ['presence', 'In documents'],
    ['required', 'Always there'],
    ['note', 'Note'],
    ...(o.examples ? [['examples', 'Examples'] as [keyof Row, string]] : [])
  ]
  if (format === 'csv') return toDelimited(rows as unknown as Record<string, unknown>[], { fields: cols.map(([k]) => k), headerNames: Object.fromEntries(cols), recordSeparator: '\r\n', guardFormulas: true })
  if (format === 'markdown') {
    const line = (cells: string[]): string => `| ${cells.join(' | ')} |`
    return [`# ${escMd(`${o.db}.${o.coll}`)}`, '', escMd(intro(r, o)), '', line(cols.map(([, l]) => l)), line(cols.map(() => '---')), ...rows.map((x) => line(cols.map(([k]) => escMd(x[k])))), ''].join('\n')
  }
  const title = escHtml(`${o.db}.${o.coll}`)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${title}</title>
<style>
body { margin: 2rem; font: 15px/1.5 system-ui, sans-serif; color: #1c2430; background: #fff; }
table { border-collapse: collapse; }
th, td { padding: 5px 12px; border-bottom: 1px solid #d5dbe3; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
td:first-child { font-family: ui-monospace, Consolas, monospace; }
td.note { white-space: pre-wrap; }
</style>
</head>
<body>
<h1>${title}</h1>
<p>${escHtml(intro(r, o))}</p>
<table>
<thead><tr>${cols.map(([, l]) => `<th scope="col">${l}</th>`).join('')}</tr></thead>
<tbody>
${rows.map((x) => `<tr>${cols.map(([k]) => `<td${k === 'note' ? ' class="note"' : ''}>${escHtml(x[k])}</td>`).join('')}</tr>`).join('\n')}
</tbody>
</table>
</body>
</html>
`
}
