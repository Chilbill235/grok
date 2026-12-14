import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DB_PATH } from './paths.js';
import type { DeathCertificate, EquityPoint, TradeRecord } from './types.js';

/** Minimal surface the bots and GUI need. */
export interface TradeStore {
  readonly mode: 'sqlite' | 'jsonl';
  insertTrade(trade: TradeRecord): void;
  setRealizedPnl(id: string, pnlUsd: number): void;
  insertEquity(point: EquityPoint): void;
  insertBlocked(mint: string, symbol: string, reason: string): void;
  blockedRecently(symbol: string, windowMs: number): string | null;
  insertDeath(certificate: DeathCertificate): void;
  recentTrades(limit?: number): TradeRecord[];
  allTrades(): TradeRecord[];
  recentEquity(limit?: number): EquityPoint[];
  close(): void;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

class SqliteStore implements TradeStore {
  readonly mode = 'sqlite' as const;
  private readonly db: any;

  constructor(DatabaseSync: any, file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS trades (
        id TEXT PRIMARY KEY, ts INTEGER NOT NULL, iso TEXT, mint TEXT, symbol TEXT,
        side TEXT, reason TEXT, token_amount REAL, sol_amount REAL, price_usd REAL,
        value_usd REAL, realized_pnl_usd REAL, fee_usd REAL, signature TEXT,
        status TEXT, error TEXT
      );
      CREATE TABLE IF NOT EXISTS equity_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
        equity_usd REAL NOT NULL, floor_usd REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blocked_scams (
        mint TEXT PRIMARY KEY, symbol TEXT, reason TEXT, ts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS death_certificates (
        id TEXT PRIMARY KEY, ts INTEGER NOT NULL, iso TEXT, cause TEXT,
        final_equity_usd REAL, total_lost_usd REAL, payload TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_trades_ts ON trades(ts);
      CREATE INDEX IF NOT EXISTS idx_blocked_symbol ON blocked_scams(symbol);
    `);
  }

  insertTrade(t: TradeRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO trades
         (id, ts, iso, mint, symbol, side, reason, token_amount, sol_amount, price_usd,
          value_usd, realized_pnl_usd, fee_usd, signature, status, error)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        t.id, t.ts, t.iso, t.mint, t.symbol, t.side, t.reason, t.tokenAmount, t.solAmount,
        t.priceUsd, t.valueUsd, t.realizedPnlUsd, t.feeUsd, t.signature, t.status, t.error ?? null,
      );
  }

  setRealizedPnl(id: string, pnlUsd: number): void {
    this.db.prepare('UPDATE trades SET realized_pnl_usd = ? WHERE id = ?').run(pnlUsd, id);
  }

  insertEquity(p: EquityPoint): void {
    this.db.prepare('INSERT INTO equity_snapshots (ts, equity_usd, floor_usd) VALUES (?,?,?)').run(
      p.ts, p.equityUsd, p.floorUsd,
    );
  }

  insertBlocked(mint: string, symbol: string, reason: string): void {
    this.db
      .prepare('INSERT OR REPLACE INTO blocked_scams (mint, symbol, reason, ts) VALUES (?,?,?,?)')
      .run(mint, symbol, reason, Date.now());
  }

  blockedRecently(symbol: string, windowMs: number): string | null {
    const row = this.db
      .prepare('SELECT reason FROM blocked_scams WHERE symbol = ? AND ts >= ? ORDER BY ts DESC LIMIT 1')
      .get(symbol, Date.now() - windowMs) as { reason?: string } | undefined;
    return row?.reason ?? null;
  }

  insertDeath(c: DeathCertificate): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO death_certificates (id, ts, iso, cause, final_equity_usd, total_lost_usd, payload) VALUES (?,?,?,?,?,?,?)',
      )
      .run(c.id, c.ts, c.iso, c.cause, c.finalEquityUsd, c.totalLostUsd, JSON.stringify(c));
  }

  recentTrades(limit = 200): TradeRecord[] {
    return this.db.prepare('SELECT * FROM trades ORDER BY ts DESC LIMIT ?').all(limit).map(rowToTrade);
  }

  allTrades(): TradeRecord[] {
    return this.db.prepare('SELECT * FROM trades ORDER BY ts ASC').all().map(rowToTrade);
  }

  recentEquity(limit = 600): EquityPoint[] {
    return this.db
      .prepare('SELECT ts, equity_usd, floor_usd FROM equity_snapshots ORDER BY ts DESC LIMIT ?')
      .all(limit)
      .map((r: any) => ({ ts: Number(r.ts), equityUsd: Number(r.equity_usd), floorUsd: Number(r.floor_usd) }))
      .reverse();
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}

class JsonlStore implements TradeStore {
  readonly mode = 'jsonl' as const;
  private readonly tradeFile: string;
  private readonly equityFile: string;
  private readonly blockedFile: string;
  private readonly deathFile: string;
  private trades: TradeRecord[] = [];

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.tradeFile = path.join(dir, 'trades.jsonl');
    this.equityFile = path.join(dir, 'equity.jsonl');
    this.blockedFile = path.join(dir, 'blocked.jsonl');
    this.deathFile = path.join(dir, 'death.jsonl');
    if (fs.existsSync(this.tradeFile)) {
      for (const line of fs.readFileSync(this.tradeFile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          this.trades.push(JSON.parse(line) as TradeRecord);
        } catch {
          /* skip a torn line */
        }
      }
    }
  }

  private append(file: string, value: unknown): void {
    fs.appendFileSync(file, `${JSON.stringify(value)}\n`, 'utf8');
  }

  insertTrade(t: TradeRecord): void {
    this.trades.push(t);
    this.append(this.tradeFile, t);
  }

  setRealizedPnl(id: string, pnlUsd: number): void {
    const target = this.trades.find((t) => t.id === id);
    if (target) target.realizedPnlUsd = pnlUsd;
    const updated = this.trades.filter((t) => t.id === id);
    for (const t of updated) this.append(this.tradeFile, t);
  }

  insertEquity(p: EquityPoint): void {
    this.append(this.equityFile, p);
  }

  insertBlocked(mint: string, symbol: string, reason: string): void {
    this.append(this.blockedFile, { mint, symbol, reason, ts: Date.now() });
  }

  blockedRecently(symbol: string, windowMs: number): string | null {
    if (!fs.existsSync(this.blockedFile)) return null;
    const cutoff = Date.now() - windowMs;
    const lines = fs.readFileSync(this.blockedFile, 'utf8').trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line) continue;
      try {
        const row = JSON.parse(line) as { symbol?: string; reason?: string; ts?: number };
        if (row.symbol === symbol && (row.ts ?? 0) >= cutoff) return row.reason ?? 'blocked';
      } catch {
        /* skip */
      }
    }
    return null;
  }

  insertDeath(c: DeathCertificate): void {
    this.append(this.deathFile, c);
  }

  recentTrades(limit = 200): TradeRecord[] {
    return this.trades.slice(-limit).reverse();
  }

  allTrades(): TradeRecord[] {
    return [...this.trades];
  }

  recentEquity(limit = 600): EquityPoint[] {
    if (!fs.existsSync(this.equityFile)) return [];
    const lines = fs.readFileSync(this.equityFile, 'utf8').trim().split('\n').filter(Boolean);
    return lines
      .slice(-limit)
      .map((l) => JSON.parse(l) as EquityPoint)
      .filter((p) => Number.isFinite(p.equityUsd));
  }

  close(): void {
    /* nothing to flush: appends are synchronous */
  }
}

function rowToTrade(r: any): TradeRecord {
  return {
    id: String(r.id),
    ts: Number(r.ts),
    iso: String(r.iso ?? ''),
    mint: String(r.mint ?? ''),
    symbol: String(r.symbol ?? ''),
    side: r.side === 'SELL' ? 'SELL' : 'BUY',
    reason: String(r.reason ?? ''),
    tokenAmount: Number(r.token_amount ?? 0),
    solAmount: Number(r.sol_amount ?? 0),
    priceUsd: Number(r.price_usd ?? 0),
    valueUsd: Number(r.value_usd ?? 0),
    realizedPnlUsd: r.realized_pnl_usd === null ? null : Number(r.realized_pnl_usd),
    feeUsd: Number(r.fee_usd ?? 0),
    signature: r.signature ?? null,
    status: r.status ?? 'CONFIRMED',
    error: r.error ?? undefined,
  };
}

export async function openPersistence(): Promise<TradeStore> {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    const mod: any = await import('node:sqlite' as string);
    if (mod?.DatabaseSync) {
      const store = new SqliteStore(mod.DatabaseSync, DB_PATH);
      console.log(`[db] sqlite ready at ${DB_PATH}`);
      return store;
    }
  } catch (err) {
    console.warn(`[db] node:sqlite unavailable (${(err as Error).message}); using JSONL fallback`);
  }
  const store = new JsonlStore(DATA_DIR);
  console.log(`[db] JSONL store ready in ${DATA_DIR}`);
  return store;
}
