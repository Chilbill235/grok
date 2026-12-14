# GROK-BOT — 4-Bot Solana Trading Floor

Local command center: `http://127.0.0.1:8765` · WebSocket: `ws://127.0.0.1:8765/ws`

Four bots watch Pump.fun, audit every candidate, sign real mainnet buys and sells with a
local keypair, and enforce a hard survival kill.

> **Real money. No paper mode. No simulation.** A bug, a bad RPC, a stale price or a
> malicious token can lose funds. Use a hot wallet that holds only money you accept losing.
> This code is a fresh implementation of your spec and has **not been run against mainnet**
> from this machine. Test with a tiny balance first.

## Quick start

```bat
cd /d "D:\grok trader\grok-trader"
copy .env.example .env
:: edit .env: set RPC_URL (Helius/Triton/QuickNode) and AUTOSIGN_KEYPAIR_PATH
START_GROK_TRADING_FLOOR.bat
```

Or manually:

```bat
npm install
npm start
```

Requirements: Node.js 20+ (24 tested), Windows 10/11, a funded Solana hot wallet as a
Solana CLI JSON keypair, and a dedicated RPC endpoint.

The swarm boots **DISARMED**. It watches, audits and streams data. Live buys start only
after you press `[ ARM LIVE TRADING ]` (or set `AUTO_ARM_ON_BOOT=true`).
Protective sells by BOT 3 and BOT 4 keep working while disarmed. They stop forever after
termination.

## Layout

```
grok-trader/
├── src/server.ts                  Express + WebSocket hub, REST API, bot wiring
├── src/core/                      types, event bus, config, sqlite, wallet, oracle, env, paths
├── src/bots/bot1_WatcherScout.ts  PumpPortal stream, DexScreener boosts, FOMO score
├── src/bots/bot2_ScamShield.ts   9-point forensic audit, 120s pass verdicts
├── src/bots/bot3_TradeExecutor.ts PumpPortal curve trades + Jupiter AMM swaps, local signing
├── src/bots/bot4_ProfitReaper.ts 250ms guardian, TP/SL/trailing, hard-kill, death certificate
├── src/utils/                     RPC failover pool, Pump curve math, Jupiter helpers
├── config/operator.json           survival, forensics, strategy, execution, exit rules
├── public/                        dark terminal GUI (no dependencies)
└── data/                          SQLite DB (or JSONL fallback), CSV exports
```

## Safety model

- `ARMED` gates buys only. Sells always need `GLOBAL_ALIVE` and an unlocked signing path.
- The key is read into memory once, never logged, never stored, never sent over HTTP/WS.
- `SIGNING_LOCKED` throws on every signature attempt and the key bytes are zeroed.
- Hard kill fires when session drawdown ≥ `max_daily_loss_usd`, or equity ≤ `survival_floor_usd`
  (only if the session started above the floor), or on operator kill.
  It writes a `SWARM_DEATH_CERTIFICATE` row, broadcasts the lockout, and stops all loops.
- The GUI is bound to `127.0.0.1` by default. Anyone who can reach the port can arm it.

## What is verified, and what is not

Verified on this machine: `npm install`, TypeScript typecheck, process boot, config load,
WebSocket snapshot, and GUI files served.

Not verified: real mainnet fills, PumpPortal `/trade-local` responses, Jupiter swap
payloads, RugCheck/Pyth/DexScreener availability, and the survival kill with live funds.
Those depend on third-party APIs and your wallet.

 and browser signing

The `WALLET` chip opens the panel. It has two signing modes:

- **HOT WALLET (auto)** — BOT 3 signs in memory with the active key file. The bots trade alone.
- **BROWSER WALLET (manual)** — connect Phantom or Solflare. BOT 3 builds the transaction, the
  page hands it to your wallet, and your wallet signs it. Every buy and sell needs your
  approval. Automatic entries and protective exits are paused in this mode, and a banner
  says so. Keep this in mind: a stop loss cannot fire while you are away.

The browser uses the local `public/vendor/solana-web3.iife.min.js` build to rebuild the
unsigned transaction. No private key leaves the extension in browser mode.

Endpoints: `/api/signing-mode`, `/api/trade/prepare`, `/api/trade/submit`.


Click the `WALLET ...` chip in the header to open the wallet panel.

- **Saved wallets** lists the default keypair, `bot-id.previous.json` and every key in
  `data/wallets/`. Press `SWITCH` to sign with another one.
- **Import a hot wallet** takes a base58 private key or a 64-number JSON array. The key is
  written to `data/wallets/` on this PC only. That folder is in `.gitignore` and
  `.vercelignore`.
- **Browser wallet** connects Phantom or Solflare to show its address and SOL balance.
  It is watch only: BOT 3 signs with a local keypair file, so a browser wallet cannot trade.
- A switch is refused while the swarm is armed or while a position is open. The new wallet
  resets the session equity baseline, so the drawdown and floor checks start fresh.
- The chosen file is remembered in `data/wallet-active.json` and reloaded on the next start.

## Dashboard on Vercel

**The trading floor cannot run on Vercel.** Functions there live for seconds, cannot hold
the Pump.fun WebSocket, and cannot keep a signing key in memory. Run the floor on your PC
(or a small VPS) and host only the dashboard on Vercel.

1. Expose the floor with a tunnel, for example `cloudflared tunnel --url http://127.0.0.1:8765`.
2. Set `BOT_API_TOKEN` in the floor's `.env` to a long random string, then restart it.
   Local use stays open; other addresses must send the token.
3. In the Vercel project set:
   - `BOT_API_URL` = the tunnel URL
   - `BOT_API_TOKEN` = the same string
   - `BOT_ALLOW_REMOTE_COMMANDS` = `true` only if you want ARM / KILL / BUY / SELL from the browser
4. Deploy this folder. Vercel serves `public/` and `api/[...path].js` proxies `/api/*`
   to the tunnel.

Without a WebSocket the page falls back to REST polling every 2 s. The arm state, logs and
numbers stay live; the connection pill shows `LIVE • REST POLLING`.

**Never commit the signing key.** `.vercelignore` and `.gitignore` exclude `.solana/`,
`.env` and `data/` here and in the parent folder. A key uploaded to a host is a key anyone
can read.

## Known limits (read before arming)

- **The public RPC rate-limits.** `api.mainnet-beta.solana.com` returns `429 Too Many
  Requests` under a trading load. The app then slows the wallet balance read (3s, backing
  off to 30s) and logs one warning per 30s. For real trading set `RPC_URL` to a paid
  endpoint and list spares in `RPC_FALLBACK_URLS`.

- **PumpPortal trade stream needs an API key.** New-token and migration subscriptions are
  free, but `subscribeTokenTrade` is refused without `PUMPPORTAL_API_KEY`. In that state the
  radar discovers launches, then pauses FOMO scoring and auto-audit and says so in BOT 1.
- **Pump.fun curve route** uses PumpPortal's local transaction endpoint. It needs the pool
  and its fee format to stay unchanged. If it fails, the buy is rejected and logged.
- **Graduated route** uses Jupiter `/swap/v1` quote + swap. A missing route rejects the trade.
- **Jito**: when `use_jito_bundles=true` the signed transaction is also sent to the Jito block
  engine. No tip instruction is injected into a third-party built transaction, so this is an
  extra broadcast path, not a true bundle.
- **Creator history** (serial rugger check) uses Pump.fun's frontend API and soft-passes when
  it is unreachable; the detail text says so.
- **Same-slot bundle check** reads up to 8 parsed transactions in the creation slot.
- **Dev dump watch** compares the creator balance to supply every ~6s and exits at a 5% drop.
- **node:sqlite** is used when available; otherwise the store falls back to JSONL in `data/`.
- Risk config is hot-reloadable in the GUI. The `MAX_BUY_USD_CEILING` env cap is a hard limit.

## API (local only)

`GET /api/state`, `GET /api/config`, `POST /api/config`, `POST /api/arm`,
`POST /api/disarm`, `POST /api/kill`, `POST /api/buy {mint,targetUsd}`, `POST /api/sell {mint}`,
`GET /api/trades`, `GET /api/equity`, `GET /api/export/trades.csv`, `GET /health`.
