import type { App, BrowserWindow, Event, Menu, MenuItemConstructorOptions, Tray } from 'electron'
import type { AppSettings } from '@shared/api'

/**
 * Shardwise without a window: an icon in the tray (notification area) while its setting is on, and the start when the
 * user signs in. Both are off until the user turns them on; nothing is registered with the system before that.
 */

/** Command line of a start by the system: no window when there is a tray icon. */
export const HIDDEN_ARG = '--hidden'

type Settings = Pick<AppSettings, 'keepInTray' | 'startAtSignIn'>

export interface BackgroundOptions {
  app: Pick<App, 'quit' | 'setLoginItemSettings' | 'isPackaged'>
  /** Creates the icon; may throw where the desktop has no tray. */
  tray: () => Pick<Tray, 'setContextMenu' | 'setToolTip' | 'on' | 'destroy'>
  menu: (items: MenuItemConstructorOptions[]) => Menu
  openWindow: () => void
  tasks: { runningTasks(): { id: string; name: string }[]; isPaused(): Promise<boolean>; setPaused(paused: boolean): Promise<void> }
  platform?: NodeJS.Platform
  execPath?: string
}

const MAX_NAMED = 8

export class Background {
  private tray: ReturnType<BackgroundOptions['tray']> | null = null
  private settings: Settings | null = null
  private quitting = false
  private readonly platform: NodeJS.Platform

  constructor(private o: BackgroundOptions) {
    this.platform = o.platform ?? process.platform
  }

  /** An icon is there: the app goes on without a window. */
  get active(): boolean {
    return !!this.tray
  }

  /** Settings at launch. The sign-in entry is left as the system has it: only a change by the user touches it. */
  start(s: Settings): void {
    this.settings = { keepInTray: s.keepInTray, startAtSignIn: s.startAtSignIn }
    this.show(s.keepInTray)
  }

  /** The user saved the settings. */
  changed(s: Settings): void {
    const before = this.settings
    this.settings = { keepInTray: s.keepInTray, startAtSignIn: s.startAtSignIn }
    this.show(s.keepInTray)
    if (before && before.startAtSignIn !== s.startAtSignIn) this.signIn(s.startAtSignIn)
  }

  private signIn(on: boolean): void {
    // Linux has no such call, and a copy run from source would register Electron itself.
    if (this.platform === 'linux' || !this.o.app.isPackaged) return
    this.o.app.setLoginItemSettings({ openAtLogin: on, path: this.o.execPath ?? process.execPath, args: [HIDDEN_ARG] })
  }

  private show(on: boolean): void {
    if (on === !!this.tray) return
    if (!on) {
      this.tray?.destroy()
      this.tray = null
      return
    }
    try {
      this.tray = this.o.tray()
      this.tray.on('click', () => this.o.openWindow())
      void this.update()
    } catch (e) {
      // Without an icon there would be no way back: closing the window then quits as usual.
      console.warn('No tray icon:', (e as Error)?.message ?? e)
      this.tray = null
    }
  }

  /** Tasks started, ended or were put on hold. */
  async update(): Promise<void> {
    if (!this.tray) return
    const paused = await this.o.tasks.isPaused().catch(() => false)
    const running = this.o.tasks.runningTasks()
    if (!this.tray) return
    this.tray.setToolTip(running.length ? `Shardwise: ${running.length} ${running.length === 1 ? 'task is' : 'tasks are'} running` : paused ? 'Shardwise: tasks on hold' : 'Shardwise')
    this.tray.setContextMenu(this.o.menu(this.items(running.map((t) => t.name), paused)))
  }

  private items(running: string[], paused: boolean): MenuItemConstructorOptions[] {
    // Windows reads & in a label as a shortcut mark.
    const text = (t: string): string => t.replace(/&/g, '&&').slice(0, 80)
    return [
      { label: 'Open Shardwise', click: () => this.o.openWindow() },
      { type: 'separator' },
      ...(running.length ? running.slice(0, MAX_NAMED).map((name) => ({ label: `Running: ${text(name)}`, enabled: false })) : [{ label: 'No task is running', enabled: false }]),
      ...(running.length > MAX_NAMED ? [{ label: `and ${running.length - MAX_NAMED} more`, enabled: false }] : []),
      { label: 'Hold all schedules', type: 'checkbox', checked: paused, click: () => void this.o.tasks.setPaused(!paused).catch((e) => console.warn('Could not hold the tasks:', e)) },
      { type: 'separator' },
      { label: 'Quit Shardwise', click: () => this.o.app.quit() }
    ]
  }

  /** Quitting began and nothing holds it up: the window closes for real. */
  quits(): void {
    this.quitting = true
  }

  /** Quitting was called off. */
  stays(): void {
    this.quitting = false
  }

  /** For the window's 'close'. True: the window is only hidden, and everything goes on. On macOS the app goes on anyway. */
  hides(e: Event, win: Pick<BrowserWindow, 'hide'> | null): boolean {
    if (!this.tray || this.quitting || this.platform === 'darwin' || !win) return false
    e.preventDefault()
    win.hide()
    return true
  }

  /** Started by the system at sign-in, with an icon to open the window from. */
  startsHidden(argv: readonly string[]): boolean {
    return this.active && argv.includes(HIDDEN_ARG)
  }

  stop(): void {
    this.show(false)
  }
}
