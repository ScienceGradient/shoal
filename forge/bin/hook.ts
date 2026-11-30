// The git hook entry when swarmforge runs on its own (bin/serve.ts): no commit hooks to add.
import { runHook } from '../src/hook.ts'

await runHook(process.argv[2])
