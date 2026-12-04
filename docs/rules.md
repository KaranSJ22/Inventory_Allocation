# Project rules

- Node.js 20, Express, plain JavaScript, MySQL 8, mysql2 with raw SQL.
- Follow docs/spec.md. 
- Folders: src/{routes,services,allocator,saga,worker,db}, tests/, harness/.
- harness/ holds the mock payment service, data generator, load script and invariant checker, separate from application code.
- No ORM, no Redis, no frontend, no unused abstractions.
- Every stock change runs in a transaction with conditional updates.
- Keep files small.
- After each task: list changed files, explain the tricky lines, name one way it could break, and give the command that tests it.