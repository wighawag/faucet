import { spawn, type ChildProcess } from "node:child_process";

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
  const child: ChildProcess = spawn("anvil", args, {
    detached: true,
    stdio: "ignore",
  });
  const url = `http://127.0.0.1:${options.port}`;
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => resolve()),
  );

  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      await rpc(url, "eth_chainId");
      break;
    } catch (err) {
      if (Date.now() > deadline || child.exitCode !== null) {
        process.kill(-child.pid!, "SIGKILL");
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
