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

// The workbench is gone: on macOS and Linux this process has been handed to another parent; on Windows, where it keeps
// the parent's id, no process has that id any more. (On Windows the workbench also ends it through its job object.)
const parent = process.ppid
const gone = () => {
  if (process.ppid !== parent) return true
  if (process.platform !== 'win32') return false
  try {
    process.kill(parent, 0)
    return false
  } catch (e) {
    return e.code === 'ESRCH'
  }
}
setInterval(() => {
  if (gone()) process.exit(0)
}, 2000).unref()

const { start } = await import(pathToFileURL(join(process.env.SWARMFORGE, 'bin', 'serve.ts')).href)
let server
try {
  // a kernel that takes the address to listen on is given the loopback one; an earlier one is held to it above
  server = await start(Number(process.env.PORT), '127.0.0.1')
} catch (e) {
  // what stopped it (no git, a git too old, no sh for the hooks), on one line of its log, which the app names
  console.error(`swarmforge did not start: ${e && e.message ? e.message : e}`)
  process.exit(1)
}
console.log(`swarmforge on http://127.0.0.1:${server.address().port}`)
