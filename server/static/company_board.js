(() => {
  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderVariantRows(groups, compact, src) {
    const maxRows = compact ? 7 : 18;
    const shown = groups.slice(0, maxRows);
    const rowsHtml = shown.length
      ? shown
          .map((g, idx) => {
            const st = g.status === "out" ? "out" : g.status === "low" ? "low" : "ok";
            const stLabel = g.status_label || (st === "out" ? "Agotado" : st === "low" ? "Bajo" : "En stock");
            const totalStock = Number(g.total_stock || 0);
            const zebra = idx % 2 === 0 ? "cb-row-alt" : "";
            const thumbHtml = g.image_url
              ? `<img class="cb-thumb" src="${esc(g.image_url)}" alt="" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" /><span class="cb-thumb-fb" style="display:none">${esc(g.initial || "BK")}</span>`
              : `<span class="cb-thumb-fb">${esc(g.initial || "BK")}</span>`;
            const sizesArr = Array.isArray(g.sizes) ? g.sizes : [];
            const sizesHtml = sizesArr
              .map((s) => {
                const sst = s.status === "out" ? "out" : s.status === "low" ? "low" : "ok";
                return `<span class="cb-sz-pill ${sst}"><b>${esc(s.size)}</b><span>${Number(s.stock || 0)}</span></span>`;
              })
              .join("");
            const cHex = /^#[0-9a-fA-F]{3,8}$/.test(String(g.color_hex || "")) ? g.color_hex : "#71717a";
            return `
            <div class="cb-row cb-row-var ${zebra}">
              <div class="cb-code-col cb-hide-xs">${esc(g.code || "")}</div>
              <div class="cb-prod-col">
                ${thumbHtml}
                <div class="cb-prod-meta">
                  <span class="cb-prod-name">${esc(g.name || "")}</span>
                  ${compact ? "" : `<span class="cb-prod-cat">${esc(g.category || "")}</span>`}
                </div>
              </div>
              <div class="cb-color-col">
                <span class="cb-swatch" style="background:${cHex};"></span>
                <span class="cb-color-name">${esc(g.color_name || "Único")}</span>
              </div>
              <div class="cb-sizes-col">${sizesHtml}</div>
              <div class="cb-stock-col ${st}"><strong>${totalStock}</strong><span class="cb-unit">uds</span></div>
              <div class="cb-status-col"><span class="cb-badge ${st}">${esc(stLabel)}</span></div>
            </div>`;
          })
          .join("")
      : `<div class="cb-empty">${src === "waiting" ? "Esperando conexión con API de Stock" : "Sin prendas registradas"}</div>`;

    const extra = groups.length > shown.length ? `<div class="cb-more">+${groups.length - shown.length} combinaciones más en inventario</div>` : "";
    return {
      colsHead: `
        <div class="cb-cols-head cb-cols-var">
          <span class="cb-hide-xs">Código</span>
          <span>Prenda</span>
          <span>Color</span>
          <span>Tallas</span>
          <span style="text-align:right;">Total</span>
          <span style="text-align:right;">Estado</span>
        </div>`,
      body: `${rowsHtml}${extra}`,
    };
  }

  function renderBoardHtml(board, compact = false) {
    if (!board) return "";
    const products = Array.isArray(board.products) ? board.products : [];
    const totalProds = Number(board.total_products ?? products.length);
    const totalUnits = Number(board.total_units ?? products.reduce((a, p) => a + Number(p.stock || 0), 0));
    const lowCnt = Number(board.low_stock_count ?? products.filter((p) => p.status === "low").length);
    const outCnt = Number(board.out_stock_count ?? products.filter((p) => p.status === "out").length);
    const src = String(board.source || "waiting");
    const liveCls = src === "live" ? "live" : src === "backup" ? "backup" : src === "cached" ? "cached" : "wait";
    const liveTxt = src === "live" ? "En vivo" : src === "backup" ? "Respaldo en vivo" : src === "cached" ? "Caché" : "Esperando API";

    const useVariants = Boolean(board.has_variants && Array.isArray(board.variant_groups));
    let colsHead = "";
    let rowsBody = "";

    if (useVariants) {
      const vr = renderVariantRows(board.variant_groups, compact, src);
      colsHead = vr.colsHead;
      rowsBody = vr.body;
    } else {
      const maxRows = compact ? 7 : 18;
      const shown = products.slice(0, maxRows);
      const rowsHtml = shown.length
        ? shown
            .map((p, idx) => {
              const st = p.status === "out" ? "out" : p.status === "low" ? "low" : "ok";
              const stLabel = p.status_label || (st === "out" ? "Agotado" : st === "low" ? "Bajo" : "En stock");
              const stockNum = Number(p.stock || 0);
              const zebra = idx % 2 === 0 ? "cb-row-alt" : "";
              const thumbHtml = p.image_url
                ? `<img class="cb-thumb" src="${esc(p.image_url)}" alt="" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" /><span class="cb-thumb-fb" style="display:none">${esc(p.initial || "PR")}</span>`
                : `<span class="cb-thumb-fb">${esc(p.initial || "PR")}</span>`;
              return `
              <div class="cb-row ${zebra}">
                <div class="cb-code-col cb-hide-xs">${esc(p.id || "")}</div>
                <div class="cb-prod-col">
                  ${thumbHtml}
                  <span class="cb-prod-name">${esc(p.name || "")}</span>
                </div>
                ${compact ? "" : `<div class="cb-cat-col cb-hide-sm">${esc(p.category || "General")}</div>`}
                <div class="cb-stock-col ${st}"><strong>${stockNum}</strong><span class="cb-unit">uds</span></div>
                <div class="cb-status-col"><span class="cb-badge ${st}">${esc(stLabel)}</span></div>
              </div>`;
            })
            .join("")
        : `<div class="cb-empty">${src === "waiting" ? "Esperando conexión con API de Stock" : "Sin productos registrados"}</div>`;
      const extraCount = totalProds > shown.length ? `<div class="cb-more">+${totalProds - shown.length} productos más en inventario</div>` : "";
      colsHead = `
        <div class="cb-cols-head">
          <span class="cb-hide-xs">Código</span>
          <span>Producto</span>
          ${compact ? "" : `<span class="cb-hide-sm">Categoría</span>`}
          <span style="text-align:right;">Stock</span>
          <span style="text-align:right;">Estado</span>
        </div>`;
      rowsBody = `${rowsHtml}${extraCount}`;
    }

    return `
      <div class="cb-board ${compact ? "cb-compact" : "cb-full"}">
        <div class="cb-head">
          <div class="cb-head-left">
            <h2 class="cb-title">${esc(board.name)}</h2>
            <span class="cb-live-tag ${liveCls}"><span class="cb-live-dot"></span>${liveTxt}</span>
          </div>
          <div class="cb-pills">
            <span class="cb-pill">${totalProds} ${useVariants ? "var" : "prod"}</span>
            <span class="cb-pill cb-pill-strong">${totalUnits} uds</span>
            ${lowCnt > 0 ? `<span class="cb-pill cb-pill-low">${lowCnt} bajo</span>` : ""}
            ${outCnt > 0 ? `<span class="cb-pill cb-pill-out">${outCnt} agotado</span>` : ""}
          </div>
        </div>
        ${colsHead}
        <div class="cb-rows">${rowsBody}</div>
      </div>
    `;
  }

  function orderScreens(companyBoards, pcList, tvConfig) {
    let visibleSet = null;
    if (tvConfig && Array.isArray(tvConfig.visible_companies)) {
      visibleSet = new Set(tvConfig.visible_companies.map((c) => String(c).toLowerCase()));
    } else if (tvConfig && tvConfig.show_company_screens === false) {
      visibleSet = new Set();
    }
    const compItems = (Array.isArray(companyBoards) ? companyBoards : [])
      .filter((b) => {
        if (visibleSet === null) return true;
        const cid = String(b.company_id || b.id || "").toLowerCase();
        const sid = String(b.screen_id || "").toLowerCase();
        return visibleSet.has(cid) || (sid.includes("agencia") && visibleSet.has("agencia")) || (sid.includes("backster") && visibleSet.has("backster"));
      })
      .map((b) => ({
        id: b.screen_id,
        kind: "company",
        board: b,
        name: b.name,
      }));
    const pcItems = (Array.isArray(pcList) ? pcList : []).map((p) => ({
      id: p.pc_id,
      kind: "pc",
      pc: p,
      name: p.name,
    }));

    const all = [...compItems, ...pcItems];
    const order = Array.isArray(tvConfig && tvConfig.screen_order) ? tvConfig.screen_order : [];
    if (!order.length) {
      return all;
    }
    const rankMap = new Map();
    order.forEach((id, idx) => rankMap.set(String(id), idx));
    return all.sort((a, b) => {
      const ra = rankMap.has(a.id) ? rankMap.get(a.id) : 10000 + (a.kind === "company" ? 0 : 5000);
      const rb = rankMap.has(b.id) ? rankMap.get(b.id) : 10000 + (b.kind === "company" ? 0 : 5000);
      return ra - rb;
    });
  }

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
        padding: clamp(8px, 1.5vh, 18px) clamp(10px, 1.8vw, 22px);
        font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
        overflow: hidden;
        text-align: left;
      }
      .cb-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 6px 10px;
        padding-bottom: 8px;
        border-bottom: 1px solid #e4e4e7;
        flex-shrink: 0;
      }
      .cb-head-left {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .cb-title {
        font-size: clamp(0.88rem, 2vh, 1.32rem);
        font-weight: 800;
        letter-spacing: -0.02em;
        color: #111111;
        line-height: 1.1;
        margin: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .cb-compact .cb-title {
        font-size: clamp(0.78rem, 1.5vh, 1rem);
      }
      .cb-live-tag {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 0.64rem;
        font-weight: 700;
        color: #52525b;
        background: #f4f4f5;
        border-radius: 999px;
        padding: 2px 7px;
        white-space: nowrap;
      }
      .cb-live-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: #a1a1aa;
      }
      .cb-live-tag.live { color: #15803d; background: #dcfce7; }
      .cb-live-tag.live .cb-live-dot { background: #16a34a; }
      .cb-live-tag.backup { color: #0369a1; background: #e0f2fe; }
      .cb-live-tag.backup .cb-live-dot { background: #0284c7; }
      .cb-live-tag.cached { color: #b45309; background: #fef3c7; }
      .cb-live-tag.cached .cb-live-dot { background: #d97706; }
      .cb-pills {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
      }
      .cb-pill {
        font-size: clamp(0.6rem, 1.05vh, 0.72rem);
        font-weight: 700;
        color: #3f3f46;
        background: #f4f4f5;
        border-radius: 999px;
        padding: 2px 8px;
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
      }
      .cb-pill-strong { background: #111111; color: #ffffff; }
      .cb-pill-low { background: #fef3c7; color: #b45309; }
      .cb-pill-out { background: #fee2e2; color: #b91c1c; }
      .cb-cols-head {
        display: grid;
        grid-template-columns: minmax(76px, 110px) minmax(0, 1.5fr) minmax(70px, 0.9fr) 68px 76px;
        gap: 8px;
        padding: 6px 10px 4px;
        font-size: 0.64rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: #71717a;
        flex-shrink: 0;
      }
      .cb-cols-head.cb-cols-var {
        grid-template-columns: minmax(68px, 90px) minmax(0, 1.15fr) minmax(74px, 92px) minmax(0, 1.35fr) 60px 72px;
      }
      .cb-cols-head span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .cb-compact .cb-cols-head {
        grid-template-columns: minmax(62px, 86px) minmax(0, 1fr) 54px 66px;
        padding: 5px 8px 3px;
        font-size: 0.58rem;
      }
      .cb-compact .cb-cols-head.cb-cols-var {
        grid-template-columns: minmax(52px, 68px) minmax(0, 1fr) 64px minmax(0, 1.2fr) 48px 62px;
      }
      .cb-rows {
        flex: 1;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding-top: 2px;
      }
      .cb-row {
        display: grid;
        grid-template-columns: minmax(76px, 110px) minmax(0, 1.5fr) minmax(70px, 0.9fr) 68px 76px;
        gap: 8px;
        align-items: center;
        padding: clamp(4px, 0.75vh, 7px) 10px;
        border-radius: 999px;
        background: #ffffff;
      }
      .cb-row.cb-row-var {
        grid-template-columns: minmax(68px, 90px) minmax(0, 1.15fr) minmax(74px, 92px) minmax(0, 1.35fr) 60px 72px;
      }
      .cb-row.cb-row-alt {
        background: #f4f4f5;
      }
      .cb-compact .cb-row {
        grid-template-columns: minmax(62px, 86px) minmax(0, 1fr) 54px 66px;
        padding: 4px 8px;
        border-radius: 10px;
      }
      .cb-compact .cb-row.cb-row-var {
        grid-template-columns: minmax(52px, 68px) minmax(0, 1fr) 64px minmax(0, 1.2fr) 48px 62px;
      }
      .cb-code-col {
        font-family: Consolas, "SFMono-Regular", monospace;
        font-size: clamp(0.6rem, 1.02vh, 0.72rem);
        font-weight: 600;
        color: #52525b;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .cb-prod-col {
        display: flex;
        align-items: center;
        gap: 7px;
        min-width: 0;
      }
      .cb-prod-meta {
        display: flex;
        flex-direction: column;
        min-width: 0;
        line-height: 1.15;
      }
      .cb-prod-cat {
        font-size: 0.58rem;
        color: #71717a;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .cb-thumb, .cb-thumb-fb {
        width: 28px;
        height: 28px;
        border-radius: 7px;
        flex-shrink: 0;
        object-fit: cover;
        background: #e4e4e7;
        border: 1px solid #d4d4d8;
      }
      .cb-compact .cb-thumb, .cb-compact .cb-thumb-fb {
        width: 22px;
        height: 22px;
        border-radius: 5px;
        font-size: 0.56rem;
      }
      .cb-thumb-fb {
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 0.6rem;
        font-weight: 800;
        color: #27272a;
      }
      .cb-prod-name {
        font-size: clamp(0.68rem, 1.25vh, 0.84rem);
        font-weight: 700;
        color: #111111;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .cb-compact .cb-prod-name {
        font-size: clamp(0.64rem, 1.1vh, 0.76rem);
      }
      .cb-cat-col {
        font-size: clamp(0.62rem, 1.1vh, 0.76rem);
        font-weight: 500;
        color: #52525b;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .cb-color-col {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }
      .cb-swatch {
        width: 11px;
        height: 11px;
        border-radius: 50%;
        border: 1px solid #a1a1aa;
        flex-shrink: 0;
      }
      .cb-color-name {
        font-size: clamp(0.62rem, 1.08vh, 0.76rem);
        font-weight: 600;
        color: #27272a;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .cb-sizes-col {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 4px;
        min-width: 0;
      }
      .cb-sz-pill {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        font-size: clamp(0.56rem, 0.96vh, 0.68rem);
        padding: 1px 6px;
        border-radius: 999px;
        border: 1px solid #d4d4d8;
        background: #ffffff;
        color: #27272a;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .cb-sz-pill b { font-weight: 800; }
      .cb-sz-pill.ok { border-color: #bbf7d0; background: #f0fdf4; color: #166534; }
      .cb-sz-pill.low { border-color: #fde68a; background: #fffbeb; color: #b45309; }
      .cb-sz-pill.out { border-color: #fecaca; background: #fef2f2; color: #b91c1c; }
      .cb-stock-col {
        text-align: right;
        font-size: clamp(0.7rem, 1.28vh, 0.86rem);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        color: #111111;
      }
      .cb-stock-col.low { color: #b45309; }
      .cb-stock-col.out { color: #b91c1c; }
      .cb-unit {
        font-size: 0.62rem;
        font-weight: 600;
        color: #71717a;
        margin-left: 2px;
      }
      .cb-status-col {
        display: flex;
        justify-content: flex-end;
      }
      .cb-badge {
        display: inline-block;
        font-size: clamp(0.56rem, 0.98vh, 0.68rem);
        font-weight: 700;
        padding: 2px 8px;
        border-radius: 999px;
        white-space: nowrap;
      }
      .cb-badge.ok { background: #dcfce7; color: #15803d; }
      .cb-badge.low { background: #fef3c7; color: #b45309; }
      .cb-badge.out { background: #fee2e2; color: #b91c1c; }
      .cb-more {
        text-align: center;
        font-size: 0.66rem;
        font-weight: 600;
        color: #71717a;
        padding: 4px 0 2px;
      }
      .cb-empty {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #71717a;
        font-size: 0.8rem;
        font-weight: 600;
        padding: 18px 8px;
      }
      @media (max-width: 640px) {
        .cb-hide-sm { display: none; }
        .cb-cols-head, .cb-row { grid-template-columns: minmax(58px, 78px) minmax(0, 1fr) 52px 64px; }
      }
      @media (max-width: 390px) {
        .cb-hide-xs { display: none; }
        .cb-cols-head, .cb-row, .cb-compact .cb-cols-head, .cb-compact .cb-row {
          grid-template-columns: minmax(0, 1fr) 48px 62px;
        }
      }
    `;
    document.head.appendChild(style);
  }

  window.ThalixBoards = {
    renderBoardHtml,
    orderScreens,
  };
})();
