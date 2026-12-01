import { createServer, setupDB, type Env } from "faucet-server-app";
import { RemoteLibSQL } from "remote-sql-libsql";
import { createClient, type Client } from "@libsql/client";
import { rpc } from "./anvil.js";

// anvil's first default account, funded on every fresh anvil node
export const FAUCET_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
export const FAUCET_ADDRESS = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";

export const AMOUNT = "10000000000000000";

export type Faucet = {
  db: Client;
  request(path: string, init?: RequestInit): Promise<Response>;
  claim(chainId: string | number, address: string): Promise<Response>;
  close(): void;
};

/**
 * The faucet's app as the node cli builds it (createServer over libsql), driven
 * in process. `dbUrl` is ':memory:' or 'file:<path>'.
 */
export async function startFaucet(
  env: Record<string, string>,
  dbUrl = ":memory:",
): Promise<Faucet> {
  const db = createClient({ url: dbUrl });
  const remoteSQL = new RemoteLibSQL(db);
  await setupDB(remoteSQL);
  const fullEnv = {
    DISABLE_CAPTCHA: "true",
    FAUCET_PRIVATE_KEY: FAUCET_KEY,
    ...env,
  } as Env;
  const app = createServer<Env>({
    getDB: () => remoteSQL,
    getEnv: () => fullEnv,
  });
  const request = async (path: string, init?: RequestInit) =>
    app.request(`http://localhost${path}`, init);
  return {
    db,
    request,
    claim(chainId, address) {
      return request("/api/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "x", chainId: String(chainId), address }),
      });
    },
    close() {
      if (!db.closed) {
        db.close();
      }
    },
  };
}

export function randomAddress(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

export async function txOf(
  url: string,
  hash: string,
): Promise<{ nonce: number; value: bigint; from: string }> {
  const tx = await rpc<{ nonce: string; value: string; from: string }>(
    url,
    "eth_getTransactionByHash",
    [hash],
  );
  return {
    nonce: Number(tx.nonce),
    value: BigInt(tx.value),
    from: tx.from,
  };
}

export async function genesisHash(url: string): Promise<string> {
  const block = await rpc<{ hash: string }>(url, "eth_getBlockByNumber", [
    "0x0",
    false,
  ]);
  return block.hash;
}
