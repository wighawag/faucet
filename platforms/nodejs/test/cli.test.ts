// The node cli's start up checks for CHAIN_FROM_NODE.
import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PORT_BASE, startAnvil } from "./anvil.js";
import { AMOUNT, FAUCET_KEY } from "./faucet.js";

const CLI = path.join(import.meta.dirname, "../src/cli.ts");
const TSX = path.join(import.meta.dirname, "../node_modules/.bin/tsx");
const FAUCET_PORT = PORT_BASE + 2;
const NODE_PORT = PORT_BASE + 3;

/**
 * Runs the cli until it prints that it is serving (or exits), then stops it.
 * Runs in an empty folder so no .env of this repo leaks in.
 */
async function runCli(
  env: Record<string, string>,
  dotenv?: string,
): Promise<{ output: string; exitCode: number | null; served: boolean }> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "faucet-cli-"));
  if (dotenv !== undefined) {
    fs.writeFileSync(path.join(cwd, ".env"), dotenv);
  }
  const child = spawn(
    TSX,
    [CLI, "--no-captcha", "--port", String(FAUCET_PORT)],
    {
      cwd,
      detached: true,
      env: {
        PATH: process.env.PATH,
        FAUCET_PRIVATE_KEY: FAUCET_KEY,
        ...env,
      },
    },
  );
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", (code) => resolve(code)),
  );
  const deadline = Date.now() + 20000;
  let served = false;
  while (Date.now() < deadline && child.exitCode === null) {
    if (output.includes("Server is running")) {
      served = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (child.exitCode === null) {
    process.kill(-child.pid!, "SIGTERM");
  }
  const exitCode = await exited;
  fs.rmSync(cwd, { recursive: true, force: true });
  return { output, exitCode, served };
}

describe("cli", () => {
  it("starts with a warning when the followed node is not up yet", async () => {
    const run = await runCli({
      CHAIN_FROM_NODE: `${AMOUNT}:http://127.0.0.1:${NODE_PORT}`,
    });
    expect(run.served).toBe(true);
    expect(run.output).toMatch(
      /WARNING: CHAIN_FROM_NODE: the node is not reachable yet/,
    );
  });

  it("names the id the followed node reports", async () => {
    const node = await startAnvil({
      port: NODE_PORT,
      chainId: 313370000000001,
    });
    try {
      const run = await runCli({ CHAIN_FROM_NODE: `${AMOUNT}:${node.url}` });
      expect(run.served).toBe(true);
      expect(run.output).toMatch(
        /CHAIN_FROM_NODE: following the node, which reports chain 313370000000001/,
      );
    } finally {
      await node.stop();
    }
  });

  it("stops on an env file ldenv refuses, naming it, with no stack", async () => {
    const run = await runCli({}, "ENV_EXTRA_FILES=ports.env\n");
    expect(run.served).toBe(false);
    expect(run.exitCode).toBe(1);
    expect(run.output).toMatch(/faucet: .*\.env: ENV_EXTRA_FILES is renamed/);
    expect(run.output).not.toMatch(/\n\s+at /);
  });

  it("refuses to start on a malformed CHAIN_FROM_NODE", async () => {
    const run = await runCli({ CHAIN_FROM_NODE: "http://127.0.0.1:1" });
    expect(run.served).toBe(false);
    expect(run.exitCode).toBe(1);
    expect(run.output).toMatch(/ERROR: CHAIN_FROM_NODE must be/);
  });

  // the dev stack's line (jolly-roger local-dev spec, Part 1), read by the
  // faucet's own ldenv when it is run directly, not under an outer ldenv
  const DB_LINE = 'DB="${STATE_DIR:+$STATE_DIR/faucet.db}"\n';

  it("keeps an in-memory db when STATE_DIR is empty", async () => {
    const run = await runCli({ STATE_DIR: "" }, DB_LINE);
    expect(run.served).toBe(true);
    expect(run.output).toMatch(/WARNING: using an in-memory database/);
  });

  it("uses STATE_DIR/faucet.db when STATE_DIR is set", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "faucet-state-"));
    try {
      const run = await runCli({ STATE_DIR: stateDir }, DB_LINE);
      expect(run.served).toBe(true);
      expect(run.output).not.toMatch(/in-memory database/);
      expect(fs.existsSync(path.join(stateDir, "faucet.db"))).toBe(true);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
