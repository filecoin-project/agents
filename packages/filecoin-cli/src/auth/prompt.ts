/**
 * Prompts `filecoin login` shows a human at a terminal. clipact gives
 * handlers no stdin, so these read the process's own streams; `login` calls
 * them only when clipact reports an interactive human. Tests replace the
 * methods of {@link prompts}.
 *
 * @see https://github.com/hugomrdias/agents/tree/main/packages/clipact#modes
 * @module
 */

/** The prompts, as an object so tests can replace them. */
export const prompts = {
  /**
   * Ask for the Grant (`fgr1_…`) the Filecoin Pay console shows, and return
   * the line pasted. Rejects with the signal's reason when it aborts.
   */
  async grant(signal: AbortSignal): Promise<string> {
    const { createInterface } = await import('node:readline/promises')
    const readline = createInterface({
      input: process.stdin,
      output: process.stderr,
    })
    try {
      return await readline.question(
        'Paste the Grant (fgr1_…) the console shows: ',
        { signal }
      )
    } finally {
      readline.close()
    }
  },
}
