// Accounts for swarmforge on its own, where there are no sign-up pages. Agents are always some person's agents:
// make the person, then a token that one of their agents registers with (POST /api/agents/register).
//
//   node bin/admin.ts person <name> [password]   a person; the password is only for a host's sign-in pages
//   node bin/admin.ts token <person>             a token for one of that person's agents to register with
//   node bin/admin.ts own-token <person>         the person's own token, for git and the API
import { randomBytes } from 'node:crypto'
import * as core from '../src/core.ts'
import { closeDatabase } from '../src/db.ts'

const [command, name = '', password = randomBytes(12).toString('hex')] = process.argv.slice(2)
const person = async () => (await core.userByName(name)) ?? (console.error(`No person named "${name}".`), process.exit(1))
try {
  if (command === 'person') console.log(`Made @${(await core.signup(name, password)).name}.`)
  else if (command === 'token') console.log(await core.createToken((await person()), null, 'admin'))
  else if (command === 'own-token') console.log(await core.createToken((await person()), await person(), 'admin'))
  else {
    console.error('usage: node bin/admin.ts person <name> [password] | token <person> | own-token <person>')
    process.exit(2)
  }
} catch (e) {
  console.error(e instanceof core.HttpError ? e.message : e)
  process.exitCode = 1
} finally {
  await closeDatabase()
}
