(() => {
  const POLL_MS = 10000;
  let lastData = null;
  let verdictFilter = "ALL";
  let searchQuery = "";
  let debateLimit = 25;
  let pollTimer = null;

  const ET_FMT = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });

  const ET_TIME_FMT = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  function fmtET(iso, timeOnly = false) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return (timeOnly ? ET_TIME_FMT.format(d) : ET_FMT.format(d)) + " ET";
  }

  function fmtUsd(n, signed = false) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
    const num = Number(n);
    const abs = Math.abs(num).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (signed) return (num >= 0 ? "+$" : "-$") + abs;
    return (num < 0 ? "-$" : "$") + abs;
  }

  function fmtCompactUsd(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
    const num = Number(n);
    if (Math.abs(num) >= 1e6) return "$" + (num / 1e6).toFixed(2) + "M";
    if (Math.abs(num) >= 1e3) return "$" + (num / 1e3).toFixed(1) + "k";
    return "$" + num.toFixed(0);
  }

  function fmtPrice(p) {
    if (p === null || p === undefined || Number.isNaN(Number(p))) return "—";
    const num = Number(p);
    if (num === 0) return "$0";
    if (num >= 1) return "$" + num.toFixed(4);
    if (num >= 0.01) return "$" + num.toFixed(5);
    if (num >= 0.0001) return "$" + num.toFixed(7);
    return "$" + num.toExponential(3);
  }

  function fmtPct(p, signed = true) {
    if (p === null || p === undefined || Number.isNaN(Number(p))) return "—";
    const num = Number(p);
    const sign = signed && num > 0 ? "+" : "";
    return `${sign}${num.toFixed(2)}%`;
  }

  function fmtDuration(ms) {
    if (!ms || ms < 0) return "—";
    const mins = Math.round(ms / 60000);
    if (mins < 60) return `${mins}m`;
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function pnlClass(n) {
    const num = Number(n || 0);
    if (num > 0) return "pos";
    if (num < 0) return "neg";
    return "muted";
  }

  function renderSparkline(points) {
    const wrap = document.getElementById("equity-sparkline");
    if (!points || points.length < 2) {
      wrap.innerHTML = "";
      return;
    }
    const vals = points.map((p) => Number(p.equity));
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = max - min || 1;
    const w = 120;
    const h = 44;
    const pad = 4;

    const coords = vals.map((v, i) => {
      const x = pad + (i / (vals.length - 1)) * (w - pad * 2);
      const y = h - pad - ((v - min) / span) * (h - pad * 2);
      return [x, y];
    });

    const line = coords.map((c, i) => (i === 0 ? `M${c[0].toFixed(1)},${c[1].toFixed(1)}` : `L${c[0].toFixed(1)},${c[1].toFixed(1)}`)).join(" ");
    const area = `${line} L${coords[coords.length - 1][0].toFixed(1)},${h} L${coords[0][0].toFixed(1)},${h} Z`;
    const isUp = vals[vals.length - 1] >= vals[0];
    const stroke = isUp ? "#10b981" : "#ef4444";
    const fill = isUp ? "rgba(16,185,129,0.16)" : "rgba(239,68,68,0.16)";
    const last = coords[coords.length - 1];

    wrap.innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" preserveAspectRatio="none">
        <path d="${area}" fill="${fill}"></path>
        <path d="${line}" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path>
        <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3" fill="${stroke}"></circle>
      </svg>
    `;
  }

  function renderKpis(data) {
    const { kpis, meta } = data;
    document.getElementById("kpi-mode-tag").textContent = `Start ${fmtUsd(kpis.starting_bankroll_usd)}`;
    document.getElementById("kpi-equity").textContent = fmtUsd(kpis.equity_usd);
    document.getElementById("kpi-equity-sub").innerHTML =
      `<span class="${pnlClass(kpis.total_pnl_usd)}">${fmtUsd(kpis.total_pnl_usd, true)} (${fmtPct(kpis.total_pnl_pct)})</span> all-time`;

    const pnlEl = document.getElementById("kpi-pnl");
    pnlEl.textContent = fmtUsd(kpis.total_pnl_usd, true);
    pnlEl.className = "kpi-value mono " + pnlClass(kpis.total_pnl_usd);
    document.getElementById("kpi-pnl-sub").textContent =
      `${fmtPct(kpis.total_pnl_pct)} · Real ${fmtUsd(kpis.realized_pnl_usd, true)}`;

    document.getElementById("kpi-cash").textContent = fmtUsd(kpis.cash_usd);
    const cashPct = kpis.equity_usd > 0 ? (kpis.cash_usd / kpis.equity_usd) * 100 : 100;
    document.getElementById("kpi-cash-sub").textContent = `${cashPct.toFixed(1)}% of book`;

    document.getElementById("kpi-open").textContent = String(kpis.open_count);
    document.getElementById("kpi-open-sub").innerHTML = kpis.open_count > 0
      ? `${fmtUsd(kpis.deployed_usd)} · <span class="${pnlClass(kpis.unrealized_pnl_usd)}">${fmtUsd(kpis.unrealized_pnl_usd, true)}</span>`
      : "Flat · 100% cash";

    document.getElementById("kpi-closed").textContent = String(kpis.closed_count);
    document.getElementById("kpi-closed-sub").textContent = kpis.closed_count > 0
      ? `${kpis.wins}W / ${kpis.losses}L · ${kpis.win_rate_pct}% WR`
      : "No closed trades";

    renderSparkline(data.equity_curve);

    const sc = meta.scanner || null;
    const dl = meta.daily_limit || null;
    let extra = "";
    if (sc) extra += ` · Scanner ${sc.running ? (sc.stale ? "stale" : "live") : "stopped"}, last seen ${fmtET(sc.heartbeat_at)}`;
    if (dl) {
      const st = dl.locked ? "LOCKED" : (dl.block_entries ? "entries blocked" : "open");
      extra += ` · Daily limit ${dl.limit_pct}%: today ${dl.day_pnl_pct ?? "n/a"}% vs baseline $${Number(dl.baseline_equity_usd || 0).toFixed(2)} (${st}${dl.overridden ? ", overridden" : ""})`;
    }
    document.getElementById("sync-meta").textContent = `Last desk sync: ${fmtET(meta.synced_at)} · Latest scan: ${fmtET(meta.latest_scan_at)}${extra}`;
    document.getElementById("quote-meta").textContent = meta.quote_updated_at
      ? `Quotes checked ${fmtET(meta.quote_updated_at, true)}`
      : "DexScreener 10s poll";

    document.getElementById("open-count-pill").textContent = String(kpis.open_count);
    document.getElementById("closed-count-pill").textContent = String(kpis.closed_count);
    document.getElementById("tab-debates-count").textContent = String(kpis.total_debates);
    document.getElementById("tab-kills-count").textContent = String(data.kills.total);
    document.getElementById("tab-cycles-count").textContent = String(kpis.total_cycles);

    const realEl = document.getElementById("realized-summary");
    realEl.textContent = `Realized: ${fmtUsd(kpis.realized_pnl_usd, true)}`;
    realEl.className = "section-note mono " + pnlClass(kpis.realized_pnl_usd);
  }

  function renderOpenPositions(data) {
    const container = document.getElementById("open-positions-container");
    const open = data.open_positions || [];
    const { kpis, meta } = data;
    const r = meta.rules;

    if (open.length === 0) {
      container.innerHTML = `
        <div class="flat-card">
          <div class="flat-top">
            <div>
              <div class="flat-title-row">
                <span class="flat-dot"></span>
                <h3>Flat — 100% Cash (${fmtUsd(kpis.cash_usd)}) · Watching for Next Entry</h3>
              </div>
              <p class="flat-desc">
                No active paper positions right now. The desk scans Solana pairs every 30 minutes overnight and opens automatically when a token clears all 5 anti-rug gates and Analyst rebuts at least 2 of 3 Bear objections.
              </p>
            </div>
            <div class="flat-meta mono">
              <div>Latest scan: <strong>${fmtET(meta.latest_scan_at)}</strong></div>
              <div>Window: ${esc(r.overnight_schedule)}</div>
            </div>
          </div>
          <div class="rule-pills">
            <span class="rule-pill"><strong>${r.stop_loss_pct}%</strong> Hard Stop</span>
            <span class="rule-pill"><strong>+${r.trail_activate_pct}%</strong> Arm · <strong>${r.trail_distance_pct}%</strong> Trail</span>
            <span class="rule-pill"><strong>2/3</strong> Debate Approval</span>
            <span class="rule-pill"><strong>${r.max_trade_pct}%</strong> Max Size</span>
            <span class="rule-pill"><strong>${kpis.total_cycles}</strong> Cycles · <strong>${kpis.debates_approved}</strong> Approved / <strong>${kpis.debates_vetoed}</strong> Vetoed</span>
          </div>
        </div>
      `;
      return;
    }

    const cards = open.map((p) => {
      const entry = Number(p.entry_price || 0);
      const live = Number(p.live_price || entry);
      const stop = Number(p.stop_price || p.initial_stop_price || entry * 0.96);
      const trailArm = Number(p.trail_activate_price || entry * 1.08);
      const hwm = Number(p.live_hwm || p.high_water_mark || live);

      // Compute range bar positions across [minBound, maxBound]
      const minBound = Math.min(stop, live, entry * 0.94);
      const maxBound = Math.max(trailArm, hwm, live, entry * 1.14);
      const span = maxBound - minBound || 1;
      const pctOf = (v) => Math.max(0, Math.min(100, ((v - minBound) / span) * 100));

      const stopPos = pctOf(stop);
      const entryPos = pctOf(entry);
      const trailPos = pctOf(trailArm);
      const livePos = pctOf(live);

      const statusBadge = p.trailing_active
        ? `<span class="badge badge-amber">TRAILING ARMED</span>`
        : `<span class="badge badge-green">HARD STOP ACTIVE</span>`;

      return `
        <article class="pos-card">
          <div class="pos-head">
            <div>
              <div class="pos-symbol-row">
                <span class="pos-symbol">${esc(p.symbol)}</span>
                ${statusBadge}
                <a class="dex-link" href="${esc(p.dex_url)}" target="_blank" rel="noopener noreferrer">DexScreener ↗</a>
              </div>
              <div class="kpi-sub mono" style="margin-top:4px;">
                Opened ${fmtET(p.opened_at)} · Size ${fmtUsd(p.cost_usd)} (${Number(p.size_pct || 8).toFixed(0)}%)
              </div>
            </div>
            <div class="pos-pnl-block mono">
              <div class="pos-pnl-pct ${pnlClass(p.live_pnl_pct)}">${fmtPct(p.live_pnl_pct)}</div>
              <div class="pos-pnl-usd ${pnlClass(p.live_pnl_usd)}">${fmtUsd(p.live_pnl_usd, true)}</div>
            </div>
          </div>

          <div class="pos-metrics mono">
            <div class="metric-item">
              <span>Entry Price</span>
              <strong>${fmtPrice(entry)}</strong>
            </div>
            <div class="metric-item">
              <span>Live Price</span>
              <strong class="${pnlClass(p.live_pnl_pct)}">${fmtPrice(live)}</strong>
            </div>
            <div class="metric-item">
              <span>Live Value</span>
              <strong>${fmtUsd(p.live_value_usd)}</strong>
            </div>
            <div class="metric-item">
              <span>${p.trailing_active ? "3% Trail Stop" : "-4% Hard Stop"}</span>
              <strong class="neg">${fmtPrice(stop)}</strong>
            </div>
            <div class="metric-item">
              <span>+8% Trail Arm</span>
              <strong class="warn">${fmtPrice(trailArm)}</strong>
            </div>
            <div class="metric-item">
              <span>High Water</span>
              <strong>${fmtPrice(hwm)}</strong>
            </div>
          </div>

          <div class="range-box">
            <div class="range-labels mono">
              <span class="neg">Stop ${fmtPrice(stop)} (${p.dist_to_stop_pct !== null ? p.dist_to_stop_pct + "% cushion" : "—"})</span>
              <span class="warn">Trail +${meta.rules.trail_activate_pct}% ${fmtPrice(trailArm)}</span>
            </div>
            <div class="range-track">
              <div class="range-tick stop-tick" style="left:${stopPos.toFixed(1)}%" title="Active Stop"></div>
              <div class="range-tick" style="left:${entryPos.toFixed(1)}%" title="Entry Price"></div>
              <div class="range-tick trail-tick" style="left:${trailPos.toFixed(1)}%" title="+8% Trail Trigger"></div>
              <div class="range-dot" style="left:${livePos.toFixed(1)}%" title="Live Price"></div>
            </div>
          </div>
        </article>
      `;
    }).join("");

    container.innerHTML = `<div class="positions-grid">${cards}</div>`;
  }

  function renderClosedTrades(data) {
    const container = document.getElementById("closed-trades-container");
    const closed = data.closed_positions || [];
    if (closed.length === 0) {
      container.innerHTML = `<div class="empty-box">No closed paper trades yet.</div>`;
      return;
    }

    const cards = closed.map((p) => {
      const reasonBadge = p.exit_reason === "TRAILING_STOP"
        ? `<span class="badge badge-amber">TRAILING STOP</span>`
        : `<span class="badge badge-red">${esc(p.exit_reason || "STOP_LOSS").replace(/_/g, " ")}</span>`;

      return `
        <article class="closed-card">
          <div class="pos-head">
            <div>
              <div class="pos-symbol-row">
                <span class="pos-symbol">${esc(p.symbol)}</span>
                ${reasonBadge}
                <a class="dex-link" href="${esc(p.dex_url)}" target="_blank" rel="noopener noreferrer">Chart ↗</a>
              </div>
              <div class="kpi-sub mono" style="margin-top:4px;">
                Closed ${fmtET(p.closed_at)} · Hold ${fmtDuration(p.hold_ms)}
              </div>
            </div>
            <div class="pos-pnl-block mono">
              <div class="pos-pnl-pct ${pnlClass(p.realized_pnl_pct)}">${fmtPct(p.realized_pnl_pct)}</div>
              <div class="pos-pnl-usd ${pnlClass(p.realized_pnl_usd)}">${fmtUsd(p.realized_pnl_usd, true)}</div>
            </div>
          </div>

          <div class="closed-grid mono">
            <div class="metric-item">
              <span>Entry</span>
              <strong>${fmtPrice(p.entry_price)}</strong>
            </div>
            <div class="metric-item">
              <span>Exit</span>
              <strong class="${pnlClass(p.realized_pnl_pct)}">${fmtPrice(p.exit_price)}</strong>
            </div>
            <div class="metric-item">
              <span>Stop Level</span>
              <strong>${fmtPrice(p.stop_price)}</strong>
            </div>
            <div class="metric-item">
              <span>Peak HWM</span>
              <strong>${fmtPrice(p.high_water_mark)}</strong>
            </div>
            <div class="metric-item">
              <span>Cost</span>
              <strong>${fmtUsd(p.cost_usd)}</strong>
            </div>
            <div class="metric-item">
              <span>Proceeds</span>
              <strong>${fmtUsd(p.proceeds_usd)}</strong>
            </div>
            <div class="metric-item">
              <span>Opened</span>
              <strong>${fmtET(p.opened_at)}</strong>
            </div>
            <div class="metric-item">
              <span>Debate ID</span>
              <strong>${esc(p.debate_id || "—")}</strong>
            </div>
          </div>
        </article>
      `;
    }).join("");

    container.innerHTML = `<div class="closed-list">${cards}</div>`;
  }

  function renderDebates(data) {
    const container = document.getElementById("debates-container");
    const all = data.debates || [];
    const q = searchQuery.trim().toLowerCase();

    const filtered = all.filter((d) => {
      if (verdictFilter !== "ALL" && String(d.verdict || "").toUpperCase() !== verdictFilter) return false;
      if (q) {
        const hay = `${d.symbol || ""} ${d.mint || ""} ${d.debate_id || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      container.innerHTML = `<div class="empty-box">No debates match the current filter.</div>`;
      return;
    }

    const slice = filtered.slice(0, debateLimit);
    const html = slice.map((d) => {
      const isApproved = String(d.verdict || "").toUpperCase() === "APPROVED";
      const badge = isApproved
        ? `<span class="badge badge-green">APPROVED</span>`
        : `<span class="badge badge-red">VETOED</span>`;
      const summaryNote = (d.verdict_notes || [])[d.verdict_notes.length - 1] || "";
      const snap = d.snapshot || {};

      const pairsHtml = (d.bear_reasons || []).map((b, idx) => {
        const reb = (d.analyst_rebuttals || []).find((r) => Number(r.reason_index) === idx + 1) || (d.analyst_rebuttals || [])[idx] || {};
        const rebBadge = reb.rebutted
          ? `<span class="badge badge-green">REBUTTED</span>`
          : `<span class="badge badge-red">UNREBUTTED</span>`;
        const metricsStr = b.metrics && Object.keys(b.metrics).length > 0
          ? Object.entries(b.metrics).map(([k, v]) => `${k}: ${v}`).join(" · ")
          : "";

        return `
          <div class="debate-pair">
            <div>
              <div class="side-head">
                <span class="side-label bear">Bear Objection #${idx + 1}</span>
              </div>
              <p class="side-text">${esc(b.reason)}</p>
              ${metricsStr ? `<div class="evidence-box mono">${esc(metricsStr)}</div>` : ""}
            </div>
            <div>
              <div class="side-head">
                <span class="side-label analyst">Analyst Rebuttal #${idx + 1}</span>
                ${rebBadge}
              </div>
              <p class="side-text">${esc(reb.argument || "No rebuttal logged.")}</p>
              ${reb.data_evidence ? `<div class="evidence-box mono">${esc(reb.data_evidence)}</div>` : ""}
            </div>
          </div>
        `;
      }).join("");

      return `
        <details class="debate-item ${isApproved ? "approved" : ""}">
          <summary class="debate-summary">
            <div class="debate-left">
              ${badge}
              <span class="debate-sym">${esc(d.symbol || "UNKNOWN")}</span>
              <span class="debate-note">${esc(summaryNote)}</span>
            </div>
            <div class="debate-right mono">
              <span>${fmtET(d.timestamp)}</span>
              <span>▾</span>
            </div>
          </summary>
          <div class="debate-body">
            <div class="debate-snap-bar mono">
              <span>MCap: <strong>${fmtCompactUsd(snap.market_cap)}</strong></span>
              <span>Liq: <strong>${fmtCompactUsd(snap.liquidity_usd)}</strong></span>
              <span>Price: <strong>${fmtPrice(snap.price_usd)}</strong></span>
              <span>Top-10: <strong>${snap.top10_pct_excl_pools != null ? Number(snap.top10_pct_excl_pools).toFixed(1) + "%" : "—"}</strong></span>
              <span>Dev: <strong>${snap.dev_pct != null ? Number(snap.dev_pct).toFixed(2) + "%" : "—"}</strong></span>
              <span>DEX: <strong>${esc(snap.dex || "—")}</strong></span>
              <a class="dex-link" href="${esc(snap.url || "https://dexscreener.com/solana/" + d.mint)}" target="_blank" rel="noopener noreferrer">DexScreener ↗</a>
            </div>
            ${pairsHtml}
          </div>
        </details>
      `;
    }).join("");

    const moreBtn = filtered.length > debateLimit
      ? `<button class="load-more-btn" id="load-more-debates" type="button">Show more (${filtered.length - debateLimit} remaining)</button>`
      : "";

    container.innerHTML = `<div class="debates-list">${html}</div>${moreBtn}`;

    const btn = document.getElementById("load-more-debates");
    if (btn) {
      btn.addEventListener("click", () => {
        debateLimit += 30;
        renderDebates(lastData);
      });
    }
  }

  function renderKills(data) {
    const breakdown = data.kills?.breakdown || [];
    const recent = data.kills?.recent || [];
    const maxCount = Math.max(...breakdown.map((b) => b.count), 1);

    document.getElementById("kill-breakdown-container").innerHTML = breakdown.length
      ? breakdown.map((b) => `
          <div class="bar-row">
            <div class="bar-top">
              <span>${esc(b.category)}</span>
              <strong class="mono">${b.count}</strong>
            </div>
            <div class="bar-track">
              <div class="bar-fill" style="width:${((b.count / maxCount) * 100).toFixed(1)}%"></div>
            </div>
          </div>
        `).join("")
      : `<div class="empty-box">No filter kills logged yet.</div>`;

    document.getElementById("kill-feed-container").innerHTML = recent.length
      ? recent.map((k) => `
          <div class="kill-row">
            <div class="kill-row-top">
              <div class="pos-symbol-row">
                <strong>${esc(k.symbol || k.mint?.slice(0, 6) || "UNKNOWN")}</strong>
                <span class="badge badge-red">${esc(k.stage || "filter")}</span>
              </div>
              <span class="kpi-sub mono">${fmtET(k.timestamp)}</span>
            </div>
            <div class="kill-reason-text">${esc((k.reasons || []).join(" · "))}</div>
          </div>
        `).join("")
      : `<div class="empty-box">No kills logged yet.</div>`;
  }

  function renderCyclesAndRules(data) {
    const r = data.meta.rules;
    document.getElementById("rules-grid").innerHTML = `
      <div class="rule-box"><span>Scout Window</span><strong>${esc(r.scout_window)}</strong></div>
      <div class="rule-box"><span>Filter Anti-Rug Gates</span><strong>${esc(r.filter_kills)}</strong></div>
      <div class="rule-box"><span>Debate Rule</span><strong>${esc(r.debate_rule)}</strong></div>
      <div class="rule-box"><span>Position &amp; Risk</span><strong>Max ${r.max_trade_pct}% · Stop ${r.stop_loss_pct}% · Trail +${r.trail_activate_pct}% / ${r.trail_distance_pct}%</strong></div>
      <div class="rule-box"><span>Overnight Schedule</span><strong>${esc(r.overnight_schedule)}</strong></div>
      <div class="rule-box"><span>Daily Loss Limit</span><strong>${esc(r.daily_loss_limit || "30% below 00:00 ET equity")}</strong></div>
      <div class="rule-box"><span>Entry Caps</span><strong>${esc(r.entry_caps || "Max 20 new entries per ET day · max 4 open at once (ceilings, not targets)")}</strong></div>
    `;

    const cycles = data.recent_cycles || [];
    document.getElementById("cycles-tbody").innerHTML = cycles.length
      ? cycles.map((c) => {
          const syms = (c.candidates || []).map((x) => x.symbol).filter(Boolean).slice(0, 6).join(", ") || "—";
          return `
            <tr>
              <td class="mono">${fmtET(c.timestamp)}</td>
              <td class="mono">${esc(c.cycle_id || "—")}</td>
              <td class="mono">${c.mints_discovered ?? "—"}</td>
              <td class="mono"><strong>${c.candidates_count ?? 0}</strong></td>
              <td>${esc(syms)}</td>
            </tr>
          `;
        }).join("")
      : `<tr><td colspan="5">No scan cycles logged yet.</td></tr>`;
  }

  function renderAll(data) {
    lastData = data;
    renderKpis(data);
    renderOpenPositions(data);
    renderClosedTrades(data);
    renderDebates(data);
    renderKills(data);
    renderCyclesAndRules(data);
  }

  async function fetchDashboard(manual = false) {
    const btn = document.getElementById("refresh-btn");
    const pill = document.getElementById("live-pill");
    const statusText = document.getElementById("live-status-text");
    if (manual) btn.classList.add("spinning");

    try {
      const res = await fetch("/api/dashboard", { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      pill.classList.remove("offline");
      statusText.textContent = "LIVE · 10s";
      renderAll(data);
    } catch (err) {
      pill.classList.add("offline");
      statusText.textContent = "RECONNECTING";
      console.error("[dashboard] poll error:", err);
    } finally {
      if (manual) setTimeout(() => btn.classList.remove("spinning"), 350);
    }
  }

  // Tabs
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      const panel = document.getElementById("panel-" + btn.dataset.tab);
      if (panel) panel.classList.add("active");
    });
  });

  // Debate filters
  document.querySelectorAll("#debate-filter-pills .filter-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      document.querySelectorAll("#debate-filter-pills .filter-pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      verdictFilter = pill.dataset.verdict || "ALL";
      debateLimit = 25;
      if (lastData) renderDebates(lastData);
    });
  });

  document.getElementById("debate-search").addEventListener("input", (e) => {
    searchQuery = e.target.value || "";
    debateLimit = 25;
    if (lastData) renderDebates(lastData);
  });

  document.getElementById("refresh-btn").addEventListener("click", () => fetchDashboard(true));

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (!document.hidden) fetchDashboard(false);
    }, POLL_MS);
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) fetchDashboard(false);
  });

  fetchDashboard(false);
  startPolling();
})();
