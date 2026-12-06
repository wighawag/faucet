#!/usr/bin/env node
import "named-logs-context";
import {
  createServer,
  setupDB,
  checkConfig,
  probeFollowedChain,
  getArbitraryCallsMode,
  type Env,
} from "faucet-server-app";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { RemoteLibSQL } from "remote-sql-libsql";
import { createClient } from "@libsql/client";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { loadCliEnv } from "./env.js";

const __dirname = import.meta.dirname;

try {
  loadCliEnv();
} catch (err) {
  // an env file ldenv refuses: its message names the file
  console.error(`faucet: ${(err as Error).message}`);
  process.exit(1);
}

type NodeJSEnv = Env & {
  DB: string;
};

async function main() {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../package.json"), "utf-8"),
  );
  const program = new Command();

  const defaultPort = 34010;

  const binName =
    typeof pkg.bin === "object" ? Object.keys(pkg.bin)[0] : pkg.name;
  program
    .name(binName)
    .version(pkg.version)
    .usage(`${binName} [--port ${defaultPort}]`)
    .description("a server that gives token, protected by captcha")
    .option("-p, --port <port>")
    .option(
      "--no-captcha",
      "Disable captcha verification (for localhost development)",
    )
    .option(
      "--arbitrary-calls <mode>",
      "Let callers choose what the faucet signs: 'off' (default), 'allowlist' or 'unrestricted'. A flag rather than an env var so it cannot follow you into a deployment",
    )
    .option(
      "--dev",
      "Development mode: include the cause and stack of unhandled errors in api responses",
    )
    .option(
      "--host <host>",
      "Interface to bind. Defaults to every interface, except when captcha is disabled AND arbitrary calls are unrestricted, which binds localhost only",
    );

  program.parse(process.argv);

  type Options = {
    port?: string;
    captcha?: boolean;
    arbitraryCalls?: string;
    dev?: boolean;
    host?: string;
  };

  const options: Options = program.opts();
  const port = options.port ? parseInt(options.port) : defaultPort;

  // Set DISABLE_CAPTCHA env var if --no-captcha flag is used
  if (options.captcha === false) {
    process.env.DISABLE_CAPTCHA = "true";
  }

  if (options.arbitraryCalls !== undefined) {
    process.env.ENABLE_ARBITRARY_CALLS = options.arbitraryCalls;
  }

  if (options.dev) {
    process.env.DEV = "true";
  }

  const env = process.env as NodeJSEnv;

  if (env.DISABLE_CAPTCHA === "true") {
    console.warn(
      `WARNING: captcha verification is DISABLED, anyone can drain this faucet. Never do this outside localhost.`,
    );
  }

  // A broken configuration must stop the server rather than be discovered one
  // failed claim at a time, all the more so for the limits that decide how fast
  // the faucet can be drained.
  const issues = checkConfig(env);
  for (const line of issues.info) {
    console.log(line);
  }
  for (const warning of issues.warnings) {
    console.warn(`WARNING: ${warning}`);
  }
  if (issues.errors.length > 0) {
    for (const error of issues.errors) {
      console.error(`ERROR: ${error}`);
    }
    process.exit(1);
  }

  const followed = await probeFollowedChain(env);
  for (const line of followed.info) {
    console.log(line);
  }
  for (const warning of followed.warnings) {
    console.warn(`WARNING: ${warning}`);
  }

  const db = env.DB || ":memory:";

  // libsql wants a url: accept a plain file path too (DB=./faucet.db)
  const dbUrl =
    db === ":memory:" || db.includes("://") || db.startsWith("file:")
      ? db
      : `file:${db}`;

  const client = createClient({
    url: dbUrl,
  });
  const remoteSQL = new RemoteLibSQL(client);

  // rate limiting, captcha replay protection and nonce serialisation all need
  // these tables, and they are cheap to (re)create on every boot
  await setupDB(remoteSQL);

  if (db === ":memory:") {
    console.warn(
      `WARNING: using an in-memory database, every rate limit is forgotten on restart. Set DB to a file path (DB=./faucet.db) or a libsql url for a public deployment.`,
    );
  }

  // Create server app (includes API routes under /api)
  const app = createServer<NodeJSEnv>({
    getDB: () => remoteSQL,
    getEnv: () => env,
  });

  // Serve static files if directory exists
  const staticDir = path.join(__dirname, "../static");
  if (fs.existsSync(staticDir)) {
    // Serve static assets
    app.use("/*", serveStatic({ root: staticDir }));

    // Fallback to index.html for SPA (any request that didn't match static files)
    app.get("*", serveStatic({ root: staticDir, path: "/index.html" }));
  }

  // An unrestricted executor with no captcha has nothing in front of it, and
  // the default bind is every interface, so it would be reachable from the
  // whole network. Bind localhost instead unless the operator says otherwise.
  // Only this brand new combination changes, so no existing setup moves.
  const callsMode = getArbitraryCallsMode(env);
  const unmetered =
    env.DISABLE_CAPTCHA === "true" &&
    callsMode.status === "ok" &&
    callsMode.mode === "unrestricted";
  const hostname = options.host ?? (unmetered ? "127.0.0.1" : undefined);
  if (unmetered && hostname === "127.0.0.1" && options.host === undefined) {
    console.warn(
      `WARNING: binding 127.0.0.1 only, because an unrestricted executor with no captcha must not be reachable from the network. Pass --host 0.0.0.0 to override.`,
    );
  }

  serve({
    fetch: app.fetch,
    port,
    ...(hostname ? { hostname } : {}),
  });

  console.log(
    `Server is running on http://${hostname ?? "localhost"}:${port}${
      hostname ? "" : " (bound to every interface)"
    }`,
  );
}
main();
