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

/**
 * Hand a Ctrl+C that readline took from a raw-mode terminal back to the
 * process's SIGINT listeners, as clipact's, which abort the command. Only
 * without a listener is SIGINT sent: on Windows `process.kill` ends the
 * process at once, before any listener runs.
 *
 * @see https://nodejs.org/api/process.html#signal-events
 */
function interrupt(): void {
  if (process.listenerCount('SIGINT') > 0) process.emit('SIGINT', 'SIGINT')
  else process.kill(process.pid, 'SIGINT')
}

/** The prompts, as an object so tests can replace them. */
export const prompts = {
  /**
   * Ask for the Grant (`fgr1_…`) the Filecoin Pay console shows, and return
   * the line pasted, or the text before the end of input when no newline
   * ends it. Resolves `undefined` when the prompt closes without an answer:
   * Ctrl+D, or the end of stdin. Ctrl+C at a terminal goes to the process's
   * SIGINT listeners, as it would without the prompt, so clipact aborts
   * `signal` and reports `interrupted`. Rejects with the signal's reason
   * when it aborts.
   *
   * @see https://nodejs.org/api/readline.html#event-sigint
   */
  async grant(
    signal: AbortSignal,
    streams: PromptStreams = { input: process.stdin, output: process.stderr }
  ): Promise<string | undefined> {
    const { createInterface } = await import('node:readline')
    const readline = createInterface(streams)
    readline.on('SIGINT', interrupt)
    let onAbort: (() => void) | undefined
    try {
      return await new Promise<string | undefined>((resolve, reject) => {
        onAbort = () => reject(signal.reason)
        // The signal can abort while readline loads.
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
        // readline emits text that no newline ends as a line on close, so
        // read lines rather than ask a question, which never settles then.
        readline.once('line', resolve)
        // A line and the end of input can arrive together; the line wins.
        readline.once('close', () => setImmediate(resolve, undefined))
        readline.setPrompt('Paste the Grant (fgr1_…) the console shows: ')
        readline.prompt()
      })
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
      readline.close()
    }
  },
}
