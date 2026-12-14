/**
 * Domain types shared by the four bots, the persistence layer and the GUI.
 */

export type BotKey = 'BOT1' | 'BOT2' | 'BOT3' | 'BOT4';

export type BotState =
  | 'BOOTING'
  | 'WATCHING'
  | 'AUDITING'
  | 'EXECUTING'
  | 'GUARDING'
  | 'DISARMED'
  | 'ERROR'
  | 'TERMINATED';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'TRADE' | 'AUDIT';

export type Side = 'BUY' | 'SELL';

export type DeathCause =
  | 'MAX_DAILY_LOSS_BREACHED'
  | 'SURVIVAL_FLOOR_BREACHED'
  | 'OPERATOR_MANUAL_KILL';

/* ------------------------------------------------------------------ radar */

export interface TradeTick {
  mint: string;
  side: 'buy' | 'sell';
  solAmount: number;
  tokenAmount: number;
  trader: string;
  marketCapSol: number;
  vSolInBondingCurve: number;
  vTokensInBondingCurve: number;
  ts: number;
}

export interface TokenCandidate {
  mint: string;
  symbol: string;
  name: string;
  creator: string;
  creatorInitialBuySol: number;
  createdAt: number;
  ageSeconds: number;
  graduated: boolean;
  priceSol: number;
  priceUsd: number;
  marketCapUsd: number;
  liquidityUsd: number;
  bondingCurvePct: number;
  fomoScore: number;
  txPerMinute: number;
  velocityAcceleration: number;
  uniqueBuyers5m: number;
  buySellRatio: number;
  buys5m: number;
  sells5m: number;
  lastTradeTs: number;
  auditStatus: 'PENDING' | 'RUNNING' | 'PASS' | 'FAIL' | 'SKIPPED';
  auditReason?: string;
  auditPassedChecks?: number;
  watched: boolean;
  source: 'pumpportal' | 'dexscreener' | 'manual';
}

/* ------------------------------------------------------------------ audit */

export interface AuditCheckResult {
  index: number;
  name: string;
  passed: boolean;
  fatal: boolean;
  detail: string;
  ms: number;
}

export interface AuditVerdict {
  mint: string;
  symbol: string;
  passed: boolean;
  reason: string;
  checks: AuditCheckResult[];
  issuedAt: number;
  expiresAt: number;
  /** Timestamped verdict fingerprint, binds a pass to one audit run. */
  fingerprint: string;
}

/* -------------------------------------------------------------- execution */

export interface FillReport {
  signature: string | null;
  mint: string;
  symbol: string;
  side: Side;
  tokenAmount: number;
  solAmount: number;
  priceUsd: number;
  valueUsd: number;
  feeUsd: number;
  reason: string;
  ts: number;
}

export interface TradeRecord {
  id: string;
  ts: number;
  iso: string;
  mint: string;
  symbol: string;
  side: Side;
  reason: string;
  tokenAmount: number;
  solAmount: number;
  priceUsd: number;
  valueUsd: number;
  realizedPnlUsd: number | null;
  feeUsd: number;
  signature: string | null;
  status: 'CONFIRMED' | 'FAILED' | 'REJECTED';
  error?: string;
}

export interface Position {
  id: string;
  mint: string;
  symbol: string;
  openedAt: number;
  tokenAmount: number;
  originalTokenAmount: number;
  costBasisUsd: number;
  originalCostUsd: number;
  avgEntryPriceUsd: number;
  peakPriceUsd: number;
  lastPriceUsd: number;
  currentValueUsd: number;
  unrealizedPnlUsd: number;
  unrealizedPnlPct: number;
  drawdownFromPeakPct: number;
  tp1Hit: boolean;
  tp2Hit: boolean;
  entryTx: string | null;
  lastTradeTs: number;
  devWallet: string | null;
  status: 'OPEN' | 'CLOSED';
}

/* --------------------------------------------------------------- survival */

export interface SurvivalPulse {
  ts: number;
  alive: boolean;
  armed: boolean;
  signingLocked: boolean;
  solUsd: number;
  solUsdStale: boolean;
  walletSol: number;
  walletUsd: number;
  positionsUsd: number;
  equityUsd: number;
  sessionStartEquityUsd: number;
  netPnlUsd: number;
  netPnlPct: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  drawdownUsd: number;
  runwayUsd: number;
  healthPct: number;
  openPositions: number;
  closedTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number;
  rpcLatencyMs: number;
}

export interface EquityPoint {
  ts: number;
  equityUsd: number;
  floorUsd: number;
}

export interface DeathCertificate {
  id: string;
  ts: number;
  iso: string;
  cause: DeathCause;
  finalEquityUsd: number;
  totalLostUsd: number;
  sessionStartEquityUsd: number;
  openPositionsSnapshot: Position[];
  tradeCount: number;
  lastTrades: TradeRecord[];
}

/* ----------------------------------------------------------------- events */

export type AppEvent =
  | { kind: 'LOG'; ts: number; bot: BotKey; level: LogLevel; message: string }
  | { kind: 'STATUS'; ts: number; bot: BotKey; state: BotState; opsPerSec: number; headline: string }
  | { kind: 'RADAR'; ts: number; tokens: TokenCandidate[] }
  | { kind: 'AUDIT_STEP'; ts: number; mint: string; symbol: string; check: AuditCheckResult }
  | { kind: 'AUDIT_VERDICT'; ts: number; verdict: AuditVerdict }
  | { kind: 'FILL'; ts: number; fill: FillReport }
  | { kind: 'POSITION_UPDATE'; ts: number; position: Position }
  | { kind: 'POSITION_CLOSED'; ts: number; position: Position; trade: TradeRecord | null }
  | { kind: 'TRADE'; ts: number; trade: TradeRecord }
  | { kind: 'SURVIVAL_PULSE'; ts: number; pulse: SurvivalPulse }
  | { kind: 'SWARM_TERMINATED'; ts: number; certificate: DeathCertificate }
  | { kind: 'ORACLE'; ts: number; solUsd: number; stale: boolean; source: string }
  | { kind: 'EQUITY_POINT'; ts: number; point: EquityPoint }
  | { kind: 'CONFIG'; ts: number; config: OperatorConfig }
  | { kind: 'BOTS'; ts: number; bots: BotSnapshot[] };

export interface BotSnapshot {
  key: BotKey;
  name: string;
  role: string;
  state: BotState;
  opsPerSec: number;
  headline: string;
}

/* ----------------------------------------------------------------- config */

export interface OperatorConfig {
  survival: {
    max_daily_loss_usd: number;
    survival_floor_usd: number;
    max_concurrent_positions: number;
    max_exposure_per_trade_usd: number;
    min_sol_reserve_for_gas: number;
  };
  forensics: {
    min_pool_age_sec: number;
    max_pool_age_sec: number;
    min_quote_depth_usd: number;
    max_top10_holder_pct: number;
    max_single_wallet_pct: number;
    max_dev_sold_pct: number;
    max_same_slot_bundle_buys: number;
    require_revoked_authorities: boolean;
    enable_rugcheck_api: boolean;
    enable_honeypot_simulation: boolean;
  };
  strategy: {
    min_fomo_score: number;
    min_bonding_curve_pct: number;
    max_bonding_curve_pct: number;
    min_buy_sell_ratio: number;
    min_tx_per_minute: number;
    min_unique_buyers_5m: number;
  };
  execution: {
    max_slippage_bps: number;
    priority_fee_micro_lamports: number;
    jito_tip_sol: number;
    use_jito_bundles: boolean;
    tx_confirm_timeout_ms: number;
  };
  exit_rules: {
    tp1_pct: number;
    tp1_sell_portion: number;
    tp2_pct: number;
    tp2_sell_portion: number;
    trailing_stop_pct: number;
    hard_stop_loss_pct: number;
    stagnation_timeout_sec: number;
    emergency_exit_on_dev_sell: boolean;
  };
}
