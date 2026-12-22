import type { App, BrowserWindow, Dialog, Event } from 'electron'
import type { JobProgress } from '@shared/api'

/** Background jobs in progress, fed with every `job:progress` event. */
export class RunningJobs {
  private jobs = new Map<string, string>()

  readonly feed = (p: JobProgress): void => {
    if (p.state === 'running') this.jobs.set(p.jobId, p.title)
    else this.jobs.delete(p.jobId)
  }

  /** `unlisted`: work that no job stands for, such as the script of a task. */
  constructor(private unlisted: () => string[] = () => []) {}

  titles(): string[] {
    return [...this.jobs.values(), ...this.unlisted()]
  }
}

const MAX_NAMED = 8

export function quitQuestion(titles: string[]): { message: string; detail: string; confirm: string } {
  const n = titles.length
  const named = titles.slice(0, MAX_NAMED).map((t) => `•  ${t}`)
  if (n > MAX_NAMED) named.push(`and ${n - MAX_NAMED} more`)
  return {
    message: n === 1 ? 'A job is still running. Quit anyway?' : `${n} jobs are still running. Quit anyway?`,
    detail: `${named.join('\n')}\n\nQuitting stops ${n === 1 ? 'it' : 'them'} halfway. What has been written so far stays.`,
    confirm: n === 1 ? 'Stop the job and quit' : `Stop ${n} jobs and quit`
  }
}

/**
 * Asks before running jobs are stopped by quitting, or by closing the last window where that quits (Windows, Linux).
 * Jobs go on while the question is open.
 */
export class QuitGuard {
  private confirmed = false
  private asking = false

  constructor(
    private app: Pick<App, 'quit'>,
    private dialog: Pick<Dialog, 'showMessageBox'>,
    private jobs: Pick<RunningJobs, 'titles'>,
    private window: () => BrowserWindow | null,
    private platform: NodeJS.Platform = process.platform
  ) {}

  /** For 'before-quit'. True: quitting was held up; do not clean up yet. */
  readonly beforeQuit = (e: Event): boolean => this.hold(e)

  /** For the window's 'close'. On macOS the app goes on without a window, and so do its jobs. */
  readonly windowClose = (e: Event): void => {
    if (this.platform !== 'darwin') this.hold(e)
  }

  /** Something else kept the app open (unsaved scripts): ask again next time. */
  calledOff(): void {
    this.confirmed = false
  }

  private hold(e: Event): boolean {
    if (this.confirmed || !this.jobs.titles().length) return false
    e.preventDefault()
    void this.ask()
    return true
  }

  private async ask(): Promise<void> {
    if (this.asking) return
    this.asking = true
    try {
      const q = quitQuestion(this.jobs.titles())
      const o = { type: 'warning' as const, title: 'Shardwise', message: q.message, detail: q.detail, buttons: ['Keep running', q.confirm], defaultId: 0, cancelId: 0, noLink: true }
      const w = this.window()
      const r = await (w ? this.dialog.showMessageBox(w, o) : this.dialog.showMessageBox(o))
      if (r.response !== 1) return
      this.confirmed = true
      this.app.quit()
    } catch (err) {
      // Without a question there must still be a way out.
      console.error('Could not ask before quitting:', err)
      this.confirmed = true
      this.app.quit()
    } finally {
      this.asking = false
    }
  }
}
