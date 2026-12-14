import crypto from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import type {
  BotState,
  DeathCause,
  DeathCertificate,
  EquityPoint,
  FillReport,
  LogLevel,
  Position,
  SurvivalPulse,
  TradeRecord,
} from '../core/types.js';
import type { ConfigManager } from '../core/configManager.js';
import type { UsdOracle } from '../core/usdOracle.js';
import type { WalletVault } from '../core/walletVault.js';
import type { RpcManager } from '../utils/rpcManager.js';
import type { TradeStore } from '../core/database.js';
import type { TradeExecutor } from './bot3_TradeExecutor.js';
import type { WatcherScout } from './bot1_WatcherScout.js';
import { eventBus } from '../core/eventBus.js';
import { swarm } from '../core/swarmState.js';

interface ReaperDeps {
  config: ConfigManager;
  rpc: RpcManager;
  vault: WalletVault;
  oracle: UsdOracle;
  executor: TradeExecutor;
  store: TradeStore;
  scout: WatcherScout;
  onTerminate: Array<() => void>;
}

interface DevWatch {
  creator: string;
  supplyRaw: number;
  baseline: number;
  lastCheck: number;
  fired: boolean;
}

const POSITION_DUST_USD = 0.05;
// Wallet balance polling. The public RPC answers 429 quickly if we ask too often,
// so every read is spaced out and a failure doubles the gap up to the ceiling.
const WALLET_BASE_MS = 3_000;
const WALLET_MAX_MS = 30_000;
const WALLET_WARN_EVERY_MS = 30_000;

export class ProfitReaper {
  readonly key = 'BOT4' as const;
  readonly name = 'PROFIT-REAPER';
  readonly role = 'Position guardian & survival warden';
  state: BotState = 'GUARDING';
  headline = 'Watching equity, no positions';

  private readonly config: ConfigManager;
  private readonly rpc: RpcManager;
  private readonly vault: WalletVault;
  private readonly oracle: UsdOracle;
  private readonly executor: TradeExecutor;
  private readonly store: TradeStore;
  private readonly scout: WatcherScout;
  private readonly onTerminate: Array<() => void>;

  private readonly positions = new Map<string, Position>();
  private readonly selling = new Set<string>();
  private readonly blockedExits = new Map<string, number>();
  private readonly devWatch = new Map<string, DevWatch>();

  private walletSol = 0;
  private walletRefreshedAt = 0;
  private walletFailures = 0;
  private walletNextDueAt = 0;
  private walletWarnAt = 0;
  private sessionStartEquityUsd = 0;
  private externalOwner: string | null = null;
  private realizedPnlUsd = 0;
  private wins = 0;
  private losses = 0;
  private grossProfitUsd = 0;
  private grossLossUsd = 0;
  private closedTrades = 0;
  private killed = false;
  private lastPulse: SurvivalPulse | null = null;

  private guardTimer: NodeJS.Timeout | null = null;
  private pulseTimer: NodeJS.Timeout | null = null;
  private walletTimer: NodeJS.Timeout | null = null;
  private snapshotTimer: NodeJS.Timeout | null = null;
  private devTimer: NodeJS.Timeout | null = null;
  private lastEquitySnapshot = 0;
  private tickBusy = false;
  private lastPositionEmit = 0;

  constructor(deps: ReaperDeps) {
    this.config = deps.config;
    this.rpc = deps.rpc;
    this.vault = deps.vault;
    this.oracle = deps.oracle;
    this.executor = deps.executor;
    this.store = deps.store;
    this.scout = deps.scout;
    this.onTerminate = deps.onTerminate;
  }

  start(): void {
    if (this.guardTimer) return;
    this.guardTimer = setInterval(() => void this.guardTick(), 250);
    this.pulseTimer = setInterval(() => this.emitPulse(), 500);
    this.walletTimer = setInterval(() => void this.refreshWallet(), 1_000);
    this.snapshotTimer = setInterval(() => this.snapshotEquity(), 5_000);
    this.devTimer = setInterval(() => void this.checkDevWallets(), 6_000);
    void this.refreshWallet();
    this.log('INFO', 'Survival warden online. Equity audit every 250ms, hard kill armed.');
  }

  stop(): void {
    for (const t of [this.guardTimer, this.pulseTimer, this.walletTimer, this.snapshotTimer, this.devTimer]) {
      if (t) clearInterval(t);
    }
    this.guardTimer = null;
    this.pulseTimer = null;
    this.walletTimer = null;
    this.snapshotTimer = null;
    this.devTimer = null;
  }

  getPositions(): Position[] {
    return [...this.positions.values()].sort((a, b) => b.openedAt - a.openedAt).map((p) => ({ ...p }));
  }

  getPosition(mint: string): Position | null {
    const pos = this.positions.get(mint);
    return pos ? { ...pos } : null;
  }

  getOpenPositionCount(): number {
    return this.positions.size;
  }

  /** Browser wallet mode: survival math must read the wallet that really pays. */
  setExternalOwner(owner: string | null): void {
    this.externalOwner = owner;
    this.resetSessionBaseline();
  }

  /** A new signing wallet needs a new equity baseline and a fresh balance read. */
  resetSessionBaseline(): void {
    this.sessionStartEquityUsd = 0;
    swarm.sessionStartEquityUsd = 0;
    this.walletSol = 0;
    this.walletRefreshedAt = 0;
    this.walletNextDueAt = 0;
    this.walletFailures = 0;
    this.lastPulse = null;
    void this.refreshWallet();
  }

  getDrawdownUsd(): number {
    const pulse = this.computePulse();
    return pulse.drawdownUsd;
  }

  getPulse(): SurvivalPulse {
    const pulse = this.computePulse();
    this.lastPulse = pulse;
    return pulse;
  }

  /* ------------------------------------------------------------- position */

  registerBuyFill(fill: FillReport): void {
    if (swarm.isDead) return;
    const existing = this.positions.get(fill.mint);
    if (existing) {
      const totalTokens = existing.tokenAmount + fill.tokenAmount;
      const totalCost = existing.costBasisUsd + fill.valueUsd;
      existing.tokenAmount = totalTokens;
      existing.originalTokenAmount += fill.tokenAmount;
      existing.costBasisUsd = totalCost;
      existing.originalCostUsd += fill.valueUsd;
      existing.avgEntryPriceUsd = totalTokens > 0 ? totalCost / totalTokens : existing.avgEntryPriceUsd;
      existing.peakPriceUsd = Math.max(existing.peakPriceUsd, fill.priceUsd);
      existing.lastTradeTs = fill.ts;
      this.emitPosition(existing);
      return;
    }
    const position: Position = {
      id: crypto.randomUUID(),
      mint: fill.mint,
      symbol: fill.symbol,
      openedAt: fill.ts,
      tokenAmount: fill.tokenAmount,
      originalTokenAmount: fill.tokenAmount,
      costBasisUsd: fill.valueUsd,
      originalCostUsd: fill.valueUsd,
      avgEntryPriceUsd: fill.priceUsd,
      peakPriceUsd: fill.priceUsd,
      lastPriceUsd: fill.priceUsd,
      currentValueUsd: fill.valueUsd,
      unrealizedPnlUsd: 0,
      unrealizedPnlPct: 0,
      drawdownFromPeakPct: 0,
      tp1Hit: false,
      tp2Hit: false,
      entryTx: fill.signature,
      lastTradeTs: fill.ts,
      devWallet: this.scout.getCandidate(fill.mint)?.creator || null,
      status: 'OPEN',
    };
    this.positions.set(position.mint, position);
    this.emitPosition(position);
    this.log(
      'TRADE',
      `Opened $${position.symbol} :: $${position.costBasisUsd.toFixed(2)} cost basis @ $${position.avgEntryPriceUsd.toFixed(8)} :: TP1 +${this.config.get().exit_rules.tp1_pct}% / SL -${this.config.get().exit_rules.hard_stop_loss_pct}%`,
    );
    void this.initDevWatch(position);
    this.state = 'GUARDING';
    this.headline = `Guarding ${this.positions.size} position(s)`;
    this.emitStatus();
  }

  async panicSell(mint: string, reason = 'OPERATOR_PANIC_SELL'): Promise<TradeRecord | null> {
    const position = this.positions.get(mint);
    if (!position) return null;
    await this.executeSell(position, 1, reason, 2);
    return null;
  }

  /* ----------------------------------------------------------------- tick */

  private async guardTick(): Promise<void> {
    if (this.tickBusy || this.killed) return;
    this.tickBusy = true;
    try {
      this.updatePositions();
      this.evaluateExits();
      this.evaluateKill();
    } catch (err) {
      this.log('ERROR', `Guardian tick error: ${(err as Error).message}`);
    } finally {
      this.tickBusy = false;
    }
  }

  private updatePositions(): void {
    const solUsd = this.oracle.getSolUsd();
    const candidatePriceCache = new Map<string, number>();
    for (const position of this.positions.values()) {
      let price = candidatePriceCache.get(position.mint) ?? 0;
      if (price <= 0) {
        const candidate = this.scout.getCandidate(position.mint);
        price = candidate?.priceUsd || this.oracle.cachedTokenUsd(position.mint, 20_000) || 0;
      }
      if (price <= 0) continue;
      candidatePriceCache.set(position.mint, price);
      position.lastPriceUsd = price;
      position.peakPriceUsd = Math.max(position.peakPriceUsd, price);
      position.currentValueUsd = position.tokenAmount * price;
      position.unrealizedPnlUsd = position.currentValueUsd - position.costBasisUsd;
      position.unrealizedPnlPct =
        position.avgEntryPriceUsd > 0 ? ((price - position.avgEntryPriceUsd) / position.avgEntryPriceUsd) * 100 : 0;
      position.drawdownFromPeakPct =
        position.peakPriceUsd > 0 ? ((position.peakPriceUsd - price) / position.peakPriceUsd) * 100 : 0;
      this.devWatchStep(position, price);
      void solUsd;
    }
    if (Date.now() - this.lastPositionEmit > 750) {
      this.lastPositionEmit = Date.now();
      for (const position of this.positions.values()) this.emitPosition(position);
    }
  }

  private devWatchStep(position: Position, price: number): void {
    const watch = this.devWatch.get(position.mint);
    if (!watch || !this.config.get().exit_rules.emergency_exit_on_dev_sell || watch.fired) return;
    void price;
    if (watch.baseline <= 0) return;
  }

  private evaluateExits(): void {
    const cfg = this.config.get();
    const exits = cfg.exit_rules;
    for (const position of this.positions.values()) {
      if (this.selling.has(position.mint)) continue;
      const lastBlocked = this.blockedExits.get(position.mint) ?? 0;
      if (Date.now() - lastBlocked < 8_000) continue;
      const price = position.lastPriceUsd;
      if (price <= 0) continue;
      const pnlPct = position.unrealizedPnlPct;

      if (pnlPct <= -exits.hard_stop_loss_pct) {
        this.log('WARN', `$${position.symbol} hard stop at ${pnlPct.toFixed(1)}% (${position.unrealizedPnlUsd.toFixed(2)} USD). Emergency exit 100%.`);
        void this.executeSell(position, 1, 'HARD_STOP_LOSS', 1.5);
        continue;
      }

      const trailingEligible =
        position.tp1Hit || (position.avgEntryPriceUsd > 0 && position.peakPriceUsd >= position.avgEntryPriceUsd * 1.2);
      if (trailingEligible && position.drawdownFromPeakPct >= exits.trailing_stop_pct) {
        this.log(
          'TRADE',
          `$${position.symbol} trailing stop: ${position.drawdownFromPeakPct.toFixed(1)}% off peak $${position.peakPriceUsd.toFixed(8)}. Exit 100%.`,
        );
        void this.executeSell(position, 1, 'TRAILING_STOP', 1.25);
        continue;
      }

      if (!position.tp1Hit && pnlPct >= exits.tp1_pct) {
        position.tp1Hit = true;
        this.log(
          'TRADE',
          `$${position.symbol} hit +${pnlPct.toFixed(1)}% (+$${position.unrealizedPnlUsd.toFixed(2)} USD) -> selling ${(exits.tp1_sell_portion * 100).toFixed(0)}% and arming the trailing stop.`,
        );
        void this.executeSell(position, exits.tp1_sell_portion, 'TAKE_PROFIT_1', 1.1);
        continue;
      }

      if (!position.tp2Hit && position.tp1Hit && pnlPct >= exits.tp2_pct) {
        position.tp2Hit = true;
        const portion = Math.min(1, (position.originalTokenAmount * exits.tp2_sell_portion) / Math.max(position.tokenAmount, 1e-9));
        this.log('TRADE', `$${position.symbol} hit +${pnlPct.toFixed(1)}% -> TP2, selling ${(portion * 100).toFixed(0)}% of remaining.`);
        void this.executeSell(position, portion, 'TAKE_PROFIT_2', 1.1);
        continue;
      }

      const ageSec = (Date.now() - position.openedAt) / 1000;
      const tradeAgeSec = (Date.now() - position.lastTradeTs) / 1000;
      if (
        ageSec >= exits.stagnation_timeout_sec &&
        pnlPct > -5 &&
        pnlPct < 8 &&
        tradeAgeSec >= 30
      ) {
        this.log('INFO', `$${position.symbol} dead momentum after ${ageSec.toFixed(0)}s at ${pnlPct.toFixed(1)}%. Recycling capital.`);
        void this.executeSell(position, 1, 'STAGNATION_RECYCLE', 1);
      }
    }
  }

  private async executeSell(position: Position, portion: number, reason: string, priorityMultiplier: number): Promise<void> {
    if (this.selling.has(position.mint) || this.killed) return;
    this.selling.add(position.mint);
    const cfg = this.config.get();
    const clamped = portion >= 0.999 ? 1 : Math.max(0.01, Math.min(1, portion));
    const tokensToSell = clamped >= 1 ? position.tokenAmount : Math.min(position.tokenAmount, position.tokenAmount * clamped);
    try {
      const trade = await this.executor.sell({
        mint: position.mint,
        symbol: position.symbol,
        portion: position.tokenAmount > 0 ? tokensToSell / position.tokenAmount : 1,
        reason,
        priorityMultiplier,
        tokenAmountOverride: tokensToSell,
      });
      if (trade.status !== 'CONFIRMED') {
        this.blockedExits.set(position.mint, Date.now());
        this.log('ERROR', `Exit blocked for $${position.symbol}: ${trade.error ?? 'unknown error'}. Retrying shortly.`);
        return;
      }
      const costSold = position.tokenAmount > 0 ? position.costBasisUsd * (tokensToSell / position.tokenAmount) : position.costBasisUsd;
      const realized = trade.valueUsd - costSold;
      position.tokenAmount = Math.max(0, position.tokenAmount - tokensToSell);
      position.costBasisUsd = Math.max(0, position.costBasisUsd - costSold);
      position.currentValueUsd = position.tokenAmount * position.lastPriceUsd;
      position.unrealizedPnlUsd = position.currentValueUsd - position.costBasisUsd;
      position.lastTradeTs = Date.now();

      this.realizedPnlUsd += realized;
      this.closedTrades += 1;
      if (realized >= 0) {
        this.wins += 1;
        this.grossProfitUsd += realized;
      } else {
        this.losses += 1;
        this.grossLossUsd += -realized;
      }
      this.store.setRealizedPnl(trade.id, realized);
      trade.realizedPnlUsd = realized;

      this.log(
        realized >= 0 ? 'TRADE' : 'WARN',
        `$${position.symbol} sold ${(clamped * 100).toFixed(0)}% for $${trade.valueUsd.toFixed(2)} (${trade.solAmount.toFixed(4)} SOL) :: realized ${realized >= 0 ? '+' : ''}$${realized.toFixed(2)} USD :: ${reason}`,
      );

      const remainingUsd = position.tokenAmount * position.lastPriceUsd;
      if (position.tokenAmount <= 0 || remainingUsd < POSITION_DUST_USD) {
        this.closePosition(position, trade);
      } else {
        this.emitPosition(position);
      }
      this.emitStatusHealth();
    } finally {
      this.selling.delete(position.mint);
      void cfg;
    }
  }

  private closePosition(position: Position, trade: TradeRecord | null): void {
    position.status = 'CLOSED';
    this.positions.delete(position.mint);
    this.devWatch.delete(position.mint);
    eventBus.emitEvent({ kind: 'POSITION_CLOSED', ts: Date.now(), position: { ...position }, trade });
    this.log('INFO', `$${position.symbol} closed. ${this.positions.size} position(s) still open.`);
    this.state = this.positions.size > 0 ? 'GUARDING' : 'GUARDING';
    this.headline = this.positions.size > 0 ? `Guarding ${this.positions.size} position(s)` : 'Watching equity, no positions';
    this.emitStatus();
  }

  /** A browser-signed sell happened outside BOT 4: re-read the real holding. */
  async reconcileMint(mint: string): Promise<void> {
    const position = this.positions.get(mint);
    if (!position) return;
    try {
      const holding = this.externalOwner
        ? await this.vault.getTokenHoldingFor(this.externalOwner, mint)
        : await this.vault.getTokenHolding(mint);
      const amount = holding?.uiAmount ?? 0;
      position.tokenAmount = amount;
      position.currentValueUsd = amount * position.lastPriceUsd;
      if (amount <= 0) {
        position.status = 'CLOSED';
        this.positions.delete(mint);
        this.devWatch.delete(mint);
        eventBus.emitEvent({ kind: 'POSITION_CLOSED', ts: Date.now(), position: { ...position }, trade: null });
        this.log('INFO', `$${position.symbol} closed after a browser-signed sell.`);
      } else {
        this.emitPosition(position);
      }
    } catch {
      /* the next guardian tick tries again */
    }
  }

  /* ------------------------------------------------------------- survival */

  private async refreshWallet(): Promise<void> {
    if (this.killed) return;
    const now = Date.now();
    if (now < this.walletNextDueAt) return;
    // Reserve the slot before the await so a slow RPC cannot stack up calls.
    this.walletNextDueAt = now + WALLET_BASE_MS;
    try {
      this.walletSol = this.externalOwner
        ? await this.vault.getSolBalanceFor(this.externalOwner)
        : await this.vault.getSolBalance();
      this.walletRefreshedAt = Date.now();
      this.walletNextDueAt = this.walletRefreshedAt + WALLET_BASE_MS;
      if (this.walletFailures > 0) {
        this.log('INFO', `Wallet balance read restored after ${this.walletFailures} failed attempt(s).`);
        this.walletFailures = 0;
      }
      if (this.sessionStartEquityUsd === 0) {
        const equity = this.walletSol * this.oracle.getSolUsd();
        if (equity > 0) {
          this.sessionStartEquityUsd = equity;
          swarm.sessionStartEquityUsd = equity;
          this.log('INFO', `Session start equity locked at $${equity.toFixed(2)} (${this.walletSol.toFixed(4)} SOL).`);
        }
      }
    } catch (err) {
      this.walletFailures += 1;
      const backoff = Math.min(WALLET_MAX_MS, WALLET_BASE_MS * 2 ** Math.min(this.walletFailures - 1, 4));
      this.walletNextDueAt = Date.now() + backoff;
      // One line per 30s keeps a rate-limited RPC from flooding the log.
      if (this.walletFailures === 1 || Date.now() - this.walletWarnAt >= WALLET_WARN_EVERY_MS) {
        this.walletWarnAt = Date.now();
        const retryIn = (backoff / 1000).toFixed(0);
        this.log(
          'WARN',
          `Wallet balance refresh failed (${this.walletFailures}x): ${(err as Error).message}. Retry in ${retryIn}s, last good balance kept.`,
        );
      }
    }
  }

  private computePulse(): SurvivalPulse {
    const cfg = this.config.get();
    const solUsd = this.oracle.getSolUsd();
    const walletUsd = this.walletSol * solUsd;
    let positionsUsd = 0;
    let unrealized = 0;
    for (const p of this.positions.values()) {
      positionsUsd += p.currentValueUsd;
      unrealized += p.unrealizedPnlUsd;
    }
    const equityUsd = walletUsd + positionsUsd;
    const start = this.sessionStartEquityUsd;
    const drawdownUsd = start > 0 ? Math.max(0, start - equityUsd) : 0;
    const netPnlUsd = start > 0 ? equityUsd - start : 0;
    const runwayUsd = Math.max(0, Math.min(cfg.survival.max_daily_loss_usd - drawdownUsd, equityUsd - cfg.survival.survival_floor_usd));
    const lossHealth = cfg.survival.max_daily_loss_usd > 0 ? (cfg.survival.max_daily_loss_usd - drawdownUsd) / cfg.survival.max_daily_loss_usd : 1;
    const floorHealth = cfg.survival.survival_floor_usd > 0 ? equityUsd / cfg.survival.survival_floor_usd : 1;
    const healthPct = start > 0 ? Math.max(0, Math.min(100, Math.min(lossHealth, floorHealth) * 100)) : 100;
    const totalDecided = this.wins + this.losses;
    return {
      ts: Date.now(),
      alive: swarm.alive,
      armed: swarm.armed,
      signingLocked: swarm.signingLocked,
      solUsd,
      solUsdStale: this.oracle.isSolStale(),
      walletSol: this.walletSol,
      walletUsd,
      positionsUsd,
      equityUsd,
      sessionStartEquityUsd: start,
      netPnlUsd,
      netPnlPct: start > 0 ? (netPnlUsd / start) * 100 : 0,
      realizedPnlUsd: this.realizedPnlUsd,
      unrealizedPnlUsd: unrealized,
      drawdownUsd,
      runwayUsd,
      healthPct,
      openPositions: this.positions.size,
      closedTrades: this.closedTrades,
      wins: this.wins,
      losses: this.losses,
      winRatePct: totalDecided > 0 ? (this.wins / totalDecided) * 100 : 0,
      profitFactor: this.grossLossUsd > 0 ? this.grossProfitUsd / this.grossLossUsd : this.grossProfitUsd > 0 ? 99 : 0,
      rpcLatencyMs: this.rpc.lastLatencyMs,
    };
  }

  private evaluateKill(): void {
    if (this.killed || !swarm.alive) return;
    const cfg = this.config.get();
    const ageMs = Date.now() - this.walletRefreshedAt;
    if (this.walletRefreshedAt === 0 || ageMs > 10_000) return;
    const pulse = this.computePulse();
    if (pulse.equityUsd <= 0) return;
    if (this.sessionStartEquityUsd <= 0) return;

    if (pulse.drawdownUsd >= cfg.survival.max_daily_loss_usd) {
      void this.hardKill('MAX_DAILY_LOSS_BREACHED');
      return;
    }
    if (this.sessionStartEquityUsd > cfg.survival.survival_floor_usd && pulse.equityUsd <= cfg.survival.survival_floor_usd) {
      void this.hardKill('SURVIVAL_FLOOR_BREACHED');
    }
  }

  async hardKill(cause: DeathCause): Promise<DeathCertificate | null> {
    if (this.killed) return null;
    this.killed = true;
    this.stop();
    swarm.terminate(cause);
    this.executor.halt();
    for (const stop of this.onTerminate) {
      try {
        stop();
      } catch {
        /* one failing bot must not block the kill */
      }
    }
    const pulse = this.computePulse();
    const ts = Date.now();
    const totalLostUsd = this.sessionStartEquityUsd > 0 ? Math.max(0, this.sessionStartEquityUsd - pulse.equityUsd) : 0;
    const certificate: DeathCertificate = {
      id: crypto.randomUUID(),
      ts,
      iso: new Date(ts).toISOString(),
      cause,
      finalEquityUsd: pulse.equityUsd,
      totalLostUsd,
      sessionStartEquityUsd: this.sessionStartEquityUsd,
      openPositionsSnapshot: this.getPositions(),
      tradeCount: this.closedTrades,
      lastTrades: this.store.recentTrades(50).slice(0, 20),
    };
    try {
      this.store.insertDeath(certificate);
    } catch (err) {
      this.log('ERROR', `Failed to persist death certificate: ${(err as Error).message}`);
    }
    try {
      this.vault.wipe();
    } catch (err) {
      this.log('ERROR', `Key wipe reported: ${(err as Error).message}`);
    }
    this.state = 'TERMINATED';
    this.headline = 'SWARM DEAD - signing locked';
    this.emitStatus();
    eventBus.emitEvent({
      kind: 'LOG',
      ts,
      bot: 'BOT4',
      level: 'ERROR',
      message: `SWARM TERMINATED (${cause}). Final equity $${pulse.equityUsd.toFixed(2)}, lost $${totalLostUsd.toFixed(2)}. In-memory key wiped, signing locked forever.`,
    });
    eventBus.emitEvent({ kind: 'SWARM_TERMINATED', ts, certificate });
    return certificate;
  }

  private snapshotEquity(): void {
    if (this.killed) return;
    const pulse = this.computePulse();
    if (pulse.sessionStartEquityUsd <= 0) return;
    const now = Date.now();
    if (now - this.lastEquitySnapshot < 4_500) return;
    this.lastEquitySnapshot = now;
    const point: EquityPoint = { ts: now, equityUsd: pulse.equityUsd, floorUsd: this.config.get().survival.survival_floor_usd };
    try {
      this.store.insertEquity(point);
    } catch {
      /* a missed chart point is not fatal */
    }
    eventBus.emitEvent({ kind: 'EQUITY_POINT', ts: now, point });
  }

  /* -------------------------------------------------------------- dev dump */

  private async initDevWatch(position: Position): Promise<void> {
    if (!this.config.get().exit_rules.emergency_exit_on_dev_sell) return;
    const creator = position.devWallet || this.scout.getCandidate(position.mint)?.creator || '';
    if (!creator) return;
    try {
      const supply = await this.rpc.call('getTokenSupply', (conn) =>
        conn.getTokenSupply(new PublicKey(position.mint), 'confirmed'),
      );
      this.devWatch.set(position.mint, {
        creator,
        supplyRaw: Number(supply.value.amount),
        baseline: -1,
        lastCheck: Date.now(),
        fired: false,
      });
    } catch {
      /* creator watch simply stays off */
    }
  }

  private async checkDevWallets(): Promise<void> {
    if (this.killed || !this.config.get().exit_rules.emergency_exit_on_dev_sell) return;
    for (const position of [...this.positions.values()]) {
      const watch = this.devWatch.get(position.mint);
      if (!watch || watch.fired) continue;
      if (Date.now() - watch.lastCheck < 5_500) continue;
      watch.lastCheck = Date.now();
      try {
        const accounts = await this.rpc.call('getTokenAccountsByOwner', (conn) =>
          conn.getTokenAccountsByOwner(new PublicKey(watch.creator), { mint: new PublicKey(position.mint) }, 'confirmed'),
        );
        const balance = accounts.value.reduce((sum, acc) => {
          const parsed = acc.account.data as { parsed?: { info?: { tokenAmount?: { amount?: string } } } };
          return sum + Number(parsed.parsed?.info?.tokenAmount?.amount ?? 0);
        }, 0);
        if (watch.baseline < 0) {
          watch.baseline = balance;
          continue;
        }
        const soldRaw = watch.baseline - balance;
        const soldFraction = watch.supplyRaw > 0 ? soldRaw / watch.supplyRaw : 0;
        if (soldRaw > 0 && soldFraction >= 0.05) {
          watch.fired = true;
          this.log('WARN', `$${position.symbol} creator dumped ${(soldFraction * 100).toFixed(1)}% of supply. Front-running the exit with 2x priority.`);
          void this.executeSell(position, 1, 'DEV_DUMP_FRONT_RUN', 2);
        }
      } catch {
        /* retry next cycle */
      }
    }
  }

  /* ------------------------------------------------------------- plumbing */

  private emitPulse(): void {
    if (this.killed) return;
    const pulse = this.computePulse();
    this.lastPulse = pulse;
    eventBus.emitEvent({ kind: 'SURVIVAL_PULSE', ts: pulse.ts, pulse });
    this.emitStatusHealth();
  }

  private emitStatusHealth(): void {
    if (this.killed) return;
    const pct = this.lastPulse?.healthPct ?? this.computePulse().healthPct;
    this.headline = this.positions.size > 0 ? `Guarding ${this.positions.size} position(s), life ${pct.toFixed(0)}%` : `No open positions, life ${pct.toFixed(0)}%`;
    this.emitStatus();
  }

  private emitPosition(position: Position): void {
    eventBus.emitEvent({ kind: 'POSITION_UPDATE', ts: Date.now(), position: { ...position } });
  }

  private emitStatus(): void {
    eventBus.emitEvent({
      kind: 'STATUS',
      ts: Date.now(),
      bot: this.key,
      state: this.state,
      opsPerSec: this.positions.size,
      headline: this.headline,
    });
  }

  private log(level: LogLevel, message: string): void {
    eventBus.emitEvent({ kind: 'LOG', ts: Date.now(), bot: this.key, level, message });
  }
}
