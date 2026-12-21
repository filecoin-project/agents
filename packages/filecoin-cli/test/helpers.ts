import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Conf } from 'iso-conf'
import { afterAll } from 'vitest'
import { ConfigSchema } from '../src/config.ts'
import {
  type DfsCar,
  type PackOptions,
  planDirectory,
  planFile,
} from '../src/storage/dfs-car.ts'

/**
 * Test options that skip fixtures Windows cannot create: a FIFO, a socket
 * path, or a name with a backslash.
 *
 * @see https://vitest.dev/api/test.html
 */
export const POSIX_ONLY = { skip: process.platform === 'win32' }

const tempDirs: string[] = []
afterAll(async () => {
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))
  )
})

/**
 * Create a temporary directory removed after the current test file.
 */
export async function tempDir(prefix = 'filecoin-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/**
 * Listen on a free loopback port for tests that spawn the CLI or an installer.
 * @see https://nodejs.org/api/http.html#httpcreateserveroptions-requestlistener
 */
export async function serveLocal(handler: RequestListener) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Close pending RPC requests along with the listener. */
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}

/**
 * Open the `config.json` that the CLI's store reads in the folder `dir`
 * (`FILECOIN_CONFIG_DIR`), the way clipact opens it, to seed or check it.
 *
 * @see https://github.com/hugomrdias/agents/tree/main/packages/clipact#storage
 */
export function openConfig(dir: string) {
  return new Conf({ cwd: dir, configName: 'config', schema: ConfigSchema })
}

/** Write a planned CAR to `path` and return its bytes. */
export async function writeCar(car: DfsCar, path: string): Promise<Buffer> {
  await pipeline(Readable.from(car.stream()), createWriteStream(path))
  return await readFile(path)
}

/** Plan the folder `dir`, write its CAR to `carPath`, and return the plan. */
export async function packDirectory(
  dir: string,
  carPath: string,
  options?: PackOptions
): Promise<DfsCar> {
  const car = await planDirectory(dir, options)
  await writeCar(car, carPath)
  return car
}

/** Plan the file `file`, write its CAR to `carPath`, and return the plan. */
export async function packFile(file: string, carPath: string): Promise<DfsCar> {
  const car = await planFile(file)
  await writeCar(car, carPath)
  return car
}
