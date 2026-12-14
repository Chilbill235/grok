import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { CONFIG_PATH, DATA_DIR } from './paths.js';
import type { OperatorConfig } from './types.js';

const pct = z.number().min(0).max(1000);
const usd = z.number().min(0).max(1_000_000);
const portion = z.number().min(0.01).max(1);

export const OperatorConfigSchema = z.object({
  survival: z.object({
    max_daily_loss_usd: usd,
    survival_floor_usd: usd,
    max_concurrent_positions: z.number().int().min(1).max(20),
    max_exposure_per_trade_usd: usd,
    min_sol_reserve_for_gas: z.number().min(0).max(100),
  }),
  forensics: z.object({
    min_pool_age_sec: z.number().min(0).max(86_400),
    max_pool_age_sec: z.number().min(1).max(604_800),
    min_quote_depth_usd: usd,
    max_top10_holder_pct: pct,
    max_single_wallet_pct: pct,
    max_dev_sold_pct: pct,
    max_same_slot_bundle_buys: z.number().int().min(0).max(100),
    require_revoked_authorities: z.boolean(),
    enable_rugcheck_api: z.boolean(),
    enable_honeypot_simulation: z.boolean(),
  }),
  strategy: z.object({
    min_fomo_score: z.number().min(0).max(100),
    min_bonding_curve_pct: pct,
    max_bonding_curve_pct: pct,
    min_buy_sell_ratio: z.number().min(0).max(100),
    min_tx_per_minute: z.number().int().min(0).max(100_000),
    min_unique_buyers_5m: z.number().int().min(0).max(100_000),
  }),
  execution: z.object({
    max_slippage_bps: z.number().int().min(1).max(5000),
    priority_fee_micro_lamports: z.number().int().min(0).max(50_000_000),
    jito_tip_sol: z.number().min(0).max(1),
    use_jito_bundles: z.boolean(),
    tx_confirm_timeout_ms: z.number().int().min(1000).max(120_000),
  }),
  exit_rules: z.object({
    tp1_pct: z.number().min(1).max(10_000),
    tp1_sell_portion: portion,
    tp2_pct: z.number().min(1).max(10_000),
    tp2_sell_portion: portion,
    trailing_stop_pct: z.number().min(0.5).max(99),
    hard_stop_loss_pct: z.number().min(0.5).max(99),
    stagnation_timeout_sec: z.number().int().min(10).max(86_400),
    emergency_exit_on_dev_sell: z.boolean(),
  }),
});

type Listener = (config: OperatorConfig, reason: 'boot' | 'saved' | 'external') => void;

export class ConfigManager {
  private config: OperatorConfig;
  private readonly listeners = new Set<Listener>();
  private watcher: fs.FSWatcher | null = null;
  private lastRaw = '';
  private reloadTimer: NodeJS.Timeout | null = null;

  constructor(private readonly filePath: string = CONFIG_PATH) {
    this.config = this.readAndValidate('boot');
    this.lastRaw = fs.readFileSync(this.filePath, 'utf8');
  }

  private readAndValidate(reason: 'boot' | 'saved' | 'external'): OperatorConfig {
    let rawText: string;
    try {
      rawText = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      throw new Error(`Operator config not found: ${this.filePath}`);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText) as unknown;
    } catch (err) {
      throw new Error(`operator.json is not valid JSON: ${(err as Error).message}`);
    }
    const result = OperatorConfigSchema.safeParse(parsedJson);
    if (!result.success) {
      const detail = result.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
      throw new Error(`operator.json failed validation (${reason}): ${detail}`);
    }
    const cfg = result.data as OperatorConfig;
    this.assertSane(cfg);
    return cfg;
  }

  /** Cross-field rules that zod cannot express alone. */
  private assertSane(cfg: OperatorConfig): void {
    if (cfg.survival.survival_floor_usd >= cfg.survival.max_daily_loss_usd) {
      throw new Error('survival_floor_usd must be lower than max_daily_loss_usd');
    }
    if (cfg.strategy.min_bonding_curve_pct >= cfg.strategy.max_bonding_curve_pct) {
      throw new Error('min_bonding_curve_pct must be lower than max_bonding_curve_pct');
    }
    if (cfg.exit_rules.tp1_pct >= cfg.exit_rules.tp2_pct) {
      throw new Error('tp1_pct must be lower than tp2_pct');
    }
  }

  get(): OperatorConfig {
    return this.config;
  }

  /** Merge a partial config from the GUI, validate, persist atomically, apply. */
  update(patch: unknown): OperatorConfig {
    const merged = deepMerge(structuredClone(this.config) as unknown as Record<string, unknown>, patch);
    const result = OperatorConfigSchema.safeParse(merged);
    if (!result.success) {
      const detail = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new Error(`Rejected config: ${detail}`);
    }
    const cfg = result.data as OperatorConfig;
    this.assertSane(cfg);
    this.persist(cfg);
    this.config = cfg;
    this.lastRaw = JSON.stringify(JSON.parse(JSON.stringify(cfg)), null, 2);
    for (const listener of this.listeners) listener(cfg, 'saved');
    return cfg;
  }

  private persist(cfg: OperatorConfig): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  /** Watch the file on disk so hand edits hot-reload without a restart. */
  startWatching(): void {
    if (this.watcher) return;
    try {
      this.watcher = fs.watch(path.dirname(this.filePath), { persistent: false }, (_evt, filename) => {
        if (!filename || filename.toString() !== path.basename(this.filePath)) return;
        if (this.reloadTimer) clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => this.reloadExternal(), 250);
      });
    } catch (err) {
      console.warn(`[config] hot-reload watcher unavailable: ${(err as Error).message}`);
    }
  }

  private reloadExternal(): void {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      if (raw === this.lastRaw) return;
      const next = this.readAndValidate('external');
      this.config = next;
      this.lastRaw = raw;
      for (const listener of this.listeners) listener(next, 'external');
    } catch (err) {
      console.error(`[config] external edit rejected, keeping previous config: ${(err as Error).message}`);
    }
  }

  onChange(listener: Listener): void {
    this.listeners.add(listener);
  }

  static ensureDataDir(): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function deepMerge(base: Record<string, unknown>, patch: unknown): Record<string, unknown> {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    const current = out[key];
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      current !== null &&
      typeof current === 'object' &&
      !Array.isArray(current)
    ) {
      out[key] = deepMerge(current as Record<string, unknown>, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function defaultConfigPath(): string {
  return CONFIG_PATH;
}
