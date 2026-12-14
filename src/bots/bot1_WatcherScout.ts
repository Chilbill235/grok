import WebSocket from 'ws';
import { PublicKey } from '@solana/web3.js';
import type { BotState, LogLevel, TokenCandidate, TradeTick } from '../core/types.js';
import type { ConfigManager } from '../core/configManager.js';
import type { UsdOracle } from '../core/usdOracle.js';
import type { RpcManager } from '../utils/rpcManager.js';
import { decodeBondingCurve, deriveBondingCurvePda, graduationPct, marketCapUsd } from '../utils/pumpCurveMath.js';
import { eventBus } from '../core/eventBus.js';
import { swarm } from '../core/swarmState.js';

interface ScoutDeps {
  config: ConfigManager;
  oracle: UsdOracle;
  rpc: RpcManager;
  submitForAudit: (candidate: TokenCandidate) => void;
}

interface PumpPortalMessage {
  mint?: string;
  txType?: string;
  traderPublicKey?: string;
  name?: string;
  symbol?: string;
  uri?: string;
  initialBuy?: number;
  marketCapSol?: number;
  vSolInBondingCurve?: number;
  vTokensInBondingCurve?: number;
  tokenAmount?: number;
  solAmount?: number;
  pool?: string;
  message?: string;
  errors?: string;
}

const MAX_WATCHLIST = 60;
const TICK_WINDOW_MS = 300_000;

export class WatcherScout {
  readonly key = 'BOT1' as const;
  readonly name = 'WATCHER-SCOUT';
  readonly role = 'Discovery & FOMO radar';
  state: BotState = 'BOOTING';
  headline = 'Booting Pump.fun radar';

  private readonly config: ConfigManager;
  private readonly oracle: UsdOracle;
  private readonly rpc: RpcManager;
  private readonly submitForAudit: (candidate: TokenCandidate) => void;

  private ws: WebSocket | null = null;
  private disposed = false;
  private attempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private dexTimer: NodeJS.Timeout | null = null;
  private radarTimer: NodeJS.Timeout | null = null;
  private curveTimer: NodeJS.Timeout | null = null;
  private opsTimer: NodeJS.Timeout | null = null;

  private lastPong = Date.now();
  private lastMessageAt = Date.now();
  private ticksProcessed = 0;
  private opsPerSec = 0;
  private readonly watchlist = new Map<string, TokenCandidate>();
  private readonly ticks = new Map<string, TradeTick[]>();
  private readonly lastVSol = new Map<string, number>();
  private readonly subscribed = new Set<string>();
  private readonly logGate = new Map<string, number>();
  private readonly auditGate = new Map<string, number>();
  private lastDexPoll = 0;
  private lastDexError = 0;
  private curveCursor = 0;
  private tradeStreamEnabled = true;
  private tradeStreamRefused = false;
  private warnedNoTradeStream = false;
  private pumpPortalNotice = '';
  private tradeRetryTimer: NodeJS.Timeout | null = null;

  constructor(deps: ScoutDeps) {
    this.config = deps.config;
    this.oracle = deps.oracle;
    this.rpc = deps.rpc;
    this.submitForAudit = deps.submitForAudit;
  }

  start(): void {
    if (this.disposed) return;
    this.setState('WATCHING', 'Connecting to PumpPortal live stream');
    this.connect();
    this.heartbeatTimer = setInterval(() => this.heartbeat(), 15_000);
    this.dexTimer = setInterval(() => void this.pollDexScreener(), 6_000);
    this.radarTimer = setInterval(() => this.emitRadar(), 500);
    this.curveTimer = setInterval(() => void this.refreshCurves(), 8_000);
    this.tradeRetryTimer = setInterval(() => this.retryTradeStream(), 300_000);
    this.opsTimer = setInterval(() => {
      this.opsPerSec = this.ticksProcessed;
      this.ticksProcessed = 0;
      this.emitStatus();
    }, 1_000);
  }

  stop(): void {
    this.disposed = true;
    for (const t of [
      this.reconnectTimer,
      this.heartbeatTimer,
      this.dexTimer,
      this.radarTimer,
      this.curveTimer,
      this.opsTimer,
      this.tradeRetryTimer,
    ]) {
      if (t) clearInterval(t);
      if (t) clearTimeout(t);
    }
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.dexTimer = null;
    this.radarTimer = null;
    this.curveTimer = null;
    this.opsTimer = null;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
    this.setState('TERMINATED', 'Radar offline');
  }

  isTradeStreamEnabled(): boolean {
    return this.tradeStreamEnabled;
  }

  getRadar(): TokenCandidate[] {
    return [...this.watchlist.values()]
      .sort((a, b) => b.fomoScore - a.fomoScore)
      .slice(0, 40)
      .map((c) => ({ ...c }));
  }

  getCandidate(mint: string): TokenCandidate | null {
    const c = this.watchlist.get(mint);
    return c ? { ...c } : null;
  }

  updateAudit(mint: string, status: TokenCandidate['auditStatus'], reason?: string, passedChecks?: number): void {
    const candidate = this.watchlist.get(mint);
    if (!candidate) return;
    candidate.auditStatus = status;
    candidate.auditReason = reason;
    candidate.auditPassedChecks = passedChecks;
    if (status === 'PASS') this.setState('WATCHING', `$${candidate.symbol} cleared all 9 checks`);
  }

  /** Manual / force-buy injection: enrich from DexScreener and the curve. */
  async addManualMint(mint: string): Promise<TokenCandidate | null> {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return null;
    const existing = this.watchlist.get(mint);
    if (existing) return { ...existing };
    const now = Date.now();
    const candidate: TokenCandidate = {
      mint,
      symbol: 'UNKNOWN',
      name: 'Manual token',
      creator: '',
      creatorInitialBuySol: 0,
      createdAt: now,
      ageSeconds: 0,
      graduated: false,
      priceSol: 0,
      priceUsd: 0,
      marketCapUsd: 0,
      liquidityUsd: 0,
      bondingCurvePct: 0,
      fomoScore: 0,
      txPerMinute: 0,
      velocityAcceleration: 0,
      uniqueBuyers5m: 0,
      buySellRatio: 0,
      buys5m: 0,
      sells5m: 0,
      lastTradeTs: 0,
      auditStatus: 'PENDING',
      watched: true,
      source: 'manual',
    };
    const dex = await this.fetchDexScreener(mint);
    if (dex) {
      candidate.symbol = dex.symbol || candidate.symbol;
      candidate.name = dex.name || candidate.name;
      candidate.liquidityUsd = dex.liquidityUsd;
      candidate.marketCapUsd = dex.marketCapUsd;
      candidate.graduated = dex.graduated;
      if (dex.createdAt) candidate.createdAt = dex.createdAt;
    }
    await this.refreshOneCurve(candidate);
    candidate.ageSeconds = Math.max(0, (now - candidate.createdAt) / 1000);
    this.watchlist.set(mint, candidate);
    this.subscribeTokenTrades(mint);
    this.log('INFO', `Manual add $${candidate.symbol} (${mint.slice(0, 6)}...) queued for audit`, mint);
    return { ...candidate };
  }

  /** Called when the token disappears from the wallet, to free stream slots. */
  dropMint(mint: string): void {
    this.watchlist.delete(mint);
    this.ticks.delete(mint);
    this.lastVSol.delete(mint);
    this.unsubscribeTokenTrades(mint);
  }

  /* ------------------------------------------------------------ websocket */

  private connect(): void {
    if (this.disposed) return;
    const apiKey = process.env.PUMPPORTAL_API_KEY?.trim();
    const url = apiKey ? `wss://pumpportal.fun/api/data?api-key=${encodeURIComponent(apiKey)}` : 'wss://pumpportal.fun/api/data';
    let socket: WebSocket;
    try {
      socket = new WebSocket(url, { handshakeTimeout: 10_000 });
    } catch (err) {
      this.scheduleReconnect(`socket create failed: ${(err as Error).message}`);
      return;
    }
    this.ws = socket;
    this.lastPong = Date.now();
    this.lastMessageAt = Date.now();

    socket.on('open', () => {
      this.attempt = 0;
      this.setState('WATCHING', 'PumpPortal stream live');
      this.log('INFO', 'PumpPortal WebSocket connected. Subscribing to new tokens and migrations.');
      this.sendRaw({ method: 'subscribeNewToken' });
      this.sendRaw({ method: 'subscribeMigration' });
      for (const mint of this.watchlist.keys()) this.subscribeTokenTrades(mint);
    });

    socket.on('message', (data) => this.handleMessage(data));
    socket.on('pong', () => {
      this.lastPong = Date.now();
    });
    socket.on('error', (err) => {
      this.log('WARN', `PumpPortal socket error: ${err.message}`);
    });
    socket.on('close', () => {
      if (this.disposed) return;
      this.scheduleReconnect('PumpPortal stream closed');
    });
  }

  private scheduleReconnect(reason: string): void {
    if (this.disposed) return;
    this.attempt += 1;
    const base = Math.min(15_000, 1_000 * 2 ** Math.min(this.attempt - 1, 4));
    const delay = base + Math.floor(Math.random() * 400);
    this.setState('WATCHING', `Reconnecting in ${Math.round(delay / 1000)}s`);
    this.log('WARN', `${reason}. Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this.attempt}).`);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private heartbeat(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    // PumpPortal rejects a JSON {"method":"ping"} with "Invalid message",
    // so liveness uses the WebSocket protocol ping/pong frames instead.
    const silentMs = Date.now() - Math.max(this.lastPong, this.lastMessageAt);
    if (silentMs > 90_000) {
      this.log('WARN', 'PumpPortal heartbeat lost for 90s, forcing reconnect');
      try {
        this.ws.terminate();
      } catch {
        /* ignore */
      }
      return;
    }
    try {
      this.ws.ping();
      this.ws.ping();
    } catch {
      /* next close handler reconnects */
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      /* ignore */
    }
  }

  /** Reconnects every 5 minutes so a funded PumpPortal wallet can turn the stream on. */
  private retryTradeStream(): void {
    if (this.disposed || !this.tradeStreamRefused) return;
    if (!process.env.PUMPPORTAL_API_KEY?.trim()) return;
    this.tradeStreamRefused = false;
    this.warnedNoTradeStream = false;
    this.log('INFO', 'Rechecking the PumpPortal trade stream and the linked wallet balance.');
    try {
      this.ws?.close();
    } catch {
      /* the close handler reconnects */
    }
  }

  private subscribeTokenTrades(mint: string): void {
    if (this.tradeStreamRefused) return;
    if (this.subscribed.has(mint)) return;
    this.subscribed.add(mint);
    this.sendRaw({ method: 'subscribeTokenTrade', keys: [mint] });
  }

  /**
   * PumpPortal accepts only the four subscribe methods, so an unsubscribe
   * message is rejected as invalid. Free the slot locally instead; the server
   * subscription ends when the socket closes.
   */
  private unsubscribeTokenTrades(mint: string): void {
    this.subscribed.delete(mint);
  }

  /* -------------------------------------------------------------- messages */

  private handleMessage(data: WebSocket.RawData): void {
    this.lastMessageAt = Date.now();
    let msg: PumpPortalMessage;
    try {
      msg = JSON.parse(data.toString()) as PumpPortalMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.errors) {
      const notice = String(msg.errors);
      if (notice !== this.pumpPortalNotice) {
        this.pumpPortalNotice = notice;
        this.log('WARN', `PumpPortal notice: ${notice}`);
      }
    }
    if (msg.message) {
      const text = String(msg.message);
      if (/only available when connecting with|api[- ]?key/i.test(text)) {
        this.tradeStreamEnabled = false;
        this.subscribed.clear();
        this.tradeStreamRefused = true;
        if (!this.warnedNoTradeStream) {
          this.warnedNoTradeStream = true;
          const hasKey = !!process.env.PUMPPORTAL_API_KEY?.trim();
          // PumpPortal answers "Minimum balance not met" when the key is valid
          // but its linked wallet is under the 0.02 SOL floor.
          const unfunded = /minimum balance|0\.02 SOL/i.test(`${this.pumpPortalNotice} ${text}`);
          if (hasKey && unfunded) {
            this.log(
              'ERROR',
              'PumpPortal accepted your API key, but the wallet linked to that key holds less than 0.02 SOL. Send SOL to the linked wallet shown at pumpportal.fun/trading-api/setup, then restart. New launches keep streaming; FOMO scoring and auto-audit stay paused.',
            );
            this.setState('WATCHING', 'New launch feed live · PumpPortal linked wallet needs 0.02 SOL');
          } else if (hasKey) {
            this.log(
              'ERROR',
              `PumpPortal refused per-token trade streams for PUMPPORTAL_API_KEY. Server said: ${text}. Check the key and the SOL balance of its linked wallet, then restart.`,
            );
            this.setState('WATCHING', 'New launch feed live · trade stream refused for this key');
          } else {
            this.log(
              'ERROR',
              'PumpPortal refused per-token trade streams: PUMPPORTAL_API_KEY is not set. Discovery of new launches continues, but FOMO scoring and auto-audit are paused until you set the key in .env and restart.',
            );
            this.setState('WATCHING', 'New launch feed live · trade stream needs PUMPPORTAL_API_KEY');
          }
        }
      } else if (/^(successfully )?(un)?subscribed/i.test(text)) {
        this.log('INFO', `PumpPortal: ${text}`);
      } else {
        this.log('WARN', `PumpPortal: ${text}`);
      }
      return;
    }
    const mint = typeof msg.mint === 'string' ? msg.mint : '';
    if (!mint) return;
    const txType = String(msg.txType ?? '').toLowerCase();

    if (txType === 'create') {
      this.onCreate(mint, msg);
      return;
    }
    if (txType === 'migrate' || txType === 'migration' || msg.pool === 'pump-amm' || msg.pool === 'pumpswap') {
      const candidate = this.watchlist.get(mint);
      if (candidate) {
        candidate.graduated = true;
        candidate.bondingCurvePct = 100;
        this.log('INFO', `$${candidate.symbol} graduated to PumpSwap AMM`, mint);
      }
      return;
    }
    if (txType === 'buy' || txType === 'sell') this.onTrade(mint, msg, txType);
  }

  private onCreate(mint: string, msg: PumpPortalMessage): void {
    if (swarm.isDead) return;
    if (this.watchlist.size >= MAX_WATCHLIST) this.evictOne();
    const now = Date.now();
    const vSol = Number(msg.vSolInBondingCurve ?? 30);
    const vTok = Number(msg.vTokensInBondingCurve ?? 1_073_000_000);
    const solUsd = this.oracle.getSolUsd();
    const priceSol = vSol > 0 && vTok > 0 ? vSol / vTok : 0;
    const priceUsd = priceSol * solUsd;
    const candidate: TokenCandidate = {
      mint,
      symbol: (msg.symbol ?? '???').slice(0, 16) || '???',
      name: (msg.name ?? 'Unknown token').slice(0, 48),
      creator: msg.traderPublicKey ?? '',
      creatorInitialBuySol: Number(msg.initialBuy ?? 0) || 0,
      createdAt: now,
      ageSeconds: 0,
      graduated: false,
      priceSol,
      priceUsd,
      marketCapUsd: marketCapUsd(priceUsd),
      liquidityUsd: vSol * 2 * solUsd,
      bondingCurvePct: Math.max(0, Math.min(100, ((vSol - 30) / 85) * 100)),
      fomoScore: 0,
      txPerMinute: 0,
      velocityAcceleration: 0,
      uniqueBuyers5m: 0,
      buySellRatio: 0,
      buys5m: 0,
      sells5m: 0,
      lastTradeTs: now,
      auditStatus: 'PENDING',
      watched: true,
      source: 'pumpportal',
    };
    this.watchlist.set(mint, candidate);
    this.ticks.set(mint, []);
    this.subscribeTokenTrades(mint);
    this.ticksProcessed += 1;
    this.log('INFO', `New launch $${candidate.symbol} :: mcap $${Math.round(candidate.marketCapUsd).toLocaleString()} :: curve ${candidate.bondingCurvePct.toFixed(1)}%`, mint);
  }

  private onTrade(mint: string, msg: PumpPortalMessage, side: 'buy' | 'sell'): void {
    if (!this.tradeStreamEnabled) {
      this.tradeStreamEnabled = true;
      this.tradeStreamRefused = false;
      this.warnedNoTradeStream = false;
      this.log('INFO', 'PumpPortal per-token trade stream is live. FOMO scoring and auto-audit resumed.');
      this.setState('WATCHING', 'Live trade stream · scoring and auditing');
    }
    const candidate = this.watchlist.get(mint);
    if (!candidate || swarm.isDead) return;
    const vSol = Number(msg.vSolInBondingCurve ?? 0);
    const previousVSol = this.lastVSol.get(mint);
    this.lastVSol.set(mint, vSol);
    let solAmount = Number(msg.solAmount ?? 0);
    if (!Number.isFinite(solAmount) || solAmount <= 0) {
      solAmount = previousVSol !== undefined ? Math.abs(vSol - previousVSol) : 0;
    }
    const tick: TradeTick = {
      mint,
      side,
      solAmount: Number.isFinite(solAmount) ? solAmount : 0,
      tokenAmount: Number(msg.tokenAmount ?? 0) || 0,
      trader: msg.traderPublicKey ?? 'unknown',
      marketCapSol: Number(msg.marketCapSol ?? 0) || 0,
      vSolInBondingCurve: vSol,
      vTokensInBondingCurve: Number(msg.vTokensInBondingCurve ?? 0) || 0,
      ts: Date.now(),
    };
    const buffer = this.ticks.get(mint) ?? [];
    buffer.push(tick);
    const cutoff = tick.ts - TICK_WINDOW_MS;
    while (buffer.length > 0 && buffer[0].ts < cutoff) buffer.shift();
    this.ticks.set(mint, buffer);
    candidate.lastTradeTs = tick.ts;
    candidate.ageSeconds = (tick.ts - candidate.createdAt) / 1000;
    if (tick.vSolInBondingCurve > 0 && tick.vTokensInBondingCurve > 0) {
      candidate.priceSol = tick.vSolInBondingCurve / tick.vTokensInBondingCurve;
      candidate.priceUsd = candidate.priceSol * this.oracle.getSolUsd();
      candidate.marketCapUsd = marketCapUsd(candidate.priceUsd);
      candidate.liquidityUsd = tick.vSolInBondingCurve * 2 * this.oracle.getSolUsd();
      candidate.bondingCurvePct = Math.max(0, Math.min(100, ((tick.vSolInBondingCurve - 30) / 85) * 100));
    }
    this.recompute(mint, buffer);
    this.ticksProcessed += 1;
  }

  /* --------------------------------------------------------------- scoring */

  private recompute(mint: string, buffer: TradeTick[]): void {
    const candidate = this.watchlist.get(mint);
    if (!candidate) return;
    const now = Date.now();
    const solUsd = this.oracle.getSolUsd() || 0;
    const last15 = buffer.filter((t) => now - t.ts <= 15_000);
    const last60 = buffer.filter((t) => now - t.ts <= 60_000);
    const prev60 = buffer.filter((t) => now - t.ts > 60_000 && now - t.ts <= 120_000);
    const last5m = buffer.filter((t) => now - t.ts <= 300_000);

    let buyVolume = 0;
    let sellVolume = 0;
    let buys5m = 0;
    let sells5m = 0;
    const buyers = new Set<string>();
    for (const t of last5m) {
      if (t.side === 'buy') {
        buys5m += 1;
        buyers.add(t.trader);
      } else {
        sells5m += 1;
      }
    }
    for (const t of last60) {
      if (t.side === 'buy') buyVolume += t.solAmount * solUsd;
      else sellVolume += t.solAmount * solUsd;
    }

    const txPerMinute = last60.length;
    const velocityAcceleration = (last15.length * 4) / Math.max(prev60.length, 1);
    const uniqueBuyers5m = buyers.size;
    const buySellRatio = buyVolume / Math.max(sellVolume, 1);

    candidate.ageSeconds = Math.max(0, (now - candidate.createdAt) / 1000);
    candidate.txPerMinute = txPerMinute;
    candidate.velocityAcceleration = Number(velocityAcceleration.toFixed(2));
    candidate.uniqueBuyers5m = uniqueBuyers5m;
    candidate.buySellRatio = Number(buySellRatio.toFixed(2));
    candidate.buys5m = buys5m;
    candidate.sells5m = sells5m;
    candidate.fomoScore = this.score(candidate, txPerMinute, velocityAcceleration, uniqueBuyers5m, buySellRatio);

    this.maybeDispatch(candidate);
  }

  private score(
    candidate: TokenCandidate,
    txPerMinute: number,
    velocityAcceleration: number,
    uniqueBuyers5m: number,
    buySellRatio: number,
  ): number {
    const cfg = this.config.get();
    const velocity = Math.min(1, velocityAcceleration / 3) * 30;
    const buyers = Math.min(1, uniqueBuyers5m / 25) * 20;
    const pressure = buySellRatio <= 1 ? 0 : Math.min(1, (buySellRatio - 1) / 2.5) * 20;
    const rate = Math.min(1, txPerMinute / 40) * 15;
    let curve = 0;
    const pct = candidate.bondingCurvePct;
    if (candidate.graduated) curve = 12;
    else if (pct >= cfg.strategy.min_bonding_curve_pct && pct <= cfg.strategy.max_bonding_curve_pct) curve = 15;
    else if (pct > 0) curve = Math.max(0, 15 - Math.abs(pct - 45) * 0.4);
    void cfg;
    return Math.round(Math.max(0, Math.min(100, velocity + buyers + pressure + rate + curve)));
  }

  private maybeDispatch(candidate: TokenCandidate): void {
    const cfg = this.config.get();
    if (swarm.isDead) return;
    if (!this.tradeStreamEnabled) return;
    if (candidate.auditStatus === 'RUNNING' || candidate.auditStatus === 'PASS') return;
    const lastRequest = this.auditGate.get(candidate.mint) ?? 0;
    if (Date.now() - lastRequest < 120_000) return;
    if (candidate.ageSeconds < cfg.forensics.min_pool_age_sec) return;
    if (candidate.ageSeconds > cfg.forensics.max_pool_age_sec) return;
    if (candidate.fomoScore < cfg.strategy.min_fomo_score) return;
    if (candidate.txPerMinute < cfg.strategy.min_tx_per_minute) return;
    if (candidate.uniqueBuyers5m < cfg.strategy.min_unique_buyers_5m) return;
    if (candidate.buySellRatio < cfg.strategy.min_buy_sell_ratio) return;
    if (!candidate.graduated && (candidate.bondingCurvePct < cfg.strategy.min_bonding_curve_pct || candidate.bondingCurvePct > cfg.strategy.max_bonding_curve_pct)) {
      return;
    }
    this.auditGate.set(candidate.mint, Date.now());
    candidate.auditStatus = 'RUNNING';
    this.log(
      'INFO',
      `Handing $${candidate.symbol} to SCAM-SHIELD :: FOMO ${candidate.fomoScore} :: ${candidate.txPerMinute} tx/min :: ${candidate.uniqueBuyers5m} buyers`,
      candidate.mint,
    );
    this.submitForAudit({ ...candidate });
  }

  /* ----------------------------------------------------------- enrichment */

  private async pollDexScreener(): Promise<void> {
    if (swarm.isDead) return;
    const now = Date.now();
    if (now - this.lastDexPoll < 5_500) return;
    this.lastDexPoll = now;
    try {
      const res = await fetch('https://api.dexscreener.com/token-boosts/latest/v1', {
        signal: AbortSignal.timeout(4_000),
        headers: { accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as Array<{ chainId?: string; tokenAddress?: string }>;
      if (!Array.isArray(body)) return;
      let injected = 0;
      for (const item of body) {
        if (item?.chainId !== 'solana' || !item.tokenAddress) continue;
        if (this.watchlist.has(item.tokenAddress)) continue;
        if (this.watchlist.size >= MAX_WATCHLIST) break;
        const candidate = await this.buildFromDex(item.tokenAddress);
        if (candidate) {
          this.watchlist.set(candidate.mint, candidate);
          this.ticks.set(candidate.mint, []);
          this.subscribeTokenTrades(candidate.mint);
          injected += 1;
        }
      }
      if (injected > 0) this.log('INFO', `DexScreener boosts injected ${injected} trending token(s) into the radar`);
    } catch (err) {
      if (Date.now() - this.lastDexError > 60_000) {
        this.lastDexError = Date.now();
        this.log('WARN', `DexScreener boost feed unavailable: ${(err as Error).message}`);
      }
    }
  }

  private async buildFromDex(mint: string): Promise<TokenCandidate | null> {
    try {
      const dex = await this.fetchDexScreener(mint);
      if (!dex) return null;
      const candidate: TokenCandidate = {
        mint,
        symbol: dex.symbol || '???',
        name: dex.name || 'DexScreener token',
        creator: '',
        createdAt: dex.createdAt || Date.now(),
        creatorInitialBuySol: 0,
        ageSeconds: 0,
        graduated: dex.graduated,
        priceSol: 0,
        priceUsd: 0,
        marketCapUsd: dex.marketCapUsd,
        liquidityUsd: dex.liquidityUsd,
        bondingCurvePct: dex.graduated ? 100 : 0,
        fomoScore: 0,
        txPerMinute: 0,
        velocityAcceleration: 0,
        uniqueBuyers5m: 0,
        buySellRatio: 0,
        buys5m: 0,
        sells5m: 0,
        lastTradeTs: Date.now(),
        auditStatus: 'PENDING',
        watched: true,
        source: 'dexscreener',
      };
      candidate.ageSeconds = Math.max(0, (Date.now() - candidate.createdAt) / 1000);
      await this.refreshOneCurve(candidate);
      return candidate;
    } catch {
      return null;
    }
  }

  private async fetchDexScreener(mint: string): Promise<{
    symbol: string;
    name: string;
    liquidityUsd: number;
    marketCapUsd: number;
    graduated: boolean;
    createdAt: number;
  } | null> {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
      signal: AbortSignal.timeout(4_000),
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      pairs?: Array<{
        baseToken?: { symbol?: string; name?: string };
        liquidity?: { usd?: number };
        fdv?: number;
        marketCap?: number;
        pairCreatedAt?: number;
        dexId?: string;
      }>;
    };
    const pair = body.pairs?.[0];
    if (!pair) return null;
    return {
      symbol: pair.baseToken?.symbol ?? '',
      name: pair.baseToken?.name ?? '',
      liquidityUsd: Number(pair.liquidity?.usd ?? 0),
      marketCapUsd: Number(pair.marketCap ?? pair.fdv ?? 0),
      graduated: !!pair.dexId && pair.dexId !== 'pumpfun',
      createdAt: Number(pair.pairCreatedAt ?? 0) || Date.now(),
    };
  }

  /** Refresh a round-robin slice of bonding curves from chain. */
  private async refreshCurves(): Promise<void> {
    if (swarm.isDead) return;
    const entries = [...this.watchlist.values()].filter((c) => !c.graduated);
    if (entries.length === 0) return;
    const slice: TokenCandidate[] = [];
    for (let i = 0; i < Math.min(8, entries.length); i += 1) {
      slice.push(entries[(this.curveCursor + i) % entries.length]);
    }
    this.curveCursor = (this.curveCursor + slice.length) % Math.max(entries.length, 1);
    try {
      const keys = slice.map((c) => deriveBondingCurvePda(c.mint));
      const infos = await this.rpc.call('getMultipleAccountsInfo', (conn) => conn.getMultipleAccountsInfo(keys, 'confirmed'));
      infos.forEach((info, index) => {
        const candidate = slice[index];
        if (!candidate || !info) return;
        try {
          const curve = decodeBondingCurve(info.data);
          const solUsd = this.oracle.getSolUsd();
          candidate.priceSol = Number(curve.virtualSolReserves) / 1e9 / (Number(curve.virtualTokenReserves) / 1e6);
          candidate.priceUsd = candidate.priceSol * solUsd;
          candidate.marketCapUsd = marketCapUsd(candidate.priceUsd);
          candidate.liquidityUsd = (Number(curve.virtualSolReserves) / 1e9) * 2 * solUsd;
          candidate.bondingCurvePct = graduationPct(curve);
          candidate.graduated = curve.complete;
          this.oracle.noteTokenPrice(candidate.mint, candidate.priceUsd);
        } catch {
          /* malformed curve account: keep last known values */
        }
      });
    } catch (err) {
      this.log('WARN', `Curve refresh failed: ${(err as Error).message}`);
    }
  }

  private async refreshOneCurve(candidate: TokenCandidate): Promise<void> {
    try {
      const pda = deriveBondingCurvePda(candidate.mint);
      const info = await this.rpc.call('getAccountInfo', (conn) => conn.getAccountInfo(pda, 'confirmed'));
      if (!info) {
        candidate.graduated = true;
        candidate.bondingCurvePct = 100;
        return;
      }
      const curve = decodeBondingCurve(info.data);
      const solUsd = this.oracle.getSolUsd();
      candidate.priceSol = Number(curve.virtualSolReserves) / 1e9 / (Number(curve.virtualTokenReserves) / 1e6);
      candidate.priceUsd = candidate.priceSol * solUsd;
      candidate.marketCapUsd = marketCapUsd(candidate.priceUsd);
      candidate.liquidityUsd = (Number(curve.virtualSolReserves) / 1e9) * 2 * solUsd;
      candidate.bondingCurvePct = graduationPct(curve);
      candidate.graduated = curve.complete;
      this.oracle.noteTokenPrice(candidate.mint, candidate.priceUsd);
      if (!candidate.creator) {
        candidate.creator = await this.fetchCreator(candidate.mint).catch(() => '');
      }
    } catch {
      /* leave the candidate as-is */
    }
  }

  /** Pump.fun mint account: 8-byte discriminator + name/symbol/uri then creator. */
  private async fetchCreator(mint: string): Promise<string> {
    const info = await this.rpc.call('getAccountInfo', (conn) => conn.getAccountInfo(new PublicKey(mint), 'confirmed'));
    if (!info) return '';
    const data = info.data;
    // Layout: 8 disc, 4+len name, 4+len symbol, 4+len uri, 32 creator
    let offset = 8;
    for (let i = 0; i < 3; i += 1) {
      if (offset + 4 > data.length) return '';
      const len = data.readUInt32LE(offset);
      offset += 4 + len;
    }
    if (offset + 32 > data.length) return '';
    return new PublicKey(data.subarray(offset, offset + 32)).toBase58();
  }

  /* -------------------------------------------------------------- helpers */

  private evictOne(): void {
    let victim: TokenCandidate | null = null;
    for (const c of this.watchlist.values()) {
      if (!victim) {
        victim = c;
        continue;
      }
      const older = c.createdAt < victim.createdAt;
      const weaker = c.fomoScore < victim.fomoScore;
      if (older || weaker) victim = c;
    }
    if (victim) this.dropMint(victim.mint);
  }

  private emitRadar(): void {
    if (swarm.isDead) return;
    eventBus.emitEvent({ kind: 'RADAR', ts: Date.now(), tokens: this.getRadar() });
  }

  private emitStatus(): void {
    eventBus.emitEvent({
      kind: 'STATUS',
      ts: Date.now(),
      bot: this.key,
      state: this.state,
      opsPerSec: this.opsPerSec,
      headline: this.headline,
    });
  }

  private setState(state: BotState, headline: string): void {
    this.state = state;
    this.headline = headline;
    this.emitStatus();
  }

  private log(level: LogLevel, message: string, mint?: string): void {
    if (mint) {
      const last = this.logGate.get(mint) ?? 0;
      if (Date.now() - last < 30_000) return;
      this.logGate.set(mint, Date.now());
    }
    eventBus.emitEvent({ kind: 'LOG', ts: Date.now(), bot: this.key, level, message });
  }
}
