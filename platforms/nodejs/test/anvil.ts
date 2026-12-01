import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";

// Ports this suite may bind. Kept out of the usual 8545 / 8546 so a running
// dev stack is never touched; override with FAUCET_TEST_PORT_BASE.
export const PORT_BASE = Number(process.env.FAUCET_TEST_PORT_BASE ?? 8650);

export type Anvil = {
  url: string;
  port: number;
  stop(): Promise<void>;
};

export async function rpc<T = unknown>(
  url: string,
  method: string,
  params: unknown[] = [],
): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(5000),
  });
  const json = (await response.json()) as {
    result?: T;
    error?: { message: string };
  };
  if (json.error) {
    throw new Error(json.error.message);
  }
  return json.result as T;
}

/**
 * Starts an anvil node in its own process group and waits until it answers.
 * `stateFile` makes it persistent: anvil loads it on start and writes it back
 * on exit, so a restart keeps the chain (same genesis).
 */
export async function startAnvil(options: {
  port: number;
  chainId: number;
  stateFile?: string;
}): Promise<Anvil> {
  const args = [
    "--port",
    String(options.port),
    "--chain-id",
    String(options.chainId),
    "--silent",
  ];
  if (options.stateFile) {
    args.push("--state", options.stateFile);
  }
  // detached: its own process group, stopped as a group below. If vitest
  // itself is killed the node survives; `pkill -f "anvil --port 865"` cleans up.
  const child: ChildProcess = spawn("anvil", args, {
    detached: true,
    stdio: "ignore",
  });
  let spawnError: Error | undefined;
  child.once("error", (err) => {
    spawnError = err;
  });
  const url = `http://127.0.0.1:${options.port}`;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });

  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      await rpc(url, "eth_chainId");
      break;
    } catch (err) {
      if (spawnError) {
        throw new Error(
          `could not run anvil (${spawnError.message}): install foundry, https://getfoundry.sh`,
        );
      }
      if (Date.now() > deadline || child.exitCode !== null) {
        if (child.exitCode === null) {
          process.kill(-child.pid!, "SIGKILL");
        }
        throw new Error(`anvil did not start on port ${options.port}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  return {
    url,
    port: options.port,
    async stop() {
      if (child.exitCode === null) {
        // SIGTERM lets anvil write its state file before exiting
        process.kill(-child.pid!, "SIGTERM");
        await Promise.race([
          exited,
          new Promise((resolve) => setTimeout(resolve, 5000)),
        ]);
        if (child.exitCode === null) {
          process.kill(-child.pid!, "SIGKILL");
          await exited;
        }
      }
    },
  };
}

/**
 * A JSON-RPC pass-through that records every method it forwards, to prove
 * which calls the faucet makes (and does not make).
 */
export async function startRecordingProxy(options: {
  port: number;
  target: string;
}): Promise<{
  url: string;
  calls: { method: string; params: unknown[] }[];
  stop(): Promise<void>;
}> {
  const calls: { method: string; params: unknown[] }[] = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
    }
    const parsed = JSON.parse(body);
    for (const call of Array.isArray(parsed) ? parsed : [parsed]) {
      calls.push({ method: call.method, params: call.params ?? [] });
    }
    const response = await fetch(options.target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(await response.text());
  });
  await new Promise<void>((resolve) =>
    server.listen(options.port, "127.0.0.1", resolve),
  );
  return {
    url: `http://127.0.0.1:${options.port}`,
    calls,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
