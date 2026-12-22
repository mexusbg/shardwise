// Chromium started with a new profile may ask Windows whether the account has a blank password; every question counts
// as a failed sign-in and ten of them lock the account. Every script that starts the app with a new profile uses both
// protections: the switch that turns the feature off, and a "Local State" that says the question was answered.
import { execFileSync } from 'child_process'
import { existsSync, writeFileSync } from 'fs'
import { join } from 'path'

const FEATURES = ['AutofillAiWalletPrivatePasses', 'AutofillAmbientAutofill']

/** Failed Windows sign-ins of the current user (0 on other systems). */
export function failedSignIns() {
  if (process.platform !== 'win32') return 0
  const cmd = `([ADSI]"WinNT://./$env:USERNAME,user").BadPasswordAttempts.Value`
  const n = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' }).trim())
  if (!Number.isInteger(n)) throw new Error('Could not read the failed Windows sign-ins; not starting the app')
  return n
}

/** Prepares the empty profile folder and returns the start arguments; throws when it is not safe to start. */
export function protectedStart(userData, args = []) {
  const failed = failedSignIns()
  if (failed > 2) throw new Error(`${failed} failed Windows sign-ins; not starting the app`)
  const file = join(userData, 'Local State')
  if (existsSync(file)) throw new Error(`${userData} is not a new profile`)
  writeFileSync(file, JSON.stringify({ password_manager: { os_password_blank: false, os_password_last_changed: '15800000000000000' } }))
  // Only the last --disable-features counts, so the ones passed in are merged.
  const flag = '--disable-features='
  const given = args.filter((a) => a.startsWith(flag)).flatMap((a) => a.slice(flag.length).split(','))
  return [...args.filter((a) => !a.startsWith(flag)), flag + [...new Set([...given, ...FEATURES])].join(',')]
}
