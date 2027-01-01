(() => {
  const POLL_MS = 10000;
  // The scanner pushes to the dashboard every 5 minutes. Allow for that interval
  // plus the scanner's 150-second heartbeat threshold before marking a report old.
  const SYNC_OVERDUE_MS = (300 + 150) * 1000;
  const MAX_DAILY_ENTRIES = 20;
  const MAX_CONCURRENT = 4;
  const PAGE = 6;

  let lastData = null;
  let verdictFilter = "ALL";
  let searchQuery = "";
  let debateLimit = PAGE;
  let killLimit = PAGE;
  let closedLimit = 10;
  let cycleLimit = 10;
  let pollTimer = null;
  let inFlight = null;
  let clockOffset = 0;

  const $ = (id) => document.getElementById(id);
  const ET_FMT = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true,
  });
  const ET_DAY = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  });

  const present = (n) => n !== null && n !== undefined && n !== "" && Number.isFinite(Number(n));

  function dayOf(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    const parts = Object.fromEntries(ET_DAY.formatToParts(d).map((p) => [p.type, p.value]));
    return parts.year + "-" + parts.month + "-" + parts.day;
  }

  function now() { return Date.now() + clockOffset; }

  function fmtET(iso) {
    if (!iso) return "Unavailable";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "Unavailable";
    return ET_FMT.format(d) + " ET";
  }

  function fmtAge(iso) {
    if (!iso) return "Unavailable";
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "Unavailable";
    const s = Math.max(0, Math.floor((now() - t) / 1000));
    if (s < 60) return s + "s ago";
    const m = Math.floor(s / 60);
    if (m < 60) return m + "m ago";
    const h = Math.floor(m / 60);
    if (h < 24) return h + "h " + (m % 60) + "m ago";
    return Math.floor(h / 24) + "d " + (h % 24) + "h ago";
  }

  function fmtUsd(n, signed = false) {
    if (!present(n)) return "Unavailable";
    const num = Number(n);
    const abs = Math.abs(num).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (Math.round(Math.abs(num) * 100) === 0) return "$0.00";
    if (signed) return (num > 0 ? "+$" : "-$") + abs;
    return (num < 0 ? "-$" : "$") + abs;
  }

  function fmtCompactUsd(n) {
    if (!present(n)) return "Unavailable";
    const num = Number(n);
    if (Math.abs(num) >= 1e6) return "$" + (num / 1e6).toFixed(2) + "M";
    if (Math.abs(num) >= 1e3) return "$" + (num / 1e3).toFixed(1) + "k";
    return "$" + num.toFixed(0);
  }

  function fmtPrice(p) {
    if (!present(p)) return "Unavailable";
    const num = Number(p);
    if (num === 0) return "$0";
    if (num >= 1) return "$" + num.toFixed(4);
    if (num >= 0.01) return "$" + num.toFixed(5);
    if (num >= 0.0001) return "$" + num.toFixed(7);
    return "$" + num.toExponential(3);
  }

  function fmtPct(p, signed = true) {
    if (!present(p)) return "Unavailable";
    const num = Number(p);
    if (Math.round(Math.abs(num) * 100) === 0) return "0.00%";
    return (signed && num > 0 ? "+" : "") + num.toFixed(2) + "%";
  }

  function fmtNum(n) { return present(n) ? String(Number(n)) : "Unavailable"; }
  function fmtInt(n) { return present(n) ? Number(n).toLocaleString("en-US") : "Unavailable"; }

  function fmtDuration(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms)) || ms < 0) return "Unavailable";
    const mins = Math.round(ms / 60000);
    if (mins < 1) return "Less than 1m";
    if (mins < 60) return mins + "m";
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? hrs + "h " + rem + "m" : hrs + "h";
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function text(v) {
    if (v === null || v === undefined) return "";
    return typeof v === "object" ? JSON.stringify(v) : String(v);
  }

  function pnlClass(n) {
    if (!present(n)) return "muted";
    const num = Number(n);
    return num > 0 ? "pos" : num < 0 ? "neg" : "muted";
  }

  function link(url, label = "DexScreener") {
    try {
      const u = new URL(url);
      if (u.protocol !== "https:" && u.protocol !== "http:") return "";
      return '<a href="' + esc(u.href) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + "</a>";
    } catch (_) { return ""; }
  }

  function row(label, value, cls = "") {
    return '<div class="field"><dt>' + esc(label) + '</dt><dd class="' + cls + '">' + value + "</dd></div>";
  }
  function fields(content, cls = "") { return '<dl class="fields ' + cls + '">' + content + "</dl>"; }
  function empty(s) { return '<p class="empty">' + esc(s) + "</p>"; }

  // Update only changed regions and keep disclosure and keyboard focus state.
  function setHTML(id, html) {
    const el = $(id);
    if (el._html === html) return;
    const open = new Set();
    el.querySelectorAll("details[data-key]").forEach((d) => { if (d.open) open.add(d.dataset.key); });
    const active = document.activeElement;
    let focusKey = null;
    if (active && el.contains(active)) focusKey = active.getAttribute("data-focus");
    el.innerHTML = html;
    el._html = html;
    el.querySelectorAll("details[data-key]").forEach((d) => {
      if (open.has(d.dataset.key)) d.open = true;
    });
    if (focusKey) {
      const next = [...el.querySelectorAll("[data-focus]")].find((n) => n.getAttribute("data-focus") === focusKey);
      if (next) next.focus({ preventScroll: true });
    }
  }

  function symbol(p) { return esc(p.symbol || (p.mint ? String(p.mint).slice(0, 6) : "Unknown")); }
  function keyOf(p, i) { return esc(p.position_id || p.debate_id || (String(p.mint || "") + ":" + String(p.timestamp || p.opened_at || "") + ":" + i)); }

  function pnl(usd, pct) {
    return '<span class="stack"><strong class="' + (present(usd) && Math.round(Number(usd) * 100) === 0 ? "muted" : pnlClass(usd)) + '">' +
      fmtUsd(usd, true) + '</strong><span class="' + (present(pct) && Math.round(Number(pct) * 100) === 0 ? "muted" : pnlClass(pct)) + '">' +
      fmtPct(pct) + "</span></span>";
  }

  function renderOpen(data) {
    const open = data.open_positions || [];
    const r = data.meta.rules || {};
    $("open-count").textContent = open.length + " of " + MAX_CONCURRENT;
    if (!open.length) {
      setHTML("open-positions-container", '<div class="empty"><strong>No open positions</strong><span>Cash available: ' + fmtUsd(data.kpis.cash_usd) + "</span></div>");
      return;
    }

    const rows = open.map((p, i) => {
      const entry = present(p.entry_price) ? Number(p.entry_price) : null;
      const current = present(p.live_price) ? Number(p.live_price) : p.last_price;
      const stop = p.stop_price || p.initial_stop_price || (entry !== null ? entry * (1 + Number(r.stop_loss_pct ?? -4) / 100) : null);
      const arm = p.trail_activate_price || (entry !== null ? entry * (1 + Number(r.trail_activate_pct ?? 8) / 100) : null);
      const high = p.live_hwm || p.high_water_mark;
      const trailDistance = present(p.trail_distance_pct) ? p.trail_distance_pct : r.trail_distance_pct;
      const stopPct = present(p.stop_pct) ? p.stop_pct : r.stop_loss_pct;
      const stopLabel = p.trailing_active ? "Trailing stop" : "Hard stop (" + fmtNum(stopPct) + "%)";
      const key = keyOf(p, i);

      return '<tr role="row">' +
        '<th scope="row" role="rowheader" class="coin"><div class="coin-line"><span class="symbol">' + symbol(p) + "</span>" +
          link(p.dex_url) + '</div><span class="sub">' + fmtUsd(p.cost_usd) + " cost" +
          (present(p.size_pct) ? " (" + fmtNum(p.size_pct) + "% of equity)" : "") + "</span>" +
          '<details class="compact" data-key="open-' + key + '"><summary data-focus="open-' + key + '">Details</summary>' +
          '<div class="detail-list">' +
            "<span>Opened: " + fmtET(p.opened_at) + "</span>" +
            "<span>Initial stop: " + fmtPrice(p.initial_stop_price) + "</span>" +
            "<span>Highest price: " + fmtPrice(high) + "</span>" +
            (p.price_source === "dexscreener_live"
              ? "<span>Price source: DexScreener</span>"
              : "<span>Desk last checked: " + fmtET(p.last_checked_at) + "</span>") +
            (p.trailing_active && p.trail_activated_at ? "<span>Trail armed: " + fmtET(p.trail_activated_at) + "</span>" : "") +
            "<span>Debate ID: " + esc(p.debate_id || "Unavailable") + "</span>" +
          "</div></details></th>" +
        '<td role="cell" data-label="Entry">' + fmtPrice(entry) + "</td>" +
        '<td role="cell" data-label="Current"><span class="stack"><strong>' + fmtPrice(current) + "</strong>" +
          (p.price_source !== "dexscreener_live" ? '<span class="warn sub">Desk fallback quote</span>' : "") + "</span></td>" +
        '<td role="cell" data-label="Unrealized PnL">' + pnl(p.live_pnl_usd, p.live_pnl_pct) + "</td>" +
        '<td role="cell" data-label="Value">' + fmtUsd(p.live_value_usd) + "</td>" +
        '<td role="cell" data-label="Active stop"><span class="stack"><strong>' + fmtPrice(stop) + '</strong><span class="sub">' + esc(stopLabel) + "</span>" +
          (present(p.dist_to_stop_pct) ? '<span class="sub">' +
            (Number(p.dist_to_stop_pct) <= 0 ? "At or below stop" : fmtPct(p.dist_to_stop_pct, false) + " below current") + "</span>" : "") +
          "</span></td>" +
        '<td role="cell" data-label="Trailing stop"><span class="stack">' +
          (p.trailing_active
            ? '<strong class="pos">Armed</strong><span class="sub">' + fmtNum(trailDistance) + "% below peak</span>"
            : "<strong>Not armed</strong><span class=\"sub\">Arms at " + fmtPrice(arm) + "</span>") +
          "</span></td>" +
      "</tr>";
    }).join("");

    setHTML("open-positions-container",
      '<table class="responsive open-table" role="table"><thead role="rowgroup"><tr role="row">' +
      ["Coin", "Entry", "Current", "Unrealized PnL", "Value", "Active stop", "Trailing stop"]
        .map((h) => '<th scope="col" role="columnheader">' + h + "</th>").join("") +
      "</tr></thead><tbody role=\"rowgroup\">" + rows + "</tbody></table>");
  }

  function renderAccount(data) {
    const k = data.kpis;
    setHTML("account",
      '<div class="primary-value"><span>Equity</span><strong>' + fmtUsd(k.equity_usd) + "</strong></div>" +
      fields(
        row("Realized PnL", fmtUsd(k.realized_pnl_usd, true), pnlClass(Math.round(Number(k.realized_pnl_usd) * 100))) +
        row("Unrealized PnL", fmtUsd(k.unrealized_pnl_usd, true), pnlClass(Math.round(Number(k.unrealized_pnl_usd) * 100))) +
        row("Total PnL", fmtUsd(k.total_pnl_usd, true) + " <span>(" + fmtPct(k.total_pnl_pct) + ")</span>", pnlClass(Math.round(Number(k.total_pnl_usd) * 100))) +
        row("Starting balance", fmtUsd(k.starting_bankroll_usd)) +
        row("Cash", fmtUsd(k.cash_usd)) +
        row("Cost of open positions", fmtUsd(k.deployed_usd))
      ));
  }

  function renderLimits(data) {
    const dl = data.meta.daily_limit;
    const today = dayOf(now());
    let html = "";
    if (!dl || dl.error) {
      html += "<p class=\"notice warn\">Daily loss limit status unavailable" + (dl && dl.error ? " (" + esc(dl.error) + ")" : "") + ".</p>";
    } else {
      let status = "Within limit", cls = "pos";
      if (dl.overridden) { status = "Overridden by Wesley"; cls = "warn"; }
      else if (dl.locked) { status = "Locked, no new entries"; cls = "neg"; }
      else if (dl.block_entries) { status = "Entries blocked"; cls = "neg"; }
      const old = dl.et_date && dl.et_date !== today;
      const remaining = present(dl.equity_usd) && present(dl.limit_equity_usd)
        ? Math.max(0, Number(dl.equity_usd) - Number(dl.limit_equity_usd)) : null;
      html += fields(
        row("Daily loss limit", fmtNum(dl.limit_pct) + "%") +
        row("Daily status", esc(status), cls) +
        row("Daily PnL (desk mark)", fmtUsd(dl.day_pnl_usd, true) + " <span>(" + fmtPct(dl.day_pnl_pct) + ")</span>",
          pnlClass(Math.round(Number(dl.day_pnl_usd) * 100))) +
        row("Daily baseline (00:00 ET)", fmtUsd(dl.baseline_equity_usd)) +
        row("Lockout equity", fmtUsd(dl.limit_equity_usd)) +
        row("Distance to lockout", fmtUsd(remaining))
      );
      if (old) html += '<p class="notice warn">This daily limit report is for ' + esc(dl.et_date) + ". Waiting for today's report.</p>";
      if (dl.reason && (dl.locked || dl.block_entries || dl.overridden)) html += '<p class="notice">' + esc(dl.reason) + "</p>";
    }

    const positions = [...(data.open_positions || []), ...(data.closed_positions || [])];
    const days = positions.map((p) => p.opened_at ? dayOf(p.opened_at) : null);
    const unknown = days.some((d) => !d);
    const entries = days.filter((d) => d === today).length;
    const open = (data.open_positions || []).length;
    html += fields(
      row("Entries today (" + esc(today) + ")", unknown ? "Unavailable" : entries + " of " + MAX_DAILY_ENTRIES,
        !unknown && entries >= MAX_DAILY_ENTRIES ? "warn" : "") +
      row("Concurrent positions", open + " of " + MAX_CONCURRENT, open >= MAX_CONCURRENT ? "warn" : "") +
      row("Maximum position size", fmtNum(data.meta.rules?.max_trade_pct) + "%"),
      "divided"
    );
    setHTML("limits", html);
  }

  function renderScanner(data) {
    const m = data.meta;
    const sc = m.scanner;
    const syncAge = m.synced_at ? now() - Date.parse(m.synced_at) : NaN;
    const overdue = Number.isFinite(syncAge) && syncAge > SYNC_OVERDUE_MS;
    let status = "Unavailable", cls = "warn";
    if (sc && !sc.error) {
      if (!sc.running) { status = "Stopped"; cls = "neg"; }
      else if (sc.stale) { status = "Stale"; cls = "warn"; }
      else if (overdue) { status = "Unknown, sync overdue"; cls = "warn"; }
      else { status = "Running"; cls = "pos"; }
    } else if (sc && sc.error) {
      status = "Unavailable (" + sc.error + ")";
    }
    const heartbeatAge = sc?.heartbeat_at ? now() - Date.parse(sc.heartbeat_at) : NaN;
    if (sc && !sc.error && sc.running && !sc.stale && Number.isFinite(heartbeatAge) && heartbeatAge > SYNC_OVERDUE_MS) {
      status = "Stale heartbeat"; cls = "warn";
    }

    let html = fields(row("Status", esc(status), cls));
    if (sc && !sc.error) {
      html += fields(
        row("Last heartbeat", fmtET(sc.heartbeat_at) + (sc.heartbeat_at ? '<span class="sub">' + fmtAge(sc.heartbeat_at) + "</span>" : "")) +
        row("Unique tokens seen", fmtInt(sc.unique_mints_seen)) +
        row("Unique candidates seen", fmtInt(sc.unique_candidates_seen))
      , "continuation");
    }
    html += fields(
      row("Last desk sync", fmtET(m.synced_at) + (m.synced_at ? '<span class="sub ' + (overdue ? "warn" : "") + '">' + fmtAge(m.synced_at) + (overdue ? ", overdue" : "") + "</span>" : "")) +
      row("Latest logged scan cycle", fmtET(m.latest_scan_at)) +
      row("Quotes checked", fmtET(m.quote_updated_at))
    , "divided");
    if (overdue) html += '<p class="notice warn">The desk has not synced recently. Displayed values may be out of date.</p>';
    setHTML("scanner", html);

    setHTML("sync-meta",
      "<span>Last desk sync: " + fmtET(m.synced_at) + "</span>" +
      '<span class="' + cls + '">Scanner: ' + esc(status) + "</span>");
  }

  function more(action, shown, total) {
    if (shown >= total) return "";
    return '<div class="more"><button class="btn" type="button" data-more="' + action + '" data-focus="more-' + action + '">Show more (' +
      (total - shown) + " remaining)</button></div>";
  }

  function renderKills(data) {
    const recent = data.kills?.recent || [];
    $("kills-total").textContent = fmtInt(data.kills?.total ?? 0) + " logged";
    const html = recent.length ? recent.slice(0, killLimit).map((k) => {
      const reasons = Array.isArray(k.reasons) ? k.reasons : [];
      const dex = k.mint ? "https://dexscreener.com/solana/" + encodeURIComponent(k.mint) : null;
      return '<article class="item"><div class="item-head"><strong class="symbol">' + symbol(k) + '</strong><span class="item-meta">' +
        (k.stage && k.stage !== "filter" ? "<span>" + esc(k.stage) + "</span>" : "") +
        (dex ? link(dex) : "") + "<span>" + fmtET(k.timestamp) + "</span></span></div>" +
        (reasons.length
          ? '<ul class="reasons">' + reasons.map((r) => "<li>" + esc(text(r)) + "</li>").join("") + "</ul>"
          : '<p class="muted">No reason logged.</p>') +
        "</article>";
    }).join("") + more("kills", Math.min(killLimit, recent.length), recent.length)
      : empty("No filter kills logged.");
    setHTML("kill-feed-container", html);

    const breakdown = data.kills?.breakdown || [];
    setHTML("kill-breakdown-container", breakdown.length
      ? fields(breakdown.map((b) => row(b.category, fmtInt(b.count))).join("")) +
        '<p class="notice">A kill with several reasons counts once under each reason.</p>'
      : empty("No kill reasons logged."));
  }

  function evidence(v) {
    if (v === null || v === undefined || v === "") return "";
    if (typeof v === "object" && !Array.isArray(v)) {
      const entries = Object.entries(v);
      if (!entries.length) return "";
      return '<dl class="evidence">' + entries.map(([k, val]) => "<div><dt>" + esc(k) + "</dt><dd>" + esc(text(val)) + "</dd></div>").join("") + "</dl>";
    }
    return '<p class="evidence">' + esc(text(v)) + "</p>";
  }

  function renderDebates(data) {
    const all = data.debates || [];
    const q = searchQuery.trim().toLowerCase();
    $("debates-total").textContent = fmtInt(all.length) + " logged";
    const filtered = all.filter((d) => {
      if (verdictFilter !== "ALL" && String(d.verdict || "").toUpperCase() !== verdictFilter) return false;
      if (q && ![d.symbol, d.mint, d.debate_id].map((x) => x || "").join(" ").toLowerCase().includes(q)) return false;
      return true;
    });
    if (!filtered.length) {
      setHTML("debates-container", empty(all.length ? "No debates match these filters." : "No debates logged."));
      return;
    }
    const html = filtered.slice(0, debateLimit).map((d, i) => {
      const verdict = String(d.verdict || "Unknown").toUpperCase();
      const verdictLabel = verdict === "APPROVED" ? "Approved" : verdict === "VETOED" ? "Vetoed" : verdict;
      const verdictCls = verdict === "APPROVED" ? "pos" : verdict === "VETOED" ? "neg" : "muted";
      const notes = Array.isArray(d.verdict_notes) ? d.verdict_notes : [];
      const snap = d.snapshot || {};
      const rebuttals = Array.isArray(d.analyst_rebuttals) ? d.analyst_rebuttals : [];
      const key = "debate-" + keyOf(d, i);
      const pairs = (d.bear_reasons || []).map((b, idx) => {
        const reb = rebuttals.find((r) => Number(r.reason_index) === idx + 1) || rebuttals[idx] || {};
        return '<div class="debate-pair"><div><h3>Bear objection ' + (idx + 1) + "</h3><p>" + esc(text(b.reason)) + "</p>" + evidence(b.metrics) + "</div>" +
          '<div><h3>Analyst rebuttal ' + (idx + 1) + ' <span class="' + (reb.rebutted ? "pos" : "neg") + '">' +
          (reb.rebutted ? "Rebutted" : "Unrebutted") + "</span></h3><p>" + esc(text(reb.argument) || "No rebuttal logged.") + "</p>" +
          evidence(reb.data_evidence) + "</div></div>";
      }).join("");

      return '<details class="disclosure debate" data-key="' + key + '"><summary data-focus="' + key + '">' +
        '<div class="debate-summary"><div class="item-head"><span class="coin-line"><strong class="symbol">' + symbol(d) +
        '</strong><span class="' + verdictCls + '">' + esc(verdictLabel) + '</span></span><span class="item-meta">' + fmtET(d.timestamp) + "</span></div>" +
        (notes.length ? '<p class="debate-note">' + esc(text(notes[notes.length - 1])) + "</p>" : "") +
        '</div></summary><div class="debate-body">' +
        fields(
          row("Market cap", fmtCompactUsd(snap.market_cap)) +
          row("Liquidity", fmtCompactUsd(snap.liquidity_usd)) +
          row("Price", fmtPrice(snap.price_usd)) +
          row("Top 10 holders", present(snap.top10_pct_excl_pools) ? fmtPct(snap.top10_pct_excl_pools, false) : "Unavailable") +
          row("Dev holdings", present(snap.dev_pct) ? fmtPct(snap.dev_pct, false) : "Unavailable"),
          "snapshot"
        ) +
        '<div class="debate-id"><span>Mint: ' + esc(d.mint || "Unavailable") + "</span><span>Debate ID: " + esc(d.debate_id || "Unavailable") + "</span>" +
        link(snap.url || "https://dexscreener.com/solana/" + encodeURIComponent(d.mint || "")) + "</div>" +
        (pairs || '<p class="muted">No debate arguments logged.</p>') +
        (notes.length > 1 ? '<h3>Decision notes</h3><ul class="reasons">' + notes.map((n) => "<li>" + esc(text(n)) + "</li>").join("") + "</ul>" : "") +
        (d.verdict_rule ? '<p class="sub section-gap">' + esc(text(d.verdict_rule)) + "</p>" : "") +
        "</div></details>";
    }).join("");
    setHTML("debates-container", html + more("debates", Math.min(debateLimit, filtered.length), filtered.length));
  }

  function exitLabel(reason) {
    if (!reason) return "Unavailable";
    const s = String(reason).replace(/_/g, " ").toLowerCase();
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  function renderClosed(data) {
    const closed = data.closed_positions || [];
    const k = data.kpis;
    $("closed-count").textContent = String(closed.length);
    $("closed-summary").textContent = closed.length
      ? k.wins + " wins, " + k.losses + " losses or flat" + (present(k.win_rate_pct) ? " (" + k.win_rate_pct + "% win rate)" : "")
      : "";
    if (!closed.length) {
      setHTML("closed-trades-container", empty("No closed trades"));
      return;
    }
    const rows = closed.slice(0, closedLimit).map((p, i) => {
      const key = "closed-" + keyOf(p, i);
      return '<tr role="row"><th scope="row" role="rowheader" class="coin"><div class="coin-line"><span class="symbol">' + symbol(p) + "</span>" + link(p.dex_url) + "</div></th>" +
        '<td role="cell" data-label="Closed">' + fmtET(p.closed_at) + "</td>" +
        '<td role="cell" data-label="Entry">' + fmtPrice(p.entry_price) + "</td>" +
        '<td role="cell" data-label="Exit">' + fmtPrice(p.exit_price) + "</td>" +
        '<td role="cell" data-label="Realized PnL">' + pnl(p.realized_pnl_usd, p.realized_pnl_pct) + "</td>" +
        '<td role="cell" data-label="Exit reason">' + esc(exitLabel(p.exit_reason)) + "</td>" +
        '<td role="cell" data-label="Trade details"><details class="compact" data-key="' + key + '"><summary data-focus="' + key + '">Details</summary>' +
        '<div class="detail-list">' +
        "<span>Opened: " + fmtET(p.opened_at) + "</span>" +
        "<span>Held: " + fmtDuration(p.hold_ms) + "</span>" +
        "<span>Cost: " + fmtUsd(p.cost_usd) + "</span>" +
        "<span>Proceeds: " + fmtUsd(p.proceeds_usd) + "</span>" +
        "<span>Final stop: " + fmtPrice(p.stop_price) + "</span>" +
        "<span>Peak price: " + fmtPrice(p.high_water_mark) + "</span>" +
        "<span>Debate ID: " + esc(p.debate_id || "Unavailable") + "</span>" +
        "</div></details></td></tr>";
    }).join("");
    setHTML("closed-trades-container",
      '<table class="responsive closed-table" role="table"><thead role="rowgroup"><tr role="row">' +
      ["Coin", "Closed", "Entry", "Exit", "Realized PnL", "Exit reason", "Trade details"]
        .map((h) => '<th scope="col" role="columnheader">' + h + "</th>").join("") +
      '</tr></thead><tbody role="rowgroup">' + rows + "</tbody></table>" +
      more("closed", Math.min(closedLimit, closed.length), closed.length));
  }

  function renderRules(data) {
    const r = data.meta.rules || {};
    const supplied = (s) => esc(String(s ?? "Unavailable").split(" · ").join(", "));
    setHTML("rules-container", fields(
      row("Scout range", supplied(r.scout_window)) +
      row("Position size", "Max " + fmtNum(r.max_trade_pct) + "% of equity") +
      row("Hard stop", fmtNum(r.stop_loss_pct) + "%") +
      row("Trailing stop", "Arms at +" + fmtNum(r.trail_activate_pct) + "%, trails " + fmtNum(r.trail_distance_pct) + "% below peak") +
      row("Debate approval", supplied(r.debate_rule)) +
      row("Daily loss limit", supplied(r.daily_loss_limit)) +
      row("Entry caps", supplied(r.entry_caps)) +
      row("Filter requirements", supplied(r.filter_kills)) +
      row("Scan schedule", supplied(r.overnight_schedule))
    , "rules") + '<h3 class="cycles-title">Recent logged scan cycles</h3><div id="cycles-inner"></div>');
    // The cycle table is rendered separately below.
  }

  function renderCycles(data) {
    const cycles = data.recent_cycles || [];
    const inner = $("cycles-inner");
    if (!inner) return;
    const html = cycles.length
      ? '<table class="responsive cycles-table" role="table"><thead role="rowgroup"><tr role="row">' +
        ["Time", "Cycle ID", "Discovered", "Candidates", "Symbols"].map((h) => '<th scope="col" role="columnheader">' + h + "</th>").join("") +
        '</tr></thead><tbody role="rowgroup">' + cycles.slice(0, cycleLimit).map((c) => {
          const syms = (c.candidates || []).map((x) => x.symbol).filter(Boolean).slice(0, 6).join(", ") || "None";
          return '<tr role="row"><td role="cell" data-label="Time">' + fmtET(c.timestamp) + "</td>" +
            '<td role="cell" data-label="Cycle ID">' + esc(c.cycle_id || "Unavailable") + "</td>" +
            '<td role="cell" data-label="Discovered">' + fmtInt(c.mints_discovered) + "</td>" +
            '<td role="cell" data-label="Candidates">' + fmtInt(c.candidates_count) + "</td>" +
            '<td role="cell" data-label="Symbols">' + esc(syms) + "</td></tr>";
        }).join("") + "</tbody></table>" + more("cycles", Math.min(cycleLimit, cycles.length), cycles.length)
      : empty("No scan cycles logged.");
    setHTML("cycles-inner", html);
  }

  function renderAll(data) {
    lastData = data;
    renderOpen(data);
    renderAccount(data);
    renderLimits(data);
    renderScanner(data);
    renderKills(data);
    renderDebates(data);
    renderClosed(data);
    renderRules(data);
    renderCycles(data);
  }

  async function fetchDashboard() {
    if (inFlight) return inFlight;
    const btn = $("refresh-btn");
    btn.disabled = true;
    inFlight = (async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const res = await fetch("/api/dashboard", { cache: "no-store", signal: controller.signal });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const data = await res.json();
        const serverTime = Date.parse(data.meta?.server_time || "");
        if (Number.isFinite(serverTime)) clockOffset = serverTime - Date.now();
        renderAll(data);
        $("live-status-text").textContent = "Auto-refresh 10s";
        $("live-status-text").className = "muted";
        $("error").hidden = true;
      } catch (err) {
        $("live-status-text").textContent = "Connection error";
        $("live-status-text").className = "neg";
        $("error").textContent = lastData
          ? "Could not refresh the dashboard. Showing the last received data. Retrying automatically."
          : "Could not load the dashboard. Use Refresh to try again.";
        $("error").hidden = false;
        console.error("[dashboard] poll error:", err);
      } finally {
        clearTimeout(timeout);
        btn.disabled = false;
      }
    })();
    try { await inFlight; } finally { inFlight = null; }
  }

  document.querySelectorAll(".filter").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".filter").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      verdictFilter = btn.dataset.verdict || "ALL";
      debateLimit = PAGE;
      if (lastData) renderDebates(lastData);
    });
  });

  $("debate-search").addEventListener("input", (e) => {
    searchQuery = e.target.value || "";
    debateLimit = PAGE;
    if (lastData) renderDebates(lastData);
  });

  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-more]");
    if (!btn || !lastData) return;
    const action = btn.dataset.more;
    if (action === "kills") { killLimit += 10; renderKills(lastData); }
    if (action === "debates") { debateLimit += 10; renderDebates(lastData); }
    if (action === "closed") { closedLimit += 10; renderClosed(lastData); }
    if (action === "cycles") { cycleLimit += 10; renderCycles(lastData); }
  });

  $("refresh-btn").addEventListener("click", () => fetchDashboard());

  pollTimer = setInterval(() => {
    if (!document.hidden) fetchDashboard();
  }, POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) fetchDashboard();
  });

  fetchDashboard();
})();
