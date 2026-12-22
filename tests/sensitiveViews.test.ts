import { readdirSync, readFileSync } from 'fs'
import { join, relative } from 'path'
import { describe, expect, it } from 'vitest'
import type { ApiMethod } from '@shared/api'

/**
 * Finds views that show values of a connection and forgot the sensitive-data mode. Three rules on the source text:
 * who asks for values, who draws them with a viewer, and who turns them into text has to use sensitive/Sensitive.tsx,
 * or stand on a list below with the reason why it does not have to. A new Api method has to be sorted in as well:
 * without that `npm run typecheck` fails.
 */

/** Methods whose answer holds values of documents (or text that quotes them). */
const VALUES = [
  'find', 'getDocument', 'openDocument', 'explain', 'readProfile', 'currentOps', 'playgroundRun', 'aggregate', 'analyzeSample', 'explainAggregate', 'shellEval', 'listHistory', 'listSavedQueries', 'listUsers', 'exportMarks',
  'saveDocument', 'compareResult', 'compareDetails', 'compareRefresh', 'compareApply', 'compareStructure', 'compareSyncPlan', 'compareSyncResult', 'migrationPreviewToSql', 'maskingPreview', 'reschemaPreview', 'reschemaDryRun', 'tasksRuns',
  'validationTest', 'gridfsList', 'gridfsFile', 'gridfsPreview', 'searchStart', 'changesRecords', 'changesDetail', 'changesRestorePlan', 'changesRestore', 'schemaRun', 'mapReduce', 'allUsers', 'indexDuplicates', 'findReference', 'findReferrers',
  // Definitions somebody wrote can hold literal values: validators, pipelines, conditions of partial indexes, code, jobs.
  'validationGet', 'viewGet', 'indexDetails', 'droppedIndexes', 'listIndexes', 'searchIndexes', 'storedFunctions', 'tasksList'
] as const satisfies readonly ApiMethod[]

/** Names, counts, settings, and data that does not come from a MongoDB connection. */
const NO_VALUES = [
  'getSettings', 'getSession', 'saveSession', 'secretStorageStatus', 'saveSettings', 'getDefaultQuery', 'listDefaultQueries', 'setDefaultQuery', 'listConnections', 'saveConnection', 'deleteConnection', 'setConnectionStarred', 'reorderConnections',
  'exportConnectionsToFile', 'previewConnectionImport', 'previewConnectionImportFromClipboard', 'importConnections', 'parseUri', 'clipboardConnection', 'buildUri', 'testConnection', 'connect', 'cancelConnect', 'disconnect', 'listDatabases',
  'listCollections', 'estimatedCount', 'createCollection', 'dropCollection', 'renameCollection', 'dropDatabase', 'count', 'stopRun', 'sampleFields', 'profilingStatus', 'setProfiling', 'clearProfile', 'killOp', 'createIndex',
  'playgroundCancel', 'readTextFile', 'writeTextFile', 'readBinaryFile', 'writeBinaryFile', 'checkForUpdates', 'createView', 'dropIndex', 'setIndexHidden', 'shellOpen', 'shellInterrupt', 'shellClose', 'shellConfirmReply',
  'mongoshStatus', 'openInMongosh', 'addHistory', 'deleteHistory', 'clearHistory', 'saveQuery', 'deleteSavedQuery', 'listRoles', 'createUser', 'updateUser', 'dropUser', 'createRole', 'updateRole', 'dropRole', 'insertDocuments', 'replaceDocument',
  'updateField', 'deleteDocuments', 'updateDocuments', 'openFile', 'saveFile', 'copyText', 'appInfo', 'systemDateFormat', 'openThirdPartyNotices', 'revealPath', 'toolsStatus', 'downloadTools', 'previewImport', 'startExport', 'startImport',
  'previewExportTarget', 'importTargetInfo', 'importClipboardFile', 'resetExportMarks', 'cancelJob', 'srvLookup', 'srvFind', 'findMembers', 'compareStart', 'compareSummary', 'compareExport', 'compareSyncStart', 'compareSetStart',
  'compareSetSummary', 'compareSetPlan', 'compareSetSyncStart', 'compareCancel', 'compareDispose', 'sqlListConnections', 'sqlSaveConnection', 'sqlDeleteConnection', 'sqlTestConnection', 'sqlListSchemas', 'sqlListTables', 'sqlDescribeTable',
  'sqlDialectTypes', 'sqlDefaultSchema', 'migrationInferToSql', 'migrationStartToSql', 'migrationDefaultSource', 'migrationPreviewFromSql', 'migrationStartFromSql', 'migrationCancel', 'maskingStart', 'maskingCancel', 'reschemaStart',
  'tasksCreate', 'tasksUpdate', 'tasksDuplicate', 'tasksDelete', 'tasksRunNow', 'tasksCancel', 'tasksClearRuns', 'tasksRunMany', 'tasksCancelQueue', 'tasksPaused', 'tasksSetPaused', 'tasksExportToFile', 'tasksPreviewImport',
  'tasksImport', 'serverInfo', 'serverSample', 'serverReplication', 'serverSharding', 'serverDbStats', 'validationSet', 'viewUpdate', 'copyPlan', 'copyCheckTarget', 'copyStart', 'copyCancel', 'copySecurityPlan',
  'copyIndexesStart', 'copyResultStart', 'gridfsBuckets', 'gridfsDownload', 'gridfsUpload', 'gridfsDelete', 'gridfsRename', 'gridfsSetMetadata', 'gridfsCancel', 'searchCancel', 'changesGetSettings', 'changesSaveSettings', 'changesStats',
  'changesBatches', 'changesPurge', 'collectionStats', 'schemaProgress', 'schemaStop', 'schemaSnapshots', 'schemaSaveSnapshot', 'schemaDeleteSnapshot', 'fieldNotes', 'setFieldNote', 'marks', 'setMark', 'renameMark', 'replicaMembers',
  'connectMember', 'saveFunction', 'deleteFunction', 'mapReduceConvert', 'roleHolders', 'userRights', 'copyRoles', 'searchIndexCreate', 'searchIndexUpdate', 'searchIndexDrop', 'indexUsage', 'indexCreate',
  'indexEdit', 'restoreDroppedIndex', 'forgetDroppedIndex', 'sharedList', 'sharedPut', 'sharedDelete', 'sharedAddConnection', 'connectionTrust',
  // The main process sends these no values of a connection with the mode, so no answer holds any.
  'aiStatus', 'aiSetKey', 'aiSuggest', 'aiGetSettings', 'aiSaveSettings', 'aiTestKey', 'aiListModels', 'aiUsage', 'aiResetUsage', 'aiChatSend', 'aiChatStop', 'aiChatReset', 'aiExplainQuery', 'aiFixQuery', 'aiExplainPlan',
  'aiGeneratePipeline', 'aiExplainStage', 'aiGenerateCode'
] as const satisfies readonly ApiMethod[]

type Missing = Exclude<ApiMethod, (typeof VALUES)[number] | (typeof NO_VALUES)[number]>
/** An error here names Api methods that stand on neither list. */
const missing: [Missing] extends [never] ? true : Missing = true

const ROOT = join(__dirname, '../src/renderer/src')
const files = readdirSync(ROOT, { recursive: true, encoding: 'utf8' })
  .filter((f) => /\.tsx?$/.test(f))
  .map((f) => ({ name: relative(ROOT, join(ROOT, f)).replaceAll('\\', '/'), text: readFileSync(join(ROOT, f), 'utf8') }))

const guarded = (text: string): boolean => /from '[^']*sensitive\/Sensitive'/.test(text)

const IN_RESULTS = 'inside the cover of compare/Results.tsx or SyncDialog.tsx'
const IN_PREVIEW = 'PairsPreview covers itself'
const IN_SHELL = 'ShellConnContext says whether values are hidden'
const IN_TAB = 'gets the tab from useShownTab, without values'

/** Files that match and use none of the helpers must be the listed ones, no more and no fewer. */
function check(pattern: RegExp, allowed: Record<string, string>): void {
  const open = files.filter((f) => pattern.test(f.text) && !guarded(f.text)).map((f) => f.name)
  expect(open.sort()).toEqual(Object.keys(allowed).sort())
}

describe('sensitive data: no view is forgotten', () => {
  it('every Api method is sorted in', () => {
    expect(missing).toBe(true)
    expect(VALUES.filter((m) => (NO_VALUES as readonly string[]).includes(m))).toEqual([])
  })

  it('who asks for values', () => {
    check(new RegExp(`[aA]pi\\s*\\.\\s*(${VALUES.join('|')})\\(`), {
      'components/changes/changesClient.ts': 'restoreAsking: CollectionHistoryView covers its question; editing/undo.tsx shows counts, and the reason of a failure goes through the filter for error messages',
      'components/compare/DiffPanel.tsx': IN_RESULTS,
      'components/compare/StructurePanel.tsx': IN_RESULTS,
      'components/history/historyActions.tsx': 'reads only the folders of saved queries',
      'components/masking/MaskingView.tsx': IN_PREVIEW,
      'components/profiler/IndexAdvice.tsx': 'names and keys of indexes',
      'components/query/HintButton.tsx': 'names and keys of indexes; of a condition only that there is one',
      'components/start/Welcome.tsx': 'uses payloadWithoutValues; there is no tab whose values could be shown',
      'components/users/RightsDialogs.tsx': 'names and roles only, no custom data',
      'lib/api.ts': 'a comment',
      'state/queryActions.ts': 'fills the tab; the views get it through useShownTab'
    })
  })

  // `check` only sees whether a file uses the helpers at all: these read the part of a definition that can hold values.
  it('who reads the values in a definition', () => {
    check(/\b(ix|index|saved|def|task|selected|spec)\??\.(partialFilterExpression|validator|pipeline|definition|request|code)\b/, {})
  })

  it('who draws them with a viewer', () => {
    check(/<(TableView|ListView|JsonView|ExplainView|AggExplain|DocsView|DiffPanel|StructurePanel|DuplicateList|ProfilerDetails|FieldDetails|PairsPreview|PreviewTable)\b/, {
      'components/masking/MaskingView.tsx': IN_PREVIEW,
      'components/playground/PlaygroundResults.tsx': 'covered as a whole by PlaygroundView',
      'components/shell/ShellOutput.tsx': IN_SHELL
    })
  })

  it('who turns them into text', () => {
    check(/\b(shellText|cellText|formatValue|toExtendedJson)\(/, {
      'components/ai/AiActions.tsx': 'compares two queries',
      'components/compare/parts.tsx': IN_RESULTS,
      'components/copy/CopyIndexesDialog.tsx': 'keys of indexes',
      'components/editing/BinaryInput.tsx': 'inside the covered document dialogs',
      'components/gridfs/GridFsDialogs.tsx': 'opened from the file list, which is covered',
      'components/history/SharedView.tsx': 'files of the team folder, not of a connection',
      'components/history/historyActions.tsx': 'the callers choose what is shown',
      'components/indexes/DuplicateList.tsx': 'covered by CreateIndexDialog',
      'components/masking/MaskingView.tsx': 'constants the user typed',
      'components/migration/FromSqlPanel.tsx': 'rows of an SQL server',
      'components/objects/CollStatsView.tsx': 'sizes and counts',
      'components/playground/PlaygroundResults.tsx': 'covered as a whole by PlaygroundView',
      'components/profiler/ExplainView.tsx': 'covered by QueryTab and PlaygroundView',
      'components/query/HintButton.tsx': 'keys of indexes',
      'components/schema/FieldDetails.tsx': 'told by SchemaView with `hidden`',
      'components/shell/ShellOutput.tsx': IN_SHELL,
      'components/shell/openSource.ts': 'puts the typed query into a new tab',
      'components/transfer/ImportDialog.tsx': 'a file the user picked',
      'components/users/RoleDialog.tsx': 'privileges',
      'components/views/ListView.tsx': IN_TAB,
      'components/views/TableView.tsx': IN_TAB,
      'components/views/cellEdit.tsx': 'editing is off while values are hidden',
      'components/views/common.tsx': IN_TAB
    })
  })
})
