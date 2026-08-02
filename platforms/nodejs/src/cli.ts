#!/usr/bin/env node
import "named-logs-context";
import { createServer, setupDB, type Env } from "faucet-server-app";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { RemoteLibSQL } from "remote-sql-libsql";
import { createClient } from "@libsql/client";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { loadEnv } from "ldenv";

const __dirname = import.meta.dirname;

loadEnv({
  defaultEnvFile: path.join(__dirname, "../.env.default"),
});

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
    );

  program.parse(process.argv);

  type Options = {
    port?: string;
    captcha?: boolean;
  };

  const options: Options = program.opts();
  const port = options.port ? parseInt(options.port) : defaultPort;

  // Set DISABLE_CAPTCHA env var if --no-captcha flag is used
  if (options.captcha === false) {
    process.env.DISABLE_CAPTCHA = "true";
  }

  const env = process.env as NodeJSEnv;

  if (env.DISABLE_CAPTCHA === "true") {
    console.warn(
      `WARNING: captcha verification is DISABLED, anyone can drain this faucet. Never do this outside localhost.`,
    );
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

  serve({
    fetch: app.fetch,
    port,
  });

  console.log(`Server is running on http://localhost:${port}`);
}
main();
