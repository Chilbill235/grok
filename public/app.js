/* GROK-BOT command center client.
   One WebSocket, batched 60 FPS rendering, zero dependencies. */
(() => {
  'use strict';

  const BOT_KEYS = ['BOT1', 'BOT2', 'BOT3', 'BOT4'];
  const MAX_LOG_ROWS = 140;
  const seenLogs = new Set();

  const state = {
    ws: null,
    reconnectDelay: 800,
    swarm: {},
    pulse: null,
    config: null,
    bots: {},
    positions: new Map(),
    radar: [],
    trades: [],
    equity: [],
    logs: { BOT1: [], BOT2: [], BOT3: [], BOT4: [] },
    audio: localStorage.getItem('grok_audio') !== 'off',
    audioCtx: null,
    renderQueued: false,
    flags: { pulse: false, radar: false, positions: false, ledger: false, chart: false, header: false, config: false },
    terminated: false,
    overlayShown: false,
    certificate: null,
    polling: false,
    pollTimer: null,
    wsFailures: 0,
    wsGaveUp: false,
    wallets: [],
    browserWallet: null,
    ui: {},
  };

  const $ = (id) => document.getElementById(id);

  function cacheUi() {
    state.ui = {
      statusPill: $('statusPill'),
      walletChip: $('walletChip'),
      oracleChip: $('oracleChip'),
      rpcChip: $('rpcChip'),
      clientsChip: $('clientsChip'),
      armToggle: $('armToggle'),
      armLabel: $('armLabel'),
      killBtn: $('killBtn'),
      audioToggle: $('audioToggle'),
      kpiEquity: $('kpiEquity'),
      kpiEquitySub: $('kpiEquitySub'),
      kpiPnl: $('kpiPnl'),
      kpiPnlSub: $('kpiPnlSub'),
      kpiRunway: $('kpiRunway'),
      kpiRunwaySub: $('kpiRunwaySub'),
      kpiWin: $('kpiWin'),
      kpiWinSub: $('kpiWinSub'),
      healthFill: $('healthFill'),
      healthText: $('healthText'),
      startEquity: $('startEquity'),
      floorEquity: $('floorEquity'),
      drawdownVal: $('drawdownVal'),
      runwayVal: $('runwayVal'),
      openCount: $('openCount'),
      posBody: $('posBody'),
      posCount: $('posCount'),
      radarBody: $('radarBody'),
      radarCount: $('radarCount'),
      ledgerBody: $('ledgerBody'),
      chart: $('equityChart'),
      chartMeta: $('chartMeta'),
      overlay: $('overlay'),
      overlayDetails: $('overlayDetails'),
      modal: $('modal'),
      configForm: $('configForm'),
      configMsg: $('configMsg'),
      clock: $('clock'),
      exportBtn: $('exportBtn'),
      walletModal: $('walletModal'),
      walletList: $('walletList'),
      walletActiveAddr: $('walletActiveAddr'),
      walletClose: $('walletClose'),
      walletCopy: $('walletCopy'),
      walletConnect: $('walletConnect'),
      walletConnected: $('walletConnected'),
      walletLabel: $('walletLabel'),
      walletSecret: $('walletSecret'),
      walletImport: $('walletImport'),
      walletMsg: $('walletMsg'),
      walletActiveSource: $('walletActiveSource'),
      walletActiveBalance: $('walletActiveBalance'),
      modeLocal: $('modeLocal'),
      modeBrowser: $('modeBrowser'),
      walletModeNote: $('walletModeNote'),
      manualBanner: $('manualBanner'),
      walletHint: $('walletHint'),
    };
    for (const key of BOT_KEYS) {
      state.ui[`state_${key}`] = $(`state-${key}`);
      state.ui[`ops_${key}`] = $(`ops-${key}`);
      state.ui[`head_${key}`] = $(`head-${key}`);
      state.ui[`log_${key}`] = $(`log-${key}`);
    }
  }

  /* --------------------------------------------------------------- format */

  const usd = (n, digits = 2) =>
    `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  const signedUsd = (n) => `${n >= 0 ? '+' : '-'}${usd(Math.abs(n || 0))}`;
  const pct = (n, digits = 1) => `${Number(n || 0).toFixed(digits)}%`;
  const shortAddr = (a) => (a && a.length > 10 ? `${a.slice(0, 4)}...${a.slice(-4)}` : a || '--');
  const shortMint = (m) => (m && m.length > 10 ? `${m.slice(0, 5)}...${m.slice(-4)}` : m || '--');
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clockTime = (ts) =>
    new Date(ts || Date.now()).toLocaleTimeString('en-GB', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const compact = (n) => {
    const v = Number(n || 0);
    if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    return v.toFixed(0);
  };
  const price = (n) => {
    const v = Number(n || 0);
    if (v <= 0) return '$0';
    if (v < 0.000001) return `$${v.toExponential(2)}`;
    if (v < 0.01) return `$${v.toFixed(7)}`;
    return `$${v.toFixed(4)}`;
  };

  /* ------------------------------------------------------------------ ws */

  // Serverless hosts (Vercel, Netlify, Cloudflare Pages) cannot hold a
  // WebSocket. Skip it there so the console stays clean and the page uses REST.
  const NO_WS_HOST = /(\.vercel\.app|\.netlify\.app|\.pages\.dev)$/i.test(location.hostname);

  function connect() {
    if (state.wsGaveUp || NO_WS_HOST) {
      startPolling();
      return;
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${proto}://${location.host}/ws`;
    let socket;
    try {
      socket = new WebSocket(url);
    } catch {
      scheduleReconnect();
      return;
    }
    state.ws = socket;
    let opened = false;

    socket.addEventListener('open', () => {
      opened = true;
      state.wsFailures = 0;
      state.reconnectDelay = 800;
      stopPolling();
      setConnectionPill('connecting');
    });
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      handleMessage(message);
    });
    socket.addEventListener('close', () => {
      state.ws = null;
      // No WebSocket (for example a host that only serves static files): keep
      // the page live by polling the REST snapshot instead of freezing.
      startPolling();
      if (state.terminated) return;
      if (!opened) {
        // Two quick misses mean the host has no WebSocket endpoint. Stop here
        // instead of retrying forever and filling the console with errors.
        state.wsFailures += 1;
        if (state.wsFailures >= 2) {
          state.wsGaveUp = true;
          return;
        }
      } else {
        state.wsFailures = 0;
      }
      setConnectionPill('offline');
      scheduleReconnect();
    });
    socket.addEventListener('error', () => {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    });
  }

  function scheduleReconnect() {
    if (state.wsGaveUp || NO_WS_HOST) return;
    const delay = Math.min(8000, state.reconnectDelay);
    state.reconnectDelay = Math.min(15000, state.reconnectDelay * 1.8);
    setTimeout(connect, delay);
  }

  const REST_COMMANDS = {
    arm: '/api/arm',
    disarm: '/api/disarm',
    kill: '/api/kill',
    buy: '/api/buy',
    sell: '/api/sell',
  };

  function send(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
      return;
    }
    if (payload.type === 'ping') return;
    const url = REST_COMMANDS[payload.type];
    if (!url) {
      toast('This command needs the local WebSocket', 'error');
      return;
    }
    const body = {};
    if (payload.mint) body.mint = payload.mint;
    if (payload.targetUsd !== undefined) body.targetUsd = payload.targetUsd;
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!res.ok || json.ok === false) throw new Error(json.error || `HTTP ${res.status}`);
        if (payload.type === 'arm') toast('Swarm ARMED. Live buys enabled.', 'ok');
        else if (payload.type === 'disarm') toast('Swarm disarmed. Protective sells stay active.', 'warn');
        else if (payload.type === 'kill') toast('Kill sent. Swarm terminated.', 'error');
        else toast('Command accepted.', 'ok');
        void refreshState();
      })
                  .catch((err) => {
              toast(err.message, 'error');
              unlockIfAlive();
            });
  }

  async function refreshState() {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (!res.ok) return;
      applySnapshot(await res.json());
    } catch {
      /* the next poll tries again */
    }
  }

  function startPolling() {
    if (state.polling) return;
    state.polling = true;
    setConnectionPill('polling');
    void refreshState();
    state.pollTimer = setInterval(() => void refreshState(), 2_000);
  }

  function stopPolling() {
    if (!state.polling) return;
    state.polling = false;
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  function handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'snapshot') return applySnapshot(message);
    if (message.type === 'events' && Array.isArray(message.events)) {
      for (const evt of message.events) applyEvent(evt);
      return;
    }
    if (message.type === 'terminated') {
      // The terminating client receives the certificate through events as well.
      return;
    }
    if (message.type === 'action') {
      if (message.ok === false) {
        toast(message.error || `${message.action} failed`, 'error');
        unlockIfAlive();
      }
      else if (message.action === 'arm') toast('Swarm ARMED. Live buys enabled.', 'ok');
      else if (message.action === 'disarm') toast('Swarm disarmed. Protective sells stay active.', 'warn');
      else if (message.action === 'buy') toast('Force buy accepted.', 'ok');
      else if (message.action === 'sell') toast('Panic sell sent.', 'warn');
      else if (message.action === 'config') toast('Config saved and hot-reloaded.', 'ok');
      return;
    }
    if (message.type === 'error') toast(message.error || 'Command rejected', 'error');
  }

  /* -------------------------------------------------------------- state */

  function normalizePulse(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    return {
      equityUsd: n(raw.equityUsd),
      walletSol: n(raw.walletSol),
      positionsUsd: n(raw.positionsUsd),
      netPnlUsd: n(raw.netPnlUsd),
      netPnlPct: n(raw.netPnlPct),
      realizedPnlUsd: n(raw.realizedPnlUsd),
      unrealizedPnlUsd: n(raw.unrealizedPnlUsd),
      runwayUsd: n(raw.runwayUsd),
      drawdownUsd: n(raw.drawdownUsd),
      winRatePct: n(raw.winRatePct),
      profitFactor: n(raw.profitFactor),
      wins: n(raw.wins),
      losses: n(raw.losses),
      closedTrades: n(raw.closedTrades),
      healthPct: n(raw.healthPct),
      sessionStartEquityUsd: n(raw.sessionStartEquityUsd),
      openPositions: n(raw.openPositions),
      solUsd: n(raw.solUsd),
    };
  }

  function applySnapshot(snapshot) {
    state.swarm = snapshot.swarm || {};
    state.pulse = normalizePulse(snapshot.pulse);
    state.config = snapshot.config || null;
    state.radar = Array.isArray(snapshot.radar) ? snapshot.radar : [];
    state.trades = Array.isArray(snapshot.trades) ? snapshot.trades : [];
    state.equity = Array.isArray(snapshot.equity) ? snapshot.equity : [];
    state.positions = new Map((snapshot.positions || []).map((p) => [p.mint, p]));
    state.terminated = !!state.swarm.signingLocked || state.swarm.alive === false;
    state.flags.config = true;

    for (const bot of snapshot.bots || []) {
      state.bots[bot.key] = bot;
      setBotStatus(bot.key, bot.state, bot.headline, bot.opsPerSec);
    }
    for (const logEvent of snapshot.events || []) {
      if (logEvent.kind === 'LOG') pushLog(logEvent.bot, logEvent.level, logEvent.message, logEvent.ts);
      if (logEvent.kind === 'AUDIT_STEP') {
        pushLog('BOT2', 'AUDIT', `${logEvent.symbol}: ${logEvent.check.passed ? 'PASS' : 'FAIL'} · ${logEvent.check.name} · ${logEvent.check.detail}`, logEvent.ts);
      }
      if (logEvent.kind === 'AUDIT_VERDICT') {
        const v = logEvent.verdict;
        pushLog('BOT2', v.passed ? 'INFO' : 'AUDIT', `${v.symbol} verdict ${v.fingerprint}: ${v.reason}`, logEvent.ts);
      }
    }
    if (!state.terminated && state.overlayShown) {
      // A stale page must recover after the process is restarted.
      state.overlayShown = false;
      state.ui.overlay?.classList.add('hidden');
      document.body.classList.remove('terminated', 'locked');
    }
    renderAll();
    maybeRefreshWallets();
    if (state.terminated && !state.overlayShown) {
      showTerminated(state.certificate || { cause: state.swarm.terminationCause || 'TERMINATED' });
    }
  }

  function applyEvent(evt) {
    switch (evt.kind) {
      case 'LOG':
        pushLog(evt.bot, evt.level, evt.message, evt.ts);
        break;
      case 'STATUS':
        setBotStatus(evt.bot, evt.state, evt.headline, evt.opsPerSec);
        break;
      case 'RADAR':
        state.radar = evt.tokens || [];
        state.flags.radar = true;
        break;
      case 'AUDIT_STEP': {
        const c = evt.check;
        pushLog('BOT2', c.passed ? 'INFO' : 'AUDIT', `${evt.symbol} ${c.index}/9 ${c.name}: ${c.passed ? 'PASS' : 'FAIL'} · ${c.detail}`, evt.ts);
        break;
      }
      case 'AUDIT_VERDICT': {
        const v = evt.verdict;
        pushLog('BOT2', v.passed ? 'INFO' : 'AUDIT', `${v.symbol} ${v.reason} · fingerprint ${v.fingerprint}`, evt.ts);
        break;
      }
      case 'POSITION_UPDATE':
        state.positions.set(evt.position.mint, evt.position);
        state.flags.positions = true;
        break;
      case 'POSITION_CLOSED':
        state.positions.delete(evt.position.mint);
        state.flags.positions = true;
        break;
      case 'TRADE':
        state.trades.unshift(evt.trade);
        if (state.trades.length > 250) state.trades.length = 250;
        state.flags.ledger = true;
        beep(evt.trade.side);
        break;
      case 'FILL':
        state.flags.pulse = true;
        state.flags.header = true;
        break;
      case 'SURVIVAL_PULSE':
        state.pulse = normalizePulse(evt.pulse) || state.pulse;
        state.flags.pulse = true;
        state.flags.header = true;
        break;
      case 'EQUITY_POINT':
        state.equity.push(evt.point);
        if (state.equity.length > 500) state.equity.splice(0, state.equity.length - 500);
        state.flags.chart = true;
        break;
      case 'ORACLE':
        state.flags.header = true;
        break;
      case 'CONFIG':
        state.config = evt.config;
        state.flags.config = true;
        break;
      case 'SWARM_TERMINATED':
        state.terminated = true;
        state.certificate = evt.certificate || null;
        showTerminated(evt.certificate);
        break;
      case 'BOTS':
        break;
      default:
        break;
    }
    if (evt.kind === 'STATUS') maybeRefreshWallets();
    scheduleRender();
  }

  function setBotStatus(key, botState, headline, opsPerSec) {
    if (!key) return;
    state.bots[key] = { ...(state.bots[key] || {}), key, state: botState, headline, opsPerSec };
    const badge = state.ui[`state_${key}`];
    if (badge) {
      const cls = String(botState || '').toLowerCase();
      badge.textContent = botState || '--';
      badge.className = `badge ${['watching', 'auditing', 'executing', 'guarding', 'terminated', 'disarmed', 'error'].includes(cls) ? cls : ''}`;
    }
    const ops = state.ui[`ops_${key}`];
    if (ops) ops.textContent = `${Math.round(opsPerSec || 0)}/s`;
    const head = state.ui[`head_${key}`];
    if (head && headline) head.textContent = headline;
  }

  function pushLog(bot, level, message, ts) {
    if (!state.logs[bot]) return;
    // A snapshot resend (polling or reconnect) must not duplicate rows.
    const key = `${bot}|${ts || 0}|${message}`;
    if (seenLogs.has(key)) return;
    seenLogs.add(key);
    if (seenLogs.size > 4000) seenLogs.clear();
    state.logs[bot].push({ level, message, ts: ts || Date.now() });
    if (state.logs[bot].length > MAX_LOG_ROWS) state.logs[bot].splice(0, state.logs[bot].length - MAX_LOG_ROWS);
    appendLogRow(bot, state.logs[bot][state.logs[bot].length - 1]);
  }

  function appendLogRow(bot, entry) {
    const container = state.ui[`log_${bot}`];
    if (!container) return;
    const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 40;
    const row = document.createElement('div');
    row.className = `row ${entry.level || 'INFO'}`;
    row.innerHTML = `<span class="ts">${clockTime(entry.ts)}</span><span class="tag">[${bot}]</span>${esc(entry.message)}`;
    container.appendChild(row);
    while (container.childElementCount > MAX_LOG_ROWS) container.removeChild(container.firstElementChild);
    if (nearBottom) container.scrollTop = container.scrollHeight;
  }

  /* -------------------------------------------------------------- render */

  function scheduleRender() {
    if (state.renderQueued) return;
    state.renderQueued = true;
    requestAnimationFrame(() => {
      state.renderQueued = false;
      renderAll();
    });
  }

  function renderAll() {
    // One broken panel must never freeze the whole command center.
    for (const fn of [renderHeader, renderPulse, renderPositions, renderRadar, renderLedger, renderChart]) {
      try {
        fn();
      } catch (err) {
        console.error('[render]', fn.name, err);
      }
    }
    if (state.flags.config) {
      state.flags.config = false;
      renderConfig();
    }
  }

  function renderHeader() {
    const swarm = state.swarm;
    const pulse = state.pulse;
    const pill = state.ui.statusPill;
    if (pill && swarm.alive !== undefined) {
      if (!swarm.alive || swarm.signingLocked) {
        pill.className = 'pill pill-crimson';
        pill.innerHTML = `<i></i><b>TERMINATED • SWARM DEAD / SIGNING LOCKED</b>`;
      } else if (swarm.signingMode === 'browser') {
        pill.className = 'pill pill-amber';
        pill.innerHTML = `<i></i><b>BROWSER SIGNING • YOU APPROVE EACH TRADE</b>`;
      } else if (swarm.armed) {
        pill.className = 'pill pill-emerald';
        pill.innerHTML = `<i></i><b>ALIVE • HUNTING ALPHA (REAL MAINNET)</b>`;
      } else {
        pill.className = 'pill pill-amber';
        pill.innerHTML = `<i></i><b>DISARMED • WATCHING &amp; AUDITING ONLY</b>`;
      }
    }
    if (state.ui.walletChip) {
      const addr = swarm.address || '--';
      state.ui.walletChip.textContent = addr === '--' ? 'WALLET -- ▾' : `WALLET ${shortAddr(addr)} ▾`;
      state.ui.walletChip.dataset.address = addr;
    }
    if (state.ui.oracleChip) {
      const sol = state.pulse ? state.pulse.solUsd : 0;
      state.ui.oracleChip.textContent = `SOL ${sol > 0 ? `$${sol.toFixed(2)}` : '$--'}${swarm.oracleStale ? ' ⚠' : ''}`;
      state.ui.oracleChip.style.color = swarm.oracleStale ? 'var(--amber)' : '';
    }
    if (state.ui.rpcChip) state.ui.rpcChip.textContent = `RPC ${Math.round(swarm.rpcLatencyMs || 0)}ms`;
    if (state.ui.clientsChip) state.ui.clientsChip.textContent = `${swarm.clients ?? 0} GUI`;

    const arm = state.ui.armToggle;
    if (arm) {
      const dead = swarm.signingLocked || swarm.alive === false;
      arm.className = `arm${swarm.armed ? ' armed' : ''}${dead ? ' dead' : ''}`;
      arm.disabled = !!dead;
      state.ui.armLabel.textContent = dead ? 'SIGNING LOCKED' : swarm.armed ? 'DISARM LIVE TRADING' : 'ARM LIVE TRADING';
    }
    if (state.ui.manualBanner) state.ui.manualBanner.classList.toggle('hidden', swarm.signingMode !== 'browser');
    if (state.ui.killBtn) state.ui.killBtn.disabled = !!state.terminated;
    if (state.ui.audioToggle) state.ui.audioToggle.textContent = state.audio ? '🔊 ALERTS ON' : '🔇 ALERTS OFF';
    void pulse;
  }

  function renderPulse() {
    const p = state.pulse;
    if (!p) return;
    const ui = state.ui;
    ui.kpiEquity.textContent = usd(p.equityUsd);
    ui.kpiEquitySub.textContent = `${p.walletSol.toFixed(4)} SOL · tokens ${usd(p.positionsUsd)}`;
    ui.kpiPnl.textContent = `${p.netPnlUsd >= 0 ? '+' : '-'}${usd(Math.abs(p.netPnlUsd))} · ${p.netPnlPct >= 0 ? '+' : ''}${pct(p.netPnlPct, 2)}`;
    ui.kpiPnl.className = `kpi-value mono ${p.netPnlUsd >= 0 ? 'up' : 'down'}`;
    ui.kpiPnlSub.textContent = `realized ${usd(p.realizedPnlUsd)} · unrealized ${signedUsd(p.unrealizedPnlUsd)}`;
    ui.kpiRunway.textContent = usd(p.runwayUsd);
    ui.kpiRunway.className = `kpi-value mono ${p.runwayUsd < 10 ? 'down' : ''}`;
    const cfg = state.config && state.config.survival ? state.config.survival : null;
    ui.kpiRunwaySub.textContent = `loss cap ${usd(cfg ? cfg.max_daily_loss_usd : 0)} · drawdown ${usd(p.drawdownUsd)}`;
    ui.kpiWin.textContent = `${p.winRatePct.toFixed(0)}% / ${p.profitFactor >= 99 ? '∞' : p.profitFactor.toFixed(2)}`;
    ui.kpiWinSub.textContent = `${p.wins} wins · ${p.losses} losses · ${p.closedTrades} exits`;

    const health = Math.max(0, Math.min(100, p.healthPct));
    ui.healthFill.style.width = `${health}%`;
    ui.healthFill.className = `health-fill${health < 25 ? ' critical' : health < 55 ? ' warn' : ''}`;
    ui.healthText.textContent = `${health.toFixed(0)}% LIFE`;
    ui.healthText.style.color = health < 25 ? 'var(--crimson)' : health < 55 ? 'var(--amber)' : 'var(--emerald)';
    ui.startEquity.textContent = usd(p.sessionStartEquityUsd);
    ui.floorEquity.textContent = usd(cfg ? cfg.survival_floor_usd : 0);
    ui.drawdownVal.textContent = usd(p.drawdownUsd);
    ui.runwayVal.textContent = usd(p.runwayUsd);
    ui.openCount.textContent = String(p.openPositions);
  }

  function renderPositions() {
    const ui = state.ui;
    const positions = [...state.positions.values()].sort((a, b) => b.openedAt - a.openedAt);
    ui.posCount.textContent = `${positions.length} open`;
    if (positions.length === 0) {
      ui.posBody.innerHTML = '<tr class="empty"><td colspan="9">No open positions. BOT 3 is waiting for an audited setup.</td></tr>';
      return;
    }
    const cfg = state.config && state.config.exit_rules ? state.config.exit_rules : {};
    ui.posBody.innerHTML = positions
      .map((p) => {
        const up = p.unrealizedPnlUsd >= 0;
        return `<tr>
          <td><div class="token-cell"><b>${esc(p.symbol)}</b><span>${esc(shortMint(p.mint))}</span></div></td>
          <td class="num">${price(p.avgEntryPriceUsd)}</td>
          <td class="num">${usd(p.costBasisUsd)}</td>
          <td class="num">${usd(p.currentValueUsd)}</td>
          <td class="num ${up ? 'up' : 'down'}">${signedUsd(p.unrealizedPnlUsd)}<br><small>${up ? '+' : ''}${pct(p.unrealizedPnlPct)}</small></td>
          <td class="num">${price(p.peakPriceUsd)}</td>
          <td class="num">TP1 +${cfg.tp1_pct ?? '?'}%<br>SL -${cfg.hard_stop_loss_pct ?? '?'}%</td>
          <td>${p.entryTx ? `<a href="https://solscan.io/tx/${esc(p.entryTx)}" target="_blank" rel="noopener">tx</a>` : '--'}</td>
          <td><button class="mini sell" data-sell="${esc(p.mint)}">PANIC 100%</button></td>
        </tr>`;
      })
      .join('');
  }

  function renderRadar() {
    const ui = state.ui;
    const tokens = state.radar || [];
    ui.radarCount.textContent = `${tokens.length} token${tokens.length === 1 ? '' : 's'}`;
    if (tokens.length === 0) {
      ui.radarBody.innerHTML = '<tr class="empty"><td colspan="9">Radar booting. New Pump.fun launches will appear here.</td></tr>';
      return;
    }
    ui.radarBody.innerHTML = tokens
      .map((t) => {
        const fomoClass = t.fomoScore >= 68 ? 'hot' : t.fomoScore >= 40 ? 'warm' : 'cold';
        let verdict = '<span class="verdict pending">--</span>';
        if (t.auditStatus === 'PASS') verdict = '<span class="verdict pass">9/9 PASS</span>';
        else if (t.auditStatus === 'FAIL') verdict = `<span class="verdict fail" title="${esc(t.auditReason || '')}">${esc((t.auditReason || 'FAIL').slice(0, 22))}</span>`;
        else if (t.auditStatus === 'RUNNING') verdict = '<span class="verdict pending">AUDITING…</span>';
        else if (t.auditStatus === 'PENDING') verdict = '<span class="verdict pending">PENDING</span>';
        const curve = Math.max(0, Math.min(100, t.bondingCurvePct || 0));
        return `<tr>
          <td><div class="token-cell"><b><a href="https://pump.fun/coin/${esc(t.mint)}" target="_blank" rel="noopener">${esc(t.symbol)}</a></b><span>${esc(shortMint(t.mint))}</span></div></td>
          <td class="num">${Math.round(t.ageSeconds || 0)}s</td>
          <td class="num">${usd(t.marketCapUsd, 0)}</td>
          <td class="num">${usd(t.liquidityUsd, 0)}</td>
          <td><div class="curve"><div class="curve-track"><div class="curve-fill" style="width:${curve}%"></div></div><span>${curve.toFixed(0)}%</span></div></td>
          <td class="num">${Number(t.buySellRatio || 0).toFixed(2)}x</td>
          <td class="num fomo ${fomoClass}">${Math.round(t.fomoScore || 0)}</td>
          <td>${verdict}</td>
          <td><button class="mini buy" data-buy="${esc(t.mint)}" ${state.swarm.armed ? '' : 'disabled'}>FORCE BUY</button></td>
        </tr>`;
      })
      .join('');
  }

  function renderLedger() {
    const ui = state.ui;
    const trades = state.trades || [];
    if (trades.length === 0) {
      ui.ledgerBody.innerHTML = '<tr class="empty"><td colspan="8">No trades yet.</td></tr>';
      return;
    }
    ui.ledgerBody.innerHTML = trades
      .map((t) => {
        const realized = t.realizedPnlUsd === null || t.realizedPnlUsd === undefined
          ? '<span class="muted">--</span>'
          : `<span class="${t.realizedPnlUsd >= 0 ? 'up' : 'down'}">${signedUsd(t.realizedPnlUsd)}</span>`;
        return `<tr>
          <td class="num">${clockTime(t.ts)}</td>
          <td><span class="mini ${t.side === 'BUY' ? 'buy' : 'sell'}">${esc(t.side)}</span></td>
          <td><div class="token-cell"><b>${esc(t.symbol)}</b><span>${esc(shortMint(t.mint))}</span></div></td>
          <td class="num">${usd(t.valueUsd)}</td>
          <td class="num">${realized}</td>
          <td class="muted" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(t.reason)}">${esc(t.reason)}</td>
          <td class="${t.status === 'CONFIRMED' ? 'up' : 'down'}">${esc(t.status)}</td>
          <td>${t.signature ? `<a href="https://solscan.io/tx/${esc(t.signature)}" target="_blank" rel="noopener">solscan</a>` : esc(t.error ? '--' : '')}</td>
        </tr>`;
      })
      .join('');
  }

  function renderChart() {
    const svg = state.ui.chart;
    if (!svg) return;
    const points = state.equity || [];
    const width = 1000;
    const height = 260;
    const pad = 12;
    if (points.length < 2) {
      svg.innerHTML = `<text x="500" y="130" fill="#46586b" font-family="monospace" font-size="13" text-anchor="middle">Collecting equity samples…</text>`;
      state.ui.chartMeta.textContent = 'waiting for the first snapshot';
      return;
    }
    const values = points.map((p) => Number(p.equityUsd || 0));
    const floor = Number(points[points.length - 1].floorUsd || 0);
    const min = Math.min(...values, floor) * 0.995;
    const max = Math.max(...values, floor) * 1.005;
    const span = Math.max(max - min, 0.01);
    const x = (i) => pad + (i / (points.length - 1)) * (width - pad * 2);
    const y = (v) => height - pad - ((v - min) / span) * (height - pad * 2);
    const path = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
    const area = `${path} L${x(points.length - 1).toFixed(1)},${height - pad} L${pad},${height - pad} Z`;
    const floorY = floor > 0 ? y(floor) : null;
    const last = values[values.length - 1];
    const first = values[0];
    const change = first > 0 ? ((last - first) / first) * 100 : 0;
    const stroke = change >= 0 ? '#00e676' : '#ff3b5c';
    svg.innerHTML = `
      <defs>
        <linearGradient id="eqFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${stroke}" stop-opacity="0.28"/>
          <stop offset="100%" stop-color="${stroke}" stop-opacity="0"/>
        </linearGradient>
      </defs>
      ${[0.25, 0.5, 0.75].map((f) => `<line x1="${pad}" y1="${(height - pad) - f * (height - pad * 2)}" x2="${width - pad}" y2="${(height - pad) - f * (height - pad * 2)}" stroke="#0f1d29" stroke-width="1"/>`).join('')}
      <path d="${area}" fill="url(#eqFill)"/>
      <path d="${path}" fill="none" stroke="${stroke}" stroke-width="2"/>
      ${floorY !== null ? `<line x1="${pad}" y1="${floorY.toFixed(1)}" x2="${width - pad}" y2="${floorY.toFixed(1)}" stroke="#ff3b5c" stroke-width="1.2" stroke-dasharray="6 5" opacity="0.85"/>` : ''}
      <circle cx="${x(points.length - 1).toFixed(1)}" cy="${y(last).toFixed(1)}" r="3.5" fill="${stroke}"/>
    `;
    state.ui.chartMeta.textContent = `${points.length} samples · ${change >= 0 ? '+' : ''}${change.toFixed(2)}% · last ${usd(last)}`;
  }

  /* -------------------------------------------------------------- config */

  const CONFIG_FIELDS = [
    ['survival.max_daily_loss_usd', 'Max daily loss (USD)', 1],
    ['survival.survival_floor_usd', 'Survival floor (USD)', 1],
    ['survival.max_exposure_per_trade_usd', 'Max exposure / trade (USD)', 1],
    ['survival.max_concurrent_positions', 'Max concurrent positions', 1],
    ['survival.min_sol_reserve_for_gas', 'Min SOL gas reserve', 0.01],
    ['forensics.min_pool_age_sec', 'Min pool age (sec)', 1],
    ['forensics.min_quote_depth_usd', 'Min liquidity depth (USD)', 100],
    ['forensics.max_top10_holder_pct', 'Max top-10 holders (%)', 0.5],
    ['forensics.max_single_wallet_pct', 'Max single wallet (%)', 0.5],
    ['strategy.min_fomo_score', 'Min FOMO score', 1],
    ['execution.max_slippage_bps', 'Max slippage (bps)', 10],
    ['exit_rules.tp1_pct', 'Take profit 1 (%)', 1],
    ['exit_rules.tp2_pct', 'Take profit 2 (%)', 1],
    ['exit_rules.trailing_stop_pct', 'Trailing stop (%)', 1],
    ['exit_rules.hard_stop_loss_pct', 'Hard stop loss (%)', 1],
    ['exit_rules.stagnation_timeout_sec', 'Stagnation timeout (sec)', 10],
  ];

  function getPath(obj, path) {
    return path.split('.').reduce((acc, key) => (acc && acc[key] !== undefined ? acc[key] : undefined), obj);
  }

  function renderConfig() {
    const form = state.ui.configForm;
    if (!form || !state.config) return;
    const active = document.activeElement;
    if (active && form.contains(active) && active.tagName === 'INPUT') return;
    form.innerHTML = CONFIG_FIELDS.map(([path, label, step]) => {
      const value = getPath(state.config, path);
      return `<div class="field">
        <label for="cfg-${path}">${esc(label)}</label>
        <input id="cfg-${path}" data-path="${esc(path)}" type="number" step="${step}" min="0" value="${value ?? ''}"/>
      </div>`;
    }).join('');
  }

  function submitConfig(event) {
    event.preventDefault();
    const form = state.ui.configForm;
    if (!form) return;
    const patch = {};
    for (const input of form.querySelectorAll('input[data-path]')) {
      const path = input.dataset.path;
      const value = Number(input.value);
      if (!Number.isFinite(value)) {
        toast(`Invalid number for ${path}`, 'error');
        return;
      }
      const parts = path.split('.');
      let cursor = patch;
      for (let i = 0; i < parts.length - 1; i += 1) {
        cursor[parts[i]] = cursor[parts[i]] || {};
        cursor = cursor[parts[i]];
      }
      cursor[parts[parts.length - 1]] = value;
    }
    state.ui.configMsg.textContent = 'saving…';
    fetch('/api/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        state.config = body.config;
        state.flags.config = true;
        state.flags.pulse = true;
        state.ui.configMsg.textContent = `saved ${clockTime(Date.now())}`;
        toast('Config saved and hot-reloaded.', 'ok');
        scheduleRender();
      })
      .catch((err) => {
        state.ui.configMsg.textContent = 'rejected';
        toast(err.message, 'error');
      });
  }

  /* ------------------------------------------------------------ controls */

  /* --------------------------------------------------------------- wallet */

  function openWallets() {
    state.ui.walletModal?.classList.remove('hidden');
    document.body.classList.add('locked');
    renderWalletMode();
    void loadWallets();
  }

  function closeWallets() {
    state.ui.walletModal?.classList.add('hidden');
    unlockIfAlive();
  }

  async function loadWallets() {
    try {
      const res = await fetch('/api/wallets', { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      state.wallets = Array.isArray(data.wallets) ? data.wallets : [];
      renderWallets();
      renderWalletMode(data);
      const active = state.wallets.find((w) => w.active);
      if (active && state.ui.walletActiveBalance) {
        state.ui.walletActiveBalance.textContent = 'reading…';
        fetch(`/api/balance?address=${encodeURIComponent(active.address)}`, { cache: 'no-store' })
          .then((r) => r.json())
          .then((b) => {
            if (b.ok && state.ui.walletActiveBalance) {
              state.ui.walletActiveBalance.textContent = `${Number(b.sol || 0).toFixed(4)} SOL`;
            }
          })
          .catch(() => {
            if (state.ui.walletActiveBalance) state.ui.walletActiveBalance.textContent = 'unavailable';
          });
      }
    } catch (err) {
      toast(`Wallet list failed: ${err.message}`, 'error');
    }
  }

  function renderWalletMode(data) {
    const mode = state.swarm.signingMode === 'browser' ? 'browser' : 'local';
    state.ui.modeLocal?.classList.toggle('active', mode === 'local');
    state.ui.modeBrowser?.classList.toggle('active', mode === 'browser');
    if (state.ui.walletModeNote) {
      state.ui.walletModeNote.textContent =
        mode === 'browser'
          ? 'Manual signing: every buy and sell opens your wallet for approval. Automatic entries and protective exits are paused.'
          : 'Automatic signing: BOT 3 signs in memory with the key file below. Keep this wallet small.';
      state.ui.walletModeNote.className = `mode-note ${mode === 'browser' ? 'manual' : 'auto'}`;
    }
    const active = (data?.wallets || state.wallets).find((w) => w.active);
    if (state.ui.walletActiveSource) {
      state.ui.walletActiveSource.textContent = active ? (active.source === 'imported' ? 'imported key' : 'key file') : '--';
    }
    if (!state.browserWallet && !detectProvider() && state.swarm.browserWallet) {
      setWalletHint(`Last wallet ${shortAddr(state.swarm.browserWallet)}. Install Phantom or Solflare to sign again.`, 'warn');
    }
  }

  function renderWallets() {
    const active = state.wallets.find((w) => w.active);
    if (state.ui.walletActiveAddr) state.ui.walletActiveAddr.textContent = active ? active.address : '--';
    if (!state.ui.walletList) return;
    if (state.wallets.length === 0) {
      state.ui.walletList.innerHTML = '<li class="empty">No keypair files found.</li>';
      return;
    }
    state.ui.walletList.innerHTML = state.wallets
      .map(
        (w) => `<li class="wallet-item${w.active ? ' active' : ''}">
          <div class="wallet-item-text">
            <b>${esc(w.label)}${w.active ? ' <i class="live-dot"></i>' : ''}</b>
            <span class="mono">${esc(shortAddr(w.address))} · ${w.source === 'imported' ? 'imported' : 'key file'}</span>
          </div>
          <button class="mini ${w.active ? 'sell' : 'buy'}" data-wallet="${esc(w.id)}" ${w.active ? 'disabled' : ''}>
            ${w.active ? 'SIGNING' : 'SWITCH'}
          </button>
        </li>`,
      )
      .join('');
  }

  const postJson = async (url, body) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  };

  async function setSigningMode(mode) {
    try {
      if (mode === 'browser') {
        let address = state.browserWallet;
        if (!address) address = await connectBrowserWallet(false);
        if (!address) return;
        await postJson('/api/signing-mode', { mode: 'browser', address });
        toast('Browser signing on. Approve each trade in your wallet.', 'warn');
      } else {
        await postJson('/api/signing-mode', { mode: 'local' });
        toast('Hot wallet signing restored.', 'ok');
      }
      await refreshState();
      renderWalletMode();
      await loadWallets();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function browserTrade(side, mint, extra = {}) {
    const provider = detectProvider();
    if (!provider) {
      toast('Install Phantom or Solflare to sign trades', 'error');
      return;
    }
    const address = state.browserWallet || provider.publicKey?.toString?.() || '';
    if (!address) {
      toast('Connect your browser wallet first', 'error');
      return;
    }
    const lib = window.solanaWeb3;
    if (!lib) {
      toast('Signing library did not load. Reload the page.', 'error');
      return;
    }
    try {
      const prep = await postJson('/api/trade/prepare', { side, mint, address, ...extra });
      const bytes = Uint8Array.from(atob(prep.txBase64), (c) => c.charCodeAt(0));
      const tx = lib.VersionedTransaction.deserialize(bytes);
      toast(side === 'buy' ? 'Approve the BUY in your wallet' : 'Approve the SELL in your wallet', 'warn');
      const signed = await provider.signTransaction(tx);
      const raw = signed.serialize();
      let binary = '';
      for (let i = 0; i < raw.length; i += 1) binary += String.fromCharCode(raw[i]);
      const done = await postJson('/api/trade/submit', { id: prep.id, signedTx: btoa(binary) });
      toast(`${side === 'buy' ? 'Buy' : 'Sell'} sent · ${done.trade?.status || 'broadcast'}`, 'ok');
      void refreshState();
    } catch (err) {
      toast(err.message || 'Signing cancelled', 'error');
    }
  }

  let walletsRefreshedAt = 0;
  function maybeRefreshWallets() {
    const modal = state.ui.walletModal;
    if (!modal || modal.classList.contains('hidden')) return;
    const now = Date.now();
    if (now - walletsRefreshedAt < 4_000) return;
    walletsRefreshedAt = now;
    void loadWallets();
  }

  async function switchSigningWallet(id) {
    const target = state.wallets.find((w) => w.id === id);
    if (!target) return;
    if (!confirm(`Switch the signing wallet to ${shortAddr(target.address)}?\n\nThe bots sign with this key from now on.`)) return;
    state.ui.walletMsg.textContent = 'switching…';
    try {
      const res = await fetch('/api/wallets/switch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      const data = await res.json();
      if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
      state.ui.walletMsg.textContent = `active ${shortAddr(data.address || '')}`;
      toast(`Signing wallet is now ${shortAddr(data.address || '')}`, 'ok');
      await loadWallets();
      void refreshState();
    } catch (err) {
      state.ui.walletMsg.textContent = 'failed';
      toast(err.message, 'error');
    }
  }

  async function importHotWallet() {
    const secret = state.ui.walletSecret?.value?.trim() ?? '';
    if (!secret) {
      toast('Paste a private key first', 'warn');
      return;
    }
    state.ui.walletMsg.textContent = 'importing…';
    try {
      const res = await fetch('/api/wallets/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: state.ui.walletLabel?.value ?? '', secret }),
      });
      const data = await res.json();
      if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
      state.ui.walletSecret.value = '';
      state.ui.walletLabel.value = '';
      state.ui.walletMsg.textContent = `imported ${shortAddr(data.wallet.address)}`;
      toast('Wallet imported. Press SWITCH to sign with it.', 'ok');
      await loadWallets();
    } catch (err) {
      state.ui.walletMsg.textContent = 'rejected';
      toast(err.message, 'error');
    }
  }

  function detectProvider() {
    if (window.phantom?.solana?.connect) return window.phantom.solana;
    if (window.solflare?.connect) return window.solflare;
    if (window.solana?.connect) return window.solana;
    return null;
  }

  function setWalletHint(text, kind = '') {
    const node = state.ui.walletHint;
    if (!node) return;
    node.textContent = text || '';
    node.className = `wallet-hint${kind ? ` ${kind}` : ''}`;
  }

  function setConnectedLabel(address, sol) {
    if (!state.ui.walletConnected) return;
    const amount = typeof sol === 'number' ? ` · ${sol.toFixed(4)} SOL` : '';
    state.ui.walletConnected.textContent = address ? `${shortAddr(address)} connected${amount}` : 'not connected';
  }

  async function readAndShowBalance(address) {
    try {
      const res = await fetch(`/api/balance?address=${encodeURIComponent(address)}`, { cache: 'no-store' });
      const data = await res.json();
      if (res.ok && data.ok) setConnectedLabel(address, Number(data.sol || 0));
    } catch {
      /* balance is optional */
    }
  }

  async function connectBrowserWallet(autoSwitch = true) {
    const provider = detectProvider();
    if (!provider) {
      setWalletHint('No wallet found. Install Phantom (phantom.app) or Solflare (solflare.com), then reload this page.', 'warn');
      toast('No Phantom or Solflare extension found. Install one, then reload.', 'error');
      return null;
    }
    setWalletHint('Waiting for your wallet…');
    try {
      const resp = await provider.connect();
      const address = resp?.publicKey?.toString?.() || provider.publicKey?.toString?.() || '';
      if (!address) throw new Error('Wallet did not return an address');
      state.browserWallet = address;
      setConnectedLabel(address);
      setWalletHint(`Connected to ${shortAddr(address)}. This wallet signs its own trades.`, 'ok');
      toast('Browser wallet connected.', 'ok');
      void readAndShowBalance(address);
      if (autoSwitch && state.swarm.signingMode !== 'browser') {
        const go = confirm(
          `Use ${shortAddr(address)} to sign trades?\n\nAutomatic buying stops. You approve every trade in your wallet.`,
        );
        if (go) await setSigningMode('browser');
      }
      return address;
    } catch (err) {
      setWalletHint(err.message || 'Wallet connection rejected.', 'warn');
      toast(err.message || 'Wallet connection rejected', 'error');
      return null;
    }
  }

  async function restoreWalletSession() {
    const provider = detectProvider();
    if (!provider) {
      if (state.swarm.browserWallet) {
        setWalletHint(`Last wallet ${shortAddr(state.swarm.browserWallet)}. Install Phantom or Solflare to sign again.`, 'warn');
      }
      return;
    }
    try {
      const resp = await provider.connect({ onlyIfTrusted: true });
      const address = resp?.publicKey?.toString?.() || provider.publicKey?.toString?.() || '';
      if (!address) return;
      state.browserWallet = address;
      setConnectedLabel(address);
      setWalletHint(`Session restored for ${shortAddr(address)}.`, 'ok');
      void readAndShowBalance(address);
    } catch {
      if (state.swarm.browserWallet) {
        setWalletHint(`Last wallet ${shortAddr(state.swarm.browserWallet)}. Press CONNECT to reconnect.`, '');
      }
    }
  }

  function toggleArm() {
    if (state.swarm.signingLocked) {
      toast('Signing is locked permanently. Restart the process.', 'error');
      return;
    }
    if (state.swarm.armed) {
      send({ type: 'disarm' });
      return;
    }
    if (!confirm('ARM LIVE TRADING?\n\nReal mainnet transactions will be signed and broadcast with real funds.')) return;
    send({ type: 'arm' });
  }

  function copyWallet() {
    const address = state.ui.walletChip?.dataset.address;
    if (!address || address === '--') return;
    navigator.clipboard.writeText(address).then(
      () => toast(`Copied ${address}`, 'ok'),
      () => toast('Clipboard unavailable', 'error'),
    );
  }

  function exportCsv() {
    window.location.href = '/api/export/trades.csv';
  }

  function beep(side) {
    if (!state.audio) return;
    try {
      state.audioCtx = state.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const ctx = state.audioCtx;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = side === 'BUY' ? 660 : 420;
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.19);
    } catch {
      /* audio is optional */
    }
  }

  let toastTimer = null;
  function toast(message, kind = 'info') {
    let node = document.getElementById('toast');
    if (!node) {
      node = document.createElement('div');
      node.id = 'toast';
      node.style.cssText =
        'position:fixed;right:18px;bottom:18px;z-index:200;padding:11px 15px;border-radius:9px;' +
        'font-family:var(--mono);font-size:11.5px;letter-spacing:0.04em;max-width:420px;' +
        'border:1px solid var(--line-2);background:#0b141d;transition:opacity .25s ease;';
      document.body.appendChild(node);
    }
    node.textContent = message;
    node.style.color = kind === 'error' ? 'var(--crimson)' : kind === 'warn' ? 'var(--amber)' : 'var(--emerald)';
    node.style.borderColor = kind === 'error' ? 'rgba(255,59,92,.5)' : 'var(--line-2)';
    node.style.opacity = '1';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      node.style.opacity = '0';
    }, 4200);
  }

  function showTerminated(certificate) {
    const box = state.ui.overlay;
    if (!box) return;
    box.classList.remove('hidden');
    state.overlayShown = true;
    const details = state.ui.overlayDetails;
    if (details) {
      const cert = certificate || {};
      const rows = [
        ['CAUSE', cert.cause || state.swarm.terminationCause || 'TERMINATED'],
        ['FINAL EQUITY', usd(cert.finalEquityUsd || 0)],
        ['TOTAL LOST', usd(cert.totalLostUsd || 0)],
        ['SESSION START', usd(cert.sessionStartEquityUsd || 0)],
        ['OPEN POSITIONS', String((cert.openPositionsSnapshot || []).length)],
        ['TIME', cert.iso || new Date().toISOString()],
      ];
      details.innerHTML = rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
    }
    // Never set a filter on <body>: it turns the body into the containing block
    // for the fixed overlay and pushes the panel off screen.
    document.body.classList.add('terminated');
    document.body.classList.add('locked');
  }

  function unlockIfAlive() {
    if (!state.overlayShown) document.body.classList.remove('locked');
  }

  function setConnectionPill(mode) {
    if (mode === 'connecting') {
      const pill = state.ui.statusPill;
      if (pill) {
        pill.className = 'pill pill-amber';
        pill.innerHTML = '<i></i><b>CONNECTING</b>';
      }
    } else if (mode === 'polling') {
      const pill = state.ui.statusPill;
      if (pill) {
        pill.className = 'pill pill-amber';
        pill.title = 'Live over REST polling every 2 s. Open the page on the trading PC for the full WebSocket stream.';
        pill.innerHTML = '<i></i><b>LIVE • REST POLLING</b>';
      }
    } else if (mode === 'offline') {
      const pill = state.ui.statusPill;
      if (pill) {
        pill.className = 'pill pill-crimson';
        pill.innerHTML = '<i></i><b>LINK LOST • RECONNECTING</b>';
      }
    }
  }

  /* --------------------------------------------------------------- wiring */

  function bind() {
    $('armToggle').addEventListener('click', toggleArm);
    $('walletChip').addEventListener('click', openWallets);
    $('walletClose').addEventListener('click', closeWallets);
    $('walletCopy').addEventListener('click', copyWallet);
    $('walletConnect').addEventListener('click', () => void connectBrowserWallet());
    $('modeLocal').addEventListener('click', () => void setSigningMode('local'));
    $('modeBrowser').addEventListener('click', () => void setSigningMode('browser'));
    $('walletImport').addEventListener('click', () => void importHotWallet());
    $('walletList').addEventListener('click', (event) => {
      const id = event.target.getAttribute && event.target.getAttribute('data-wallet');
      if (id) void switchSigningWallet(id);
    });
    $('killBtn').addEventListener('click', () => {
      $('modal').classList.remove('hidden');
      document.body.classList.add('locked');
    });
    $('modalCancel').addEventListener('click', () => {
      $('modal').classList.add('hidden');
      unlockIfAlive();
    });
    $('modalConfirm').addEventListener('click', () => {
      $('modal').classList.add('hidden');
      send({ type: 'kill' });
    });
    $('exportBtn').addEventListener('click', exportCsv);
    $('audioToggle').addEventListener('click', () => {
      state.audio = !state.audio;
      localStorage.setItem('grok_audio', state.audio ? 'on' : 'off');
      if (state.audio) beep('BUY');
      renderHeader();
    });

    document.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
        document.querySelectorAll('.tab-panel').forEach((panel) => panel.classList.remove('active'));
        const panel = $(`tab-${tab.dataset.tab}`);
        if (panel) panel.classList.add('active');
        if (tab.dataset.tab === 'equity') renderChart();
      });
    });

    $('configForm').addEventListener('submit', submitConfig);

    document.body.addEventListener('click', (event) => {
      const sellMint = event.target.getAttribute && event.target.getAttribute('data-sell');
      if (sellMint) {
        if (!confirm('PANIC SELL 100% of this position at market?')) return;
        if (state.swarm.signingMode === 'browser') void browserTrade('sell', sellMint, { portion: 1, reason: 'OPERATOR_PANIC_SELL' });
        else send({ type: 'sell', mint: sellMint });
        return;
      }
      const buyMint = event.target.getAttribute && event.target.getAttribute('data-buy');
      if (buyMint) {
        if (!state.swarm.armed) {
          toast('Arm the swarm before force buying.', 'warn');
          return;
        }
        if (!confirm('FORCE BUY this mint?\n\nThis bypasses the audit gate and spends real funds.')) return;
        if (state.swarm.signingMode === 'browser') {
          const token = state.radar.find((t) => t.mint === buyMint);
          void browserTrade('buy', buyMint, { symbol: token?.symbol, reason: 'OPERATOR_BROWSER_BUY' });
        } else {
          send({ type: 'buy', mint: buyMint });
        }
      }
    });

    setInterval(() => {
      state.ui.clock.textContent = new Date().toLocaleTimeString('en-GB', { hour12: false });
    }, 1000);

    setInterval(() => {
      if (state.ws && state.ws.readyState === WebSocket.OPEN) send({ type: 'ping' });
    }, 20000);
  }

  function boot() {
    // Always start the page at the top, never at the old scroll position.
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
    window.scrollTo(0, 0);
    cacheUi();
    bind();
    renderConfig();
    connect();
    // Covers hosts without WebSocket support: the page still updates over REST.
    startPolling();
    void restoreWalletSession();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
