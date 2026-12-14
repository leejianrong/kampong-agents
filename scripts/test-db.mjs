// Runs the server's Postgres integration tests (the "integration-db" vitest project) against a throwaway Postgres
// started from the `embedded-postgres` dev dependency, so no Docker or system Postgres is needed (KAM-371).
//
//   npm run test:db                         # the whole integration-db project
//   npm run test:db -- run-limits           # extra arguments go to vitest (a file filter, say)
//
// It sets up what CI sets up: a NON-superuser, NON-BYPASSRLS role that owns its database, because a superuser
// bypasses FORCE ROW LEVEL SECURITY and would make the isolation tests pass for the wrong reason. The data
// directory is temporary and removed afterwards. Note the bundled Postgres may be a newer major version than
// CI's service container (postgres:18); CI stays the reference.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const dir = mkdtempSync(join(tmpdir(), "kampong-pg-"));
const port = await freePort();
const pg = new EmbeddedPostgres({
  databaseDir: join(dir, "data"),
  user: "postgres",
  password: "postgres",
  port,
  persistent: false,
  onLog: () => {},
  onError: () => {},
});

let code;
try {
  await pg.initialise();
  await pg.start();
  const admin = pg.getPgClient();
  await admin.connect();
  await admin.query("CREATE ROLE app_test LOGIN PASSWORD 'app_test' NOSUPERUSER NOBYPASSRLS");
  await admin.query("CREATE DATABASE kampong_test OWNER app_test");
  await admin.end();

  const env = {
    ...process.env,
    DATABASE_URL: `postgres://app_test:app_test@127.0.0.1:${port}/kampong_test`,
  };
  const args = ["vitest", "run", "--project", "integration-db", ...process.argv.slice(2)];
  code = await new Promise((resolve) => {
    spawn("npx", args, { stdio: "inherit", env }).on("close", (c) => resolve(c ?? 1));
  });
} finally {
  await pg.stop().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
process.exitCode = code ?? 1;
