import { Connection, PublicKey, VersionedTransaction } from '@solana/web3.js';

interface Endpoint {
  url: string;
  conn: Connection;
  latencyMs: number;
  failures: number;
  cooldownUntil: number;
}

interface CachedBlockhash {
  blockhash: string;
  lastValidBlockHeight: number;
  fetchedAt: number;
}

const RETRYABLE = /429|503|502|504|ETIMEDOUT|ECONNRESET|ENOTFOUND|fetch failed|timeout/i;

/**
 * Multi-endpoint RPC pool with failover, exponential backoff and a cached
 * blockhash so buy/sell paths do not pay an extra round trip.
 */
export class RpcManager {
  private readonly endpoints: Endpoint[];
  private cursor = 0;
  private blockhash: CachedBlockhash | null = null;
  lastLatencyMs = 0;
  lastError: string | null = null;

  constructor(urls: string[]) {
    const unique = [...new Set(urls.map((u) => u.trim()).filter(Boolean))];
    if (unique.length === 0) unique.push('https://api.mainnet-beta.solana.com');
    this.endpoints = unique.map((url) => ({
      url,
      conn: new Connection(url, { commitment: 'confirmed', disableRetryOnRateLimit: true }),
      latencyMs: 250,
      failures: 0,
      cooldownUntil: 0,
    }));
  }

  get endpointCount(): number {
    return this.endpoints.length;
  }

  private pick(): Endpoint {
    const now = Date.now();
    const healthy = this.endpoints.filter((e) => e.cooldownUntil <= now);
    const pool = healthy.length > 0 ? healthy : this.endpoints;
    const sorted = [...pool].sort((a, b) => a.latencyMs - b.latencyMs);
    const pick = sorted[this.cursor % sorted.length];
    this.cursor += 1;
    return pick;
  }

  private penalize(endpoint: Endpoint, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    if (RETRYABLE.test(message)) {
      endpoint.failures += 1;
      // A 429 means the provider already told us to slow down: rest longer.
      const rateLimited = /429|rate limit/i.test(message);
      const base = rateLimited ? 1_500 : 500;
      const ceiling = rateLimited ? 30_000 : 15_000;
      const backoff = Math.min(ceiling, base * 2 ** Math.min(endpoint.failures, 5));
      endpoint.cooldownUntil = Date.now() + backoff + Math.floor(Math.random() * 250);
    }
    endpoint.latencyMs = Math.min(5_000, endpoint.latencyMs + 150);
    this.lastError = message;
  }

  /** Wait for the first endpoint to leave cooldown instead of hammering a rate limit. */
  private async waitForCooldown(): Promise<void> {
    const now = Date.now();
    if (this.endpoints.some((e) => e.cooldownUntil <= now)) return;
    const soonest = Math.min(...this.endpoints.map((e) => e.cooldownUntil));
    const waitMs = Math.max(0, Math.min(soonest - now, 2_000));
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  /** Run one RPC call against the healthiest endpoint, failing over on error. */
  async call<T>(label: string, fn: (conn: Connection) => Promise<T>): Promise<T> {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < Math.max(2, this.endpoints.length); attempt += 1) {
      await this.waitForCooldown();
      const endpoint = this.pick();
      const started = Date.now();
      try {
        const result = await fn(endpoint.conn);
        const elapsed = Date.now() - started;
        endpoint.latencyMs = endpoint.latencyMs * 0.7 + elapsed * 0.3;
        endpoint.failures = 0;
        this.lastLatencyMs = Math.round(endpoint.latencyMs);
        return result;
      } catch (err) {
        lastErr = err;
        this.penalize(endpoint, err);
        if (!RETRYABLE.test(err instanceof Error ? err.message : String(err))) break;
      }
    }
    this.lastLatencyMs = Math.round(this.endpoints.reduce((s, e) => s + e.latencyMs, 0) / this.endpoints.length);
    throw new Error(`RPC ${label} failed: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
  }

  connection(): Connection {
    return this.pick().conn;
  }

  async getLatestBlockhashCached(maxAgeMs = 20_000): Promise<CachedBlockhash> {
    if (this.blockhash && Date.now() - this.blockhash.fetchedAt < maxAgeMs) return this.blockhash;
    const fresh = await this.call('getLatestBlockhash', (c) => c.getLatestBlockhash('confirmed'));
    this.blockhash = {
      blockhash: fresh.blockhash,
      lastValidBlockHeight: fresh.lastValidBlockHeight,
      fetchedAt: Date.now(),
    };
    return this.blockhash;
  }

  async sendRawTransaction(raw: Uint8Array, skipPreflight = false): Promise<string> {
    return this.call('sendRawTransaction', (c) =>
      c.sendRawTransaction(raw, { skipPreflight, maxRetries: 3, preflightCommitment: 'confirmed' }),
    );
  }

  async getBalance(owner: PublicKey): Promise<number> {
    return this.call('getBalance', (c) => c.getBalance(owner, 'confirmed'));
  }

  async getParsedTransaction(signature: string) {
    return this.call('getParsedTransaction', (c) =>
      c.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' }),
    );
  }

  async simulateTransaction(tx: VersionedTransaction) {
    return this.call('simulateTransaction', (c) =>
      c.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: false }),
    );
  }
}
