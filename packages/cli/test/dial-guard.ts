import net from 'node:net'

/** One connection a socket was asked to make. */
export interface Dial {
  /** The host, or the path of a Unix socket, as the caller wrote it. */
  readonly host: string
  /** The port, and 0 for a Unix socket. */
  readonly port: number
}

/** A line of stderr that names one dial, when this file is preloaded into a child process. */
export const DIAL_LINE = 'dial-guard:'

const LOOPBACK: ReadonlySet<string> = new Set(['127.0.0.1', '::1'])

/** What `socket.connect` was called with, in each of the forms Node takes. */
function dialOf(args: readonly unknown[]): Dial {
  // Node's own callers pass one array that holds the options and the callback.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  if (typeof first === 'object' && first !== null) {
    const { host, port, path } = first as { host?: unknown; port?: unknown; path?: unknown }
    if (typeof path === 'string') return { host: path, port: 0 }
    return { host: typeof host === 'string' ? host : 'localhost', port: Number(port) }
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return { host: first, port: 0 }
  return { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: Number(first) }
}

/**
 * Tells `seen` of every connection any socket of this process is asked to make, and lets only
 * a loopback address be dialed. A connection to any other host is refused here, before a name
 * is looked up, by the error a closed port answers with: a test that hands a driver a made-up
 * host reaches nothing outside this machine. The answer puts `socket.connect` back.
 */
export function guardDials(seen: (dial: Dial) => void): () => void {
  const real = net.Socket.prototype.connect
  const guarded = function (this: net.Socket, ...args: unknown[]): net.Socket {
    const dial = dialOf(args)
    seen(dial)
    if (LOOPBACK.has(dial.host)) {
      return (real as (...all: unknown[]) => net.Socket).apply(this, args)
    }
    setImmediate(() => {
      this.destroy(
        Object.assign(new Error('connect ECONNREFUSED'), {
          code: 'ECONNREFUSED',
          syscall: 'connect',
        }),
      )
    })
    return this
  }
  net.Socket.prototype.connect = guarded as typeof real
  return () => {
    net.Socket.prototype.connect = real
  }
}

// Preloaded into a child process under this variable, it guards the child and names each
// dial on stderr, one line each.
if (process.env.DURABLERUN_TEST_DIAL_GUARD === 'stderr') {
  guardDials((dial) => {
    process.stderr.write(`${DIAL_LINE}${JSON.stringify(dial)}\n`)
  })
}
