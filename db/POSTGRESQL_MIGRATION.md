# PostgreSQL runtime and rollout

The application now uses PostgreSQL exclusively at runtime. Set \`DATABASE_URL\` in the hosting provider's environment settings; never commit it or paste it into chat. In production, the app uses TLS by default. Set \`PGSSL=disable\` only for local/test PostgreSQL instances that do not support TLS.

## Schema
The app applies \`db/postgres-schema.sql\` on startup. The statements are idempotent and include user/task/auth indexes.

## SQLite data transfer
If an old SQLite file exists and contains records that must be retained, set \`DATABASE_URL\` and run:
\`\`\`sh
npm run db:migrate:sqlite
\`\`\`
The script reads \`DATABASE_PATH\` (default \`mydb.sqlite\`) and inserts rows into PostgreSQL in a transaction. It preserves explicit IDs, uses conflict-safe inserts, verifies source/destination row counts, and advances identity sequences. Run it once before switching traffic. Do not expose or commit the SQLite file or database URL.

If there are no records to retain, no transfer is required. The schema and app will initialize on first start.

## Render
1. Create/provision a managed PostgreSQL database with a connection string.
2. In the Render web service environment settings, add \`DATABASE_URL\` using the private/internal connection string where available.
3. Keep \`JWT_SECRET\` set to a long random secret.
4. Deploy only after the pull request checks pass.
5. Verify \`/health\` reports \`database: connected\`, then test register/login/refresh/logout and task create/edit/delete.
6. Restart/redeploy and confirm tasks remain.

Do not remove the old database until the new deployment has been verified. Existing SQLite user records are not automatically imported.
