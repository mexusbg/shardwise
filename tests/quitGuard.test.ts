import { describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, Dialog, Event } from 'electron'
import { QuitGuard, quitQuestion, RunningJobs } from '../src/main/quitGuard'

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

function env(platform: NodeJS.Platform = 'win32') {
  const jobs = new RunningJobs()
  let answer!: (r: { response: number }) => void
  const showMessageBox = vi.fn((..._a: unknown[]) => new Promise<{ response: number }>((r) => (answer = r)))
  const quit = vi.fn()
  const guard = new QuitGuard({ quit }, { showMessageBox } as unknown as Dialog, jobs, () => null as BrowserWindow | null, platform)
  const event = () => ({ preventDefault: vi.fn() }) as unknown as Event & { preventDefault: ReturnType<typeof vi.fn> }
  const run = (id: string, state: 'running' | 'done' = 'running'): void => jobs.feed({ jobId: id, title: `Copy ${id}`, done: 0, state })
  return { jobs, guard, showMessageBox, quit, event, run, answer: (response: number) => answer({ response }) }
}

describe('quitting while jobs run', () => {
  it('does not ask without running jobs', () => {
    const t = env()
    t.run('a')
    t.run('a', 'done')
    const e = t.event()
    expect(t.guard.beforeQuit(e)).toBe(false)
    t.guard.windowClose(e)
    expect(e.preventDefault).not.toHaveBeenCalled()
    expect(t.showMessageBox).not.toHaveBeenCalled()
  })

  it('names the jobs, asks once and keeps running by default', async () => {
    const t = env()
    t.run('a')
    t.run('b')
    const e = t.event()
    expect(t.guard.beforeQuit(e)).toBe(true)
    t.guard.windowClose(e)
    expect(e.preventDefault).toHaveBeenCalledTimes(2)
    expect(t.showMessageBox).toHaveBeenCalledTimes(1)
    const o = t.showMessageBox.mock.calls[0][0] as { message: string; detail: string; defaultId: number; cancelId: number; buttons: string[] }
    expect(o.message).toBe('2 jobs are still running. Quit anyway?')
    expect(o.detail).toMatch(/Copy a\n.*Copy b/)
    expect([o.buttons[o.defaultId], o.buttons[o.cancelId]]).toEqual(['Keep running', 'Keep running'])
    t.answer(0)
    await tick()
    expect(t.quit).not.toHaveBeenCalled()
    // Asked again the next time.
    expect(t.guard.beforeQuit(t.event())).toBe(true)
    expect(t.showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('quits after the confirmation without asking again', async () => {
    const t = env()
    t.run('a')
    t.guard.windowClose(t.event())
    t.answer(1)
    await tick()
    expect(t.quit).toHaveBeenCalledTimes(1)
    const e = t.event()
    expect(t.guard.beforeQuit(e)).toBe(false)
    expect(e.preventDefault).not.toHaveBeenCalled()
  })

  it('lets the window close on macOS, where the app and its jobs go on', () => {
    const t = env('darwin')
    t.run('a')
    const e = t.event()
    t.guard.windowClose(e)
    expect(e.preventDefault).not.toHaveBeenCalled()
    expect(t.guard.beforeQuit(e)).toBe(true)
  })

  it('names a few of many jobs', () => {
    const q = quitQuestion(Array.from({ length: 11 }, (_, i) => `Job ${i}`))
    expect(q.detail).toMatch(/Job 7\nand 3 more\n/)
    expect(q.confirm).toBe('Stop 11 jobs and quit')
    expect(quitQuestion(['x']).confirm).toBe('Stop the job and quit')
  })
})
