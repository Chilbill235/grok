import crypto from 'node:crypto';
import { PublicKey, VersionedTransaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import type {
  AuditVerdict,
  BotState,
  FillReport,
  LogLevel,
  TokenCandidate,
  TradeRecord,
} from '../core/types.js';
import type { ConfigManager } from '../core/configManager.js';
import type { UsdOracle } from '../core/usdOracle.js';
import type { WalletVault, TokenHolding } from '../core/walletVault.js';
import type { RpcManager } from '../utils/rpcManager.js';
import type { TradeStore } from '../core/database.js';
import {
  WSOL_MINT,
  PUMP_FEE_BPS,
  decodeBondingCurve,
  deriveBondingCurvePda,
  type BondingCurveState,
} from '../utils/pumpCurveMath.js';
import { buildSwapTransaction, getQuote } from '../utils/jupiter.js';
import { eventBus } from '../core/eventBus.js';
import { swarm } from '../core/swarmState.js';

interface ExecutorDeps {
  config: ConfigManager;
  rpc: RpcManager;
  vault: WalletVault;
  oracle: UsdOracle;
  store: TradeStore;
  getOpenPositionCount: () => number;
  getDrawdownUsd: () => number;
  getVerdict: (mint: string) => AuditVerdict | null;
  onBuyFill: (fill: FillReport) => void;
}

interface BuyParams {
  mint: string;
  symbol: string;
  targetUsd?: number;
  reason: string;
  force?: boolean;
}

interface SellParams {
  mint: string;
  symbol: string;
  portion: number;
  reason: string;
  priorityMultiplier?: number;
  tokenAmountOverride?: number;
}

interface Venue {
  graduated: boolean;
  curve: BondingCurveState | null;
  decimals: number;
}

const PUMPPORTAL_TRADE_URL = 'https://pumpportal.fun/api/trade-local';
const MAX_BUY_CEILING_USD = Math.max(1, Number(process.env.MAX_BUY_USD_CEILING ?? 25));
const BROWSER_TX_TTL_MS = 90_000;

interface PendingBrowserTx {
  id: string;
  side: 'BUY' | 'SELL';
  mint: string;
  symbol: string;
  reason: string;
  payer: string;
  createdAt: number;
  targetUsd: number;
  tokenUi: number;
  before: { sol: number; tokenAmount: number };
}

export class TradeExecutor {
  readonly key = 'BOT3' as const;
  readonly name = 'TRADE-EXECUTOR';
  readonly role = 'Local signing buy/sell engine';
  state: BotState = 'DISARMED';
  headline = 'Signing wallet loaded, waiting for ARM';

  private readonly config: ConfigManager;
  private readonly rpc: RpcManager;
  private readonly vault: WalletVault;
  private readonly oracle: UsdOracle;
  private readonly store: TradeStore;
  private readonly getOpenPositionCount: () => number;
  private readonly getDrawdownUsd: () => number;
  private readonly getVerdict: (mint: string) => AuditVerdict | null;
  private readonly onBuyFill: (fill: FillReport) => void;

  private readonly inFlightMints = new Set<string>();
  private readonly browserPending = new Map<string, PendingBrowserTx>();
  private browserMode = false;
  private halted = false;
  private opsPerSec = 0;
  private opsWindow: number[] = [];
  private statusTimer: NodeJS.Timeout | null = null;
  lastError: string | null = null;

  constructor(deps: ExecutorDeps) {
    this.config = deps.config;
    this.rpc = deps.rpc;
    this.vault = deps.vault;
    this.oracle = deps.oracle;
    this.store = deps.store;
    this.getOpenPositionCount = deps.getOpenPositionCount;
    this.getDrawdownUsd = deps.getDrawdownUsd;
    this.getVerdict = deps.getVerdict;
    this.onBuyFill = deps.onBuyFill;
  }

  start(): void {
    this.syncArmedState();
    if (this.statusTimer) return;
    this.statusTimer = setInterval(() => {
      this.opsPerSec = this.opsWindow.filter((t) => Date.now() - t < 1_000).length;
      this.syncArmedState();
      this.emitStatus();
    }, 1_000);
  }

  /** Keep the BOT 3 panel in step with the swarm arm switch in the header. */
  private syncArmedState(): void {
    if (this.halted || swarm.signingLocked) return;
    if (this.state === 'EXECUTING' || this.state === 'TERMINATED') return;
    if (swarm.armed && this.state === 'DISARMED') {
      this.state = 'WATCHING';
      this.headline = 'ARMED. Real mainnet buys allowed on an audit pass.';
    } else if (!swarm.armed && this.state === 'WATCHING') {
      this.state = 'DISARMED';
      this.headline = 'Signing wallet loaded, waiting for ARM';
    }
  }

  halt(): void {
    this.halted = true;
    this.state = 'TERMINATED';
    this.headline = 'Signing halted';
    this.emitStatus();
  }

  /* ------------------------------------------------------------------ buy */

  async buy(params: BuyParams): Promise<TradeRecord> {
    const cfg = this.config.get();
    const started = Date.now();
    const fail = (reason: string): TradeRecord => {
      this.log('WARN', `BUY rejected $${params.symbol}: ${reason}`);
      return this.recordFailure(params.mint, params.symbol, 'BUY', reason, params.reason);
    };

    if (this.halted || swarm.signingLocked) return fail('SIGNING_LOCKED: swarm is terminated');
    if (!swarm.alive) return fail('SWARM_DEAD: buying halted');
    if (!swarm.armed) return fail('DISARMED: flip ARM LIVE TRADING before any buy');
    if (this.browserMode) return fail('BROWSER_SIGNING: the browser wallet must sign, use the trade buttons');
    if (this.oracle.isSolStale()) return fail('ORACLE_STALE: SOL/USD price older than 15s, buys paused');
    if (this.inFlightMints.has(params.mint)) return fail('DUPLICATE_IN_FLIGHT: another order is already working this mint');
    if (this.getOpenPositionCount() >= cfg.survival.max_concurrent_positions) {
      return fail(`POSITION_LIMIT: ${this.getOpenPositionCount()}/${cfg.survival.max_concurrent_positions} slots in use`);
    }
    if (!params.force) {
      const verdict = this.getVerdict(params.mint);
      if (!verdict) return fail('NO_AUDIT_PASS: SCAM-SHIELD has not cleared this mint');
      if (!verdict.passed) return fail(`AUDIT_FAILED: ${verdict.reason}`);
    }

    const solUsd = this.oracle.getSolUsd();
    const runwayUsd = Math.max(0, cfg.survival.max_daily_loss_usd - this.getDrawdownUsd());
    let targetUsd = params.targetUsd ?? Math.min(cfg.survival.max_exposure_per_trade_usd, runwayUsd * 0.3);
    targetUsd = Math.min(targetUsd, cfg.survival.max_exposure_per_trade_usd, MAX_BUY_CEILING_USD);
    if (targetUsd < 2) return fail(`DUST_BUDGET: target $${targetUsd.toFixed(2)} is below the $2 minimum`);

    this.inFlightMints.add(params.mint);
    this.setState('EXECUTING', `Buying $${params.symbol}`);
    try {
      const venue = await this.resolveVenue(params.mint);
      const walletSol = await this.vault.getSolBalance();
      const availableSol = walletSol - cfg.survival.min_sol_reserve_for_gas;
      if (availableSol <= 0.001) throw new Error(`NO_SOL: balance ${walletSol.toFixed(4)} SOL leaves no gas reserve`);

      let targetSol = targetUsd / solUsd;
      if (targetSol > availableSol) targetSol = availableSol;
      targetUsd = targetSol * solUsd;
      if (targetUsd < 2) throw new Error(`INSUFFICIENT_BALANCE: usable budget $${targetUsd.toFixed(2)} is below the $2 minimum`);

      const before = await this.snapshot(params.mint);
      const lamports = Math.round(targetSol * LAMPORTS_PER_SOL);
      const raw = await this.buildTransaction('buy', params.mint, lamports, venue, cfg.execution.max_slippage_bps, cfg.execution.priority_fee_micro_lamports, 1);

      const { signature, feeLamports } = await this.signSendConfirm(raw);
      const after = await this.snapshot(params.mint);

      const solSpent = Math.max(0, before.sol - after.sol);
      const tokensReceived = Math.max(0, after.tokenAmount - before.tokenAmount);
      if (tokensReceived <= 0) {
        throw new Error(`Fill produced no tokens (sig ${signature.slice(0, 12)}...)`);
      }
      const valueUsd = solSpent * solUsd;
      const priceUsd = valueUsd / tokensReceived;
      const fill: FillReport = {
        signature,
        mint: params.mint,
        symbol: params.symbol,
        side: 'BUY',
        tokenAmount: tokensReceived,
        solAmount: solSpent,
        priceUsd,
        valueUsd,
        feeUsd: (feeLamports / LAMPORTS_PER_SOL) * solUsd,
        reason: params.reason,
        ts: Date.now(),
      };
      const trade = this.recordSuccess(fill);
      this.store.insertTrade(trade);
      eventBus.emitEvent({ kind: 'TRADE', ts: Date.now(), trade });
      eventBus.emitEvent({ kind: 'FILL', ts: Date.now(), fill });
      this.log(
        'TRADE',
        `BOUGHT $${params.symbol} :: spent ${solSpent.toFixed(4)} SOL ($${valueUsd.toFixed(2)}) :: got ${tokensReceived.toFixed(2)} tokens @ $${priceUsd.toFixed(8)} :: ${signature.slice(0, 12)}...`,
      );
      this.onBuyFill(fill);
      return trade;
    } catch (err) {
      this.lastError = (err as Error).message;
      const trade = fail(`EXECUTION_ERROR: ${(err as Error).message}`);
      this.store.insertTrade(trade);
      eventBus.emitEvent({ kind: 'TRADE', ts: Date.now(), trade });
      this.log('ERROR', `BUY FAILED $${params.symbol}: ${(err as Error).message}`);
      return trade;
    } finally {
      this.inFlightMints.delete(params.mint);
      this.setState(swarm.armed ? 'WATCHING' : 'DISARMED', `Last buy attempt $${params.symbol} finished in ${Date.now() - started}ms`);
    }
  }

  /* ----------------------------------------------------------------- sell */

  async sell(params: SellParams): Promise<TradeRecord> {
    const cfg = this.config.get();
    const started = Date.now();
    const fail = (reason: string): TradeRecord => {
      this.log('WARN', `SELL rejected $${params.symbol}: ${reason}`);
      return this.recordFailure(params.mint, params.symbol, 'SELL', reason, params.reason);
    };

    if (swarm.signingLocked || this.halted) return fail('SIGNING_LOCKED: swarm is terminated');
    if (!swarm.alive) return fail('SWARM_DEAD: selling halted');
    if (this.browserMode) return fail('BROWSER_SIGNING: exit from the GUI so your browser wallet can sign');
    if (this.oracle.isSolStale()) return fail('ORACLE_STALE: cannot value the exit safely');
    if (this.inFlightMints.has(params.mint)) return fail('DUPLICATE_IN_FLIGHT: another order is already working this mint');

    this.inFlightMints.add(params.mint);
    this.setState('EXECUTING', `Selling $${params.symbol}`);
    try {
      const venue = await this.resolveVenue(params.mint);
      const holding = await this.vault.getTokenHolding(params.mint);
      if (!holding) return fail('NO_TOKEN_BALANCE: wallet holds none of this mint');

      const portion = Math.max(0.01, Math.min(1, params.portion));
      const tokenUi = params.tokenAmountOverride && params.tokenAmountOverride > 0
        ? Math.min(params.tokenAmountOverride, holding.uiAmount)
        : holding.uiAmount * portion;
      if (tokenUi <= 0) return fail('ZERO_AMOUNT: nothing to sell');

      const rawAmount = BigInt(Math.floor(tokenUi * 10 ** holding.decimals));
      if (rawAmount <= 0n) return fail('ZERO_AMOUNT: raw token amount rounds to zero');

      const before = await this.snapshot(params.mint);
      const raw = await this.buildTransaction(
        'sell',
        params.mint,
        Number(rawAmount),
        venue,
        cfg.execution.max_slippage_bps,
        cfg.execution.priority_fee_micro_lamports,
        params.priorityMultiplier ?? 1,
        tokenUi,
      );
      const { signature, feeLamports } = await this.signSendConfirm(raw);
      const after = await this.snapshot(params.mint);

      const solReceived = Math.max(0, after.sol - before.sol);
      const tokensSold = Math.max(0, before.tokenAmount - after.tokenAmount);
      const solUsd = this.oracle.getSolUsd();
      const valueUsd = solReceived * solUsd;
      const fill: FillReport = {
        signature,
        mint: params.mint,
        symbol: params.symbol,
        side: 'SELL',
        tokenAmount: tokensSold > 0 ? tokensSold : tokenUi,
        solAmount: solReceived,
        priceUsd: (tokensSold > 0 ? tokensSold : tokenUi) > 0 ? valueUsd / (tokensSold > 0 ? tokensSold : tokenUi) : 0,
        valueUsd,
        feeUsd: (feeLamports / LAMPORTS_PER_SOL) * solUsd,
        reason: params.reason,
        ts: Date.now(),
      };
      const trade = this.recordSuccess(fill);
      this.store.insertTrade(trade);
      eventBus.emitEvent({ kind: 'TRADE', ts: Date.now(), trade });
      eventBus.emitEvent({ kind: 'FILL', ts: Date.now(), fill });
      this.log(
        'TRADE',
        `SOLD $${params.symbol} (${(portion * 100).toFixed(0)}%) :: received ${solReceived.toFixed(4)} SOL ($${valueUsd.toFixed(2)}) :: ${signature.slice(0, 12)}...`,
      );
      return trade;
    } catch (err) {
      this.lastError = (err as Error).message;
      const trade = fail(`EXECUTION_ERROR: ${(err as Error).message}`);
      this.store.insertTrade(trade);
      eventBus.emitEvent({ kind: 'TRADE', ts: Date.now(), trade });
      this.log('ERROR', `SELL FAILED $${params.symbol}: ${(err as Error).message}`);
      return trade;
    } finally {
      this.inFlightMints.delete(params.mint);
      this.setState(swarm.armed ? 'WATCHING' : 'DISARMED', `Last sell attempt $${params.symbol} finished in ${Date.now() - started}ms`);
    }
  }

  /* -------------------------------------------------------- browser mode */

  setBrowserMode(on: boolean): void {
    this.browserMode = on;
    this.browserPending.clear();
    this.setState(
      on ? 'DISARMED' : swarm.armed ? 'WATCHING' : 'DISARMED',
      on ? 'Browser signing: every trade needs your approval' : 'Signing wallet loaded, waiting for ARM',
    );
  }

  isBrowserMode(): boolean {
    return this.browserMode;
  }

  private purgeExpiredBrowserTxs(): void {
    const cutoff = Date.now() - BROWSER_TX_TTL_MS;
    for (const [id, pending] of this.browserPending) {
      if (pending.createdAt < cutoff) this.browserPending.delete(id);
    }
  }

  private async snapshotFor(mint: string, owner: string): Promise<{ sol: number; tokenAmount: number }> {
    const [sol, holding] = await Promise.all([
      this.vault.getSolBalanceFor(owner),
      this.vault.getTokenHoldingFor(owner, mint).catch((): TokenHolding | null => null),
    ]);
    return { sol, tokenAmount: holding?.uiAmount ?? 0 };
  }

  /** Builds an unsigned buy for a browser wallet and returns it as base64. */
  async prepareBrowserBuy(params: BuyParams, payer: string): Promise<{ id: string; side: 'BUY'; txBase64: string; expiresAt: number }> {
    assertPublicKey(payer);
    if (!swarm.alive || swarm.signingLocked) throw new Error('SIGNING_LOCKED: swarm is terminated');
    if (!swarm.armed) throw new Error('DISARMED: arm the swarm first');
    if (this.oracle.isSolStale()) throw new Error('ORACLE_STALE: SOL/USD price older than 15s');
    if (this.inFlightMints.has(params.mint)) throw new Error('DUPLICATE_IN_FLIGHT: another order is working this mint');
    const cfg = this.config.get();
    if (this.getOpenPositionCount() >= cfg.survival.max_concurrent_positions) {
      throw new Error(`POSITION_LIMIT: ${this.getOpenPositionCount()}/${cfg.survival.max_concurrent_positions} slots in use`);
    }
    const solUsd = this.oracle.getSolUsd();
    const runwayUsd = Math.max(0, cfg.survival.max_daily_loss_usd - this.getDrawdownUsd());
    let targetUsd = params.targetUsd ?? Math.min(cfg.survival.max_exposure_per_trade_usd, runwayUsd * 0.3);
    targetUsd = Math.min(targetUsd, cfg.survival.max_exposure_per_trade_usd, MAX_BUY_CEILING_USD);
    if (targetUsd < 2) throw new Error(`DUST_BUDGET: target $${targetUsd.toFixed(2)} is below the $2 minimum`);
    const venue = await this.resolveVenue(params.mint);
    const walletSol = await this.vault.getSolBalanceFor(payer);
    const availableSol = walletSol - cfg.survival.min_sol_reserve_for_gas;
    if (availableSol <= 0.001) throw new Error(`NO_SOL: the browser wallet holds ${walletSol.toFixed(4)} SOL`);
    let targetSol = targetUsd / solUsd;
    if (targetSol > availableSol) targetSol = availableSol;
    targetUsd = targetSol * solUsd;
    if (targetUsd < 2) throw new Error(`INSUFFICIENT_BALANCE: usable budget $${targetUsd.toFixed(2)} is below $2`);
    const lamports = Math.round(targetSol * LAMPORTS_PER_SOL);
    const before = await this.snapshotFor(params.mint, payer);
    const raw = await this.buildTransaction(
      'buy',
      params.mint,
      lamports,
      venue,
      cfg.execution.max_slippage_bps,
      cfg.execution.priority_fee_micro_lamports,
      1,
      0,
      payer,
    );
    this.purgeExpiredBrowserTxs();
    const id = crypto.randomUUID();
    this.browserPending.set(id, {
      id,
      side: 'BUY',
      mint: params.mint,
      symbol: params.symbol,
      reason: params.reason,
      payer,
      createdAt: Date.now(),
      targetUsd,
      tokenUi: 0,
      before,
    });
    this.log('INFO', `Browser signing request for $${params.symbol}: approve in your wallet (${(targetUsd).toFixed(2)} USD).`);
    return { id, side: 'BUY', txBase64: Buffer.from(raw).toString('base64'), expiresAt: Date.now() + BROWSER_TX_TTL_MS };
  }

  /** Builds an unsigned sell for a browser wallet and returns it as base64. */
  async prepareBrowserSell(
    params: { mint: string; symbol: string; portion: number; reason: string; priorityMultiplier?: number },
    payer: string,
  ): Promise<{ id: string; side: 'SELL'; txBase64: string; expiresAt: number }> {
    assertPublicKey(payer);
    if (!swarm.alive || swarm.signingLocked) throw new Error('SIGNING_LOCKED: swarm is terminated');
    if (this.oracle.isSolStale()) throw new Error('ORACLE_STALE: cannot value the exit safely');
    const venue = await this.resolveVenue(params.mint);
    const holding = await this.vault.getTokenHoldingFor(payer, params.mint);
    if (!holding) throw new Error('NO_TOKEN_BALANCE: the browser wallet holds none of this mint');
    const portion = Math.max(0.01, Math.min(1, params.portion));
    const tokenUi = holding.uiAmount * portion;
    if (tokenUi <= 0) throw new Error('ZERO_AMOUNT: nothing to sell');
    const rawAmount = BigInt(Math.floor(tokenUi * 10 ** holding.decimals));
    if (rawAmount <= 0n) throw new Error('ZERO_AMOUNT: raw token amount rounds to zero');
    const cfg = this.config.get();
    const before = await this.snapshotFor(params.mint, payer);
    const raw = await this.buildTransaction(
      'sell',
      params.mint,
      Number(rawAmount),
      venue,
      cfg.execution.max_slippage_bps,
      cfg.execution.priority_fee_micro_lamports,
      params.priorityMultiplier ?? 1,
      tokenUi,
      payer,
    );
    this.purgeExpiredBrowserTxs();
    const id = crypto.randomUUID();
    this.browserPending.set(id, {
      id,
      side: 'SELL',
      mint: params.mint,
      symbol: params.symbol,
      reason: params.reason,
      payer,
      createdAt: Date.now(),
      targetUsd: 0,
      tokenUi,
      before,
    });
    this.log('INFO', `Browser signing request to sell $${params.symbol}: approve in your wallet.`);
    return { id, side: 'SELL', txBase64: Buffer.from(raw).toString('base64'), expiresAt: Date.now() + BROWSER_TX_TTL_MS };
  }

  /** Broadcasts a transaction the browser wallet already signed. */
  async submitBrowserSigned(id: string, signedBase64: string): Promise<TradeRecord> {
    this.purgeExpiredBrowserTxs();
    const pending = this.browserPending.get(id);
    if (!pending) throw new Error('SIGN_REQUEST_EXPIRED: build the trade again');
    this.browserPending.delete(id);
    const signed = Uint8Array.from(Buffer.from(signedBase64, 'base64'));
    if (signed.length < 100) throw new Error('EMPTY_SIGNATURE: the wallet returned no transaction');
    const signature = await this.rpc.sendRawTransaction(signed, false);
    await this.confirmSignature(signature, this.config.get().execution.tx_confirm_timeout_ms);
    const feeLamports = await this.fetchFee(signature);
    const solUsd = this.oracle.getSolUsd();
    const after = await this.snapshotFor(pending.mint, pending.payer);
    this.tickOps();

    let fill: FillReport;
    if (pending.side === 'BUY') {
      const solSpent = Math.max(0, pending.before.sol - after.sol);
      const tokens = Math.max(0, after.tokenAmount - pending.before.tokenAmount);
      if (tokens <= 0) throw new Error('FILL_EMPTY: the transaction produced no tokens');
      const valueUsd = solSpent * solUsd;
      fill = {
        signature,
        mint: pending.mint,
        symbol: pending.symbol,
        side: 'BUY',
        tokenAmount: tokens,
        solAmount: solSpent,
        priceUsd: valueUsd / tokens,
        valueUsd,
        feeUsd: (feeLamports / LAMPORTS_PER_SOL) * solUsd,
        reason: `${pending.reason} (browser signed)`,
        ts: Date.now(),
      };
    } else {
      const sold = pending.tokenUi;
      const tokensSold = Math.max(0, pending.before.tokenAmount - after.tokenAmount);
      const solReceived = Math.max(0, after.sol - pending.before.sol);
      const valueUsd = solReceived * solUsd;
      fill = {
        signature,
        mint: pending.mint,
        symbol: pending.symbol,
        side: 'SELL',
        tokenAmount: tokensSold > 0 ? tokensSold : sold,
        solAmount: solReceived,
        priceUsd: (tokensSold > 0 ? tokensSold : sold) > 0 ? valueUsd / (tokensSold > 0 ? tokensSold : sold) : 0,
        valueUsd,
        feeUsd: (feeLamports / LAMPORTS_PER_SOL) * solUsd,
        reason: `${pending.reason} (browser signed)`,
        ts: Date.now(),
      };
    }

    const trade = this.recordSuccess(fill);
    this.store.insertTrade(trade);
    eventBus.emitEvent({ kind: 'TRADE', ts: Date.now(), trade });
    eventBus.emitEvent({ kind: 'FILL', ts: Date.now(), fill });
    if (pending.side === 'BUY') this.onBuyFill(fill);
    this.log(
      'TRADE',
      `${pending.side === 'BUY' ? 'BOUGHT' : 'SOLD'} $${pending.symbol} (browser signed) :: ${fill.solAmount.toFixed(4)} SOL :: ${signature.slice(0, 12)}...`,
    );
    return trade;
  }

  /* ---------------------------------------------------------------- venue */

  private async resolveVenue(mint: string): Promise<Venue> {
    const mintKey = new PublicKey(mint);
    const [mintInfo, curveInfo] = await Promise.all([
      this.rpc.call('getParsedAccountInfo', (conn) => conn.getParsedAccountInfo(mintKey, 'confirmed')),
      this.rpc.call('getAccountInfo', (conn) => conn.getAccountInfo(deriveBondingCurvePda(mintKey), 'confirmed')),
    ]);
    const parsed = mintInfo.value?.data && 'parsed' in mintInfo.value.data ? mintInfo.value.data.parsed : null;
    const decimals = Number((parsed?.info as { decimals?: number } | undefined)?.decimals ?? 6);
    // A graduated token has no bonding curve account, or a stub with no data.
    // Either way the trade must go through the AMM route.
    if (!curveInfo || !curveInfo.data || curveInfo.data.length < 8) return { graduated: true, curve: null, decimals };
    const curve = decodeBondingCurve(curveInfo.data);
    return { graduated: curve.complete, curve, decimals };
  }

  private async snapshot(mint: string): Promise<{ sol: number; tokenAmount: number }> {
    const [sol, holding] = await Promise.all([
      this.vault.getSolBalance(),
      this.vault.getTokenHolding(mint).catch((): TokenHolding | null => null),
    ]);
    return { sol, tokenAmount: holding?.uiAmount ?? 0 };
  }

  /* ---------------------------------------------------------- transaction */

  private async buildTransaction(
    action: 'buy' | 'sell',
    mint: string,
    amount: number,
    venue: Venue,
    slippageBps: number,
    priorityMicroLamports: number,
    priorityMultiplier: number,
    tokenUi = 0,
    payer?: string,
  ): Promise<Uint8Array> {
    const owner = payer ?? this.vault.address;
    if (!venue.graduated) {
      const body = {
        publicKey: owner,
        action,
        mint,
        amount: action === 'buy' ? (amount / LAMPORTS_PER_SOL).toFixed(6) : String(Number(tokenUi.toFixed(venue.decimals))),
        denominatedInSol: action === 'buy' ? 'true' : 'false',
        slippage: Number((slippageBps / 100).toFixed(1)),
        priorityFee: Number(Math.max(0.00001, (priorityMicroLamports * 200_000) / 1e15 * priorityMultiplier).toFixed(6)),
        pool: 'auto',
      };
      const res = await fetch(PUMPPORTAL_TRADE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/octet-stream' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`PumpPortal trade-local HTTP ${res.status} ${text.slice(0, 160)}`);
      }
      const buffer = await res.arrayBuffer();
      if (buffer.byteLength < 100) throw new Error('PumpPortal returned an empty transaction');
      return new Uint8Array(buffer);
    }

    if (action === 'buy') {
      const quote = await getQuote(WSOL_MINT, mint, amount, slippageBps);
      const tx = await buildSwapTransaction(quote, owner, priorityMicroLamports * priorityMultiplier);
      return tx.serialize();
    }
    const quote = await getQuote(mint, WSOL_MINT, amount, slippageBps);
    const tx = await buildSwapTransaction(quote, owner, priorityMicroLamports * priorityMultiplier);
    return tx.serialize();
  }

  private async signSendConfirm(raw: Uint8Array): Promise<{ signature: string; feeLamports: number }> {
    const cfg = this.config.get();
    const tx = VersionedTransaction.deserialize(raw);
    // Local signing only. Throws if signing is locked.
    this.vault.signTransaction(tx);
    const signed = tx.serialize();

    let signature: string;
    if (cfg.execution.use_jito_bundles) {
      signature = await this.broadcastJito(signed);
    } else {
      signature = await this.rpc.sendRawTransaction(signed, false);
    }

    await this.confirmSignature(signature, cfg.execution.tx_confirm_timeout_ms);
    const feeLamports = await this.fetchFee(signature);
    this.tickOps();
    void PUMP_FEE_BPS;
    return { signature, feeLamports };
  }

  private async broadcastJito(raw: Uint8Array): Promise<string> {
    const url = process.env.JITO_BLOCK_ENGINE_URL?.trim() || 'https://mainnet.block-engine.jito.wtf/api/v1/transactions';
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'sendTransaction',
      params: [Buffer.from(raw).toString('base64'), { encoding: 'base64' }],
    };
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`Jito HTTP ${res.status}`);
    const json = (await res.json()) as { result?: string; error?: { message?: string } };
    if (!json.result) {
      // Jito rejected the bundle: fall back to the public path so a protective
      // sell is never blocked by the tip path.
      this.log('WARN', `Jito rejected the transaction (${json.error?.message ?? 'unknown'}), falling back to RPC`);
      return this.rpc.sendRawTransaction(raw, false);
    }
    // Also diffused through the RPC pool for landing probability.
    this.rpc.sendRawTransaction(raw, true).catch(() => undefined);
    return json.result;
  }

  private async confirmSignature(signature: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastStatus: string | null = null;
    while (Date.now() < deadline) {
      const res = await this.rpc.call('getSignatureStatuses', (conn) =>
        conn.getSignatureStatuses([signature], { searchTransactionHistory: true }),
      );
      const status = res.value[0];
      if (status) {
        lastStatus = status.confirmationStatus ?? 'processed';
        if (status.err) throw new Error(`Transaction failed on chain: ${JSON.stringify(status.err)}`);
        if (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized') return;
      }
      await sleep(700);
    }
    throw new Error(`Confirmation timeout after ${timeoutMs}ms (last status ${lastStatus ?? 'unknown'})`);
  }

  private async fetchFee(signature: string): Promise<number> {
    try {
      const tx = await this.rpc.getParsedTransaction(signature);
      return Number(tx?.meta?.fee ?? 0);
    } catch {
      return 0;
    }
  }

  /* -------------------------------------------------------------- records */

  private recordSuccess(fill: FillReport): TradeRecord {
    return {
      id: crypto.randomUUID(),
      ts: fill.ts,
      iso: new Date(fill.ts).toISOString(),
      mint: fill.mint,
      symbol: fill.symbol,
      side: fill.side,
      reason: fill.reason,
      tokenAmount: fill.tokenAmount,
      solAmount: fill.solAmount,
      priceUsd: fill.priceUsd,
      valueUsd: fill.valueUsd,
      realizedPnlUsd: null,
      feeUsd: fill.feeUsd,
      signature: fill.signature,
      status: 'CONFIRMED',
    };
  }

  private recordFailure(mint: string, symbol: string, side: 'BUY' | 'SELL', error: string, reason: string): TradeRecord {
    const ts = Date.now();
    return {
      id: crypto.randomUUID(),
      ts,
      iso: new Date(ts).toISOString(),
      mint,
      symbol,
      side,
      reason,
      tokenAmount: 0,
      solAmount: 0,
      priceUsd: 0,
      valueUsd: 0,
      realizedPnlUsd: null,
      feeUsd: 0,
      signature: null,
      status: 'FAILED',
      error,
    };
  }

  /* ------------------------------------------------------------- plumbing */

  private tickOps(): void {
    this.opsWindow.push(Date.now());
    if (this.opsWindow.length > 200) this.opsWindow = this.opsWindow.slice(-200);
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

  private log(level: LogLevel, message: string): void {
    eventBus.emitEvent({ kind: 'LOG', ts: Date.now(), bot: this.key, level, message });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertPublicKey(address: string): void {
  try {
    new PublicKey(address);
  } catch {
    throw new Error('BAD_PUBLIC_KEY: connect the browser wallet again');
  }
}

export type { TokenCandidate };
