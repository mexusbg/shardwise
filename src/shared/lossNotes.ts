/*
 * What an export or import could not carry over exactly. Every kind is counted once per value and told in the job
 * log with one example, so nothing changes silently.
 */

export type LossCode =
  | 'utf8'
  | 'surrogate'
  | 'duplicateFields'
  | 'typeMarker'
  | 'relaxedLong'
  | 'pureTypes'
  | 'pureNumbers'
  | 'undefinedNull'
  | 'farDate'
  | 'farDateText'
  | 'emptyCells'
  | 'dottedNames'
  | 'noQualifier'
  | 'formulaGuard'
  | 'xlsxCut'
  | 'xlsxLongNumber'
  | 'xlsxDateText'
  | 'xlsxControl'
  | 'bigNumber'

const s = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

/** `problem`: data in the file differs from the data in the database. */
const NOTES: Record<LossCode, { problem: boolean; text: (n: number) => string }> = {
  utf8: { problem: true, text: (n) => `${s(n, 'text')} with bytes that are not valid UTF-8: those bytes are written as "\uFFFD"` },
  surrogate: { problem: true, text: (n) => `${s(n, 'text')} with half of a surrogate pair, which MongoDB cannot store: replaced by "\uFFFD"` },
  duplicateFields: { problem: false, text: (n) => `${s(n, 'document')} with a repeated field name: every value is in the file, but most programs keep only the last one` },
  typeMarker: { problem: false, text: (n) => `${s(n, 'embedded document')} that look like a type marker of this format (such as { "$oid": … }): an import reads them as that type` },
  relaxedLong: { problem: false, text: (n) => `${s(n, '64-bit integer')} written as plain numbers: an import stores the small ones as Int32 (canonical EJSON keeps the type)` },
  pureTypes: { problem: false, text: (n) => `${s(n, 'value')} of a MongoDB type (ObjectId, date, Int64, …) written as plain text or number: pure JSON has no types` },
  pureNumbers: { problem: true, text: (n) => `${s(n, 'number')} that JSON cannot hold (NaN, Infinity) written as null` },
  undefinedNull: { problem: false, text: (n) => `${s(n, 'undefined value')} written as null` },
  farDate: { problem: false, text: (n) => `${s(n, 'date')} beyond the range of JavaScript written in milliseconds: Shardwise reads them back, other programs may not` },
  farDateText: { problem: false, text: (n) => `${s(n, 'date')} beyond the range of JavaScript written as milliseconds since 1970` },
  emptyCells: { problem: false, text: (n) => `${s(n, 'null value or empty text', 'null values and empty texts')} written as an empty cell, like a missing field. Set a text for null, or quote empty texts, to tell them apart` },
  dottedNames: { problem: false, text: (n) => `${s(n, 'field name')} containing a dot: an import turns them into nested documents` },
  noQualifier: { problem: true, text: (n) => `${s(n, 'text')} containing the delimiter or a line break, written without a text qualifier: the rows cannot be read back correctly` },
  formulaGuard: { problem: true, text: (n) => `${s(n, 'text or column name', 'texts or column names')} starting with =, +, - or @ got a leading apostrophe, so a spreadsheet does not run them as formulas` },
  xlsxCut: { problem: true, text: (n) => `${s(n, 'value')} longer than an Excel cell can hold: cut after 32,767 characters` },
  xlsxLongNumber: { problem: false, text: (n) => `${s(n, 'number')} with more than 15 digits written as text: Excel would round them` },
  xlsxDateText: { problem: false, text: (n) => `${s(n, 'date')} outside the years 1900 to 9999 written as text: Excel has no such dates` },
  xlsxControl: { problem: true, text: (n) => `${s(n, 'text')} with control characters an Excel file cannot hold: those characters are left out` },
  bigNumber: { problem: true, text: (n) => `${s(n, 'whole number')} too large for a 64-bit integer: read as Double, which rounds them` }
}

export class LossNotes {
  private counts = new Map<LossCode, { n: number; example?: string }>()
  /** Names the document being written or read (set per document, called for the first value of a kind only). */
  where: () => string | undefined = () => undefined

  add(code: LossCode, n = 1): void {
    const c = this.counts.get(code)
    if (c) c.n += n
    else this.counts.set(code, { n, example: this.where() })
  }

  count(code: LossCode): number {
    return this.counts.get(code)?.n ?? 0
  }

  /** Values that are not the same in the file as in the database. */
  get problems(): number {
    let n = 0
    for (const [code, c] of this.counts) if (NOTES[code].problem) n += c.n
    return n
  }

  lines(): string[] {
    return [...this.counts].map(([code, c]) => `Note: ${NOTES[code].text(c.n)}${c.example ? ` (first: ${c.example})` : ''}.`)
  }
}
