# PostgreSQL migration foundation

This schema describes the PostgreSQL equivalent of the current Taskflow SQLite tables.

## Important rollout rule

The running application still uses SQLite. Adding this schema does **not** switch the database or change production behavior. Do not set `DATABASE_URL` or remove SQLite yet.

## Tables

- `users`: account identity and password hashes
- `tasks`: existing background-job queue records
- `token_blacklist`: revoked access tokens
- `auth_sessions`: persisted refresh-session state
- `user_tasks`: user-owned tasks, categories, ordering, deadlines and reminders

Foreign keys preserve the existing cascade behavior when a user is deleted. Constraints preserve allowed task priorities and completion values.

## Next implementation stages

1. Add a PostgreSQL data-access layer and convert route handlers to async queries.
2. Add integration tests against a disposable PostgreSQL database, including auth/session revocation and task ownership.
3. Add a one-time, idempotent SQLite-to-PostgreSQL transfer utility with row-count verification.
4. Configure a managed PostgreSQL database and `DATABASE_URL` in the hosting dashboard.
5. Deploy only after CI is green; verify registration, login, refresh, logout and task persistence across a restart.

Never commit database URLs, passwords, JWT secrets, or database dumps. The SQLite database is not present in the Git repository, so this schema alone cannot transfer any existing production records.
