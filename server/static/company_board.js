(() => {
  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function buildSparkSvg(series, deltaPct, status = "") {
    const pts = Array.isArray(series) ? series.map(Number).filter(Number.isFinite) : [];
    if (pts.length < 2) {
      return `<span class="cb-neu-line"></span>`;
    }
    const min = Math.min(...pts);
    const max = Math.max(...pts);
    const span = max - min;
    const w = 68;
    const h = 22;
    const coords = pts
      .map((v, i) => {
        const x = (i / (pts.length - 1)) * w;
        const y = span < 1e-6 ? h / 2 : h - 3 - ((v - min) / span) * (h - 6);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
    const st = status || (Number(deltaPct) > 0 ? "pos" : Number(deltaPct) < 0 ? "neg" : "neu");
    const color = st === "pos" ? "#16a34a" : st === "neg" ? "#dc2626" : "#71717a";
    return `<svg class="cb-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="${coords}"/></svg>`;
  }

  function renderBoardHtml(board, compact = false) {
    if (!board) return "";
    const rows = Array.isArray(board.rows) ? board.rows : [];
    const maxRows = compact ? 6 : 14;
    const shown = rows.slice(0, maxRows);
    const avg = Number(board.avg_delta_pct || 0);
    const avgSign = avg > 0 ? "+" : "";
    const avgCls = !board.has_live_data ? "neu" : avg > 0 ? "pos" : avg < 0 ? "neg" : "neu";
    const avgLabel = !board.has_live_data ? "Neutro" : `${avgSign}${avg}%`;

    const rowsHtml = shown.length
      ? shown
          .map((r) => {
            const d = Number(r.delta_pct || 0);
            const sign = d > 0 ? "+" : "";
            const st = r.neutral ? "neu" : r.status || (d > 0 ? "pos" : d < 0 ? "neg" : "neu");
            const pctTxt = r.neutral ? "Neutro" : `${sign}${d}%`;
            const peak = Number(r.peak_pct || 0);
            const peakTxt = r.neutral ? "—" : `${peak > 0 ? "+" : ""}${peak}%`;
            const rd = Number(r.rank_delta || 0);
            const moveHtml =
              rd > 0
                ? `<span class="cb-move up">↑ ${rd}</span>`
                : rd < 0
                ? `<span class="cb-move down">↓ ${Math.abs(rd)}</span>`
                : `<span class="cb-move flat">—</span>`;
            return `
            <div class="cb-row">
              <div class="cb-rank-col">
                <span class="cb-rank-num">${r.rank}</span>
                ${moveHtml}
              </div>
              <div class="cb-main-col">
                <div class="cb-avatar">
                  <span>${esc(r.initial || "TV")}</span>
                  <span class="cb-av-dot ${r.online ? "on" : "off"}"></span>
                </div>
                <div class="cb-who">
                  <div class="cb-who-name">${esc(r.name)}</div>
                  <div class="cb-who-sub">@${esc(r.worker_user || r.pc_id)}</div>
                </div>
              </div>
              ${compact ? "" : `<div class="cb-metric-col cb-hide-sm">${peakTxt}</div>`}
              <div class="cb-spark-col">${buildSparkSvg(r.series, d, st)}</div>
              <div class="cb-pnl-col ${st}">${pctTxt}</div>
            </div>`;
          })
          .join("")
      : `<div class="cb-empty">Sin equipos asignados aún</div>`;

    return `
      <div class="cb-board ${compact ? "cb-compact" : "cb-full"}">
        <div class="cb-head">
          <div class="cb-title-wrap">
            <h2 class="cb-title">${esc(board.name)}</h2>
            <div class="cb-subtitle">${esc(board.subtitle || "Rendimiento en tiempo real · PnL")}</div>
          </div>
          <div class="cb-pills">
            <span class="cb-pill">En vivo</span>
            <span class="cb-pill">${esc(board.date_label || "Hoy")}</span>
            <span class="cb-pill">${Number(board.active_workers || 0)}/${Number(board.total_workers || 0)} Equipos</span>
            <span class="cb-pill cb-pill-avg ${avgCls}">PnL ${avgLabel}</span>
          </div>
        </div>
        <div class="cb-cols-head">
          <span>#</span>
          <span>Equipo</span>
          ${compact ? "" : `<span class="cb-hide-sm" style="text-align:right;">Mejor</span>`}
          <span style="text-align:center;">Gráfica</span>
          <span style="text-align:right;">PnL</span>
        </div>
        <div class="cb-rows">${rowsHtml}</div>
      </div>
    `;
  }

  function orderScreens(companyBoards, pcList, tvConfig) {
    const showCompanies = !tvConfig || tvConfig.show_company_screens !== false;
    const compItems = showCompanies
      ? (Array.isArray(companyBoards) ? companyBoards : []).map((b) => ({
          id: b.screen_id,
          kind: "company",
          board: b,
          name: b.name,
        }))
      : [];
    const pcItems = (Array.isArray(pcList) ? pcList : []).map((p) => ({
      id: p.pc_id,
      kind: "pc",
      pc: p,
      name: p.name,
    }));

    const all = [...compItems, ...pcItems];
    const order = Array.isArray(tvConfig && tvConfig.screen_order) ? tvConfig.screen_order : [];
    if (!order.length) {
      return all; // Empresas primero por defecto
    }
    const rankMap = new Map();
    order.forEach((id, idx) => rankMap.set(String(id), idx));
    return all.sort((a, b) => {
      const ra = rankMap.has(a.id) ? rankMap.get(a.id) : 10000 + (a.kind === "company" ? 0 : 5000);
      const rb = rankMap.has(b.id) ? rankMap.get(b.id) : 10000 + (b.kind === "company" ? 0 : 5000);
      return ra - rb;
    });
  }

  // Inject shared editorial styles once
  if (!document.getElementById("thalix-company-board-styles")) {
    const style = document.createElement("style");
    style.id = "thalix-company-board-styles";
    style.textContent = `
      .cb-board {
        width: 100%;
        height: 100%;
        background: #ffffff;
        color: #111111;
        display: flex;
        flex-direction: column;
        padding: clamp(10px, 2vh, 24px) clamp(12px, 2.2vw, 28px);
        font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
        overflow: hidden;
        text-align: left;
      }
      .cb-head {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding-bottom: 10px;
        border-bottom: 1px solid #e4e4e7;
        flex-shrink: 0;
      }
      .cb-title {
        font-size: clamp(1rem, 2.6vh, 1.75rem);
        font-weight: 900;
        letter-spacing: -0.03em;
        color: #111111;
        line-height: 1.1;
        margin: 0;
      }
      .cb-compact .cb-title {
        font-size: clamp(0.88rem, 1.85vh, 1.2rem);
      }
      .cb-subtitle {
        font-size: clamp(0.66rem, 1.25vh, 0.84rem);
        color: #71717a;
        font-weight: 500;
        margin-top: 2px;
      }
      .cb-pills {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 2px;
      }
      .cb-pill {
        font-size: clamp(0.62rem, 1.15vh, 0.76rem);
        font-weight: 700;
        color: #111111;
        background: #ffffff;
        border: 1px solid #d4d4d8;
        border-radius: 999px;
        padding: 3px 10px;
        white-space: nowrap;
      }
      .cb-pill-avg.pos { background: #dcfce7; border-color: #bbf7d0; color: #15803d; }
      .cb-pill-avg.neg { background: #fee2e2; border-color: #fecaca; color: #b91c1c; }
      .cb-pill-avg.neu { background: #f4f4f5; border-color: #e4e4e7; color: #52525b; }
      .cb-cols-head {
        display: grid;
        grid-template-columns: 74px minmax(0, 1fr) 64px 74px 72px;
        gap: 8px;
        padding: 7px 4px 5px;
        font-size: 0.68rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: #71717a;
        border-bottom: 1px solid #f4f4f5;
        flex-shrink: 0;
      }
      .cb-compact .cb-cols-head {
        grid-template-columns: 58px minmax(0, 1fr) 62px 58px;
        padding: 5px 2px 4px;
        font-size: 0.62rem;
      }
      .cb-rows {
        flex: 1;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
      }
      .cb-row {
        display: grid;
        grid-template-columns: 74px minmax(0, 1fr) 64px 74px 72px;
        gap: 8px;
        align-items: center;
        padding: clamp(6px, 1.1vh, 11px) 4px;
        border-bottom: 1px solid #f4f4f5;
      }
      .cb-compact .cb-row {
        grid-template-columns: 58px minmax(0, 1fr) 62px 58px;
        padding: 5px 2px;
      }
      .cb-row:last-child { border-bottom: none; }
      .cb-rank-col {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .cb-rank-num {
        font-size: clamp(0.76rem, 1.4vh, 0.96rem);
        font-weight: 800;
        color: #111111;
        min-width: 16px;
        font-variant-numeric: tabular-nums;
      }
      .cb-move {
        font-size: 0.66rem;
        font-weight: 800;
        padding: 2px 6px;
        border-radius: 999px;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .cb-move.up { background: #dcfce7; color: #15803d; }
      .cb-move.down { background: #fee2e2; color: #b91c1c; }
      .cb-move.flat { background: #f4f4f5; color: #71717a; }
      .cb-main-col {
        display: flex;
        align-items: center;
        gap: 10px;
        min-width: 0;
      }
      .cb-avatar {
        position: relative;
        width: clamp(26px, 3.6vh, 38px);
        height: clamp(26px, 3.6vh, 38px);
        border-radius: 8px;
        background: #111111;
        color: #ffffff;
        font-size: clamp(0.66rem, 1.2vh, 0.82rem);
        font-weight: 800;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .cb-av-dot {
        position: absolute;
        right: -2px;
        bottom: -2px;
        width: 9px;
        height: 9px;
        border-radius: 50%;
        border: 2px solid #ffffff;
      }
      .cb-av-dot.on { background: #16a34a; }
      .cb-av-dot.off { background: #dc2626; }
      .cb-who { min-width: 0; }
      .cb-who-name {
        font-size: clamp(0.76rem, 1.45vh, 0.96rem);
        font-weight: 800;
        color: #111111;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .cb-who-sub {
        font-size: clamp(0.64rem, 1.15vh, 0.78rem);
        color: #71717a;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .cb-metric-col {
        text-align: right;
        font-size: 0.78rem;
        font-weight: 600;
        color: #52525b;
        font-variant-numeric: tabular-nums;
      }
      .cb-spark-col {
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .cb-spark { width: 62px; height: 20px; display: block; }
      .cb-neu-line { width: 34px; height: 2px; background: #d4d4d8; border-radius: 2px; display: inline-block; }
      .cb-pnl-col {
        text-align: right;
        font-size: clamp(0.76rem, 1.45vh, 0.96rem);
        font-weight: 900;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .cb-pnl-col.pos { color: #16a34a; }
      .cb-pnl-col.neg { color: #dc2626; }
      .cb-pnl-col.neu { color: #71717a; font-weight: 700; }
      .cb-empty {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #71717a;
        font-size: 0.86rem;
        font-weight: 600;
      }
      @media (max-width: 640px) {
        .cb-hide-sm { display: none; }
        .cb-cols-head, .cb-row { grid-template-columns: 56px minmax(0, 1fr) 58px 56px; }
      }
    `;
    document.head.appendChild(style);
  }

  window.ThalixBoards = {
    renderBoardHtml,
    orderScreens,
  };
})();
