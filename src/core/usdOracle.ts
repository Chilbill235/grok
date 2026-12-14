import { WSOL_MINT } from '../utils/pumpCurveMath.js';

const JUPITER_PRICE_V2 = 'https://api.jup.ag/price/v2';
const JUPITER_PRICE_V3 = 'https://api.jup.ag/price/v3';
const PYTH_HERMES =
  'https://hermes.pyth.network/v2/updates/price/latest?ids[]=0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';

interface PriceHit {
  usd: number;
  at: number;
}

/**
 * SOL/USD is the accounting unit for the whole floor, so it is polled on a
 * 2s cadence with a Pyth fallback, and served stale up to 15s.
 */
export class UsdOracle {
  private solUsd = 0;
  private solAt = 0;
  private solSource = 'none';
  private timer: NodeJS.Timeout | null = null;
  private readonly tokenCache = new Map<string, PriceHit>();
  private readonly apiKey = process.env.JUPITER_API_KEY?.trim() ?? '';
  private inFlight = false;

  start(): void {
    if (this.timer) return;
    void this.pollSol();
    this.timer = setInterval(() => void this.pollSol(), 2_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  getSolUsd(): number {
    return this.solUsd;
  }

  getSolSource(): string {
    return this.solSource;
  }

  getSolUpdatedAt(): number {
    return this.solAt;
  }

  isSolStale(maxAgeMs = 15_000): boolean {
    return this.solUsd <= 0 || Date.now() - this.solAt > maxAgeMs;
  }

  /** Treat the actual on-chain curve price as a floor for a token quote. */
  noteTokenPrice(mint: string, usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    this.tokenCache.set(mint, { usd, at: Date.now() });
  }

  cachedTokenUsd(mint: string, maxAgeMs = 10_000): number {
    const hit = this.tokenCache.get(mint);
    if (!hit) return 0;
    if (Date.now() - hit.at > maxAgeMs) return 0;
    return hit.usd;
  }

  async getTokenUsd(mint: string): Promise<number> {
    const cached = this.cachedTokenUsd(mint, 5_000);
    if (cached > 0) return cached;
    if (mint === WSOL_MINT) return this.solUsd;
    try {
      const prices = await this.fetchJupiterPrices([mint]);
      const usd = prices.get(mint) ?? 0;
      if (usd > 0) {
        this.tokenCache.set(mint, { usd, at: Date.now() });
        return usd;
      }
    } catch {
      /* fall back to cache below */
    }
    const stale = this.tokenCache.get(mint);
    return stale?.usd ?? 0;
  }

  /** Batch refresh for the watchlist. One HTTP call, many mints. */
  async refreshTokenPrices(mints: string[]): Promise<void> {
    const wanted = [...new Set(mints)].filter((m) => m && m !== WSOL_MINT);
    if (wanted.length === 0 || this.inFlight) return;
    this.inFlight = true;
    try {
      const prices = await this.fetchJupiterPrices(wanted.slice(0, 50));
      const now = Date.now();
      for (const [mint, usd] of prices) {
        if (usd > 0) this.tokenCache.set(mint, { usd, at: now });
      }
    } catch {
      /* keep last known prices */
    } finally {
      this.inFlight = false;
    }
  }

  private async pollSol(): Promise<void> {
    try {
      const prices = await this.fetchJupiterPrices([WSOL_MINT]);
      const usd = prices.get(WSOL_MINT) ?? 0;
      if (usd > 0) {
        this.solUsd = usd;
        this.solAt = Date.now();
        this.solSource = 'jupiter';
        return;
      }
      throw new Error('jupiter returned no SOL price');
    } catch {
      try {
        const usd = await this.fetchPythSol();
        if (usd > 0) {
          this.solUsd = usd;
          this.solAt = Date.now();
          this.solSource = 'pyth';
        }
      } catch {
        /* keep last known SOL price; staleness flag protects the buy path */
      }
    }
  }

  private async fetchJupiterPrices(mints: string[]): Promise<Map<string, number>> {
    const ids = mints.join(',');
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.apiKey) headers['x-api-key'] = this.apiKey;

    const tryUrls = [`${JUPITER_PRICE_V2}?ids=${ids}`, `${JUPITER_PRICE_V3}?ids=${ids}`];
    let lastErr: unknown = null;
    for (const url of tryUrls) {
      try {
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(4_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as Record<string, unknown>;
        return parseJupiter(body);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('jupiter price fetch failed');
  }

  private async fetchPythSol(): Promise<number> {
    const res = await fetch(PYTH_HERMES, { signal: AbortSignal.timeout(4_000) });
    if (!res.ok) throw new Error(`pyth HTTP ${res.status}`);
    const body = (await res.json()) as {
      parsed?: Array<{ price?: { price?: string; expo?: number } }>;
    };
    const entry = body.parsed?.[0]?.price;
    if (!entry?.price) throw new Error('pyth payload missing price');
    const raw = Number(entry.price);
    const expo = Number(entry.expo ?? 0);
    const usd = raw * 10 ** expo;
    if (!Number.isFinite(usd) || usd <= 0) throw new Error('pyth price invalid');
    return usd;
  }
}

/** Accepts both Jupiter v2 ({data:{mint:{price}}}) and v3 ({mint:{usdPrice}}). */
function parseJupiter(body: Record<string, unknown>): Map<string, number> {
  const out = new Map<string, number>();
  const data = (body.data ?? body) as Record<string, unknown>;
  for (const [mint, value] of Object.entries(data)) {
    if (value === null || typeof value !== 'object') continue;
    const node = value as Record<string, unknown>;
    const raw = node.usdPrice ?? node.price ?? node.usd;
    const usd = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : 0;
    if (Number.isFinite(usd) && usd > 0) out.set(mint, usd);
  }
  return out;
}
