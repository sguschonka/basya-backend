import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  access,
  appendFile,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const loopback = "127.0.0.1";
const owner = "basya_fixture";
const runtime = "basya_fixture_runtime";
const admin = "basya_fixture_admin";
const exec = promisify(execFile);

function verifyLocalOnly() {
  const env = process.env;
  if (
    process.argv.length !== 2 ||
    (env.APP_ENV !== undefined && env.APP_ENV !== "development") ||
    Object.keys(env).some((name) =>
      /^(?:PG|(?:TEST_|TEST_RUNTIME_|MIGRATION_)?DATABASE_URL$)/u.test(name),
    )
  ) {
    throw new Error(
      "Refusing local check: use no arguments, production mode, or external database/PG settings.",
    );
  }
}

function ephemeralPort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.on("connection", (socket) => socket.destroy());
    probe.listen(0, loopback, () => {
      const { port } = probe.address();
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function check() {
  const root = await mkdtemp("/tmp/basya-local-check-");
  const data = join(root, "db");
  const home = join(root, "home");
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    LC_ALL: "C",
    npm_config_offline: "true",
    npm_config_update_notifier: "false",
  };
  const interrupt = new AbortController();
  const abort = () => interrupt.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  let phase = "PostgreSQL 17 tools";
  let pg;
  let started = false;

  async function run(name, args, options = {}) {
    const { env: extra, report, lifecycle } = options;
    const result = await exec(name, args, {
      cwd,
      env: { ...env, ...extra },
      signal: lifecycle ? undefined : interrupt.signal,
      timeout: lifecycle ? 20000 : 180000,
      maxBuffer: 2 * 1024 * 1024,
    }).catch((error) => {
      if (report && typeof error.stdout === "string")
        process.stdout.write(error.stdout);
      if (report && typeof error.stderr === "string")
        process.stderr.write(error.stderr);
      throw error;
    });
    if (report) {
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
    }
    return result.stdout.trim();
  }

  try {
    await mkdir(home);
    pg =
      process.env.BASYA_POSTGRES_BIN ?? (await run("pg_config", ["--bindir"]));
    assert(isAbsolute(pg));
    assert.match(
      await run(join(pg, "postgres"), ["--version"]),
      /PostgreSQL\) 17\./u,
    );

    phase = "disposable PostgreSQL";
    const port = await ephemeralPort();
    const database = "basya_fixture_" + randomBytes(6).toString("hex");
    const ownerPassword = randomBytes(24).toString("hex");
    const runtimePassword = randomBytes(24).toString("hex");
    const dsn = (user, password) =>
      `postgresql://${user}:${password}@${loopback}:${port}/${database}`;
    const ownerUrl = dsn(owner, ownerPassword);
    const runtimeUrl = dsn(runtime, runtimePassword);

    await run(join(pg, "initdb"), [
      "-D",
      data,
      "-U",
      admin,
      "--encoding=UTF8",
      "--no-locale",
      "--auth-local=trust",
      "--auth-host=scram-sha-256",
    ]);
    // TCP is only for clients; bootstrap trust is confined to this 0700 socket directory.
    await appendFile(
      join(data, "postgresql.conf"),
      [
        "",
        "listen_addresses = '" + loopback + "'",
        "port = " + port,
        "unix_socket_directories = '" + root + "'",
        "",
      ].join("\n"),
    );
    started = true; // A failed start can still leave a process to stop.
    await run(
      join(pg, "pg_ctl"),
      ["-D", data, "-l", join(root, "postgres.log"), "-w", "-t", "15", "start"],
      { lifecycle: true },
    );

    const setup = join(root, "setup.sql");
    await writeFile(
      setup,
      [
        `CREATE ROLE ${owner} LOGIN PASSWORD '${ownerPassword}';`,
        `CREATE ROLE ${runtime} LOGIN PASSWORD '${runtimePassword}';`,
        `CREATE DATABASE ${database} OWNER ${owner};`,
        `REVOKE ALL ON DATABASE ${database} FROM PUBLIC;`,
        `GRANT CONNECT ON DATABASE ${database} TO ${runtime};`,
        // The existing lock-contention test observes other sessions as the test owner.
        `GRANT pg_read_all_stats TO ${owner};`,
      ].join("\n"),
      { mode: 0o600 },
    );
    const psql = join(pg, "psql");
    const psqlArgs = ["-X", "-w", "-v", "ON_ERROR_STOP=1", "-p", String(port)];
    await run(psql, [
      ...psqlArgs,
      "-h",
      root,
      "-U",
      admin,
      "-d",
      "postgres",
      "-f",
      setup,
    ]);
    await rm(setup);

    for (const task of ["lint", "format", "typecheck", "test"]) {
      phase = "npm run " + task;
      await run("npm", ["run", task], { report: true });
    }

    phase = "fresh migrations and runtime grants";
    const migrate = () =>
      run("npm", ["run", "migrate"], { env: { DATABASE_URL: ownerUrl } });
    const first = await migrate();
    assert.match(first, /Migrations applied: [1-9]\d*$/u);
    assert.match(await migrate(), /Migrations applied: 0$/u);
    console.log(first.split("\n").at(-1) + "; repeat: 0");
    await run(
      psql,
      [
        ...psqlArgs,
        "-h",
        loopback,
        "-U",
        owner,
        "-d",
        database,
        "-v",
        "runtime_role=" + runtime,
        "-f",
        "database/runtime-grants.sql",
      ],
      { env: { PGPASSWORD: ownerPassword } },
    );
    const privileges = await run(
      psql,
      [
        ...psqlArgs,
        "-h",
        loopback,
        "-U",
        runtime,
        "-d",
        database,
        "-Atc",
        `SELECT NOT (rolsuper OR rolcreatedb OR rolcreaterole)
                  AND NOT pg_has_role(current_user,'pg_read_all_stats','MEMBER')
                  AND NOT has_schema_privilege(current_user,'public','CREATE')
                  AND NOT has_table_privilege(current_user,'schema_migrations','SELECT')
                  AND NOT has_table_privilege(current_user,'pets','DELETE')
          FROM pg_roles WHERE rolname=current_user`,
      ],
      { env: { PGPASSWORD: runtimePassword } },
    );
    assert.equal(privileges, "t");

    phase = "npm run test:integration";
    await run("npm", ["run", "test:integration"], {
      env: {
        TEST_DATABASE_URL: ownerUrl,
        TEST_RUNTIME_DATABASE_URL: runtimeUrl,
      },
      report: true,
    });

    phase = "loopback API smoke";
    const { createApp } = await import("../dist/src/app.js");
    const app = await createApp({
      databaseUrl: runtimeUrl,
      secret: randomBytes(32),
      google: { verify: async () => null },
    });
    try {
      await app.listen(0, loopback);
      const base = await app.getUrl();
      const read = (path) =>
        fetch(base + "/api/v1" + path, {
          signal: AbortSignal.any([
            interrupt.signal,
            AbortSignal.timeout(5000),
          ]),
        });
      const health = await read("/health");
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { status: "ok" });
      const account = await read("/account");
      assert.equal(account.status, 401);
      assert.equal(account.headers.get("cache-control"), "no-store");
      console.log("Loopback API: health 200, anonymous account 401, no-store.");
    } finally {
      await app.close();
    }
  } catch {
    console.error("Local check failed: " + phase);
    process.exitCode = 1;
  } finally {
    try {
      const hasPostmaster =
        started &&
        (await access(join(data, "postmaster.pid")).then(
          () => true,
          () => false,
        ));
      if (hasPostmaster) {
        await run(
          join(pg, "pg_ctl"),
          ["-D", data, "-w", "-t", "15", "-m", "fast", "stop"],
          { lifecycle: true },
        );
      }
      await rm(root, { recursive: true });
    } catch {
      console.error(
        "Could not clean the privately owned local fixture: " + root,
      );
      process.exitCode = 1;
    }
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}

try {
  verifyLocalOnly();
  await check();
} catch (error) {
  if (
    error instanceof Error &&
    error.message.startsWith("Refusing local check:")
  ) {
    console.error(error.message);
  } else {
    console.error("Could not initialize the private local check.");
  }
  process.exitCode = 1;
}
