import { Binary, BSONSymbol, Code, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp, UUID } from 'bson'
import { parseFilter } from 'mongodb-query-parser'
import type { Doc, JsonFlavor } from '@shared/api'
import { parseUtcDate } from '@shared/bsonValue'
import { EJSON_KEYS, formatDoc, INT32_MAX, INT32_MIN } from '@shared/bsonText'
import { daysInMonth } from '@shared/textValues'
import type { LossNotes } from '@shared/lossNotes'
import { bsonTypeTag, dateFromMs, isDocValue, ODbPointer, ODoc, ORegex, toPlainDoc } from '@shared/orderedDoc'

/*
 * JSON layouts and parsing for import & export. No I/O here so everything is unit-testable. Documents are parsed
 * into ordered documents, so nothing of the text is lost on the way to BSON.
 */

export { doubleLiteral, formatDoc, toPure } from '@shared/bsonText'

/** Incremental writer for the `lines` / `array` layouts. */
export class JsonLayout {
  private count = 0
  constructor(
    private flavor: JsonFlavor,
    private layout: 'lines' | 'array',
    private pretty: boolean
  ) {}

  /** Text that opens the file. */
  start(): string {
    return this.layout === 'array' ? '[' : ''
  }

  /** Text for the next document. */
  doc(d: ODoc | Doc, notes?: LossNotes): string {
    let text = formatDoc(d, this.flavor, this.pretty, notes)
    const first = this.count++ === 0
    if (this.layout === 'lines') return `${text}\n`
    if (this.pretty) text = text.replace(/\n/g, '\n  ')
    return `${first ? '\n' : ',\n'}${this.pretty ? '  ' : ''}${text}`
  }

  /** Text that closes the file. */
  end(): string {
    if (this.layout === 'lines') return ''
    return this.count ? '\n]\n' : ']\n'
  }
}

// ---------------------------------------------------------------------------
// Shell-syntax parser (strict superset of JSON)
// ---------------------------------------------------------------------------

export class ShellParseError extends Error {
  /** The syntax is fine but a value is not (`NumberInt(5e9)`): no other parser may guess what was meant. */
  badValue = false
}

/** Options of a JavaScript regular expression that BSON knows (g / y / d are dropped), sorted. */
const bsonRegexFlags = (f: string): string => [...new Set(f)].filter((c) => 'ilmsux'.includes(c)).sort().join('')

const NUM_RE = /[-+]?(?:\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?)/y
const INFINITY_RE = /[-+]?Infinity\b/y
const IDENT_RE = /[A-Za-z_$][\w$]*/y
/** Unquoted field names are JavaScript identifiers, which may be non-Latin (`{ име: 1 }`), or whole numbers. */
const KEY_RE = /[\p{ID_Start}_$][\p{ID_Continue}$\u200C\u200D]*|\d+/uy
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n

class NumLit {
  constructor(public text: string) {}
}

/** Turn a parsed number literal into the BSON value it stands for. */
export function numberValue(text: string, notes?: LossNotes): unknown {
  if (/[.eE]/.test(text)) return new Double(Number(text))
  const n = Number(text)
  // Int32 has no negative zero.
  if (Object.is(n, -0)) return new Double(n)
  if (n >= INT32_MIN && n <= INT32_MAX) return new Int32(n)
  const big = BigInt(text.replace(/^\+/, ''))
  if (big >= INT64_MIN && big <= INT64_MAX) return Long.fromBigInt(big)
  if (BigInt(n) !== big) notes?.add('bigNumber')
  return new Double(n)
}

function int64(text: string): Long {
  const t = text.replace(/^\+/, '').replace(/\.0*$/, '')
  if (!/^-?\d+$/.test(t)) throw new Error(`'${text}' is not a whole number`)
  const v = BigInt(t)
  if (v < INT64_MIN || v > INT64_MAX) throw new Error(`${text} does not fit into 64 bits`)
  return Long.fromBigInt(v)
}

function int32(text: string): Int32 {
  const n = Number(text)
  if (!Number.isInteger(n) || n < INT32_MIN || n > INT32_MAX) throw new Error(`${text} is not a 32-bit integer`)
  return new Int32(n)
}

/**
 * Date of an ISO text, UTC without an offset like ISODate() in the shell. Some shell-style exporters write offsets
 * as +0000, `Date` wants +00:00. `Date` would also turn 31 February into 2 March.
 */
function isoDate(text: string): Date {
  const d = parseUtcDate(text.trim().replace(/(T[\d:.]+)([+-]\d{2})(\d{2})$/, '$1$2:$3'))
  const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(text.trim())
  if (Number.isNaN(d.getTime()) || (day && Number(day[3]) > daysInMonth(Number(day[1]), Number(day[2])))) throw new Error(`Invalid date '${text}'`)
  return d
}

// ---------------------------------------------------------------------------
// Extended JSON types
// ---------------------------------------------------------------------------

/** Milliseconds or another whole number inside a type marker (already read as Int32 / Int64 / Double). */
function whole(v: unknown): bigint | null {
  const tag = bsonTypeTag(v)
  if (tag === 'Long') return (v as Long).toBigInt()
  if (tag !== 'Int32' && tag !== 'Double') return null
  const n = (v as Double).valueOf()
  return Number.isInteger(n) ? BigInt(n) : null
}

function u32(v: unknown): number | null {
  const n = whole(v)
  return n !== null && n >= 0n && n <= 0xffffffffn ? Number(n) : null
}

function fields(v: unknown, ...names: string[]): unknown[] | null {
  if (!(v instanceof ODoc) || v.entries.length !== names.length || !names.every((n) => v.has(n))) return null
  return names.map((n) => v.get(n))
}

/** A whole string of base64, or null: Buffer.from would skip bad characters without a word. */
function fromBase64(s: unknown): Buffer | null {
  if (typeof s !== 'string' || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(s)) return null
  return Buffer.from(s, 'base64')
}

/**
 * The value a document of type markers stands for (`{ "$oid": … }`, v1 and v2 spellings); undefined when it is an
 * ordinary document. Malformed markers stay documents: that is what the file says.
 */
function ejsonValue(o: ODoc): { v: unknown } | undefined {
  const e = o.entries
  if (!e.length || e.length > 2) return undefined
  if (!EJSON_KEYS.has(e[0][0]) && !(e.length === 2 && EJSON_KEYS.has(e[1][0]))) return undefined
  try {
    if (e.length === 2) {
      const regex = fields(o, '$regex', '$options')
      if (regex) return typeof regex[0] === 'string' && typeof regex[1] === 'string' ? { v: new ORegex(regex[0], bsonRegexFlags(regex[1])) } : undefined
      const code = fields(o, '$code', '$scope')
      if (code) return typeof code[0] === 'string' && code[1] instanceof ODoc ? { v: new Code(code[0], code[1] as never) } : undefined
      const bin = fields(o, '$binary', '$type')
      const data = bin && fromBase64(bin[0])
      if (!bin || !data) return undefined
      const type = typeof bin[1] === 'string' ? parseInt(bin[1], 16) : u32(bin[1])
      return type !== null && type >= 0 && type <= 255 ? { v: new Binary(data, type) } : undefined
    }
    const [key, x] = e[0]
    const text = typeof x === 'string' ? x : null
    switch (key) {
      case '$oid':
        return text && /^[0-9a-fA-F]{24}$/.test(text) ? { v: new ObjectId(text) } : undefined
      case '$date': {
        if (text !== null) return { v: /^-?\d+$/.test(text) ? dateFromMs(BigInt(text)) : isoDate(text) }
        const ms = whole(x)
        return ms === null ? undefined : { v: dateFromMs(ms) }
      }
      case '$numberInt':
        return text ? { v: int32(text) } : undefined
      case '$numberLong': {
        if (text) return { v: int64(text) }
        const n = whole(x)
        return n === null ? undefined : { v: Long.fromBigInt(n) }
      }
      case '$numberDouble':
        return text && /^(?:NaN|-?Infinity|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)$/.test(text) ? { v: new Double(Number(text)) } : undefined
      case '$numberDecimal':
        return text ? { v: Decimal128.fromString(text) } : undefined
      case '$uuid':
        return text ? { v: new UUID(text).toBinary() } : undefined
      case '$binary': {
        const f = fields(x, 'base64', 'subType')
        const data = f && fromBase64(f[0])
        return data && typeof f![1] === 'string' && /^[0-9a-fA-F]{1,2}$/.test(f![1]) ? { v: new Binary(data, parseInt(f![1], 16)) } : undefined
      }
      case '$regularExpression': {
        const f = fields(x, 'pattern', 'options')
        return f && typeof f[0] === 'string' && typeof f[1] === 'string' ? { v: new ORegex(f[0], f[1]) } : undefined
      }
      case '$regex':
        return text !== null ? { v: new ORegex(text, '') } : undefined
      case '$timestamp': {
        const f = fields(x, 't', 'i')?.map(u32)
        return f && f[0] !== null && f[1] !== null ? { v: new Timestamp({ t: f[0], i: f[1] }) } : undefined
      }
      case '$symbol':
        return text !== null ? { v: new BSONSymbol(text) } : undefined
      case '$code':
        return text !== null ? { v: new Code(text) } : undefined
      case '$dbPointer': {
        const f = fields(x, '$ref', '$id')
        return f && typeof f[0] === 'string' && bsonTypeTag(f[1]) === 'ObjectId' ? { v: new ODbPointer(f[0], f[1] as ObjectId) } : undefined
      }
      case '$minKey':
        return whole(x) === 1n ? { v: new MinKey() } : undefined
      case '$maxKey':
        return whole(x) === 1n ? { v: new MaxKey() } : undefined
      case '$undefined':
        return x === true ? { v: undefined } : undefined
    }
  } catch {
    // Not a valid value of that type: an ordinary document.
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Parser for JSON, extended JSON and shell syntax
// ---------------------------------------------------------------------------

class ShellParser {
  private i = 0
  constructor(
    private s: string,
    private notes?: LossNotes
  ) {}

  fail(msg: string): never {
    const before = this.s.slice(0, this.i)
    const line = before.split('\n').length
    throw new ShellParseError(`${msg} at line ${line}, near '${this.s.slice(this.i, this.i + 20)}'`)
  }

  private match(re: RegExp): string | null {
    re.lastIndex = this.i
    const m = re.exec(this.s)
    return m ? m[0] : null
  }

  ws(): void {
    const s = this.s
    for (;;) {
      const c = s.charCodeAt(this.i)
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xfeff || c === 0xa0) this.i++
      else if (c === 47 && s[this.i + 1] === '/') {
        const e = s.indexOf('\n', this.i)
        this.i = e < 0 ? s.length : e + 1
      } else if (c === 47 && s[this.i + 1] === '*') {
        const e = s.indexOf('*/', this.i + 2)
        if (e < 0) this.fail('Unterminated comment')
        this.i = e + 2
      } else return
    }
  }

  peek(): string {
    this.ws()
    return this.s[this.i] ?? ''
  }

  expect(ch: string): void {
    if (this.peek() !== ch) this.fail(`Expected '${ch}'`)
    this.i++
  }

  eof(): boolean {
    return this.peek() === ''
  }

  string(): string {
    const s = this.s
    const q = s[this.i++]
    const close = s.indexOf(q, this.i)
    if (close < 0) this.fail('Unterminated string')
    // Usual case: no escapes before the closing quote.
    const plain = s.slice(this.i, close)
    if (!plain.includes('\\')) {
      this.i = close + 1
      return plain
    }
    let out = ''
    for (;;) {
      const c = s[this.i++]
      if (c === undefined) this.fail('Unterminated string')
      if (c === q) return out
      if (c !== '\\') {
        out += c
        continue
      }
      const e = s[this.i++]
      switch (e) {
        case 'n':
          out += '\n'
          break
        case 't':
          out += '\t'
          break
        case 'r':
          out += '\r'
          break
        case 'b':
          out += '\b'
          break
        case 'f':
          out += '\f'
          break
        case 'v':
          out += '\v'
          break
        case '0':
          out += '\0'
          break
        case 'u': {
          if (s[this.i] === '{') {
            const end = s.indexOf('}', this.i)
            const hex = s.slice(this.i + 1, end)
            if (end < 0 || !/^[0-9a-fA-F]{1,6}$/.test(hex) || parseInt(hex, 16) > 0x10ffff) this.fail('Bad \\u escape')
            out += String.fromCodePoint(parseInt(hex, 16))
            this.i = end + 1
          } else {
            const h = s.slice(this.i, this.i + 4)
            if (!/^[0-9a-fA-F]{4}$/.test(h)) this.fail('Bad \\u escape')
            out += String.fromCharCode(parseInt(h, 16))
            this.i += 4
          }
          break
        }
        case 'x': {
          const h = s.slice(this.i, this.i + 2)
          if (!/^[0-9a-fA-F]{2}$/.test(h)) this.fail('Bad \\x escape')
          out += String.fromCharCode(parseInt(h, 16))
          this.i += 2
          break
        }
        case '\r':
          if (s[this.i] === '\n') this.i++
          break
        case '\n':
          break
        case undefined:
          this.fail('Unterminated string')
          break
        default:
          out += e
      }
    }
  }

  regex(): ORegex {
    // at '/'
    this.i++
    let pattern = ''
    let inClass = false
    for (;;) {
      const c = this.s[this.i++]
      if (c === undefined || c === '\n') this.fail('Unterminated regular expression')
      if (c === '\\') {
        // `\/` only exists because of the literal syntax; BSON stores the bare '/'.
        const nx = this.s[this.i++] ?? ''
        pattern += nx === '/' ? '/' : c + nx
        continue
      }
      if (c === '[') inClass = true
      else if (c === ']') inClass = false
      else if (c === '/' && !inClass) break
      pattern += c
    }
    const flags = this.match(/[a-z]*/y) ?? ''
    this.i += flags.length
    return new ORegex(pattern, bsonRegexFlags(flags))
  }

  key(): string {
    const c = this.peek()
    if (c === '"' || c === "'") return this.string()
    const m = this.match(KEY_RE)
    if (!m) this.fail('Expected a field name')
    this.i += m.length
    return m
  }

  object(): unknown {
    this.expect('{')
    const out: [string, unknown][] = []
    for (;;) {
      if (this.peek() === '}') {
        this.i++
        break
      }
      const k = this.key()
      this.expect(':')
      out.push([k, this.value()])
      const c = this.peek()
      if (c === ',') this.i++
      else if (c !== '}') this.fail("Expected ',' or '}'")
    }
    const o = new ODoc(out)
    const typed = ejsonValue(o)
    return typed ? typed.v : o
  }

  private list(end: string, raw: boolean): unknown[] {
    const out: unknown[] = []
    for (;;) {
      if (this.peek() === end) {
        this.i++
        return out
      }
      out.push(this.value(raw))
      const c = this.peek()
      if (c === ',') this.i++
      else if (c !== end) this.fail(`Expected ',' or '${end}'`)
    }
  }

  array(): unknown[] {
    this.expect('[')
    return this.list(']', false)
  }

  args(): unknown[] {
    this.expect('(')
    return this.list(')', true)
  }

  value(raw = false): unknown {
    const c = this.peek()
    if (c === '{') return this.object()
    if (c === '[') return this.array()
    if (c === '"' || c === "'") return this.string()
    if (c === '/') return this.regex()
    if (c === '-' || c === '+' || c === '.' || (c >= '0' && c <= '9') || c === 'I') {
      const inf = this.match(INFINITY_RE)
      const num = inf ?? this.match(NUM_RE)
      if (num) {
        this.i += num.length
        if (raw) return new NumLit(num)
        return inf ? new Double(Number(inf)) : numberValue(num, this.notes)
      }
    }
    const id = this.match(IDENT_RE)
    if (!id) this.fail('Unexpected character')
    this.i += id.length
    let name = id
    switch (name) {
      case 'true':
        return true
      case 'false':
        return false
      case 'null':
        return null
      case 'undefined':
        return undefined
      case 'NaN':
        return raw ? new NumLit('NaN') : new Double(NaN)
      case 'new':
        this.ws()
        name = this.match(IDENT_RE) ?? this.fail('Expected a constructor')
        this.i += name.length
        break
      case 'MinKey':
      case 'MaxKey':
        if (this.peek() !== '(') return name === 'MinKey' ? new MinKey() : new MaxKey()
    }
    if (this.peek() !== '(') this.fail(`Unknown identifier '${name}'`)
    return this.call(name, this.args())
  }

  call(name: string, args: unknown[]): unknown {
    const text = (i: number): string => {
      const a = args[i]
      if (a instanceof NumLit) return a.text
      if (typeof a === 'string') return a
      if (a === undefined) this.fail(`${name}() expects an argument`)
      return String(a)
    }
    const num = (i: number): number => Number(text(i))
    const bytes = (i: number, encoding: 'base64' | 'hex'): Buffer => {
      const data = encoding === 'base64' ? fromBase64(text(i)) : /^(?:[0-9a-fA-F]{2})*$/.test(text(i)) ? Buffer.from(text(i), 'hex') : null
      return data ?? this.fail(`${name}(): not valid ${encoding}`)
    }
    try {
      switch (name) {
        case 'ObjectId':
        case 'ObjectID':
          return args.length ? new ObjectId(text(0)) : new ObjectId()
        case 'ISODate':
        case 'Date': {
          if (!args.length) return new Date()
          if (args.length > 1) {
            const p = args.map((_, i) => num(i))
            return new Date(Date.UTC(p[0], p[1] ?? 0, p[2] ?? 1, p[3] ?? 0, p[4] ?? 0, p[5] ?? 0, p[6] ?? 0))
          }
          const a = args[0]
          if (!(a instanceof NumLit)) return isoDate(text(0))
          if (/^[-+]?\d+$/.test(a.text)) return dateFromMs(BigInt(a.text.replace(/^\+/, '')))
          const d = new Date(Number(a.text))
          return Number.isNaN(d.getTime()) ? this.fail(`Invalid date '${a.text}'`) : d
        }
        case 'NumberInt':
        case 'Int32':
          return int32(text(0))
        case 'NumberLong':
        case 'Long':
          return int64(text(0))
        case 'NumberDecimal':
        case 'Decimal128':
          return Decimal128.fromString(text(0))
        case 'Double':
        case 'Number':
          return new Double(num(0))
        case 'BinData':
          return new Binary(bytes(1, 'base64'), num(0))
        case 'HexData':
          return new Binary(bytes(1, 'hex'), num(0))
        case 'UUID':
          return args.length ? new UUID(text(0)).toBinary() : new UUID().toBinary()
        case 'MD5':
          return new Binary(bytes(0, 'hex'), 5)
        case 'Timestamp': {
          const f = fields(args[0], 't', 'i')
          if (f) return new Timestamp({ t: u32(f[0]) ?? this.fail('Bad Timestamp'), i: u32(f[1]) ?? this.fail('Bad Timestamp') })
          return new Timestamp({ t: args.length ? num(0) : 0, i: args.length > 1 ? num(1) : 0 })
        }
        case 'RegExp':
          return new ORegex(text(0), bsonRegexFlags(args.length > 1 ? text(1) : ''))
        case 'BSONRegExp':
          return new ORegex(text(0), args.length > 1 ? text(1) : '')
        case 'Code':
          return new Code(text(0), (args[1] as never) ?? null)
        case 'DBRef': {
          const id = args[1] instanceof NumLit ? numberValue(args[1].text) : args[1]
          return new ODoc([['$ref', text(0)], ['$id', id], ...(args.length > 2 ? ([['$db', text(2)]] as [string, unknown][]) : [])])
        }
        case 'MinKey':
          return new MinKey()
        case 'MaxKey':
          return new MaxKey()
        case 'Symbol':
        case 'BSONSymbol':
          return new BSONSymbol(text(0))
      }
    } catch (e) {
      let err = e
      if (!(e instanceof ShellParseError)) {
        try {
          this.fail(`${name}(): ${(e as Error).message}`)
        } catch (positioned) {
          err = positioned
        }
      }
      ;(err as ShellParseError).badValue = true
      throw err
    }
    this.fail(`Unsupported function '${name}'`)
  }
}

function parseText(text: string, notes?: LossNotes): ODoc {
  const p = new ShellParser(text, notes)
  if (p.peek() !== '{') p.fail("Expected '{'")
  const v = p.value()
  if (!p.eof()) p.fail('Unexpected text after the document')
  if (!(v instanceof ODoc)) throw new ShellParseError('Not a document')
  return v
}

/**
 * Parse one document of any flavour: pure, relaxed, canonical or legacy extended JSON and mongo shell syntax, with
 * mongodb-query-parser as a last resort for expressions. Numbers without a type become Int32, Int64 or Double.
 */
export function parseOrdered(text: string, notes?: LossNotes): ODoc {
  try {
    return parseText(text, notes)
  } catch (shellErr) {
    if ((shellErr as ShellParseError).badValue) throw shellErr
    try {
      const v = parseFilter(text) as unknown
      if (isDocValue(v)) return new ODoc(Object.entries(v))
    } catch {
      /* report the first error, it is the most precise */
    }
    throw shellErr
  }
}

/** Parse one document written in mongo shell syntax (also accepts JSON / EJSON) into a plain object. */
export const parseShellDoc = (text: string): Doc => toPlainDoc(parseText(text))

/** `parseOrdered` as a plain object. */
export const parseDocText = (text: string): { doc: Doc } => ({ doc: toPlainDoc(parseOrdered(text)) })

// ---------------------------------------------------------------------------
// Streaming document splitter
// ---------------------------------------------------------------------------

export interface SplitDoc {
  text: string
  /** 1-based line where the document starts. */
  line: number
}

const enum St {
  Normal,
  Str,
  Regex,
  RegexClass,
  LineComment,
  BlockComment
}

/**
 * Splits a stream of text into top-level documents without parsing them. Handles a JSON array of
 * documents, one document per line, pretty-printed or concatenated documents. Tracks brace depth outside
 * strings, regex literals and comments, so the input never has to be held in memory as a whole.
 */
export class DocSplitter {
  private parts: string[] = []
  private depth = 0
  private st = St.Normal
  private quote = 0
  private escape = false
  private pendingSlash = false
  private prevSig = 0
  private inArray = false
  private inDoc = false
  private line = 1
  private docLine = 0
  private started = false

  /** Feed a chunk; returns the documents completed by it. */
  push(chunk: string): SplitDoc[] {
    const out: SplitDoc[] = []
    let start = this.inDoc ? 0 : -1
    let i = 0
    if (!this.started && chunk.length) {
      if (chunk.charCodeAt(0) === 0xfeff) i = 1
      this.started = true
    }
    const n = chunk.length
    for (; i < n; i++) {
      const c = chunk.charCodeAt(i)
      if (c === 10) this.line++
      switch (this.st) {
        case St.Str:
          if (this.escape) this.escape = false
          else if (c === 92) this.escape = true
          else if (c === this.quote) this.st = St.Normal
          continue
        case St.Regex:
          if (this.escape) this.escape = false
          else if (c === 92) this.escape = true
          else if (c === 91) this.st = St.RegexClass
          else if (c === 47) this.st = St.Normal
          else if (c === 10) this.fail('Unterminated regular expression')
          continue
        case St.RegexClass:
          if (this.escape) this.escape = false
          else if (c === 92) this.escape = true
          else if (c === 93) this.st = St.Regex
          continue
        case St.LineComment:
          if (c === 10) this.st = St.Normal
          continue
        case St.BlockComment:
          if (c === 47 && this.prevSig === 42) {
            this.st = St.Normal
            this.prevSig = 0
          } else this.prevSig = c
          continue
      }
      // Normal state
      if (this.pendingSlash) {
        this.pendingSlash = false
        if (c === 47) {
          this.st = St.LineComment
          continue
        }
        if (c === 42) {
          this.st = St.BlockComment
          this.prevSig = 0
          continue
        }
        // A regex literal: re-process this char inside the regex state.
        this.st = St.Regex
        i--
        if (c === 10) this.line--
        continue
      }
      if (c === 32 || c === 9 || c === 10 || c === 13) continue
      if (c === 34 || c === 39) {
        if (!this.inDoc) this.fail('Unexpected string outside a document')
        this.st = St.Str
        this.quote = c
        this.prevSig = c
        continue
      }
      if (c === 47) {
        this.pendingSlash = true
        continue
      }
      const base = this.inArray ? 1 : 0
      if (c === 123 || c === 91 || c === 40) {
        if (!this.inDoc) {
          if (c === 91 && this.depth === 0 && !this.inArray) {
            this.inArray = true
            this.depth = 1
            this.prevSig = c
            continue
          }
          if (c !== 123 || this.depth !== base) this.fail(`Unexpected '${String.fromCharCode(c)}'`)
          this.inDoc = true
          this.docLine = this.line
          start = i
        }
        this.depth++
      } else if (c === 125 || c === 93 || c === 41) {
        if (!this.inDoc) {
          if (c === 93 && this.inArray && this.depth === 1) {
            this.inArray = false
            this.depth = 0
            this.prevSig = c
            continue
          }
          this.fail(`Unexpected '${String.fromCharCode(c)}'`)
        }
        this.depth--
        if (this.depth === base) {
          this.parts.push(chunk.slice(start, i + 1))
          out.push({ text: this.parts.join(''), line: this.docLine })
          this.parts = []
          this.inDoc = false
          start = -1
        }
      } else if (!this.inDoc && c !== 44) {
        this.fail(`Unexpected '${String.fromCharCode(c)}' outside a document`)
      }
      // A '/' after one of these starts a regex literal rather than being a division (no division in data).
      this.prevSig = c
    }
    if (this.inDoc && start >= 0) this.parts.push(chunk.slice(start))
    return out
  }

  /** Call at end of input; throws if a document was left open. */
  end(): void {
    if (this.inDoc || this.st === St.Str || this.st === St.Regex) this.fail(`Unexpected end of file (document starting at line ${this.docLine} is incomplete)`)
    if (this.inArray) this.fail("Unexpected end of file (missing ']')")
  }

  private fail(msg: string): never {
    throw new ShellParseError(`${msg} at line ${this.line}`)
  }
}

/** Convenience: split a whole string. */
export function splitDocs(text: string): SplitDoc[] {
  const s = new DocSplitter()
  const out = s.push(text)
  s.end()
  return out
}
