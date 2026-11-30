#!/usr/bin/env node
import { main } from '../src/cli.js'

// The exit code is set, not forced: what was written to a pipe (a hook's answer) is all delivered before Node exits.
main(process.argv.slice(2)).then(code => { process.exitCode = code ?? 0 })
