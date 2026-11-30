// Starts swarmforge for the workbench's local projects: its own git and JSON API, on 127.0.0.1 only. The workbench
// writes this file next to the forge's data and runs it with Node (>= 22.18, which runs swarmforge's TypeScript).
//
//   SWARMFORGE=<swarmforge's folder> DATA_DIR=<data> PORT=<port> node forge_launch.mjs
//
// swarmforge's own bin/serve.ts listens on every interface; a forge on a person's laptop is for that laptop alone,
// so `listen(port, cb)` is held to the loopback address here. It exits when the workbench that started it is gone.
import { Server } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const listen = Server.prototype.listen
Server.prototype.listen = function (port, ...rest) {
  if (typeof port === 'number' && (rest.length === 0 || typeof rest[0] === 'function')) {
    return listen.call(this, port, '127.0.0.1', ...rest)
  }
  return listen.call(this, port, ...rest)
}

const parent = process.ppid
setInterval(() => {
  if (process.ppid !== parent) process.exit(0)
}, 2000).unref()

const { start } = await import(pathToFileURL(join(process.env.SWARMFORGE, 'bin', 'serve.ts')).href)
const server = await start(Number(process.env.PORT))
console.log(`swarmforge on http://127.0.0.1:${server.address().port}`)
