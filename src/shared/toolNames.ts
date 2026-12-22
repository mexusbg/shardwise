/** One name per tool, used in menus, tabs, titles and commands alike. */
export const TOOL_NAMES = {
  aggregation: 'Pipeline Editor',
  indexes: 'Indexes',
  schema: 'Schema',
  validation: 'Validation',
  mapreduce: 'Map-reduce',
  functions: 'Stored functions',
  searchindexes: 'Search Indexes',
  collstats: 'Collection Statistics',
  sql: 'SQL Query',
  compare: 'Compare & Sync',
  masking: 'Data Masking',
  reschema: 'Restructure Fields',
  history: 'Change History',
  queries: 'Query Library',
  shell: 'Shell',
  playground: 'Playground',
  profiler: 'Query Profiler',
  users: 'Users & Roles',
  server: 'Server Status',
  tasks: 'Tasks',
  gridfs: 'GridFS Files',
  search: 'Find in database',
  toSql: 'Migrate to SQL',
  fromSql: 'Import from SQL'
} as const

export type ToolName = keyof typeof TOOL_NAMES

/** Title of a tool's tab: the collection first, because it tells tabs of one tool apart. */
export function toolTitle(kind: string, o: { db?: string; coll?: string; init?: unknown } = {}): string {
  const init = (o.init ?? {}) as { direction?: unknown; view?: unknown }
  if (kind === 'migration') return init.direction === 'fromSql' ? TOOL_NAMES.fromSql : TOOL_NAMES.toSql
  if (kind === 'search') return o.db ? `Find in ${o.db}` : 'Find in databases'
  if (kind === 'aggregation' && typeof init.view === 'string') return `${init.view} · Edit View`
  const name = TOOL_NAMES[kind as ToolName] ?? kind
  // Tools for a whole database or server keep their plain name; the SQL and library tabs only start from a collection.
  return o.coll && !['sql', 'queries'].includes(kind) ? `${o.coll} · ${name}` : name
}
