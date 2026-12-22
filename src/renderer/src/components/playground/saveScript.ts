import { api } from '../../lib/api'
import { errorText, getPlayground, patchPlayground, toast } from '../../state/store'

export const SCRIPT_FILTERS = [
  { name: 'Scripts', extensions: ['js', 'ts', 'mjs', 'cjs', 'mts'] },
  { name: 'All files', extensions: ['*'] }
]

/** Unsaved scripts without a file keep a draft in this window's localStorage, by title. */
export const draftKey = (title: string): string => `shardwise.playground.draft:${title}`

export function forgetDraft(title: string): void {
  try {
    localStorage.removeItem(draftKey(title))
  } catch {
    // storage unavailable
  }
}

export const baseName = (p: string): string => p.split(/[\\/]/).pop() ?? p

/** Save a playground to its file, asking for one when it has none (or with `as`). False when cancelled or failed. */
export async function saveScript(tabId: string, as = false): Promise<boolean> {
  const t = getPlayground(tabId)
  if (!t) return false
  try {
    const ext = t.language === 'typescript' ? 'ts' : 'js'
    const path = (!as && t.filePath) || (await api.saveFile({ title: 'Save script', defaultPath: t.filePath ?? `${t.title.replace(/[\\/:*?"<>|]/g, '_')}.${ext}`, filters: SCRIPT_FILTERS }))
    if (!path) return false
    const code = getPlayground(tabId)?.code ?? t.code
    await api.writeTextFile(path, code)
    if (!t.filePath) forgetDraft(t.title)
    // Typed on while the file was being written: that part is still unsaved.
    patchPlayground(tabId, (now) => ({ filePath: path, title: baseName(path), dirty: now.code !== code }))
    toast(`Saved ${baseName(path)}`, 'success')
    return true
  } catch (e) {
    toast(`Could not save: ${errorText(e)}`, 'error')
    return false
  }
}
