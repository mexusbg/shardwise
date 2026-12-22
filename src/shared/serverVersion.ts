/** True when a server version such as '7.0.4' is `major.minor` or newer; false for an unknown version. */
export function versionAtLeast(version: string | undefined, major: number, minor = 0): boolean {
  const [a, b] = (version ?? '').split('.').map((x) => parseInt(x, 10) || 0)
  return a > major || (a === major && (b ?? 0) >= minor)
}
