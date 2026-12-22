import { parseExpressionAt } from 'acorn'
import type { Doc } from '@shared/api'
import type { MapReduceConversion, MapReduceRequest } from '@shared/serverCode'

/**
 * Turns the common forms of map-reduce into a pipeline. Only code whose meaning is certain is converted; everything
 * else is refused with the part that was not understood.
 */

interface Node {
  type: string
  start: number
  end: number
  // The parts depend on the type; each is checked where it is used.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [k: string]: any
}

class Unclear extends Error {}

/** Parses a function; throws an error with the line when it is none. */
export function parseFunction(code: string, what: string): Node {
  const text = code.trim().replace(/;+$/, '')
  let n: Node
  try {
    n = parseExpressionAt(`(${text}\n)`, 0, { ecmaVersion: 'latest', locations: false }) as unknown as Node
    if (n.end < text.length) throw new Error('there is more after the function')
  } catch (e) {
    throw new Error(`${what}: ${(e as Error).message.replace(/\s*\(\d+:\d+\)$/, '')}${lineOf(e)}`)
  }
  // The server does not call an arrow function given on its own: the function itself becomes the result.
  if (n.type === 'ArrowFunctionExpression') throw new Error(`${what} is an arrow function, which the server does not run here. Write function (…) { … }.`)
  if (n.type !== 'FunctionExpression' || n.async || n.generator) throw new Error(`${what} is not a plain function`)
  return n
}

const lineOf = (e: unknown): string => {
  const at = (e as { loc?: { line: number } }).loc
  return at ? ` (line ${at.line})` : ''
}

const text = (code: string, n: Node): string => {
  const s = `(${code.trim()}`.slice(n.start, n.end).replace(/\s+/g, ' ')
  return s.length > 60 ? `${s.slice(0, 59)}…` : s
}

/** Statements of a function; a callback written as an arrow with an expression is one `return`. */
function body(f: Node): Node[] {
  const list: Node[] = f.body.type === 'BlockStatement' ? f.body.body : [{ type: 'ReturnStatement', start: f.body.start, end: f.body.end, argument: f.body }]
  return list.filter((s) => s.type !== 'EmptyStatement' && !(s.type === 'ExpressionStatement' && s.directive))
}

const params = (f: Node): string[] => f.params.map((p: Node) => (p.type === 'Identifier' ? p.name : ''))
const isId = (n: Node | null | undefined, name: string): boolean => !!name && n?.type === 'Identifier' && n.name === name

/** `a.b` or `a['b']`; null for a computed name. */
function property(n: Node): string | null {
  if (n.type !== 'MemberExpression') return null
  if (!n.computed) return n.property.name
  return n.property.type === 'Literal' && typeof n.property.value === 'string' ? n.property.value : null
}

const plainName = (s: string): boolean => s !== '' && !/[.$\0]/.test(s) && !/^\d+$/.test(s)

const MATH: Record<string, string> = { '*': '$multiply', '-': '$subtract', '/': '$divide' }

/** What the names of the code stand for: `this` and variables, each a field path or '' for the document itself. */
interface Scope {
  thisPath?: string
  vars: Map<string, string>
}

function fieldPath(n: Node, s: Scope): string | null {
  if (n.type === 'ThisExpression') return s.thisPath ?? null
  if (n.type === 'Identifier') return s.vars.get(n.name) ?? null
  const name = property(n)
  if (name === null || name === 'length' || !plainName(name)) return null
  const base = fieldPath(n.object, s)
  return base === null ? null : base ? `${base}.${name}` : name
}

/** Aggregation expression with the same value. */
function expression(n: Node, s: Scope, code: string, notes: Set<string>): unknown {
  if (n.type === 'Literal' && !n.regex && !n.bigint) return typeof n.value === 'string' && n.value.startsWith('$') ? { $literal: n.value } : n.value
  if (n.type === 'UnaryExpression' && n.operator === '-' && n.argument.type === 'Literal' && typeof n.argument.value === 'number') return -n.argument.value
  const path = fieldPath(n, s)
  if (path !== null) return path ? `$${path}` : '$$ROOT'
  if (n.type === 'ObjectExpression') {
    const out: Doc = {}
    for (const p of n.properties as Node[]) {
      const key = p.type === 'Property' && !p.computed ? String(p.key.name ?? p.key.value) : ''
      if (!plainName(key)) throw new Unclear(text(code, p))
      out[key] = expression(p.value, s, code, notes)
      if (typeof out[key] === 'number' || typeof out[key] === 'boolean') out[key] = { $literal: out[key] }
    }
    return out
  }
  if (n.type === 'BinaryExpression' && MATH[n.operator]) {
    notes.add('Calculations with missing fields or text give null or an error here; the JavaScript gave NaN.')
    if (n.operator === '/') notes.add('Dividing by zero is an error here; the JavaScript gave Infinity or NaN.')
    return { [MATH[n.operator]]: [expression(n.left, s, code, notes), expression(n.right, s, code, notes)] }
  }
  throw new Unclear(text(code, n))
}

interface Emitted {
  before: Doc[]
  key: unknown
  value: unknown
}

/** `emit(key, value)`, also once for each element of an array. */
function readMap(code: string, notes: Set<string>): Emitted {
  const f = parseFunction(code, 'Map')
  const read = (list: Node[], s: Scope, before: Doc[]): Emitted => {
    const call: Node | undefined = list.length === 1 && list[0].type === 'ExpressionStatement' && list[0].expression.type === 'CallExpression' ? list[0].expression : undefined
    if (!call) throw new Unclear('Map does more than one emit')
    if (isId(call.callee, 'emit') && call.arguments.length === 2) {
      const [k, v] = call.arguments as Node[]
      return { before, key: expression(k, s, code, notes), value: expression(v, s, code, notes) }
    }
    const fn: Node | undefined = call.arguments[0]
    if (property(call.callee) === 'forEach' && fn && /^(Arrow)?FunctionExpression$/.test(fn.type) && fn.params.length === 1 && call.arguments.length === 1) {
      const path = fieldPath(call.callee.object, s)
      if (!path) throw new Unclear(text(code, call.callee))
      notes.add(`Documents where ${path} is not an array are read as one element; the JavaScript failed there.`)
      // In a normal function `this` is no longer the document.
      const inner: Scope = { thisPath: fn.type === 'ArrowFunctionExpression' ? s.thisPath : undefined, vars: new Map([...s.vars, [params(fn)[0], path]]) }
      return read(body(fn), inner, [...before, { $unwind: `$${path}` }])
    }
    throw new Unclear(text(code, call))
  }
  return read(body(f), { thisPath: '', vars: new Map() }, [])
}

type Op = '$sum' | '$max' | '$min'
/** One accumulator for the whole value, or one for each field of it. */
type Reduced = { whole: Op } | { fields: Record<string, '$sum'> }

const isCall = (n: Node | null | undefined, object: string, name: string): boolean => n?.type === 'CallExpression' && n.callee.type === 'MemberExpression' && isId(n.callee.object, object) && property(n.callee) === name

const isZero = (n: Node | null | undefined): boolean => n?.type === 'Literal' && n.value === 0

function readReduce(code: string): Reduced {
  const f = parseFunction(code, 'Reduce')
  const values = params(f)[1] ?? ''
  const list = body(f)
  const last = list.at(-1)
  if (last?.type !== 'ReturnStatement' || !last.argument) throw new Unclear('Reduce does not end with return')
  const result: Node = last.argument

  if (list.length === 1) {
    if (isCall(result, 'Array', 'sum') && isId(result.arguments[0], values)) return { whole: '$sum' }
    if (isCall(result, 'Array', 'avg')) throw new Unclear('an average of averages is wrong when the server reduces a key more than once')
    if (isId(result.type === 'MemberExpression' ? result.object : null, values)) throw new Unclear('counting or picking values is wrong when the server reduces a key more than once')
    for (const [name, op] of [['max', '$max'], ['min', '$min']] as const) {
      if (isCall(result, 'Math', name) && result.arguments.length === 1 && result.arguments[0].type === 'SpreadElement' && isId(result.arguments[0].argument, values)) return { whole: op }
      const c: Node | undefined = result.type === 'CallExpression' && property(result.callee) === 'apply' ? result.callee.object : undefined
      if (c && c.type === 'MemberExpression' && isId(c.object, 'Math') && property(c) === name && result.arguments.length === 2 && isId(result.arguments[1], values)) return { whole: op }
    }
    // values.reduce((a, b) => a + b, 0)
    const fn: Node | undefined = result.type === 'CallExpression' && isId(result.callee.object, values) && property(result.callee) === 'reduce' ? result.arguments[0] : undefined
    if (fn && /FunctionExpression$/.test(fn.type) && (result.arguments.length === 1 || isZero(result.arguments[1]))) {
      const [a, b] = params(fn)
      const r = body(fn)
      const sum: Node | undefined = r.length === 1 && r[0].type === 'ReturnStatement' ? r[0].argument : undefined
      if (sum?.type === 'BinaryExpression' && sum.operator === '+' && ((isId(sum.left, a) && isId(sum.right, b)) || (isId(sum.left, b) && isId(sum.right, a)))) return { whole: '$sum' }
    }
    throw new Unclear(text(code, result))
  }

  // var total = 0; a loop that adds; return total
  if (list.length !== 3 || list[0].type !== 'VariableDeclaration' || list[0].declarations.length !== 1 || list[0].declarations[0].id.type !== 'Identifier') throw new Unclear('Reduce is not one of the common forms')
  const acc: string = list[0].declarations[0].id.name
  const start: Node | null = list[0].declarations[0].init
  if (!isId(result, acc)) throw new Unclear(text(code, result))
  const { item, steps } = readLoop(list[1], values, code)
  const isItem = (n: Node): boolean => (typeof item === 'string' ? isId(n, item) : n.type === 'MemberExpression' && n.computed && isId(n.object, values) && isId(n.property, item.index))

  if (isZero(start)) {
    const s: Node | undefined = steps.length === 1 ? steps[0] : undefined
    if (s?.type === 'AssignmentExpression' && s.operator === '+=' && isId(s.left, acc) && isItem(s.right)) return { whole: '$sum' }
    throw new Unclear('Reduce does more than add the values')
  }
  if (start?.type !== 'ObjectExpression') throw new Unclear('Reduce does not start from 0')
  const names = (start.properties as Node[]).map((p) => {
    const key = p.type === 'Property' && !p.computed ? String(p.key.name ?? p.key.value) : ''
    if (!plainName(key) || !isZero(p.value)) throw new Unclear(text(code, p))
    return key
  })
  const added = steps.map((s) => {
    const name = s.type === 'AssignmentExpression' && s.operator === '+=' && s.left.type === 'MemberExpression' && isId(s.left.object, acc) ? property(s.left) : null
    if (!name || s.right.type !== 'MemberExpression' || !isItem(s.right.object) || property(s.right) !== name) throw new Unclear(text(code, s))
    return name
  })
  if (names.length !== added.length || new Set(added).size !== added.length || names.some((n) => !added.includes(n))) throw new Unclear('Reduce does not add up every field of the value')
  return { fields: Object.fromEntries(names.map((n) => [n, '$sum'])) }
}

/** The expressions run for each value, and how the code names that value. */
function readLoop(n: Node, values: string, code: string): { item: string | { index: string }; steps: Node[] } {
  const expressions = (list: Node[]): Node[] =>
    list.map((s) => {
      if (s.type !== 'ExpressionStatement') throw new Unclear(text(code, s))
      return s.expression
    })
  const inside = (b: Node): Node[] => expressions(b.type === 'BlockStatement' ? b.body.filter((s: Node) => s.type !== 'EmptyStatement') : [b])
  const declared = (d: Node): string => (d.type === 'VariableDeclaration' && d.declarations.length === 1 && d.declarations[0].id.type === 'Identifier' ? d.declarations[0].id.name : '')
  if (n.type === 'ExpressionStatement' && n.expression.type === 'CallExpression' && property(n.expression.callee) === 'forEach' && isId(n.expression.callee.object, values)) {
    const fn: Node | undefined = n.expression.arguments[0]
    if (fn && /FunctionExpression$/.test(fn.type) && fn.params.length === 1) {
      const steps = fn.body.type === 'BlockStatement' ? inside(fn.body) : [fn.body as Node]
      return { item: params(fn)[0], steps }
    }
  }
  if (n.type === 'ForOfStatement' && isId(n.right, values) && declared(n.left)) return { item: declared(n.left), steps: inside(n.body) }
  if (n.type === 'ForInStatement' && isId(n.right, values) && declared(n.left)) return { item: { index: declared(n.left) }, steps: inside(n.body) }
  if (n.type === 'ForStatement' && n.init && declared(n.init) && isZero(n.init.declarations[0].init)) {
    const i = declared(n.init)
    const t: Node | null = n.test
    const whole = t?.type === 'BinaryExpression' && t.operator === '<' && isId(t.left, i) && t.right.type === 'MemberExpression' && isId(t.right.object, values) && property(t.right) === 'length'
    if (whole && n.update?.type === 'UpdateExpression' && n.update.operator === '++' && isId(n.update.argument, i)) return { item: { index: i }, steps: inside(n.body) }
  }
  throw new Unclear('Reduce does not loop over all values in a common way')
}

/** Value after finalize: `return expression` or `value.x = expression; … return value`. */
function readFinalize(code: string, reduced: Reduced, notes: Set<string>): unknown {
  const f = parseFunction(code, 'Finalize')
  const [, value = ''] = params(f)
  const list = body(f)
  const last = list.at(-1)
  if (last?.type !== 'ReturnStatement' || !last.argument) throw new Unclear('Finalize does not end with return')
  if ('whole' in reduced) {
    if (list.length > 1) throw new Unclear('Finalize does more than return a value')
    return expression(last.argument, { vars: new Map([[value, 'value']]) }, code, notes)
  }
  const fields = new Map<string, unknown>(Object.keys(reduced.fields).map((n) => [n, `$${n}`]))
  // A path like `value.total` becomes the accumulator of that name, or what the code set before.
  const resolve = (v: unknown): unknown => {
    if (typeof v === 'string' && v.startsWith('$')) {
      const [root, name, ...rest] = v.slice(1).split('.')
      if (root !== '#' || !name || rest.length || !fields.has(name)) throw new Unclear('Finalize uses something Reduce does not return')
      return fields.get(name)
    }
    if (Array.isArray(v)) return v.map(resolve)
    if (v && typeof v === 'object') return '$literal' in v ? v : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x)]))
    return v
  }
  const read = (n: Node): unknown => resolve(expression(n, { vars: new Map([[value, '#']]) }, code, notes))
  for (const s of list.slice(0, -1)) {
    const a: Node | undefined = s.type === 'ExpressionStatement' && s.expression.type === 'AssignmentExpression' && s.expression.operator === '=' ? s.expression : undefined
    const name = a && a.left.type === 'MemberExpression' && isId(a.left.object, value) ? property(a.left) : null
    if (!a || !name || !plainName(name)) throw new Unclear(text(code, s))
    fields.set(name, read(a.right))
  }
  return isId(last.argument, value) ? Object.fromEntries(fields) : read(last.argument)
}

export function convertMapReduce(req: MapReduceRequest): MapReduceConversion {
  const notes = new Set<string>()
  try {
    const { before, key, value } = readMap(req.map, notes)
    const reduced = readReduce(req.reduce)
    const pipeline: Doc[] = []
    if (req.query && Object.keys(req.query).length) pipeline.push({ $match: req.query })
    if (req.sort && Object.keys(req.sort).length) pipeline.push({ $sort: req.sort })
    if (req.limit) pipeline.push({ $limit: req.limit })
    pipeline.push(...before)

    const finalize = req.finalize?.trim()
    const literal = (v: unknown): unknown => (v && typeof v === 'object' && '$literal' in v ? v.$literal : v)
    if ('whole' in reduced) {
      if (value && typeof value === 'object' && !Object.keys(value).some((k) => k.startsWith('$'))) throw new Unclear('Reduce adds whole objects')
      pipeline.push({ $group: { _id: key, value: { [reduced.whole]: value } } })
      if (finalize) pipeline.push({ $project: { value: readFinalize(finalize, reduced, notes) } })
    } else {
      const names = Object.keys(reduced.fields)
      const v = value as Doc
      if (!v || typeof v !== 'object' || Object.keys(v).sort().join() !== [...names].sort().join()) throw new Unclear('Map and Reduce use different fields in the value')
      if (names.includes('_id')) throw new Unclear('the value has a field _id')
      pipeline.push({ $group: { _id: key, ...Object.fromEntries(names.map((n) => [n, { $sum: literal(v[n]) }])) } })
      pipeline.push({ $project: { value: finalize ? readFinalize(finalize, reduced, notes) : Object.fromEntries(names.map((n) => [n, `$${n}`])) } })
    }
    notes.add('Values that are not numbers are left out of sums; the JavaScript joined them as text.')

    const { out } = req
    if (out.kind === 'inline') pipeline.push({ $sort: { _id: 1 } })
    else {
      const into = out.db ? { db: out.db, coll: out.coll } : out.coll
      if (out.kind === 'replace') pipeline.push({ $out: into })
      else if (out.kind === 'merge') pipeline.push({ $merge: { into, on: '_id', whenMatched: 'replace', whenNotMatched: 'insert' } })
      else {
        if (finalize || !('whole' in reduced) || reduced.whole !== '$sum') throw new Unclear('the output is reduced into an existing collection with more than a sum')
        pipeline.push({ $merge: { into, on: '_id', whenMatched: [{ $set: { value: { $add: ['$value', '$$new.value'] } } }], whenNotMatched: 'insert' } })
      }
    }
    return { pipeline, notes: [...notes] }
  } catch (e) {
    if (e instanceof Unclear) return { why: e.message }
    throw e
  }
}
