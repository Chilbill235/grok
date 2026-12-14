import crypto from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import type { AuditCheckResult, AuditVerdict, BotState, LogLevel, TokenCandidate } from '../core/types.js';
import type { ConfigManager } from '../core/configManager.js';
import type { UsdOracle } from '../core/usdOracle.js';
import type { RpcManager } from '../utils/rpcManager.js';
import type { TradeStore } from '../core/database.js';
import {
  WSOL_MINT,
  TOKEN_2022_PROGRAM_ID_STR,
  decodeBondingCurve,
  deriveBondingCurvePda,
  quoteBuy,
  quoteSell,
  type BondingCurveState,
} from '../utils/pumpCurveMath.js';
import { getQuote } from '../utils/jupiter.js';
import { eventBus } from '../core/eventBus.js';
import { swarm } from '../core/swarmState.js';

interface ShieldDeps {
  config: ConfigManager;
  rpc: RpcManager;
  oracle: UsdOracle;
  store: TradeStore;
  getCurve: (mint: string) => Promise<BondingCurveState | null>;
  onVerdict: (candidate: TokenCandidate, verdict: AuditVerdict) => void;
}

class CheckFailure extends Error {
  constructor(
    readonly reason: string,
    readonly detail: string,
  ) {
    super(detail);
  }
}

class AuditFailed extends Error {
  constructor(
    readonly reason: string,
    readonly checks: AuditCheckResult[],
  ) {
    super(reason);
  }
}

const VERDICT_TTL_MS = 120_000;
const BLACKLIST_TTL_MS = 30 * 60_000;
const RUGCHECK_DANGER_SCORE = 60;

export class ScamShield {
  readonly key = 'BOT2' as const;
  readonly name = 'SCAM-SHIELD';
  readonly role = 'Anti-rug & honeypot forensics';
  state: BotState = 'WATCHING';
  headline = 'Standing by for candidates';

  private readonly config: ConfigManager;
  private readonly rpc: RpcManager;
  private readonly oracle: UsdOracle;
  private readonly store: TradeStore;
  private readonly getCurve: (mint: string) => Promise<BondingCurveState | null>;
  private readonly onVerdict: (candidate: TokenCandidate, verdict: AuditVerdict) => void;

  private readonly queue: TokenCandidate[] = [];
  private readonly blacklist = new Map<string, { reason: string; at: number }>();
  private readonly passes = new Map<string, AuditVerdict>();
  private active = 0;
  private auditedTotal = 0;
  private rejectedTotal = 0;
  private opsPerSec = 0;
  private opsWindow: number[] = [];
  private statusTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(deps: ShieldDeps) {
    this.config = deps.config;
    this.rpc = deps.rpc;
    this.oracle = deps.oracle;
    this.store = deps.store;
    this.getCurve = deps.getCurve;
    this.onVerdict = deps.onVerdict;
  }

  start(): void {
    if (this.statusTimer) return;
    this.statusTimer = setInterval(() => {
      this.opsPerSec = this.opsWindow.filter((t) => Date.now() - t < 1_000).length;
      this.emitStatus();
    }, 1_000);
    this.emitStatus();
  }

  stop(): void {
    this.disposed = true;
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.statusTimer = null;
    this.queue.length = 0;
    this.state = 'TERMINATED';
    this.headline = 'Forensics offline';
    this.emitStatus();
  }

  enqueue(candidate: TokenCandidate): void {
    if (this.disposed || swarm.isDead) return;
    if (this.isBlacklisted(candidate.mint)) return;
    const cached = this.passes.get(candidate.mint);
    if (cached && cached.expiresAt > Date.now()) return;
    if (this.queue.some((c) => c.mint === candidate.mint)) return;
    if (this.queue.length >= 25) this.queue.shift();
    this.queue.push(candidate);
    this.log('INFO', `Queued $${candidate.symbol} for 9-point audit (${this.queue.length} waiting)`, candidate.mint);
    this.pump();
  }

  getVerdict(mint: string): AuditVerdict | null {
    const verdict = this.passes.get(mint);
    if (!verdict) return null;
    return verdict.expiresAt > Date.now() ? verdict : null;
  }

  isBlacklisted(mint: string): boolean {
    const entry = this.blacklist.get(mint);
    if (!entry) return false;
    if (Date.now() - entry.at > BLACKLIST_TTL_MS) {
      this.blacklist.delete(mint);
      return false;
    }
    return true;
  }

  stats(): { audited: number; rejected: number; blacklisted: number; queued: number } {
    return {
      audited: this.auditedTotal,
      rejected: this.rejectedTotal,
      blacklisted: this.blacklist.size,
      queued: this.queue.length,
    };
  }

  private pump(): void {
    while (this.active < 2 && this.queue.length > 0) {
      const candidate = this.queue.shift();
      if (!candidate) break;
      this.active += 1;
      void this.audit(candidate)
        .catch((err) => this.log('ERROR', `Audit crashed for $${candidate.symbol}: ${(err as Error).message}`, candidate.mint))
        .finally(() => {
          this.active -= 1;
          this.pump();
        });
    }
    this.state = this.active > 0 ? 'AUDITING' : 'WATCHING';
    this.headline = this.active > 0 ? `Auditing ${this.active} token(s)` : 'Standing by for candidates';
    this.emitStatus();
  }

  /* ---------------------------------------------------------------- audit */

  private async audit(candidate: TokenCandidate): Promise<void> {
    const cfg = this.config.get();
    const mintKey = new PublicKey(candidate.mint);
    const checks: AuditCheckResult[] = [];
    let decimals = 6;

    const step = async (index: number, name: string, fn: () => Promise<string>): Promise<void> => {
      const started = Date.now();
      try {
        const detail = await fn();
        const result: AuditCheckResult = { index, name, passed: true, fatal: false, detail, ms: Date.now() - started };
        checks.push(result);
        this.emitStep(candidate, result);
        this.tickOps();
      } catch (err) {
        const failure =
          err instanceof CheckFailure
            ? err
            : new CheckFailure(`FAIL_CHECK_${index}_ERROR`, `${name} could not complete: ${(err as Error).message}`);
        const result: AuditCheckResult = {
          index,
          name,
          passed: false,
          fatal: true,
          detail: failure.detail,
          ms: Date.now() - started,
        };
        checks.push(result);
        this.emitStep(candidate, result);
        throw new AuditFailed(failure.reason, checks);
      }
    };

    let reason = 'AUDIT_INCOMPLETE';
    try {
      // 1 - authorities
      const mintInfo = await this.rpc.call('getParsedAccountInfo', (conn) =>
        conn.getParsedAccountInfo(mintKey, 'confirmed'),
      );
      const mintValue = mintInfo.value;
      if (!mintValue) throw new CheckFailure('FAIL_MINT_NOT_FOUND', 'Mint account does not exist');
      const parsed = mintValue.data && 'parsed' in mintValue.data ? mintValue.data.parsed : null;
      const info = (parsed?.info ?? {}) as {
        mintAuthority?: string | null;
        freezeAuthority?: string | null;
        supply?: string;
        decimals?: number;
        extensions?: Array<{ extension?: string }>;
      };
      const ownerProgram = mintValue.owner.toBase58();
      decimals = Number(info.decimals ?? 6);
      const supplyRaw = BigInt(info.supply ?? '0');

      await step(1, 'Mint & freeze authority revocation', async () => {
        if (!cfg.forensics.require_revoked_authorities) return 'Authority check disabled by operator';
        if (info.mintAuthority) throw new CheckFailure('FAIL_AUTHORITY_ACTIVE', `Mint authority still live: ${info.mintAuthority}`);
        if (info.freezeAuthority) throw new CheckFailure('FAIL_AUTHORITY_ACTIVE', `Freeze authority still live: ${info.freezeAuthority}`);
        return 'Mint authority and freeze authority are both revoked';
      });

      // 2 - Token-2022 trap extensions
      await step(2, 'Token-2022 extension scan', async () => {
        if (ownerProgram !== TOKEN_2022_PROGRAM_ID_STR) return 'Classic SPL Token program, no 2022 extensions';
        const names = (info.extensions ?? []).map((e) => String(e.extension ?? ''));
        const traps = ['transferFeeConfig', 'permanentDelegate', 'transferHook'].filter((t) => names.includes(t));
        if (traps.length > 0) throw new CheckFailure('FAIL_TOKEN2022_TRAP', `Token-2022 trap extension(s): ${traps.join(', ')}`);
        return 'Token-2022 account has no fee, delegate or hook extension';
      });

      // 3 - holder concentration
      await step(3, 'Top-10 holder concentration', async () => {
        const [largest, supply] = await Promise.all([
          this.rpc.call('getTokenLargestAccounts', (conn) => conn.getTokenLargestAccounts(mintKey, 'confirmed')),
          this.rpc.call('getTokenSupply', (conn) => conn.getTokenSupply(mintKey, 'confirmed')),
        ]);
        const supplyUnits = BigInt(supply.value.amount || supplyRaw.toString());
        const curveAta = getAssociatedTokenAddressSync(mintKey, deriveBondingCurvePda(mintKey), true).toBase58();
        const holders = largest.value
          .filter((h) => {
            const address = typeof h.address === 'string' ? h.address : h.address.toBase58();
            return address !== curveAta;
          })
          .map((h) => ({ address: String(h.address), amount: BigInt(h.amount) }))
          .sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0));
        const top10 = holders.slice(0, 10).reduce((sum, h) => sum + Number(h.amount), 0);
        const top10Pct = supplyUnits > 0n ? (top10 / Number(supplyUnits)) * 100 : 0;
        const largestPct = supplyUnits > 0n && holders[0] ? (Number(holders[0].amount) / Number(supplyUnits)) * 100 : 0;
        if (top10Pct > cfg.forensics.max_top10_holder_pct) {
          throw new CheckFailure(
            'FAIL_WHALE_CONCENTRATION',
            `Top-10 non-LP holders own ${top10Pct.toFixed(1)}% (limit ${cfg.forensics.max_top10_holder_pct}%)`,
          );
        }
        if (largestPct > cfg.forensics.max_single_wallet_pct) {
          throw new CheckFailure(
            'FAIL_WHALE_CONCENTRATION',
            `Largest non-LP wallet owns ${largestPct.toFixed(1)}% (limit ${cfg.forensics.max_single_wallet_pct}%)`,
          );
        }
        return `Top-10 ${top10Pct.toFixed(1)}%, largest ${largestPct.toFixed(1)}%`;
      });

      // 4 - creator forensics
      await step(4, 'Creator wallet forensics', async () => {
        const creator = candidate.creator || (await this.fetchCreator(candidate.mint));
        if (!creator) throw new CheckFailure('FAIL_CREATOR_UNKNOWN', 'Creator wallet could not be resolved');
        if (candidate.creatorInitialBuySol > 0) {
          const accounts = await this.rpc.call('getTokenAccountsByOwner', (conn) =>
            conn.getTokenAccountsByOwner(new PublicKey(creator), { mint: mintKey }, 'confirmed'),
          );
          const balance = accounts.value.reduce((sum, acc) => {
            const parsedAcc = acc.account.data as { parsed?: { info?: { tokenAmount?: { uiAmount?: number | null } } } };
            return sum + Number(parsedAcc.parsed?.info?.tokenAmount?.uiAmount ?? 0);
          }, 0);
          if (balance <= 0) {
            throw new CheckFailure('FAIL_DEV_DUMPED', `Creator bought ${candidate.creatorInitialBuySol.toFixed(3)} SOL at launch and now holds 0 tokens`);
          }
        }
        const created = await this.countRecentCreations(creator);
        if (created !== null && created >= 3) {
          throw new CheckFailure('FAIL_SERIAL_RUGGER', `Creator launched ${created} tokens in the last 24h`);
        }
        return created === null
          ? 'Creator hold check passed; creation history oracle unavailable'
          : `Creator holds tokens, ${created} creation(s) in 24h`;
      });

      // 5 - same slot bundle
      await step(5, 'Same-slot Jito sniper bundle detection', async () => {
        const signatures = await this.rpc.call('getSignaturesForAddress', (conn) =>
          conn.getSignaturesForAddress(mintKey, { limit: 30 }, 'confirmed'),
        );
        if (signatures.length === 0) return 'No signature history yet, bundle risk not measurable';
        const creationSlot = signatures[signatures.length - 1]?.slot ?? 0;
        const sameSlot = signatures.filter((s) => s.slot === creationSlot && !s.err).slice(0, 8);
        const buyers = new Set<string>();
        await Promise.all(
          sameSlot.map(async (entry) => {
            try {
              const tx = await this.rpc.getParsedTransaction(entry.signature);
              const keys = tx?.transaction?.message?.accountKeys ?? [];
              for (const key of keys) {
                if (key.signer) buyers.add(key.pubkey.toBase58());
              }
            } catch {
              /* a single miss does not invalidate the check */
            }
          }),
        );
        if (buyers.size >= cfg.forensics.max_same_slot_bundle_buys) {
          throw new CheckFailure(
            'FAIL_BUNDLED_SNIPERS',
            `${buyers.size} distinct signers bought in creation slot ${creationSlot} (limit ${cfg.forensics.max_same_slot_bundle_buys})`,
          );
        }
        return `${buyers.size} distinct signer(s) in creation slot ${creationSlot}`;
      });

      // 6 - liquidity and age
      await step(6, 'Liquidity depth & pool age', async () => {
        const priceUsd = candidate.priceUsd || (await this.oracle.getTokenUsd(candidate.mint));
        const age = candidate.ageSeconds > 0 ? candidate.ageSeconds : (Date.now() - candidate.createdAt) / 1000;
        if (candidate.liquidityUsd < cfg.forensics.min_quote_depth_usd) {
          throw new CheckFailure(
            'FAIL_LOW_LIQUIDITY',
            `Liquidity $${Math.round(candidate.liquidityUsd).toLocaleString()} below $${cfg.forensics.min_quote_depth_usd.toLocaleString()} floor`,
          );
        }
        if (age < cfg.forensics.min_pool_age_sec) {
          throw new CheckFailure('FAIL_TOO_YOUNG', `Pool age ${age.toFixed(0)}s below ${cfg.forensics.min_pool_age_sec}s minimum`);
        }
        if (age > cfg.forensics.max_pool_age_sec) {
          throw new CheckFailure('FAIL_TOO_OLD', `Pool age ${age.toFixed(0)}s above ${cfg.forensics.max_pool_age_sec}s maximum`);
        }
        return `Liquidity $${Math.round(candidate.liquidityUsd).toLocaleString()}, age ${age.toFixed(0)}s, price $${priceUsd.toFixed(8)}`;
      });

      // 7 - RugCheck oracle
      await step(7, 'RugCheck.xyz risk oracle', async () => {
        if (!cfg.forensics.enable_rugcheck_api) return 'Disabled by operator';
        const report = await this.fetchRugCheck(candidate.mint);
        const dangers = (report.risks ?? []).filter((r) => String(r.level).toLowerCase() === 'danger');
        if (dangers.length > 0) {
          throw new CheckFailure('FAIL_RUGCHECK_DANGER', `RugCheck danger: ${dangers.map((d) => d.name ?? 'risk').join(', ')}`);
        }
        const score = Number(report.score_normalised ?? 0);
        if (score >= RUGCHECK_DANGER_SCORE) {
          throw new CheckFailure('FAIL_RUGCHECK_DANGER', `RugCheck normalised risk ${score.toFixed(0)} >= ${RUGCHECK_DANGER_SCORE}`);
        }
        return `RugCheck score ${score.toFixed(0)}, no danger flags`;
      });

      // 8 - metadata and copycat spam
      await step(8, 'Metadata & duplicate ticker check', async () => {
        const symbol = (candidate.symbol ?? '').trim();
        const name = (candidate.name ?? '').trim();
        if (!symbol || !name || symbol === '???' || symbol === 'UNKNOWN') {
          throw new CheckFailure('FAIL_COPYCAT_SPAM', 'Missing or placeholder name/symbol metadata');
        }
        const blocked = this.store.blockedRecently(symbol, 15 * 60_000);
        if (blocked) {
          throw new CheckFailure('FAIL_COPYCAT_SPAM', `Ticker $${symbol} was rejected as a rug in the last 15 minutes (${blocked})`);
        }
        return `Metadata present: $${symbol} / ${name}`;
      });

      // 9 - anti-honeypot round trip
      await step(9, 'Anti-honeypot exit simulation', async () => {
        if (!cfg.forensics.enable_honeypot_simulation) return 'Disabled by operator';
        const plannedUsd = Math.min(cfg.survival.max_exposure_per_trade_usd, 10);
        const solUsd = this.oracle.getSolUsd();
        if (solUsd <= 0) throw new CheckFailure('FAIL_HONEYPOT_SIMULATION', 'SOL/USD oracle unavailable, cannot size the exit test');
        const lamports = BigInt(Math.max(2_000_000, Math.round((plannedUsd / solUsd) * 1e9)));
        if (candidate.graduated) {
          const buy = await getQuote(WSOL_MINT, candidate.mint, lamports.toString(), cfg.execution.max_slippage_bps);
          const sell = await getQuote(candidate.mint, WSOL_MINT, buy.outAmount, cfg.execution.max_slippage_bps);
          const roundTrip = Number(sell.outAmount) / Number(lamports);
          const impactBps = Math.round(Number(buy.priceImpactPct) * 10_000);
          if (roundTrip < 0.7) {
            throw new CheckFailure('FAIL_HONEYPOT_SIMULATION', `Round-trip recovery ${(roundTrip * 100).toFixed(1)}% indicates a hidden sell tax`);
          }
          if (impactBps > cfg.execution.max_slippage_bps * 4) {
            throw new CheckFailure('FAIL_HONEYPOT_SIMULATION', `Price impact ${impactBps}bps far above tolerance`);
          }
          return `Jupiter round trip ${(roundTrip * 100).toFixed(1)}%, impact ${impactBps}bps`;
        }
        const curve = await this.getCurve(candidate.mint);
        if (!curve) throw new CheckFailure('FAIL_HONEYPOT_SIMULATION', 'Bonding curve account unavailable for exit math');
        const buy = quoteBuy(curve, lamports);
        if (buy.tokensOut <= 0n) throw new CheckFailure('FAIL_HONEYPOT_SIMULATION', 'Bonding curve buy simulation returned zero tokens');
        const sell = quoteSell(curve, buy.tokensOut, decimals);
        const roundTrip = Number(sell.solOutLamports) / Number(lamports);
        if (roundTrip < 0.85) {
          throw new CheckFailure('FAIL_HONEYPOT_SIMULATION', `Curve round trip ${(roundTrip * 100).toFixed(1)}% below 85%`);
        }
        if (buy.priceImpactBps > cfg.execution.max_slippage_bps) {
          throw new CheckFailure('FAIL_HONEYPOT_SIMULATION', `Curve price impact ${buy.priceImpactBps}bps above ${cfg.execution.max_slippage_bps}bps`);
        }
        return `Curve round trip ${(roundTrip * 100).toFixed(1)}%, impact ${buy.priceImpactBps}bps`;
      });

      reason = '9/9 PASS';
    } catch (err) {
      if (err instanceof AuditFailed) {
        reason = err.reason;
      } else {
        reason = 'FAIL_INTERNAL_AUDIT_ERROR';
      }
    }

    const passed = reason === '9/9 PASS';
    const issuedAt = Date.now();
    const fingerprint = crypto
      .createHash('sha256')
      .update(`${candidate.mint}|${issuedAt}|${checks.map((c) => `${c.index}:${c.passed}`).join(',')}`)
      .digest('hex')
      .slice(0, 20);
    const verdict: AuditVerdict = {
      mint: candidate.mint,
      symbol: candidate.symbol,
      passed,
      reason,
      checks,
      issuedAt,
      expiresAt: issuedAt + VERDICT_TTL_MS,
      fingerprint,
    };

    this.auditedTotal += 1;
    if (passed) {
      this.passes.set(candidate.mint, verdict);
      this.log('INFO', `$${candidate.symbol} PASSED 9/9 :: verdict ${fingerprint} :: cleared to trade for 120s`, candidate.mint);
    } else {
      this.rejectedTotal += 1;
      this.blacklist.set(candidate.mint, { reason, at: Date.now() });
      this.store.insertBlocked(candidate.mint, candidate.symbol, reason);
      this.log('AUDIT', `REJECTED $${candidate.symbol}: ${reason} :: ${checks[checks.length - 1]?.detail ?? 'no detail'}`, candidate.mint);
    }

    eventBus.emitEvent({ kind: 'AUDIT_VERDICT', ts: Date.now(), verdict });
    this.onVerdict(candidate, verdict);
    this.state = 'WATCHING';
    this.headline = `Last: $${candidate.symbol} ${passed ? 'PASS' : reason}`;
    this.emitStatus();
  }

  /* ----------------------------------------------------------- external */

  private async fetchCreator(mint: string): Promise<string> {
    const info = await this.rpc.call('getAccountInfo', (conn) => conn.getAccountInfo(new PublicKey(mint), 'confirmed'));
    if (!info) return '';
    let offset = 8;
    for (let i = 0; i < 3; i += 1) {
      if (offset + 4 > info.data.length) return '';
      const len = info.data.readUInt32LE(offset);
      offset += 4 + len;
    }
    if (offset + 32 > info.data.length) return '';
    return new PublicKey(info.data.subarray(offset, offset + 32)).toBase58();
  }

  private async countRecentCreations(creator: string): Promise<number | null> {
    try {
      const res = await fetch(
        `https://frontend-api.pump.fun/coins/user-created-coins/${creator}?offset=0&limit=50&includeNsfw=true`,
        { signal: AbortSignal.timeout(1_500), headers: { accept: 'application/json' } },
      );
      if (!res.ok) return null;
      const body = (await res.json()) as unknown;
      if (!Array.isArray(body)) return null;
      const cutoff = Date.now() - 24 * 60 * 60_000;
      return body.filter((coin) => {
        const created = Number((coin as { created_timestamp?: number }).created_timestamp ?? 0);
        return created >= cutoff;
      }).length;
    } catch {
      return null;
    }
  }

  private async fetchRugCheck(mint: string): Promise<{
    score_normalised?: number;
    risks?: Array<{ name?: string; level?: string; description?: string }>;
  }> {
    const headers: Record<string, string> = { accept: 'application/json' };
    const key = process.env.RUGCHECK_API_KEY?.trim();
    if (key) headers['x-api-key'] = key;
    const res = await fetch(`https://api.rugcheck.xyz/v1/tokens/${mint}/report/summary`, {
      signal: AbortSignal.timeout(1_500),
      headers,
    });
    if (!res.ok) throw new Error(`RugCheck HTTP ${res.status}`);
    return (await res.json()) as {
      score_normalised?: number;
      risks?: Array<{ name?: string; level?: string; description?: string }>;
    };
  }

  /* ------------------------------------------------------------- plumbing */

  private emitStep(candidate: TokenCandidate, check: AuditCheckResult): void {
    eventBus.emitEvent({
      kind: 'AUDIT_STEP',
      ts: Date.now(),
      mint: candidate.mint,
      symbol: candidate.symbol,
      check,
    });
  }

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

  private log(level: LogLevel, message: string, mint?: string): void {
    void mint;
    eventBus.emitEvent({ kind: 'LOG', ts: Date.now(), bot: this.key, level, message });
  }
}

export function curveFromAccount(data: Buffer | Uint8Array): BondingCurveState {
  return decodeBondingCurve(data);
}
