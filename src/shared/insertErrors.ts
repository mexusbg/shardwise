/** An insert of several documents stopped in the middle: the message says how many are stored. */
export function partlyAdded(added: number, total: number, reason: string): string {
  const head = `${added} of ${total} documents were added`
  if (added >= total) return `${head}, but the server reported a problem: ${reason}`
  return `${head}. Document ${added + 1} was refused${added + 1 < total ? ', and the ones after it were not tried' : ''}: ${reason}`
}

/** How many documents are stored although the insert failed. Errors reach the window as a message only. */
export const addedBefore = (e: unknown): number => Number(/^(\d+) of \d+ documents were added/.exec(String((e as Error)?.message ?? e))?.[1] ?? 0)
