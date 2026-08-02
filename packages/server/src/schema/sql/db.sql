CREATE TABLE IF NOT EXISTS Claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chain_id TEXT NOT NULL,
    address TEXT NOT NULL,
    ip TEXT NOT NULL DEFAULT '',
    amount TEXT NOT NULL,
    tx_hash TEXT,
    claimed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_claims_address ON Claims (chain_id, address, claimed_at);

CREATE INDEX IF NOT EXISTS idx_claims_ip ON Claims (chain_id, ip, claimed_at);

CREATE TABLE IF NOT EXISTS ChainLocks (
    chain_id TEXT PRIMARY KEY,
    locked_until INTEGER NOT NULL DEFAULT 0,
    last_nonce INTEGER
);

CREATE TABLE IF NOT EXISTS UsedTokens (
    token_hash TEXT PRIMARY KEY,
    used_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_used_tokens_used_at ON UsedTokens (used_at);
