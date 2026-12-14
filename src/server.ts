import './core/env.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import express from 'express';
import type { Request, Response } from 'express';
import type {
  AppEvent,
  BotKey,
  BotSnapshot,
  DeathCause,
  OperatorConfig,
  TradeRecord,
} from './core/types.js';
import { ConfigManager } from './core/configManager.js';
import { openPersistence, type TradeStore } from './core/database.js';
import { UsdOracle } from './core/usdOracle.js';
import { WalletVault } from './core/walletVault.js';
import { RpcManager } from './utils/rpcManager.js';
import { eventBus } from './core/eventBus.js';
import { swarm } from './core/swarmState.js';
import { PUBLIC_DIR, ROOT_DIR, DATA_DIR } from './core/paths.js';
import { activePath, importWallet, listWallets, setActivePath } from './core/walletRegistry.js';
import { WatcherScout } from './bots/bot1_WatcherScout.js';
import { ScamShield } from './bots/bot2_ScamShield.js';
import { TradeExecutor } from './bots/bot3_TradeExecutor.js';
import { ProfitReaper } from './bots/bot4_ProfitReaper.js';
import { decodeBondingCurve, deriveBondingCurvePda, type BondingCurveState } from './utils/pumpCurveMath.js';
import { PublicKey } from '@solana/web3.js';

const PORT = Number(process.env.PORT ?? 8765);
const HOST = process.env.HOST ?? '127.0.0.1';
const BANNER = '='.repeat(74);

interface Refs {
  scout?: WatcherScout;
  shield?: ScamShield;
  executor?: TradeExecutor;
  reaper?: ProfitReaper;
  store?: TradeStore;
  config?: ConfigManager;
  oracle?: UsdOracle;
  rpc?: RpcManager;
  vault?: WalletVault;
}

const refs: Refs = {};

// local  = BOT 3 signs with the keypair file in memory
// browser = the connected browser wallet signs every trade itself
let signingMode: 'local' | 'browser' = 'local';
let browserWalletAddress = '';

const BROWSER_WALLET_FILE = path.join(DATA_DIR, 'browser-wallet.json');

function loadBrowserWallet(): string {
  try {
    const json = JSON.parse(fs.readFileSync(BROWSER_WALLET_FILE, 'utf8')) as { address?: string };
    return typeof json.address === 'string' ? json.address : '';
  } catch {
    return '';
  }
}

function saveBrowserWallet(address: string): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(BROWSER_WALLET_FILE, JSON.stringify({ address, at: Date.now() }, null, 2));
  } catch {
    /* remembering the address is a convenience, not a requirement */
  }
}

/* --------------------------------------------------------------- hub ---- */

class CommandHub {
  private readonly wss: WebSocketServer;
  private queue: AppEvent[] = [];
  private flushTimer: NodeJS.Timeout;
  private heartbeat: NodeJS.Timeout;

  constructor(server: http.Server) {
    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.wss.on('connection', (socket) => {
      socket.send(JSON.stringify(this.snapshotMessage()));
      socket.on('message', (raw) => void handleCommand(socket, raw.toString()));
      socket.on('error', () => undefined);
    });
    this.flushTimer = setInterval(() => this.flush(), 50);
    this.heartbeat = setInterval(() => {
      for (const client of this.wss.clients) {
        if (client.readyState === WebSocket.OPEN) client.ping();
      }
    }, 30_000);

    eventBus.onEvent((event) => {
      if (this.queue.length < 600) this.queue.push(event);
    });
  }

  get clientCount(): number {
    return this.wss.clients.size;
  }

  snapshotMessage(): unknown {
    return buildSnapshot();
  }

  broadcast(payload: unknown): void {
    const text = JSON.stringify(payload);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(text);
    }
  }

  private flush(): void {
    if (this.queue.length === 0) return;
    const events = this.queue.splice(0, 300);
    this.broadcast({ type: 'events', events });
  }

  close(): void {
    clearInterval(this.flushTimer);
    clearInterval(this.heartbeat);
    this.wss.close();
  }
}

let hub: CommandHub | null = null;

function buildSnapshot(): unknown {
  const reaper = refs.reaper;
  const scout = refs.scout;
  const shield = refs.shield;
  const store = refs.store;
  const config = refs.config;
  const vault = refs.vault;
  const oracle = refs.oracle;
  const rpc = refs.rpc;
  return {
    type: 'snapshot',
    ts: Date.now(),
    mode: 'MAINNET',
    swarm: {
      alive: swarm.alive,
      armed: swarm.armed,
      signingLocked: swarm.signingLocked,
      terminatedAt: swarm.terminatedAt,
      terminationCause: swarm.terminationCause,
      startedAt: swarm.startedAt,
      address: vault?.isLoaded ? vault.address : null,
      keypairLoaded: !!vault?.isLoaded,
      oracleSource: oracle?.getSolSource() ?? 'none',
      oracleStale: oracle?.isSolStale() ?? true,
      rpcLatencyMs: rpc?.lastLatencyMs ?? 0,
      rpcEndpoints: rpc?.endpointCount ?? 0,
      tradeStream: scout?.isTradeStreamEnabled() ?? false,
      signingMode,
      browserWallet: browserWalletAddress || null,
      clients: hub?.clientCount ?? 0,
    },
    pulse: reaper?.getPulse() ?? null,
    config: config?.get() ?? null,
    bots: botSnapshots(),
    radar: scout?.getRadar() ?? [],
    positions: reaper?.getPositions() ?? [],
    trades: store?.recentTrades(120) ?? [],
    equity: store?.recentEquity(400) ?? [],
    audit: shield?.stats() ?? { audited: 0, rejected: 0, blacklisted: 0, queued: 0 },
    events: eventBus.recentLogEvents(80),
  };
}

const botMeta: Record<BotKey, { name: string; role: string }> = {
  BOT1: { name: 'WATCHER-SCOUT', role: 'Discovery & FOMO radar' },
  BOT2: { name: 'SCAM-SHIELD', role: 'Anti-rug & honeypot forensics' },
  BOT3: { name: 'TRADE-EXECUTOR', role: 'Local signing buy/sell engine' },
  BOT4: { name: 'PROFIT-REAPER', role: 'Position guardian & survival warden' },
};

function botSnapshots(): BotSnapshot[] {
  const bots = [refs.scout, refs.shield, refs.executor, refs.reaper];
  const keys: BotKey[] = ['BOT1', 'BOT2', 'BOT3', 'BOT4'];
  return bots.map((bot, index) => {
    const key = keys[index];
    return {
      key,
      name: botMeta[key].name,
      role: botMeta[key].role,
      state: bot?.state ?? 'BOOTING',
      opsPerSec: 0,
      headline: bot?.headline ?? 'Booting',
    };
  });
}

/* ------------------------------------------------------------ commands --- */

async function armSwarm(): Promise<{ ok: boolean; error?: string }> {
  if (swarm.signingLocked || !swarm.alive) return { ok: false, error: 'SWARM_TERMINATED: restart the process and reset thresholds' };
  if (!refs.vault?.isLoaded) return { ok: false, error: 'No signing wallet loaded' };
  if (refs.oracle?.isSolStale()) return { ok: false, error: 'SOL/USD oracle is stale, wait for a fresh price' };
  swarm.arm();
  refs.executor?.start();
  eventBus.emitEvent({
    kind: 'LOG',
    ts: Date.now(),
    bot: 'BOT4',
    level: 'WARN',
    message: 'OPERATOR ARMED LIVE TRADING. Real mainnet buys are now allowed. Key is in memory only.',
  });
  return { ok: true };
}

function disarmSwarm(): { ok: boolean } {
  swarm.disarm();
  eventBus.emitEvent({
    kind: 'LOG',
    ts: Date.now(),
    bot: 'BOT4',
    level: 'INFO',
    message: 'Operator disarmed. New buys blocked; protective sells stay active.',
  });
  return { ok: true };
}

async function forceBuy(mint: string, targetUsd?: number): Promise<{ ok: boolean; error?: string; trade?: TradeRecord }> {
  if (!mint) return { ok: false, error: 'mint required' };
  if (signingMode === 'browser') return { ok: false, error: 'BROWSER_SIGNING: approve the buy in your wallet from the radar' };
  if (!swarm.armed) return { ok: false, error: 'DISARMED: arm the swarm first' };
  const candidate = await refs.scout?.addManualMint(mint);
  if (!candidate) return { ok: false, error: 'invalid mint' };
  const trade = await refs.executor!.buy({
    mint,
    symbol: candidate.symbol,
    targetUsd,
    reason: 'OPERATOR_FORCE_BUY',
    force: true,
  });
  return trade.status === 'CONFIRMED' ? { ok: true, trade } : { ok: false, error: trade.error ?? 'buy failed', trade };
}

function switchWallet(id: string): { ok: boolean; error?: string; address?: string } {
  if (!id) return { ok: false, error: 'wallet id required' };
  if (swarm.signingLocked || !swarm.alive) return { ok: false, error: 'SWARM_TERMINATED: restart the process first' };
  if (swarm.armed) return { ok: false, error: 'DISARM first: the signing wallet cannot change while armed' };
  if (!refs.vault) return { ok: false, error: 'wallet vault is not ready' };
  const open = refs.reaper?.getOpenPositionCount() ?? 0;
  if (open > 0) return { ok: false, error: `Close ${open} open position(s) before switching wallets` };
  try {
    refs.vault.loadFromFile(id);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  setActivePath(id);
  refs.reaper?.resetSessionBaseline();
  eventBus.emitEvent({
    kind: 'LOG',
    ts: Date.now(),
    bot: 'BOT4',
    level: 'WARN',
    message: `Signing wallet switched to ${refs.vault.shortAddress()}. Session baseline reset. The new key stays in memory only.`,
  });
  try {
    hub?.broadcast(buildSnapshot());
  } catch {
    /* the next poll picks it up */
  }
  return { ok: true, address: refs.vault.address };
}

async function panicSell(mint: string): Promise<{ ok: boolean; error?: string }> {
  if (signingMode === 'browser') return { ok: false, error: 'BROWSER_SIGNING: approve the sell in your wallet' };
  if (!refs.reaper?.getPosition(mint)) return { ok: false, error: 'No open position for that mint' };
  await refs.reaper.panicSell(mint);
  return { ok: true };
}

async function handleCommand(socket: WebSocket, text: string): Promise<void> {
  let message: { type?: string; mint?: string; targetUsd?: number; portion?: number; config?: unknown };
  try {
    message = JSON.parse(text) as typeof message;
  } catch {
    return;
  }
  const reply = (payload: unknown): void => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
  };
  try {
    switch (message.type) {
      case 'ping':
        reply({ type: 'pong', ts: Date.now() });
        return;
      case 'state':
        reply(buildSnapshot());
        return;
      case 'arm':
        reply({ type: 'action', action: 'arm', ...(await armSwarm()) });
        return;
      case 'disarm':
        reply({ type: 'action', action: 'disarm', ...disarmSwarm() });
        return;
      case 'kill':
        await refs.reaper?.hardKill('OPERATOR_MANUAL_KILL' satisfies DeathCause);
        reply({ type: 'action', action: 'kill', ok: true });
        return;
      case 'buy':
        reply({ type: 'action', action: 'buy', ...(await forceBuy(message.mint ?? '', message.targetUsd)) });
        return;
      case 'sell':
        reply({ type: 'action', action: 'sell', ...(await panicSell(message.mint ?? '')) });
        return;
      case 'config': {
        const cfg = refs.config?.update(message.config);
        if (cfg) reply({ type: 'action', action: 'config', ok: true, config: cfg });
        return;
      }
      default:
        reply({ type: 'error', error: `unknown command ${message.type ?? '?'}` });
    }
  } catch (err) {
    reply({ type: 'error', error: (err as Error).message });
  }
}

/* -------------------------------------------------------------- server --- */

async function main(): Promise<void> {
  console.log(BANNER);
  console.log(' GROK-BOT :: 4-BOT AUTONOMOUS SOLANA TRADING FLOOR');
  console.log(' MODE: LIVE MAINNET   |   DISARMED ON BOOT   |   LOCAL SIGNING ONLY');
  console.log(BANNER);

  ConfigManager.ensureDataDir();
  const config = new ConfigManager();
  config.startWatching();
  refs.config = config;

  const oracle = new UsdOracle();
  oracle.start();
  refs.oracle = oracle;

  const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
  const PUBLIC_BACKUP = 'https://solana-rpc.publicnode.com';
  const urls = [process.env.RPC_URL ?? '', ...(process.env.RPC_FALLBACK_URLS ?? '').split(',')]
    .map((u) => u.trim())
    .filter(Boolean);
  if (urls.length === 0) urls.push(PUBLIC_RPC);
  // The official public endpoint answers 429 after a few calls per second.
  // A single public URL therefore gets a second public endpoint for failover.
  if (urls.length === 1 && urls[0].includes('api.mainnet-beta.solana.com') && !urls.includes(PUBLIC_BACKUP)) {
    urls.push(PUBLIC_BACKUP);
    console.log(`[rpc] Single public endpoint detected. Added ${PUBLIC_BACKUP} as failover.`);
  }
  const rpc = new RpcManager(urls);
  refs.rpc = rpc;

  const vault = new WalletVault(rpc);
  const keypairPath = activePath();
  try {
    vault.loadFromFile(keypairPath);
  } catch (err) {
    console.error(BANNER);
    console.error(' FATAL: signing wallet could not be loaded.');
    console.error(` Path: ${keypairPath}`);
    console.error(` Reason: ${(err as Error).message}`);
    console.error(' Fix .env -> AUTOSIGN_KEYPAIR_PATH, then start again.');
    console.error(BANNER);
    process.exit(1);
  }
  refs.vault = vault;
  console.log(`[wallet] Loaded signing key for ${vault.shortAddress()} (secret stays in memory, never logged).`);

  browserWalletAddress = loadBrowserWallet();

  const store = await openPersistence();
  refs.store = store;

  const executor = new TradeExecutor({
    config,
    rpc,
    vault,
    oracle,
    store,
    getOpenPositionCount: () => refs.reaper?.getOpenPositionCount() ?? 0,
    getDrawdownUsd: () => refs.reaper?.getDrawdownUsd() ?? 0,
    getVerdict: (mint) => refs.shield?.getVerdict(mint) ?? null,
    onBuyFill: (fill) => refs.reaper?.registerBuyFill(fill),
  });
  refs.executor = executor;

  const shield = new ScamShield({
    config,
    rpc,
    oracle,
    store,
    getCurve: async (mint: string): Promise<BondingCurveState | null> => {
      const key: PublicKey = deriveBondingCurvePda(mint);
      const info = await rpc.call('getAccountInfo', (conn) => conn.getAccountInfo(key, 'confirmed'));
      if (!info) return null;
      return decodeBondingCurve(info.data);
    },
    onVerdict: (candidate, verdict) => {
      refs.scout?.updateAudit(candidate.mint, verdict.passed ? 'PASS' : 'FAIL', verdict.reason, verdict.checks.filter((c) => c.passed).length);
      if (!verdict.passed) return;
      if (!swarm.armed || swarm.signingLocked) {
        eventBus.emitEvent({
          kind: 'LOG',
          ts: Date.now(),
          bot: 'BOT2',
          level: 'AUDIT',
          message: `$${candidate.symbol} PASS stored (${verdict.fingerprint}). Swarm is disarmed, so no buy is sent.`,
        });
        return;
      }
      if (signingMode === 'browser') {
        eventBus.emitEvent({
          kind: 'LOG',
          ts: Date.now(),
          bot: 'BOT2',
          level: 'AUDIT',
          message: `$${candidate.symbol} PASS (${verdict.fingerprint}). Browser signing: no automatic buy. Open the radar and press FORCE BUY to approve it in your wallet.`,
        });
        return;
      }
      void executor
        .buy({ mint: candidate.mint, symbol: candidate.symbol, reason: `AUDIT_PASS:${verdict.fingerprint}` })
        .catch((err: Error) => console.error('[buy]', err.message));
    },
  });
  refs.shield = shield;

  const scout = new WatcherScout({
    config,
    oracle,
    rpc,
    submitForAudit: (candidate) => shield.enqueue(candidate),
  });
  refs.scout = scout;

  const reaper = new ProfitReaper({
    config,
    rpc,
    vault,
    oracle,
    executor,
    store,
    scout,
    onTerminate: [
      () => scout.stop(),
      () => shield.stop(),
      () => {
        try {
          hub?.broadcast({ type: 'terminated' });
        } catch {
          /* ignore */
        }
      },
    ],
  });
  refs.reaper = reaper;

  // Seed the survival baseline before the radar starts spending RPC credits.
  await reaper.getPulse();

  scout.start();
  shield.start();
  executor.start();
  reaper.start();
  if (process.env.AUTO_ARM_ON_BOOT === 'true') {
    setTimeout(() => {
      void armSwarm().then((r) => {
        if (!r.ok) console.warn(`[arm] AUTO_ARM_ON_BOOT refused: ${r.error}`);
      });
    }, 5_000);
  }

  const app = express();
  app.use(express.json({ limit: '256kb' }));

  // When BOT_API_TOKEN is set, only this machine may use /api without the token.
  // This lets a remote dashboard (Vercel) reach the floor through a tunnel.
  const REMOTE_TOKEN = process.env.BOT_API_TOKEN?.trim() ?? '';
  app.use('/api', (req: Request, res: Response, next) => {
    if (!REMOTE_TOKEN) return next();
    const addr = req.socket.remoteAddress ?? '';
    const local = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
    if (local || req.get('x-bot-token') === REMOTE_TOKEN) return next();
    res.status(401).json({ ok: false, error: 'Remote access requires the x-bot-token header' });
  });
  app.use(express.static(PUBLIC_DIR, { etag: false, maxAge: 0 }));

  app.get('/api/state', (_req: Request, res: Response) => res.json(buildSnapshot()));
  app.get('/health', (_req: Request, res: Response) =>
    res.json({ ok: true, alive: swarm.alive, armed: swarm.armed, signingLocked: swarm.signingLocked }),
  );
  app.post('/api/arm', async (_req: Request, res: Response) => {
    const result = await armSwarm();
    res.status(result.ok ? 200 : 400).json(result);
  });
  app.post('/api/disarm', (_req: Request, res: Response) => res.json(disarmSwarm()));
  app.post('/api/kill', async (_req: Request, res: Response) => {
    await reaper.hardKill('OPERATOR_MANUAL_KILL');
    res.json({ ok: true });
  });
  app.post('/api/buy', async (req: Request, res: Response) => {
    const body = req.body as { mint?: string; targetUsd?: number };
    const result = await forceBuy(body.mint ?? '', body.targetUsd);
    res.status(result.ok ? 200 : 400).json(result);
  });
  app.post('/api/sell', async (req: Request, res: Response) => {
    const body = req.body as { mint?: string };
    const result = await panicSell(body.mint ?? '');
    res.status(result.ok ? 200 : 400).json(result);
  });
  app.post('/api/config', (req: Request, res: Response) => {
    try {
      const cfg = config.update(req.body);
      eventBus.emitEvent({ kind: 'CONFIG', ts: Date.now(), config: cfg });
      res.json({ ok: true, config: cfg });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });
  app.get('/api/config', (_req: Request, res: Response) => res.json(config.get()));
  app.post('/api/signing-mode', (req: Request, res: Response) => {
    const body = req.body as { mode?: string; address?: string };
    if (body.mode === 'browser') {
      const address = String(body.address ?? '').trim();
      try {
        new PublicKey(address);
      } catch {
        res.status(400).json({ ok: false, error: 'Connect the browser wallet before choosing browser signing' });
        return;
      }
      signingMode = 'browser';
      browserWalletAddress = address;
      saveBrowserWallet(address);
      refs.executor?.setBrowserMode(true);
      refs.reaper?.setExternalOwner(address);
      eventBus.emitEvent({
        kind: 'LOG',
        ts: Date.now(),
        bot: 'BOT3',
        level: 'WARN',
        message: `Browser signing ON for ${address.slice(0, 4)}...${address.slice(-4)}. You approve every trade in your wallet. Automatic entries and protective exits are paused.`,
      });
    } else {
      signingMode = 'local';
      browserWalletAddress = '';
      refs.executor?.setBrowserMode(false);
      refs.reaper?.setExternalOwner(null);
      eventBus.emitEvent({
        kind: 'LOG',
        ts: Date.now(),
        bot: 'BOT3',
        level: 'INFO',
        message: 'Local hot wallet signing restored. BOT 3 signs in memory again.',
      });
    }
    try {
      hub?.broadcast(buildSnapshot());
    } catch {
      /* the next poll picks it up */
    }
    res.json({ ok: true, mode: signingMode, address: browserWalletAddress || null });
  });

  app.post('/api/trade/prepare', async (req: Request, res: Response) => {
    const body = req.body as {
      side?: string;
      mint?: string;
      symbol?: string;
      targetUsd?: number;
      portion?: number;
      reason?: string;
      address?: string;
    };
    const mint = String(body.mint ?? '');
    const payer = String(body.address ?? browserWalletAddress ?? '');
    const symbol = String(body.symbol ?? mint.slice(0, 4));
    if (!mint || !payer) {
      res.status(400).json({ ok: false, error: 'mint and the connected wallet address are required' });
      return;
    }
    try {
      const result =
        body.side === 'sell'
          ? await refs.executor!.prepareBrowserSell(
              { mint, symbol, portion: Number(body.portion ?? 1), reason: String(body.reason ?? 'OPERATOR_BROWSER_SELL') },
              payer,
            )
          : await refs.executor!.prepareBrowserBuy(
              { mint, symbol, targetUsd: body.targetUsd, reason: String(body.reason ?? 'OPERATOR_BROWSER_BUY') },
              payer,
            );
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/trade/submit', async (req: Request, res: Response) => {
    const body = req.body as { id?: string; signedTx?: string };
    try {
      const trade = await refs.executor!.submitBrowserSigned(String(body.id ?? ''), String(body.signedTx ?? ''));
      if (trade.side === 'SELL') await refs.reaper?.reconcileMint(trade.mint);
      res.json({ ok: true, trade });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get('/api/wallets', (_req: Request, res: Response) => {
    const active = activePath();
    res.json({
      ok: true,
      active,
      armed: swarm.armed,
      openPositions: reaper.getOpenPositionCount(),
      wallets: listWallets(active),
    });
  });
  app.post('/api/wallets/switch', (req: Request, res: Response) => {
    const body = req.body as { id?: string };
    const result = switchWallet(String(body.id ?? ''));
    res.status(result.ok ? 200 : 400).json(result);
  });
  app.post('/api/wallets/import', (req: Request, res: Response) => {
    const body = req.body as { label?: string; secret?: string };
    if (!body.secret) {
      res.status(400).json({ ok: false, error: 'Paste a base58 private key or a 64-number JSON array' });
      return;
    }
    try {
      const entry = importWallet(String(body.label ?? ''), String(body.secret));
      eventBus.emitEvent({
        kind: 'LOG',
        ts: Date.now(),
        bot: 'BOT4',
        level: 'INFO',
        message: `Imported hot wallet ${entry.address.slice(0, 4)}...${entry.address.slice(-4)} to data/wallets (local file only).`,
      });
      res.json({ ok: true, wallet: entry });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });
  app.get('/api/balance', async (req: Request, res: Response) => {
    const address = String(req.query.address ?? '');
    try {
      const lamports = await rpc.getBalance(new PublicKey(address));
      res.json({ ok: true, address, sol: lamports / 1_000_000_000 });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });
  app.get('/api/trades', (_req: Request, res: Response) => res.json(store.allTrades()));
  app.get('/api/equity', (_req: Request, res: Response) => res.json(store.recentEquity(1000)));
  app.get('/api/export/trades.csv', (_req: Request, res: Response) => {
    const csv = tradesToCsv(store.allTrades());
    const file = `${DATA_DIR}/trades_${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
    try {
      fs.writeFileSync(file, csv, 'utf8');
    } catch {
      /* export still goes to the response */
    }
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', 'attachment; filename="grok_trades.csv"');
    res.send(csv);
  });

  const server = http.createServer(app);
  hub = new CommandHub(server);

  server.listen(PORT, HOST, () => {
    console.log(BANNER);
    console.log(` Command center  : http://${HOST}:${PORT}`);
    console.log(` WebSocket       : ws://${HOST}:${PORT}/ws`);
    console.log(` Wallet          : ${vault.shortAddress()}`);
    console.log(` RPC endpoints   : ${rpc.endpointCount}`);
    console.log(` Config          : ${ROOT_DIR}\\config\\operator.json (hot reload)`);
    console.log(` Database        : ${store.mode}`);
    console.log(` Swarm state     : ${swarm.armed ? 'ARMED' : 'DISARMED (watching only)'}`);
    console.log(BANNER);
    console.log(' RISK: this process signs REAL mainnet transactions when armed.');
    console.log(' Use a hot wallet. Never trade money you cannot afford to lose.');
    console.log(BANNER);
  });

  const shutdown = (): void => {
    console.log('\n[shutdown] stopping bots...');
    scout.stop();
    shield.stop();
    executor.halt();
    reaper.stop();
    oracle.stop();
    hub?.close();
    store.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason instanceof Error ? reason.message : reason);
  });
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function tradesToCsv(trades: TradeRecord[]): string {
  const header = [
    'id', 'iso', 'mint', 'symbol', 'side', 'status', 'reason', 'token_amount',
    'sol_amount', 'price_usd', 'value_usd', 'realized_pnl_usd', 'fee_usd', 'signature', 'error',
  ];
  const rows = trades.map((t) =>
    [
      t.id, t.iso, t.mint, t.symbol, t.side, t.status, t.reason, t.tokenAmount,
      t.solAmount, t.priceUsd, t.valueUsd, t.realizedPnlUsd, t.feeUsd, t.signature, t.error,
    ].map(csvCell).join(','),
  );
  return [header.join(','), ...rows].join('\n');
}

void (async () => {
  try {
    await main();
  } catch (err) {
    console.error('[fatal]', err instanceof Error ? err.stack ?? err.message : err);
    process.exit(1);
  }
})();

export type { OperatorConfig };
