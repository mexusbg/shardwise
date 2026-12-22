import { describe, expect, it, vi } from 'vitest'
import type { Event, Menu, MenuItemConstructorOptions } from 'electron'
import { DEFAULT_SETTINGS, normalizeSettings } from '@shared/settings'
import { Background, HIDDEN_ARG } from '../src/main/background'

function env(o: { platform?: NodeJS.Platform; packaged?: boolean; noTray?: boolean } = {}) {
  const on: Record<string, () => void> = {}
  const tray = { setContextMenu: vi.fn(), setToolTip: vi.fn(), destroy: vi.fn(), on: vi.fn((e: string, cb: () => void) => (on[e] = cb)) }
  let menu: MenuItemConstructorOptions[] = []
  const running: { id: string; name: string }[] = []
  const state = { paused: false }
  const app = { quit: vi.fn(), setLoginItemSettings: vi.fn(), isPackaged: o.packaged ?? true }
  const openWindow = vi.fn()
  const bg = new Background({
    app,
    tray: () => {
      if (o.noTray) throw new Error('no tray here')
      return tray as never
    },
    menu: (items) => ((menu = items), {} as Menu),
    openWindow,
    tasks: { runningTasks: () => running, isPaused: async () => state.paused, setPaused: async (p) => void (state.paused = p) },
    platform: o.platform ?? 'win32',
    execPath: 'C:/Shardwise.exe'
  })
  const close = () => ({ preventDefault: vi.fn() }) as unknown as Event & { preventDefault: ReturnType<typeof vi.fn> }
  return { bg, app, tray, on, running, state, openWindow, close, labels: () => menu.map((m) => m.label ?? '-'), item: (label: string) => menu.find((m) => m.label === label)! }
}
const off = { keepInTray: false, startAtSignIn: false }

describe('running without a window', () => {
  it('is off by default, and then nothing is hidden or registered', () => {
    expect(DEFAULT_SETTINGS).toMatchObject(off)
    expect(normalizeSettings({ keepInTray: 'yes', startAtSignIn: 1 })).toMatchObject(off)
    const t = env()
    t.bg.start(off)
    const win = { hide: vi.fn() }
    expect(t.bg.hides(t.close(), win)).toBe(false)
    expect(t.bg.startsHidden([HIDDEN_ARG])).toBe(false)
    expect(win.hide).not.toHaveBeenCalled()
    expect(t.app.setLoginItemSettings).not.toHaveBeenCalled()
  })

  it('hides the window instead of closing it, until the user quits', () => {
    const t = env()
    t.bg.start({ ...off, keepInTray: true })
    const win = { hide: vi.fn() }
    const e = t.close()
    expect(t.bg.hides(e, win)).toBe(true)
    expect(e.preventDefault).toHaveBeenCalled()
    expect(win.hide).toHaveBeenCalled()
    t.bg.quits()
    expect(t.bg.hides(t.close(), win)).toBe(false)
    // "Keep open" in the question about unsaved scripts: closing hides again.
    t.bg.stays()
    expect(t.bg.hides(t.close(), win)).toBe(true)
    t.bg.changed(off)
    expect(t.tray.destroy).toHaveBeenCalled()
    expect(t.bg.hides(t.close(), win)).toBe(false)
  })

  it('without a tray on this desktop, closing quits as usual', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t = env({ noTray: true })
    t.bg.start({ ...off, keepInTray: true })
    expect(t.bg.active).toBe(false)
    expect(t.bg.hides(t.close(), { hide: vi.fn() })).toBe(false)
    expect(t.bg.startsHidden([HIDDEN_ARG])).toBe(false)
    warn.mockRestore()
  })

  it('macOS closes the window: the app goes on there anyway', () => {
    const t = env({ platform: 'darwin' })
    t.bg.start({ ...off, keepInTray: true })
    expect(t.bg.hides(t.close(), { hide: vi.fn() })).toBe(false)
  })

  it('the menu shows running tasks, holds all and quits', async () => {
    const t = env()
    t.bg.start({ ...off, keepInTray: true })
    await t.bg.update()
    expect(t.labels()).toEqual(['Open Shardwise', '-', 'No task is running', 'Hold all schedules', '-', 'Quit Shardwise'])
    t.running.push({ id: '1', name: 'Copy A & B' })
    await t.bg.update()
    expect(t.labels()).toContain('Running: Copy A && B')
    expect(t.tray.setToolTip).toHaveBeenLastCalledWith('Shardwise: 1 task is running')
    t.item('Hold all schedules').click!(undefined as never, undefined as never, undefined as never)
    expect(t.state.paused).toBe(true)
    t.item('Quit Shardwise').click!(undefined as never, undefined as never, undefined as never)
    expect(t.app.quit).toHaveBeenCalled()
    t.on.click()
    expect(t.openWindow).toHaveBeenCalled()
  })
})

describe('start at sign-in', () => {
  it('is registered only when the user changes the setting', () => {
    const t = env()
    t.bg.start({ keepInTray: true, startAtSignIn: true })
    expect(t.app.setLoginItemSettings).not.toHaveBeenCalled()
    t.bg.changed({ keepInTray: false, startAtSignIn: true })
    expect(t.app.setLoginItemSettings).not.toHaveBeenCalled()
    t.bg.changed(off)
    expect(t.app.setLoginItemSettings).toHaveBeenLastCalledWith({ openAtLogin: false, path: 'C:/Shardwise.exe', args: [HIDDEN_ARG] })
    t.bg.changed({ ...off, startAtSignIn: true })
    expect(t.app.setLoginItemSettings).toHaveBeenLastCalledWith({ openAtLogin: true, path: 'C:/Shardwise.exe', args: [HIDDEN_ARG] })
  })

  it('never registers a copy run from source', () => {
    const t = env({ packaged: false })
    t.bg.start(off)
    t.bg.changed({ ...off, startAtSignIn: true })
    expect(t.app.setLoginItemSettings).not.toHaveBeenCalled()
  })

  it('starts without a window only with a tray icon', () => {
    const t = env()
    t.bg.start({ keepInTray: true, startAtSignIn: true })
    expect(t.bg.startsHidden(['Shardwise.exe', HIDDEN_ARG])).toBe(true)
    expect(t.bg.startsHidden(['Shardwise.exe'])).toBe(false)
  })
})
