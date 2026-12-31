const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const SEED_PATH = path.join(__dirname, "seed-data.json");
const RUNTIME_STATE_PATH = "/tmp/desk-state.json";
const QUOTE_CACHE_TTL_MS = 8000;

app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "60s" }));

function loadJsonSafe(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch (err) {
    console.error("[state] Failed reading", filePath, err.message);
  }
  return null;
}

function loadInitialState() {
  const seed = loadJsonSafe(SEED_PATH) || {
    synced_at: new Date().toISOString(),
    portfolio: {
      mode: "paper",
      starting_bankroll_usd: 1000,
      cash_usd: 1000,
      max_trade_pct: 8,
      stop_loss_pct: -4,
      trail_activate_pct: 8,
      trail_distance_pct: 3,
      open_positions: [],
      closed_positions: [],
      realized_pnl_usd: 0,
    },
    scout: [],
    filters: [],
    kills: [],
    debates: [],
  };

  const runtime = loadJsonSafe(RUNTIME_STATE_PATH);
  if (runtime && runtime.portfolio) {
    const seedTime = Date.parse(seed.synced_at || 0) || 0;
    const runtimeTime = Date.parse(runtime.synced_at || 0) || 0;
    if (runtimeTime >= seedTime) {
      return runtime;
    }
  }
  return seed;
}

let deskState = loadInitialState();
let quoteCache = {
  fetchedAt: 0,
  quotes: {},
  live: false,
};

function safeTokenCompare(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided), "utf8");
  const b = Buffer.from(String(expected), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function fetchLiveQuotes(mints) {
  const unique = [...new Set((mints || []).filter(Boolean))];
  if (unique.length === 0) {
    return { quotes: {}, live: true, fetchedAt: Date.now() };
  }

  const now = Date.now();
  if (now - quoteCache.fetchedAt < QUOTE_CACHE_TTL_MS && Object.keys(quoteCache.quotes).length > 0) {
    return quoteCache;
  }

  const quotes = {};
  let live = false;

  try {
    const url = `https://api.dexscreener.com/tokens/v1/solana/${encodeURIComponent(unique.join(","))}`;
    const resp = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "solana-memecoin-desk-live/1.0" },
      signal: AbortSignal.timeout(5000),
    });

    if (resp.ok) {
      const pairs = await resp.json();
      if (Array.isArray(pairs)) {
        live = true;
        for (const p of pairs) {
          const mint = p?.baseToken?.address;
          const price = Number(p?.priceUsd);
          const liq = Number(p?.liquidity?.usd || 0);
          if (!mint || !Number.isFinite(price) || price <= 0) continue;
          if (!quotes[mint] || liq > quotes[mint].liquidity_usd) {
            quotes[mint] = {
              price_usd: price,
              liquidity_usd: liq,
              price_change_m5: p?.priceChange?.m5 ?? null,
              price_change_h1: p?.priceChange?.h1 ?? null,
              price_change_h24: p?.priceChange?.h24 ?? null,
              volume_h1: p?.volume?.h1 ?? null,
              dex: p?.dexId || null,
              pair_url: p?.url || `https://dexscreener.com/solana/${mint}`,
            };
          }
        }
      }
    }
  } catch (err) {
    console.warn("[dexscreener] quote fetch failed:", err.message);
  }

  quoteCache = { fetchedAt: Date.now(), quotes, live };
  return quoteCache;
}

function classifyKillReason(reason) {
  const s = String(reason || "").toLowerCase();
  if (s.includes("data_gap") || s.includes("data gap")) return "Data Gap (fail closed)";
  if (s.startsWith("freeze_authority")) return "Freeze Authority Not Revoked";
  if (s.startsWith("token2022")) return "Dangerous Token-2022 Extension";
  if (s.startsWith("sell_route")) return "Sell Route / Honeypot";
  if (s.startsWith("creator_history")) return "Creator History";
  if (s.startsWith("liquidity_drop")) return "Liquidity Drop";
  if (s.startsWith("wash_trading")) return "Wash Trading / Collapse";
  if (s.startsWith("impersonation")) return "Impersonation / Copycat";
  if (s.startsWith("company_backing")) return "False Backing Claim";
  if (s.startsWith("bundle_signature")) return "Bundled Wallets";
  if (s.startsWith("insider_networks")) return "Insider Networks (≥20%)";
  if (s.startsWith("momentum_entry")) return "Momentum / Flow";
  if (s.includes("unverifiable") || s.includes("bonding curve") || s.includes("concentrated") || s.includes("clmm") || s.includes("dlmm")) {
    return "Unverifiable Pool";
  }
  if (s.includes("lp_burned") || s.includes("lp not burned") || s.includes("lp ")) {
    return "LP Not Burned (<99%)";
  }
  if (s.includes("top10") || s.includes("top 10") || s.includes("top-10")) {
    return "Top-10 Holders (>25%)";
  }
  if (s.includes("liquidity") || s.includes("liq")) {
    return "Liquidity (<$40k)";
  }
  if (s.includes("dev") || s.includes("creator")) {
    return "Dev / Creator (>3%)";
  }
  if (s.includes("mint")) {
    return "Mint Not Revoked";
  }
  return "Other / Data Missing";
}

function durationMs(startIso, endIso) {
  const a = Date.parse(startIso || "");
  const b = Date.parse(endIso || "");
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return b - a;
}

function buildDashboardPayload(state, quoteResult) {
  const pf = state.portfolio || {};
  const starting = Number(pf.starting_bankroll_usd ?? 1000);
  const cash = Number(pf.cash_usd ?? starting);
  const rawOpen = Array.isArray(pf.open_positions) ? pf.open_positions : [];
  const rawClosed = Array.isArray(pf.closed_positions) ? pf.closed_positions : [];

  let deployedUsd = 0;
  let marketValueUsd = 0;
  let unrealizedPnlUsd = 0;

  const openPositions = rawOpen.map((pos) => {
    const q = quoteResult.quotes[pos.mint];
    const entryPrice = Number(pos.entry_price || 0);
    const qty = Number(pos.quantity || 0);
    const costUsd = Number(pos.cost_usd || 0);
    const livePrice = q ? q.price_usd : Number(pos.last_price || entryPrice);
    const liveValue = qty * livePrice;
    const pnlUsd = liveValue - costUsd;
    const pnlPct = costUsd > 0 ? (pnlUsd / costUsd) * 100 : 0;

    deployedUsd += costUsd;
    marketValueUsd += liveValue;
    unrealizedPnlUsd += pnlUsd;

    const initialStop = Number(pos.initial_stop_price || entryPrice * 0.96);
    const activeStop = Number(pos.stop_price || initialStop);
    const trailActivate = Number(pos.trail_activate_price || entryPrice * 1.08);
    const hwm = Math.max(Number(pos.high_water_mark || entryPrice), livePrice);
    const distToStopPct = activeStop > 0 ? ((livePrice - activeStop) / livePrice) * 100 : null;
    const distToTrailPct = entryPrice > 0 ? ((trailActivate - livePrice) / entryPrice) * 100 : null;

    return {
      ...pos,
      live_price: livePrice,
      price_source: q ? "dexscreener_live" : "last_check",
      live_value_usd: Number(liveValue.toFixed(4)),
      live_pnl_usd: Number(pnlUsd.toFixed(4)),
      live_pnl_pct: Number(pnlPct.toFixed(2)),
      live_hwm: hwm,
      dist_to_stop_pct: distToStopPct !== null ? Number(distToStopPct.toFixed(2)) : null,
      dist_to_trail_pct: distToTrailPct !== null ? Number(distToTrailPct.toFixed(2)) : null,
      dex_url: q?.pair_url || `https://dexscreener.com/solana/${pos.mint}`,
      price_change_m5: q?.price_change_m5 ?? null,
      price_change_h1: q?.price_change_h1 ?? null,
      liquidity_usd: q?.liquidity_usd ?? null,
    };
  });

  const closedPositions = [...rawClosed]
    .map((pos) => ({
      ...pos,
      hold_ms: durationMs(pos.opened_at, pos.closed_at),
      dex_url: `https://dexscreener.com/solana/${pos.mint}`,
    }))
    .sort((a, b) => (Date.parse(b.closed_at || b.opened_at || 0) || 0) - (Date.parse(a.closed_at || a.opened_at || 0) || 0));

  const realizedPnlUsd = Number(
    pf.realized_pnl_usd ??
      closedPositions.reduce((acc, p) => acc + Number(p.realized_pnl_usd || 0), 0)
  );
  const equityUsd = cash + marketValueUsd;
  const totalPnlUsd = equityUsd - starting;
  const totalPnlPct = starting > 0 ? (totalPnlUsd / starting) * 100 : 0;

  const wins = closedPositions.filter((p) => Number(p.realized_pnl_usd || 0) > 0).length;
  const losses = closedPositions.filter((p) => Number(p.realized_pnl_usd || 0) <= 0).length;
  const winRatePct = closedPositions.length > 0 ? (wins / closedPositions.length) * 100 : null;

  const scout = Array.isArray(state.scout) ? state.scout : [];
  const filters = Array.isArray(state.filters) ? state.filters : [];
  const kills = Array.isArray(state.kills) ? state.kills : [];
  const debates = Array.isArray(state.debates) ? state.debates : [];

  const filterPassCount = filters.filter((f) => String(f.verdict || "").toUpperCase() === "PASS").length;
  const filterKillCount = filters.filter((f) => String(f.verdict || "").toUpperCase() === "KILL").length;
  const debatesApproved = debates.filter((d) => String(d.verdict || "").toUpperCase() === "APPROVED").length;
  const debatesVetoed = debates.filter((d) => String(d.verdict || "").toUpperCase() === "VETOED").length;

  // Aggregate kill categories from filters (KILL) or kills log
  const killCategoryMap = {};
  const killSource = kills.length > 0 ? kills : filters.filter((f) => f.verdict === "KILL");
  for (const item of killSource) {
    const reasons = Array.isArray(item.reasons) ? item.reasons : (Array.isArray(item.kill_reasons) ? item.kill_reasons : []);
    const seen = new Set();
    for (const r of reasons) {
      const cat = classifyKillReason(r);
      if (!seen.has(cat)) {
        seen.add(cat);
        killCategoryMap[cat] = (killCategoryMap[cat] || 0) + 1;
      }
    }
  }
  const killBreakdown = Object.entries(killCategoryMap)
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count);

  // Equity curve
  const equityCurve = [
    {
      at: pf.created_at || state.synced_at || new Date().toISOString(),
      equity: starting,
      label: "Start",
    },
  ];
  let runningEq = starting;
  const closedAsc = [...closedPositions].reverse();
  for (const c of closedAsc) {
    runningEq += Number(c.realized_pnl_usd || 0);
    equityCurve.push({
      at: c.closed_at || c.opened_at,
      equity: Number(runningEq.toFixed(2)),
      label: `${c.symbol} (${Number(c.realized_pnl_pct || 0) >= 0 ? "+" : ""}${Number(c.realized_pnl_pct || 0).toFixed(1)}%)`,
    });
  }
  equityCurve.push({
    at: new Date().toISOString(),
    equity: Number(equityUsd.toFixed(2)),
    label: "Live",
  });

  const sortedDebates = [...debates].sort(
    (a, b) => (Date.parse(b.timestamp || 0) || 0) - (Date.parse(a.timestamp || 0) || 0)
  );
  const sortedKills = [...kills].sort(
    (a, b) => (Date.parse(b.timestamp || 0) || 0) - (Date.parse(a.timestamp || 0) || 0)
  );
  const sortedCycles = [...scout].sort(
    (a, b) => (Date.parse(b.timestamp || 0) || 0) - (Date.parse(a.timestamp || 0) || 0)
  );

  const latestScanAt =
    sortedCycles[0]?.timestamp ||
    sortedDebates[0]?.timestamp ||
    pf.updated_at ||
    state.synced_at;

  return {
    meta: {
      mode: pf.mode || "paper",
      synced_at: state.synced_at || pf.updated_at || null,
      portfolio_updated_at: pf.updated_at || null,
      latest_scan_at: latestScanAt,
      quote_updated_at: quoteResult.fetchedAt ? new Date(quoteResult.fetchedAt).toISOString() : null,
      dexscreener_live: quoteResult.live,
      server_time: new Date().toISOString(),
      daily_limit: state.daily_limit || null,
      scanner: state.scanner || null,
      rules: {
        max_trade_pct: Number(pf.max_trade_pct ?? 8),
        stop_loss_pct: Number(pf.stop_loss_pct ?? -4),
        trail_activate_pct: Number(pf.trail_activate_pct ?? 8),
        trail_distance_pct: Number(pf.trail_distance_pct ?? 3),
        debate_rule: "2 of 3 data-backed rebuttals required",
        scout_window: "Pairs 30m–72h old · MCap $300k–$20M",
        filter_kills: "Mint revoked · LP ≥99% burned · Liq ≥$40k · Top-10 ≤25% · Dev ≤3% · Bundles · Insiders · Momentum · Freeze revoked · Token-2022 extensions · Sell route · Creator history · Liquidity drop · Wash trading · Impersonation · False backing claims",
        overnight_schedule: "Every 30 min around the clock + 30s scanner daemon",
        daily_loss_limit: "No new buys for the ET day if equity falls 30% below the 00:00 ET baseline",
        entry_caps: "Ceilings, not targets: max 20 new entries per ET day, max 4 open positions at once",
      },
    },
    kpis: {
      starting_bankroll_usd: Number(starting.toFixed(2)),
      equity_usd: Number(equityUsd.toFixed(2)),
      cash_usd: Number(cash.toFixed(2)),
      deployed_usd: Number(deployedUsd.toFixed(2)),
      market_value_usd: Number(marketValueUsd.toFixed(2)),
      total_pnl_usd: Number(totalPnlUsd.toFixed(2)),
      total_pnl_pct: Number(totalPnlPct.toFixed(2)),
      realized_pnl_usd: Number(realizedPnlUsd.toFixed(2)),
      unrealized_pnl_usd: Number(unrealizedPnlUsd.toFixed(2)),
      open_count: openPositions.length,
      closed_count: closedPositions.length,
      wins,
      losses,
      win_rate_pct: winRatePct !== null ? Number(winRatePct.toFixed(1)) : null,
      total_cycles: scout.length,
      total_filters: filters.length,
      filter_pass_count: filterPassCount,
      filter_kill_count: filterKillCount,
      total_debates: debates.length,
      debates_approved: debatesApproved,
      debates_vetoed: debatesVetoed,
    },
    open_positions: openPositions,
    closed_positions: closedPositions,
    debates: sortedDebates,
    kills: {
      total: kills.length,
      breakdown: killBreakdown,
      recent: sortedKills.slice(0, 60),
    },
    recent_cycles: sortedCycles.slice(0, 30),
    equity_curve: equityCurve,
  };
}

app.get("/healthz", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "solana-memecoin-desk-live",
    uptime_sec: Math.floor(process.uptime()),
    synced_at: deskState.synced_at || null,
  });
});

app.get("/api/dashboard", async (_req, res) => {
  try {
    const openMints = (deskState.portfolio?.open_positions || []).map((p) => p.mint);
    const quoteResult = await fetchLiveQuotes(openMints);
    const payload = buildDashboardPayload(deskState, quoteResult);
    res.set("Cache-Control", "no-store");
    res.json(payload);
  } catch (err) {
    console.error("[api/dashboard] error:", err);
    res.status(500).json({ ok: false, error: "Failed to build dashboard payload" });
  }
});

app.post("/api/sync", (req, res) => {
  const expected = process.env.DESK_SYNC_TOKEN;
  if (!expected) {
    return res.status(503).json({ ok: false, error: "DESK_SYNC_TOKEN not configured" });
  }
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!safeTokenCompare(token, expected)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const body = req.body;
  if (!body || typeof body !== "object" || !body.portfolio) {
    return res.status(400).json({ ok: false, error: "Missing portfolio in sync payload" });
  }

  const nextState = {
    synced_at: body.synced_at || new Date().toISOString(),
    portfolio: body.portfolio,
    scout: Array.isArray(body.scout) ? body.scout : (deskState.scout || []),
    filters: Array.isArray(body.filters) ? body.filters : (deskState.filters || []),
    kills: Array.isArray(body.kills) ? body.kills : (deskState.kills || []),
    debates: Array.isArray(body.debates) ? body.debates : (deskState.debates || []),
    daily_limit: body.daily_limit && typeof body.daily_limit === "object" ? body.daily_limit : (deskState.daily_limit || null),
    scanner: body.scanner && typeof body.scanner === "object" ? body.scanner : (deskState.scanner || null),
  };

  deskState = nextState;
  quoteCache = { fetchedAt: 0, quotes: {}, live: false };

  try {
    fs.writeFileSync(RUNTIME_STATE_PATH, JSON.stringify(nextState), "utf8");
  } catch (err) {
    console.warn("[sync] failed writing /tmp/desk-state.json:", err.message);
  }

  return res.json({
    ok: true,
    synced_at: nextState.synced_at,
    open_positions: (nextState.portfolio.open_positions || []).length,
    closed_positions: (nextState.portfolio.closed_positions || []).length,
    debates: nextState.debates.length,
  });
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`[desk] Solana Memecoin Desk listening on 0.0.0.0:${PORT}`);
});

process.on("SIGTERM", () => {
  console.log("[desk] SIGTERM received, shutting down gracefully...");
  server.close(() => process.exit(0));
});
