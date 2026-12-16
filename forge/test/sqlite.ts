// Loaded before every test file (npm test: node --import): the tests run on a temporary SQLite database, even in a shell
// where DATABASE_URL names a PostgreSQL one. This replaces `env -u DATABASE_URL`, which Windows has no counterpart for;
// node --test passes --import on to each file's process, and expands test/*.test.ts itself where cmd.exe leaves it.
delete process.env.DATABASE_URL
