import { lstatSync, mkdirSync, mkdtempSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'
import { homedir } from 'node:os'
import { createConnection, type Socket } from 'node:net'

export function removeNpmPrefix(env: NodeJS.ProcessEnv) {
  // npm passes its own installation prefix to children, where it interferes with nvm.
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'npm_config_prefix') delete env[key]
  }
}

export function dataDirectory() {
  return process.env.MUNNI_RUNTIME_DIR ? resolve(process.env.MUNNI_RUNTIME_DIR) : join(homedir(), '.local', 'share', 'munni')
}

export function runtimePaths() {
  const uid = process.getuid?.()
  if (uid === undefined || !['darwin', 'linux'].includes(process.platform)) {
    throw new Error('Munni requires macOS or Linux')
  }
  const directory = resolve(process.env.MUNNI_RUNTIME_DIR || `/tmp/munni-${uid}`)
  const socket = join(directory, 'terminal.sock')
  if (Buffer.byteLength(socket) >= 104) throw new Error('Terminal socket path is too long')
  // Clients of a running server can be read-only, even for mkdir on an existing path.
  let info = lstatSync(directory, { throwIfNoEntry: false })
  if (!info) {
    try {
      mkdirSync(directory, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    info = lstatSync(directory)
  }
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new Error('Terminal runtime directory must be owned by the current user with mode 0700')
  }
  return { socket, lock: join(directory, 'server.lock'), log: join(directory, 'server.log') }
}

export function reserveCodexSocket() {
  // c-XXXXXX/rpc fits within the checked byte budget for terminal.sock.
  // Reserve a private directory atomically, never reuse a previous listener.
  const directory = mkdtempSync(join(dirname(runtimePaths().socket), 'c-'))
  return join(directory, 'rpc')
}

export function connectSocket(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    function fail(error: Error) {
      socket.destroy()
      reject(error)
    }
    socket.once('error', fail)
    socket.setTimeout(750, () => fail(new Error('Terminal socket connection timed out')))
    socket.once('connect', () => {
      socket.setTimeout(0)
      socket.removeListener('error', fail)
      resolve(socket)
    })
  })
}

export function isMissingSocket(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ECONNREFUSED'
}
