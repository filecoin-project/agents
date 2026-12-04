/**
 * Prompts `filecoin login` shows a human at a terminal. clipact gives
 * handlers no stdin, so these read the process's own streams; `login` calls
 * them only when clipact reports an interactive human. Tests replace the
 * methods of {@link prompts}, or pass their own streams.
 *
 * @see https://github.com/hugomrdias/agents/tree/main/packages/clipact#modes
 * @module
 */

/** The streams a prompt reads from and writes to. */
export type PromptStreams = {
  input: NodeJS.ReadableStream
  output: NodeJS.WritableStream
}

/** The prompts, as an object so tests can replace them. */
export const prompts = {
  /**
   * Ask for the Grant (`fgr1_…`) the Filecoin Pay console shows, and return
   * the line pasted. Resolves `undefined` when the prompt closes without an
   * answer: Ctrl+D, or the end of stdin. Ctrl+C at a terminal goes to the
   * process as SIGINT, as it would without the prompt, so clipact aborts
   * `signal` and reports `interrupted`. Rejects with the signal's reason
   * when it aborts.
   *
   * @see https://nodejs.org/api/readline.html#event-sigint
   */
  async grant(
    signal: AbortSignal,
    streams: PromptStreams = { input: process.stdin, output: process.stderr }
  ): Promise<string | undefined> {
    const { createInterface } = await import('node:readline/promises')
    const readline = createInterface(streams)
    // readline takes Ctrl+C from a raw-mode terminal; hand it back.
    readline.on('SIGINT', () => process.kill(process.pid, 'SIGINT'))
    // A line and the end of input can arrive together; the line wins, so
    // the close settles only after pending answers do.
    const closed = new Promise<undefined>((resolve) =>
      readline.once('close', () => setImmediate(resolve, undefined))
    )
    const answer = readline
      .question('Paste the Grant (fgr1_…) the console shows: ', { signal })
      .catch((error: unknown) => {
        if (signal.aborted) throw error
        // A close before an answer rejects the question; that is no answer.
        return undefined
      })
    // The race below may settle on `closed` first; keep a late rejection handled.
    answer.catch(() => undefined)
    try {
      return await Promise.race([answer, closed])
    } finally {
      readline.close()
    }
  },
}
