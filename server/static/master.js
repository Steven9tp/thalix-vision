const gridEl = document.getElementById("master-grid");
const emptyEl = document.getElementById("master-empty");
const emptyTitleEl = document.getElementById("master-empty-title");
const quickPcListEl = document.getElementById("master-quick-pc-list");
const pendingSection = document.getElementById("pending-section");
const pendingListEl = document.getElementById("pending-list");
const tvConnPill = document.getElementById("tv-conn-pill");
const tvConnDot = document.getElementById("tv-conn-dot");
const tvConnText = document.getElementById("tv-conn-text");
const cfgTvStatusPill = document.getElementById("cfg-tv-status-pill");
const pcCountEl = document.getElementById("master-pc-count");
const navBadgeEl = document.getElementById("master-nav-badge");
const pageHeading = document.getElementById("page-heading");

const profileAvatar = document.getElementById("profile-avatar");
const profAvatarLg = document.getElementById("prof-avatar-lg");
const profDisplayName = document.getElementById("prof-display-name");
const profUsername = document.getElementById("prof-username");

const navEquipos = document.getElementById("nav-equipos");
const navTvPanel = document.getElementById("nav-tv-panel");
const navConfig = document.getElementById("nav-config");
const navServer = document.getElementById("nav-server");
const navProfile = document.getElementById("nav-profile");
const btnLogout = document.getElementById("btn-logout");

const viewEquipos = document.getElementById("view-equipos");
const viewTv = document.getElementById("view-tv");
const viewConfig = document.getElementById("view-config");
const viewServer = document.getElementById("view-server");

const btnTvAll = document.getElementById("btn-tv-all");
const btnTvOnline = document.getElementById("btn-tv-online");
const cfgTvMsg = document.getElementById("cfg-tv-msg");
const btnToggleSidebar = document.getElementById("btn-toggle-sidebar");
const collapseIcon = document.getElementById("collapse-icon");
const masterWorkspace = document.getElementById("master-workspace");

const btnToolbarPick = document.getElementById("btn-toolbar-pick");
const btnToolbarResetPick = document.getElementById("btn-toolbar-reset-pick");
const colsSelector = document.getElementById("cols-selector");

const MONITOR_SVG = `
  <svg class="placeholder-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
    <rect x="2" y="3" width="20" height="14" rx="2"></rect>
    <path d="M8 21h8M12 17v4"></path>
  </svg>
`;

const EDIT_SVG = `
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
    <path d="M12 20h9"></path>
    <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"></path>
  </svg>
`;

const TRASH_SVG = `
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
    <path d="M3 6h18"></path>
    <path d="M8 6V4h8v2"></path>
    <path d="M19 6l-1 14H6L5 6"></path>
  </svg>
`;

const ZOOM_SVG = `
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
    <polyline points="15 3 21 3 21 9"></polyline>
    <polyline points="9 21 3 21 3 15"></polyline>
    <line x1="21" y1="3" x2="14" y2="10"></line>
    <line x1="3" y1="21" x2="10" y2="14"></line>
  </svg>
`;

let currentUser = null;
let tvConfig = { mode: "grid", focused_pc_id: null, hidden_pcs: [], tv_code: "", only_online: false, audio_pc_id: null, tv_overrides: {} };
let pairedTvs = [];
let selectedTvTarget = "all";
const pcMap = new Map();
const allPcStore = new Map();
let selectedLocalPcs = null;
let currentEqTab = "accepted";
let zoomedPcId = null;

const tvTargetSelect = document.getElementById("tv-target-select");
const zoomTvTargetSelect = document.getElementById("zoom-tv-target");
const btnTvReleaseTarget = document.getElementById("btn-tv-release-target");

function getEffectiveFocusForTarget(targetId = selectedTvTarget) {
  const tid = targetId || "all";
  const overrides = tvConfig.tv_overrides || {};
  if (tid !== "all" && overrides[tid]) {
    const ov = overrides[tid];
    return {
      mode: ov.mode || "grid",
      pcId: ov.mode === "focus" ? ov.focused_pc_id : null,
      pinned: ov.mode === "focus" && Boolean(ov.focus_pinned),
    };
  }
  return {
    mode: tvConfig.mode || "grid",
    pcId: tvConfig.mode === "focus" ? tvConfig.focused_pc_id : null,
    pinned: tvConfig.mode === "focus" && Boolean(tvConfig.focus_pinned),
  };
}

function syncTvTargetSelectors() {
  const validTvs = (pairedTvs || []).filter((t) => !t.revoked);
  if (selectedTvTarget !== "all" && !validTvs.some((t) => t.tv_id === selectedTvTarget)) {
    selectedTvTarget = "all";
  }
  const optsHtml = `<option value="all">Todas las TVs</option>` + validTvs.map((t) => {
    const label = `${t.name || t.tv_id}${t.online ? " ●" : " (offline)"}`;
    return `<option value="${escapeHtml(t.tv_id)}">${escapeHtml(label)}</option>`;
  }).join("");
  [tvTargetSelect, zoomTvTargetSelect].forEach((sel) => {
    if (!sel) return;
    sel.innerHTML = optsHtml;
    sel.value = selectedTvTarget;
  });
  updateReleaseTargetBtn();
}

function updateReleaseTargetBtn() {
  if (!btnTvReleaseTarget) return;
  const eff = getEffectiveFocusForTarget(selectedTvTarget);
  btnTvReleaseTarget.style.display = eff.mode === "focus" && eff.pcId ? "inline-flex" : "none";
}

function setSelectedTvTarget(val) {
  selectedTvTarget = val || "all";
  if (tvTargetSelect && tvTargetSelect.value !== selectedTvTarget) tvTargetSelect.value = selectedTvTarget;
  if (zoomTvTargetSelect && zoomTvTargetSelect.value !== selectedTvTarget) zoomTvTargetSelect.value = selectedTvTarget;
  updateReleaseTargetBtn();
  refreshAllCardButtons();
  renderEqManagementList();
  if (zoomedPcId) syncHdZoomContent();
  updateCount();
}

if (tvTargetSelect) tvTargetSelect.addEventListener("change", () => setSelectedTvTarget(tvTargetSelect.value));
if (zoomTvTargetSelect) zoomTvTargetSelect.addEventListener("change", () => setSelectedTvTarget(zoomTvTargetSelect.value));
if (btnTvReleaseTarget) {
  btnTvReleaseTarget.addEventListener("click", () => {
    updateTvConfig({ mode: "grid", focused_pc_id: null, pinned: false, target_tv_id: selectedTvTarget });
  });
}

function frameDataUrl(base64Data, fmt) {
  const safeFmt = fmt === "webp" || fmt === "png" ? fmt : "jpeg";
  return `data:image/${safeFmt};base64,${base64Data}`;
}

function buildSparkSvg(series, deltaPct, status = "") {
  const pts = Array.isArray(series) ? series.map(Number).filter(Number.isFinite) : [];
  if (pts.length < 2) return "";
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = max - min;
  const w = 68;
  const h = 18;
  const coords = pts.map((v, i) => {
    const x = (i / (pts.length - 1)) * w;
    const y = span < 1e-6 ? h / 2 : h - 2 - ((v - min) / span) * (h - 4);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  const st = status || (Number(deltaPct) > 0 ? "pos" : (Number(deltaPct) < 0 ? "neg" : "neu"));
  const color = st === "pos" ? "#16a34a" : (st === "neg" ? "#dc2626" : "#71717a");
  return `<svg class="pnl-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" points="${coords}"/></svg>`;
}

function renderPnlStripElement(stripEl, pnl) {
  if (!stripEl) return;
  if (!pnl || pnl.enabled === false) {
    stripEl.style.display = "none";
    return;
  }
  stripEl.style.display = "flex";
  stripEl.style.flexWrap = "wrap";
  const companies = Array.isArray(pnl.companies) && pnl.companies.length > 0
    ? pnl.companies
    : [];
  if (!companies.length) {
    stripEl.innerHTML = `<div class="pnl-strip-left"><span class="pnl-tag">PnL</span><span class="pnl-neutral-line"></span><span class="pnl-val neu">Neutro</span></div>`;
    return;
  }
  stripEl.innerHTML = companies.map((c) => {
    const tag = escapeHtml(String(c.name || "E").slice(0, 14));
    const pts = Array.isArray(c.series) ? c.series : [];
    const isNeutral = Boolean(c.neutral) || c.waiting || c.source === "unlinked" || c.source === "empty" || pts.length < 2;
    if (isNeutral) {
      return `
        <div class="pnl-strip-left">
          <span class="pnl-tag">${tag}</span>
          <span class="pnl-neutral-line"></span>
          <span class="pnl-val neu">${c.waiting ? "Sin datos" : "Neutro"}</span>
        </div>
      `;
    }
    const delta = Number(c.delta_pct || 0);
    const st = c.status || (delta > 0 ? "pos" : (delta < 0 ? "neg" : "neu"));
    const sign = delta > 0 ? "+" : "";
    return `
      <div class="pnl-strip-left">
        <span class="pnl-tag">${tag}</span>
        ${buildSparkSvg(pts, delta, st)}
        <span class="pnl-val ${st}">${sign}${delta}%</span>
      </div>
    `;
  }).join("");
}

// ====== NAVEGACIÓN PRINCIPAL (SIN DUPLICADOS) ======
btnToggleSidebar.addEventListener("click", () => {
  const isPinned = masterWorkspace.classList.toggle("sidebar-pinned");
  collapseIcon.innerHTML = isPinned
    ? '<polyline points="15 18 9 12 15 6"></polyline>'
    : '<polyline points="9 18 15 12 9 6"></polyline>';
});

let currentAdminSettingsTab = "server";

function switchAdminSettingsTab(tabKey) {
  currentAdminSettingsTab = tabKey || "server";
  const tabsWrap = document.getElementById("adm-settings-tabs");
  if (tabsWrap) {
    tabsWrap.querySelectorAll("[data-admtab]").forEach((b) => {
      b.classList.toggle("active", b.dataset.admtab === currentAdminSettingsTab);
    });
  }
  ["server", "screen", "pnl", "system"].forEach((k) => {
    const pane = document.getElementById(`adm-pane-${k}`);
    if (pane) pane.hidden = k !== currentAdminSettingsTab;
  });
  if (currentAdminSettingsTab === "pnl") {
    loadPnlApiConfig();
  } else if (currentAdminSettingsTab === "server" || currentAdminSettingsTab === "screen") {
    if (masterSearchInput) {
      masterSearchInput.value = "";
      masterSearchQuery = "";
    }
    loadNetworkInfo();
    loadLocalServerState(true);
    if (currentAdminSettingsTab === "screen") loadAdminOwnApis();
  } else if (currentAdminSettingsTab === "system") {
    loadLocalServerState(true);
    loadUpdateStatus();
  }
}

document.querySelectorAll("#adm-settings-tabs [data-admtab]").forEach((btn) => {
  btn.addEventListener("click", () => switchAdminSettingsTab(btn.dataset.admtab));
});

function switchMasterView(sectionName, subTab = null) {
  [navEquipos, navTvPanel, navConfig, navServer, navProfile].forEach((b) => b.classList.remove("active"));
  viewEquipos.style.display = "none";
  viewTv.style.display = "none";
  viewConfig.style.display = "none";
  viewServer.style.display = "none";

  if (sectionName === "tv") {
    navTvPanel.classList.add("active");
    pageHeading.textContent = "TV y Celular";
    viewTv.style.display = "block";
    if (masterSearchInput) {
      masterSearchInput.value = "";
      masterSearchQuery = "";
    }
    loadNetworkInfo();
  } else if (sectionName === "config") {
    navConfig.classList.add("active");
    pageHeading.textContent = "Equipos";
    viewConfig.style.display = "block";
    renderEqManagementList();
    loadUsersPreview();
  } else if (sectionName === "server") {
    navServer.classList.add("active");
    pageHeading.textContent = "Ajustes";
    viewServer.style.display = "block";
    switchAdminSettingsTab(subTab || currentAdminSettingsTab || "server");
  } else if (sectionName === "profile") {
    navProfile.classList.add("active");
    pageHeading.textContent = "Ajustes";
    viewServer.style.display = "block";
    document.getElementById("new-pass-input").value = "";
    document.getElementById("pass-msg").textContent = "";
    switchAdminSettingsTab("system");
  } else {
    navEquipos.classList.add("active");
    pageHeading.textContent = "Pantallas";
    viewEquipos.style.display = "flex";
  }
}

navEquipos.addEventListener("click", () => switchMasterView("equipos"));
navTvPanel.addEventListener("click", () => switchMasterView("tv"));
navConfig.addEventListener("click", () => switchMasterView("config"));
navServer.addEventListener("click", () => switchMasterView("server"));
navProfile.addEventListener("click", () => switchMasterView("profile"));
document.getElementById("btn-open-tv-cfg").addEventListener("click", () => window.open("/tv", "_blank"));

// ====== COLUMNAS DEL GRID ======
function applyGridColumns(cols) {
  gridEl.classList.remove("cols-1", "cols-2", "cols-3", "cols-4");
  if (cols && cols !== "auto") {
    gridEl.classList.add(`cols-${cols}`);
  }
  colsSelector.querySelectorAll(".seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.cols === cols);
  });
  try { localStorage.setItem("thalix_master_cols", cols); } catch {}
}

colsSelector.querySelectorAll(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => applyGridColumns(btn.dataset.cols));
});

try {
  applyGridColumns(localStorage.getItem("thalix_master_cols") || "auto");
} catch {}

// ====== COPIADO PORTAPAPELES ======
function copyToClipboard(text, btnEl) {
  const original = btnEl.textContent;
  const showSuccess = () => {
    btnEl.textContent = "Copiado ✓";
    setTimeout(() => { btnEl.textContent = original; }, 1400);
  };
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(showSuccess).catch(() => fallbackCopy(text, showSuccess));
  } else {
    fallbackCopy(text, showSuccess);
  }
}

function fallbackCopy(text, onDone) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  try {
    document.execCommand("copy");
    onDone();
  } catch {}
  document.body.removeChild(ta);
}

// ====== INFO DE RED Y ENLACE SEGURO TV ======
let lastNetworkInfo = {};
function applyNetworkInfoToUI(info) {
  if (info && typeof info === "object") {
    lastNetworkInfo = Object.assign({}, lastNetworkInfo, info);
  }
  const src = lastNetworkInfo;
  const ip = (src.lan_ips && src.lan_ips[0]) || window.location.hostname || "127.0.0.1";
  const port = src.port || window.location.port || 8080;
  const code = src.tv_code || tvConfig.tv_code || "";
  const fullUrl = (src.tv_urls && src.tv_urls[0]) || `http://${ip}:${port}/tv`;
  const mobUrl = (src.mobile_urls && src.mobile_urls[0]) || `http://${ip}:${port}/mobile`;

  document.getElementById("cfg-server-ip").textContent = ip;
  document.getElementById("cfg-server-port").textContent = String(port);
  document.getElementById("cfg-tv-code").textContent = code || "--------";
  document.getElementById("cfg-tv-url").textContent = fullUrl;
  const mobEl = document.getElementById("cfg-mobile-url");
  if (mobEl) mobEl.textContent = mobUrl;
  const gPinEl = document.getElementById("cfg-guest-pin");
  const gUrlEl = document.getElementById("cfg-guest-url");
  const gEnEl = document.getElementById("cfg-guest-enabled");
  if (gPinEl && src.guest_pin) gPinEl.textContent = src.guest_pin;
  if (gEnEl && typeof src.guest_enabled === "boolean") gEnEl.checked = src.guest_enabled;
  if (gUrlEl) {
    const gUrls = Array.isArray(src.guest_urls) ? src.guest_urls : [];
    gUrlEl.textContent = gUrls[0] || `https://${ip}:${src.https_port || 8443}/invitado?pin=${src.guest_pin || ""}`;
  }
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text == null ? "" : String(text);
  return div.innerHTML;
}

function renderPairedTvsBox(list) {
  const box = document.getElementById("cfg-paired-tvs");
  if (!box) return;
  if (!list || list.length === 0) {
    box.innerHTML = `<span style="color:#71717a;">Ninguna TV vinculada todavía.</span>`;
    return;
  }
  box.innerHTML = list.map((tv) => {
    const isFocused = tv.active_mode === "focus" && tv.active_pc_id;
    const viewLbl = isFocused
      ? (tv.active_pinned ? `Fijada: ${tv.active_pc_name || tv.active_pc_id}` : `15s: ${tv.active_pc_name || tv.active_pc_id}`)
      : "Cuadrícula libre";
    return `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;background:#fff;border:1px solid var(--border-light);border-radius:8px;flex-wrap:wrap;">
        <div style="min-width:0;">
          <strong>${escapeHtml(tv.name)}</strong>
          <span style="color:#71717a;font-size:0.74rem;"> · ${tv.revoked ? "Revocada" : (tv.online ? "En línea" : "Offline")} · ${escapeHtml(viewLbl)}</span>
        </div>
        <div style="display:flex;gap:4px;flex-shrink:0;">
          ${!tv.revoked && isFocused ? `<button type="button" class="btn-mini btn-slate" data-release-tv="${escapeHtml(tv.tv_id)}">Soltar</button>` : ""}
          ${tv.revoked ? "" : `<button type="button" class="btn-mini btn-coral" data-revoke-tv="${escapeHtml(tv.tv_id)}">Desvincular</button>`}
        </div>
      </div>
    `;
  }).join("");
  box.querySelectorAll("[data-release-tv]").forEach((b) => {
    b.addEventListener("click", async () => {
      await updateTvConfig({ mode: "grid", focused_pc_id: null, pinned: false, target_tv_id: b.dataset.releaseTv });
      loadPairedTvsList();
    });
  });
  box.querySelectorAll("[data-revoke-tv]").forEach((b) => {
    b.addEventListener("click", async () => {
      await fetch(`/api/tvs/${encodeURIComponent(b.dataset.revokeTv)}/revoke`, { method: "POST" });
      loadPairedTvsList();
    });
  });
}

async function loadPairedTvsList() {
  try {
    const res = await fetch("/api/tvs");
    if (!res.ok) return;
    const data = await res.json();
    pairedTvs = data.tvs || [];
    if (data.tv_config) tvConfig = data.tv_config;
    syncTvTargetSelectors();
    renderPairedTvsBox(pairedTvs);
  } catch {}
}

async function loadTvKeysList() {
  const box = document.getElementById("cfg-tv-keys-list");
  if (!box) return;
  try {
    const res = await fetch("/api/tv/keys");
    if (!res.ok) return;
    const data = await res.json();
    const list = (data.keys || []).filter((k) => k.status !== "revoked" && k.status !== "used").slice(0, 8);
    if (list.length === 0) {
      box.innerHTML = `<span style="color:#71717a;">Sin claves activas adicionales.</span>`;
      return;
    }
    box.innerHTML = list.map((k) => `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;background:#fff;border:1px solid var(--border-light);border-radius:8px;">
        <div style="min-width:0;">
          <strong style="font-family:Consolas,monospace;">${escapeHtml(k.code)}</strong>
          <span style="color:#71717a;font-size:0.74rem;"> · ${escapeHtml(k.label)} · ${k.reusable ? "Multi-TV" : "1 uso"} · ${k.screens_per_view ? `${k.screens_per_view}/vista` : "Todas"}</span>
        </div>
        <div style="display:flex;gap:4px;flex-shrink:0;">
          <button type="button" class="btn-mini btn-slate" data-edit-key="${escapeHtml(k.id)}" data-key-code="${escapeHtml(k.code)}" data-key-perview="${Number(k.screens_per_view || 0)}" data-key-reusable="${k.reusable ? "1" : "0"}">Editar</button>
          <button type="button" class="btn-mini btn-coral" data-del-key="${escapeHtml(k.id)}">Quitar</button>
        </div>
      </div>
    `).join("");

    box.querySelectorAll("[data-edit-key]").forEach((b) => {
      b.addEventListener("click", async () => {
        const nextCode = prompt("Nueva clave (mín. 6 caracteres, vacía = mantener):", b.dataset.keyCode || "");
        if (nextCode === null) return;
        const nextPer = prompt("Pantallas por vista (0=Todas, 1, 2, 4, 6, 9):", b.dataset.keyPerview || "0");
        if (nextPer === null) return;
        const multi = confirm("¿Permitir usar esta clave en varias TVs? (Aceptar = Multi-TV, Cancelar = 1 uso)");
        const r = await fetch(`/api/tv/keys/${encodeURIComponent(b.dataset.editKey)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: nextCode.trim() || undefined,
            screens_per_view: Number(nextPer || 0),
            reusable: multi,
          }),
        });
        if (r.ok) loadNetworkInfo();
      });
    });

    box.querySelectorAll("[data-del-key]").forEach((b) => {
      b.addEventListener("click", async () => {
        await fetch(`/api/tv/keys/${encodeURIComponent(b.dataset.delKey)}`, { method: "DELETE" });
        loadTvKeysList();
      });
    });
  } catch {}
}

async function loadNetworkInfo() {
  try {
    const res = await fetch("/api/info");
    if (!res.ok) return;
    const info = await res.json();
    applyNetworkInfoToUI(info);
    loadPairedTvsList();
    loadTvKeysList();
  } catch {}
}

const btnCreateTvKey = document.getElementById("btn-create-tv-key");
if (btnCreateTvKey) {
  btnCreateTvKey.addEventListener("click", async () => {
    const label = document.getElementById("tv-key-label").value.trim() || "TV";
    const customCode = document.getElementById("tv-key-custom").value.trim();
    const reusable = document.getElementById("tv-key-reusable").checked;
    const perView = Number(document.getElementById("tv-key-per-view").value || 0);
    const res = await fetch("/api/tv/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tv_label: label,
        custom_code: customCode,
        reusable,
        screens_per_view: perView,
        ttl_minutes: reusable ? 43200 : 10,
      }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      cfgTvMsg.style.color = "#991b1b";
      cfgTvMsg.textContent = d.detail || "No se pudo crear la clave.";
      return;
    }
    document.getElementById("tv-key-label").value = "";
    document.getElementById("tv-key-custom").value = "";
    cfgTvMsg.style.color = "#166534";
    cfgTvMsg.textContent = `✓ Clave lista: ${d.key.code}`;
    if (masterSearchInput) {
      masterSearchInput.value = "";
      masterSearchQuery = "";
    }
    loadNetworkInfo();
  });
}

document.getElementById("btn-copy-ip").addEventListener("click", (e) => {
  copyToClipboard(document.getElementById("cfg-server-ip").textContent, e.currentTarget);
});
document.getElementById("btn-copy-tv").addEventListener("click", (e) => {
  copyToClipboard(document.getElementById("cfg-tv-url").textContent, e.currentTarget);
});
document.getElementById("btn-copy-code").addEventListener("click", (e) => {
  copyToClipboard(document.getElementById("cfg-tv-code").textContent, e.currentTarget);
});
const btnCopyMob = document.getElementById("btn-copy-mobile");
if (btnCopyMob) {
  btnCopyMob.addEventListener("click", (e) => {
    copyToClipboard(document.getElementById("cfg-mobile-url").textContent, e.currentTarget);
  });
}
document.getElementById("btn-copy-guest")?.addEventListener("click", (e) => {
  const el = document.getElementById("cfg-guest-url");
  if (el) copyToClipboard(el.textContent, e.currentTarget);
});
document.getElementById("cfg-guest-enabled")?.addEventListener("change", async (e) => {
  try {
    const res = await fetch("/api/guest/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: e.currentTarget.checked }),
    });
    if (res.ok) {
      const d = await res.json();
      applyNetworkInfoToUI(d);
    }
  } catch {}
});
document.getElementById("btn-guest-new-pin")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  try {
    const res = await fetch("/api/guest/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ regenerate_pin: true }),
    });
    if (res.ok) {
      const d = await res.json();
      applyNetworkInfoToUI(d);
      if (btn) {
        const orig = btn.textContent;
        btn.textContent = "PIN renovado";
        setTimeout(() => { btn.textContent = orig; }, 1400);
      }
    }
  } catch {}
});

document.getElementById("btn-regen-code").addEventListener("click", async () => {
  const res = await fetch("/api/tv/regenerate-code", { method: "POST" });
  if (res.ok) {
    const info = await res.json();
    tvConfig.tv_code = info.tv_code;
    await loadNetworkInfo();
    cfgTvMsg.style.color = "#166534";
    cfgTvMsg.textContent = `✓ Nueva clave de un solo uso generada: ${info.tv_code}`;
  }
});

const btnQuickMultiTv = document.getElementById("btn-quick-multi-tv");
if (btnQuickMultiTv) {
  btnQuickMultiTv.addEventListener("click", async () => {
    const res = await fetch("/api/tv/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tv_label: "Multi-TV",
        reusable: true,
        screens_per_view: 0,
        ttl_minutes: 43200,
      }),
    });
    const d = await res.json().catch(() => ({}));
    if (res.ok && d.key) {
      tvConfig.tv_code = d.key.code;
      await loadNetworkInfo();
      cfgTvMsg.style.color = "#166534";
      cfgTvMsg.textContent = `✓ Clave Multi-TV lista (para varias TVs): ${d.key.code}`;
    }
  });
}

// ====== CONTROL LOCAL DEL SERVIDOR Y SISTEMA (8099) ======
const LOCAL_API = "http://127.0.0.1:8099";
let localAppReachable = false;
let localAppState = null;
let srvViewMode = "host";

function clampPortVal(v) {
  const n = Number(v || 8080);
  return Math.max(1024, Math.min(65535, Number.isFinite(n) ? n : 8080));
}

function setSrvMsg(id, text, ok) {
  const el = document.getElementById(id);
  if (!el) return;
  el.style.color = ok === true ? "#166534" : ok === false ? "#991b1b" : "#52525b";
  el.textContent = text || "";
}

function applyServerModeUI() {
  const modeSeg = document.getElementById("srv-mode-seg");
  const hostBox = document.getElementById("srv-host-box");
  const switchHostBox = document.getElementById("srv-switch-host-box");
  const remoteBox = document.getElementById("srv-remote-box");
  if (!modeSeg) return;

  modeSeg.querySelectorAll("button").forEach((b) => {
    b.classList.toggle("active", b.dataset.srvmode === srvViewMode);
  });

  if (!localAppReachable || !localAppState) {
    modeSeg.style.display = "none";
    hostBox.style.display = "none";
    switchHostBox.style.display = "none";
    remoteBox.style.display = "none";
    return;
  }

  const actualMode = localAppState.admin_mode || "host";
  modeSeg.style.display = "grid";
  hostBox.style.display = srvViewMode === "host" && actualMode === "host" ? "flex" : "none";
  switchHostBox.style.display = srvViewMode === "host" && actualMode === "remote" ? "flex" : "none";
  remoteBox.style.display = srvViewMode === "remote" ? "flex" : "none";
}

function renderLocalServerState(st) {
  localAppState = st;
  const modeBadge = document.getElementById("adm-conn-mode-badge");
  const extrasCard = document.getElementById("srv-local-extras");
  const opsCard = document.getElementById("srv-ops-card");
  const webNote = document.getElementById("srv-screen-web-note");
  const autoRow = document.getElementById("adm-autostart-row");
  const host = window.location.hostname || "127.0.0.1";
  const portNum = Number(window.location.port || 8080);

  if (!st) {
    localAppReachable = false;
    if (extrasCard) extrasCard.style.display = "none";
    if (opsCard) opsCard.style.display = "none";
    if (autoRow) autoRow.style.display = "none";
    if (webNote) webNote.hidden = false;
    if (modeBadge) {
      modeBadge.className = "pill pill-clock";
      modeBadge.textContent = `Web (${host}:${portNum})`;
    }
    applyServerModeUI();
    return;
  }

  localAppReachable = true;
  const cfg = st.config || {};
  const actualMode = st.admin_mode || (["127.0.0.1", "localhost"].includes(host) ? "host" : "remote");
  if (!st._keepTab) srvViewMode = actualMode;

  if (modeBadge) {
    modeBadge.className = actualMode === "host" ? "pill pill-online" : "pill pill-clock";
    modeBadge.textContent = actualMode === "host" ? "Esta PC" : `Remoto (${host}:${portNum})`;
  }

  if (extrasCard) extrasCard.style.display = "grid";
  if (opsCard) opsCard.style.display = "flex";
  if (autoRow) autoRow.style.display = "flex";
  if (webNote) webNote.hidden = true;
  const keepRow = document.getElementById("adm-keep-row");
  if (keepRow) keepRow.style.display = actualMode === "host" ? "flex" : "none";

  const srvPortInput = document.getElementById("srv-port");
  if (srvPortInput && document.activeElement !== srvPortInput) {
    srvPortInput.value = String(st.server_port || portNum);
  }
  const remIp = document.getElementById("srv-remote-ip");
  if (remIp && document.activeElement !== remIp && !remIp.value) {
    remIp.value = actualMode === "remote" ? host : "";
  }
  const remPort = document.getElementById("srv-remote-port");
  if (remPort && document.activeElement !== remPort) {
    remPort.value = String(portNum);
  }

  const shareOn = Boolean(st.share_screen);
  const chkShare = document.getElementById("adm-share");
  if (chkShare && document.activeElement !== chkShare) chkShare.checked = shareOn;

  const pauseBtn = document.getElementById("adm-pause");
  if (pauseBtn) {
    pauseBtn.disabled = !(shareOn && st.agent_running);
    pauseBtn.textContent = st.agent_paused ? "Reanudar" : "Pausar";
  }

  const shareBadge = document.getElementById("share-state");
  if (shareBadge) {
    if (!shareOn) {
      shareBadge.className = "pill pill-offline";
      shareBadge.textContent = "No compartida";
    } else if (st.agent_paused) {
      shareBadge.className = "pill pill-clock";
      shareBadge.textContent = "En pausa";
    } else if (st.agent_status === "accepted") {
      shareBadge.className = "pill pill-online";
      shareBadge.textContent = "Compartiendo";
    } else if (st.agent_status === "pending") {
      shareBadge.className = "pill pill-clock";
      shareBadge.textContent = "Pendiente";
    } else {
      shareBadge.className = "pill pill-clock";
      shareBadge.textContent = "Conectando";
    }
  }

  const pcNameInput = document.getElementById("adm-pc-name");
  if (pcNameInput && document.activeElement !== pcNameInput) pcNameInput.value = cfg.pc_name || "";
  const qualInput = document.getElementById("adm-quality");
  if (qualInput && document.activeElement !== qualInput) qualInput.value = cfg.quality_preset || "balanced";
  const chkAuto = document.getElementById("adm-autostart");
  if (chkAuto) chkAuto.checked = Boolean(st.autostart);
  const chkKeep = document.getElementById("adm-keep");
  if (chkKeep) chkKeep.checked = Boolean(st.keep_server_on);
  const chkProfRem = document.getElementById("prof-adm-remember");
  if (chkProfRem) chkProfRem.checked = Boolean(st.remember_credentials);

  applyServerModeUI();
}

async function loadLocalServerState(keepTab = false) {
  try {
    const res = await fetch(`${LOCAL_API}/api/local/state`);
    if (!res.ok) throw new Error("no-app");
    const st = await res.json();
    st._keepTab = keepTab;
    renderLocalServerState(st);
  } catch {
    renderLocalServerState(null);
  }
}

document.getElementById("srv-mode-seg").querySelectorAll("button").forEach((btn) => {
  btn.addEventListener("click", () => {
    srvViewMode = btn.dataset.srvmode || "host";
    applyServerModeUI();
  });
});

document.getElementById("srv-power").addEventListener("click", async () => {
  if (!confirm("¿Apagar el servidor?")) return;
  try {
    await fetch(`${LOCAL_API}/api/local/server/power`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ on: false }),
    });
    window.location.href = `${LOCAL_API}/`;
  } catch {
    setSrvMsg("srv-msg", "No se pudo apagar el servidor.", false);
  }
});

document.getElementById("srv-apply-port").addEventListener("click", async () => {
  const port = clampPortVal(document.getElementById("srv-port").value);
  if (port === Number(window.location.port || 8080)) {
    setSrvMsg("srv-msg", `Ya usa el puerto ${port}.`);
    return;
  }
  setSrvMsg("srv-msg", "Cambiando puerto...");
  try {
    const res = await fetch(`${LOCAL_API}/api/local/server/power`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ on: true, port }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      setSrvMsg("srv-msg", d.detail || "No se pudo cambiar el puerto.", false);
      return;
    }
    if (d.panel_url) {
      window.location.href = d.panel_url;
    } else {
      window.location.href = `${LOCAL_API}/`;
    }
  } catch {
    setSrvMsg("srv-msg", "Error cambiando puerto.", false);
  }
});

document.getElementById("srv-use-host").addEventListener("click", async () => {
  if (!confirm("¿Usar esta PC como servidor?")) return;
  try { await fetch("/api/logout", { method: "POST" }); } catch {}
  await fetch(`${LOCAL_API}/api/local/switch-server`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ server_ip: "127.0.0.1", server_port: clampPortVal(document.getElementById("srv-port").value) }),
  }).catch(() => {});
  window.location.href = `${LOCAL_API}/`;
});

document.getElementById("srv-discover").addEventListener("click", async () => {
  const listEl = document.getElementById("srv-discover-list");
  const portVal = clampPortVal(document.getElementById("srv-remote-port").value);
  setSrvMsg("srv-msg", "Buscando...");
  listEl.innerHTML = "";
  listEl.style.display = "none";
  try {
    const res = await fetch(`${LOCAL_API}/api/local/discover?port=${encodeURIComponent(portVal)}`);
    const data = await res.json();
    const servers = (data && data.servers) || [];
    if (!servers.length) {
      setSrvMsg("srv-msg", "Sin servidores en ese puerto.", false);
      return;
    }
    setSrvMsg("srv-msg", `${servers.length} encontrado(s).`, true);
    servers.forEach((srv) => {
      const row = document.createElement("div");
      row.className = "discover-item";
      const info = document.createElement("div");
      info.className = "discover-info";
      const nameEl = document.createElement("span");
      nameEl.className = "discover-name";
      nameEl.textContent = `${srv.hostname}${srv.is_self ? " (Esta PC)" : ""}`;
      const metaEl = document.createElement("span");
      metaEl.className = "discover-meta";
      metaEl.textContent = `${srv.ip}:${srv.port}`;
      info.appendChild(nameEl);
      info.appendChild(metaEl);

      const pickBtn = document.createElement("button");
      pickBtn.type = "button";
      pickBtn.className = "btn-mini btn-cyan";
      pickBtn.textContent = "Usar";
      pickBtn.addEventListener("click", () => {
        document.getElementById("srv-remote-ip").value = srv.ip;
        document.getElementById("srv-remote-port").value = String(srv.port);
        listEl.style.display = "none";
        setSrvMsg("srv-msg", `${srv.ip}:${srv.port}`, true);
      });
      row.appendChild(info);
      row.appendChild(pickBtn);
      listEl.appendChild(row);
    });
    listEl.style.display = "flex";
  } catch {
    setSrvMsg("srv-msg", "Error de red.", false);
  }
});

document.getElementById("srv-ping").addEventListener("click", async () => {
  const ip = document.getElementById("srv-remote-ip").value.trim();
  const port = clampPortVal(document.getElementById("srv-remote-port").value);
  if (!ip) { setSrvMsg("srv-msg", "Escribe una IP.", false); return; }
  try {
    const res = await fetch(`${LOCAL_API}/api/local/ping-server?ip=${encodeURIComponent(ip)}&port=${encodeURIComponent(port)}`);
    const d = await res.json();
    setSrvMsg("srv-msg", d.reachable ? `Conectado (${d.ip}:${d.port})` : `Sin respuesta (${d.ip}:${d.port})`, d.reachable);
  } catch {
    setSrvMsg("srv-msg", "Error de red.", false);
  }
});

document.getElementById("srv-connect-remote").addEventListener("click", async () => {
  const ip = document.getElementById("srv-remote-ip").value.trim();
  const port = clampPortVal(document.getElementById("srv-remote-port").value);
  if (!ip) { setSrvMsg("srv-msg", "Escribe una IP.", false); return; }
  if (!confirm(`¿Conectar a ${ip}:${port}?`)) return;
  try { await fetch("/api/logout", { method: "POST" }); } catch {}
  await fetch(`${LOCAL_API}/api/local/switch-server`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ server_ip: ip, server_port: port }),
  }).catch(() => {});
  window.location.href = `${LOCAL_API}/`;
});

document.getElementById("adm-share").addEventListener("change", async (e) => {
  const on = e.target.checked;
  try {
    const res = await fetch(`${LOCAL_API}/api/local/admin/options`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ share_screen: on }),
    });
    if (!res.ok) throw new Error();
    setSrvMsg("srv-screen-msg", on ? "Compartiendo pantalla." : "Pantalla detenida.", true);
    setTimeout(() => loadLocalServerState(true), 400);
  } catch {
    e.target.checked = !on;
    setSrvMsg("srv-screen-msg", "No se pudo cambiar.", false);
  }
});

document.getElementById("adm-pause").addEventListener("click", async () => {
  await fetch(`${LOCAL_API}/api/local/toggle-pause`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  }).catch(() => {});
  loadLocalServerState(true);
});

document.getElementById("adm-save-pc").addEventListener("click", async () => {
  try {
    const res = await fetch(`${LOCAL_API}/api/local/admin/options`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pc_name: document.getElementById("adm-pc-name").value.trim(),
        quality_preset: document.getElementById("adm-quality").value,
      }),
    });
    setSrvMsg("srv-screen-msg", res.ok ? "Guardado." : "Error.", res.ok);
  } catch {
    setSrvMsg("srv-screen-msg", "Error.", false);
  }
});

document.getElementById("adm-autostart").addEventListener("change", async (e) => {
  try {
    const res = await fetch(`${LOCAL_API}/api/local/autostart`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: e.target.checked }),
    });
    const d = await res.json();
    setSrvMsg("srv-sys-msg", d.autostart ? "Inicio con Windows activado." : "Inicio con Windows desactivado.", res.ok);
  } catch {
    setSrvMsg("srv-sys-msg", "Error.", false);
  }
});

document.getElementById("adm-keep").addEventListener("change", async (e) => {
  try {
    const res = await fetch(`${LOCAL_API}/api/local/admin/options`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keep_server_on: e.target.checked }),
    });
    if (!res.ok) throw new Error();
    setSrvMsg("srv-ops-msg", e.target.checked ? "Servidor siempre activo." : "Servidor solo con sesión.", true);
  } catch {
    e.target.checked = !e.target.checked;
    setSrvMsg("srv-ops-msg", "Error.", false);
  }
});

document.getElementById("btn-adm-background").addEventListener("click", () => {
  setTimeout(() => {
    window.close();
  }, 120);
});

const btnSystemReset = document.getElementById("btn-system-reset");
if (btnSystemReset) {
  btnSystemReset.addEventListener("click", async () => {
    if (!confirm("¿Limpiar equipos desconectados, claves TV y caché PnL para empezar desde cero?")) return;
    try {
      const res = await fetch("/api/system/reset", { method: "POST" });
      if (res.ok) {
        allPcStore.clear();
        pcMap.forEach((entry) => entry.card.remove());
        pcMap.clear();
        renderPending();
        renderEqManagementList();
        renderQuickPcList();
        updateCount();
        if (masterSearchInput) {
      masterSearchInput.value = "";
      masterSearchQuery = "";
    }
    loadNetworkInfo();
        setSrvMsg("srv-sys-msg", "Sistema restablecido desde cero.", true);
      } else {
        setSrvMsg("srv-sys-msg", "No se pudo restablecer.", false);
      }
    } catch {
      setSrvMsg("srv-sys-msg", "Error de conexión.", false);
    }
  });
}

const chkAdmRemember = document.getElementById("prof-adm-remember");
if (chkAdmRemember) {
  chkAdmRemember.addEventListener("change", async (e) => {
    if (localAppReachable) {
      await fetch(`${LOCAL_API}/api/local/credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remember_credentials: e.target.checked }),
      }).catch(() => {});
    }
    try {
      if (!e.target.checked) localStorage.removeItem("thalix_web_creds");
    } catch {}
    setSrvMsg("srv-sys-msg", e.target.checked ? "Credenciales guardadas." : "Credenciales borradas.", true);
  });
}

// ====== SESIÓN ======
async function initSession() {
  try {
    const res = await fetch("/api/me");
    if (!res.ok) {
      window.location.href = "/login";
      return;
    }
    currentUser = await res.json();
    if (currentUser.role !== "admin") {
      window.location.href = "/login";
      return;
    }
    try {
      if (window.outerWidth < 1100 || window.outerHeight < 680) {
        const w = Math.min(1220, screen.availWidth - 60);
        const h = Math.min(760, screen.availHeight - 60);
        window.resizeTo(w, h);
        window.moveTo(Math.max(0, Math.round((screen.availWidth - w) / 2)), Math.max(0, Math.round((screen.availHeight - h) / 2)));
      }
    } catch (_) {}
    const dName = currentUser.display_name || currentUser.username || "Administrador";
    const initial = dName.trim().charAt(0).toUpperCase();
    profileAvatar.textContent = initial;
    profAvatarLg.textContent = initial;
    profDisplayName.textContent = dName;
    profUsername.textContent = `@${currentUser.username}`;

    if (masterSearchInput) {
      masterSearchInput.value = "";
      masterSearchQuery = "";
    }
    loadNetworkInfo();
    loadLocalServerState();
    checkAdminLocalUpdate();
    connectWebSocket();
  } catch {
    window.location.href = "/login";
  }
}

btnLogout.addEventListener("click", async () => {
  try {
    await fetch("/api/logout", { method: "POST" });
  } catch {}
  if (localAppReachable) {
    try {
      const res = await fetch("http://127.0.0.1:8099/api/local/logout", { method: "POST" });
      if (res.ok) {
        const d = await res.json().catch(() => ({}));
        window.location.href = d.login_url || "http://127.0.0.1:8099/";
        return;
      }
    } catch {}
  }
  window.location.href = "/login";
});

// ====== TV CONFIG Y FILTRO LOCAL ======
const btnToolbarAll = document.getElementById("btn-toolbar-all");
const btnToolbarOnline = document.getElementById("btn-toolbar-online");

function refreshTvFilterButtonsUI() {
  const onlyOn = Boolean(tvConfig.only_online);
  btnTvAll.className = `btn-action ${!onlyOn ? "btn-cyan" : "btn-slate"}`;
  btnTvOnline.className = `btn-action ${onlyOn ? "btn-cyan" : "btn-slate"}`;
  if (btnToolbarAll) btnToolbarAll.classList.toggle("active", !onlyOn);
  if (btnToolbarOnline) btnToolbarOnline.classList.toggle("active", onlyOn);
  const btnFit = document.getElementById("btn-tv-fit");
  if (btnFit) {
    btnFit.textContent = tvConfig.fit_mode === "cover" ? "Encuadre: Llenar" : "Encuadre: Ajustar";
  }
}

const btnTvFit = document.getElementById("btn-tv-fit");
if (btnTvFit) {
  btnTvFit.addEventListener("click", async () => {
    const nextFit = tvConfig.fit_mode === "cover" ? "contain" : "cover";
    await updateTvConfig({ fit_mode: nextFit });
  });
}

async function setOnlineFilterMode(onlyOnline) {
  const payload = onlyOnline
    ? { only_online: true }
    : { only_online: false, hidden_pcs: [] };
  const ok = await updateTvConfig(payload);
  if (ok && cfgTvMsg) {
    cfgTvMsg.style.color = "#166534";
    cfgTvMsg.textContent = onlyOnline
      ? "✓ Mostrando solo PCs activas en PC y TV."
      : "✓ Mostrando todas las PCs (conectadas y desconectadas) en PC y TV.";
  }
}

btnTvAll.addEventListener("click", () => setOnlineFilterMode(false));
btnTvOnline.addEventListener("click", () => setOnlineFilterMode(true));
if (btnToolbarAll) btnToolbarAll.addEventListener("click", () => setOnlineFilterMode(false));
if (btnToolbarOnline) btnToolbarOnline.addEventListener("click", () => setOnlineFilterMode(true));

async function updateTvConfig(newCfg) {
  const res = await fetch("/api/tv/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(newCfg),
  });
  if (res.ok) {
    const data = await res.json();
    tvConfig = data.tv_config;
    if (Array.isArray(data.tvs)) {
      pairedTvs = data.tvs;
      syncTvTargetSelectors();
      renderPairedTvsBox(pairedTvs);
    } else {
      updateReleaseTargetBtn();
    }
    refreshTvFilterButtonsUI();
    renderEqManagementList();
    refreshAllCardButtons();
    if (zoomedPcId) syncHdZoomContent();
    updateCount();
    return true;
  }
  return false;
}

function updateTvStatusUI(tvConnected) {
  if (tvConnected > 0) {
    tvConnPill.className = "pill pill-online";
    tvConnDot.className = "dot dot-green";
    tvConnText.textContent = `TV: Conectado (${tvConnected})`;
    cfgTvStatusPill.className = "pill pill-online";
    cfgTvStatusPill.textContent = `TV conectada (${tvConnected})`;
  } else {
    tvConnPill.className = "pill pill-offline";
    tvConnDot.className = "dot dot-red";
    tvConnText.textContent = "TV: Sin servicio";
    cfgTvStatusPill.className = "pill pill-offline";
    cfgTvStatusPill.textContent = "Ninguna TV abierta";
  }
}

let masterSearchQuery = "";
const masterSearchInput = document.getElementById("master-search");
if (masterSearchInput) {
  masterSearchInput.addEventListener("input", () => {
    masterSearchQuery = masterSearchInput.value.trim().toLowerCase();
    applyLocalVisibilityFilter();
  });
}

function applyLocalVisibilityFilter() {
  let visibleCount = 0;
  const onlyOn = Boolean(tvConfig.only_online);
  for (const [pcId, entry] of pcMap.entries()) {
    const matchesPick = selectedLocalPcs === null || selectedLocalPcs.has(pcId);
    const matchesOnline = !onlyOn || Boolean(entry.data.online);
    const haystack = `${entry.data.name || ""} ${entry.data.worker_user || ""} ${entry.data.ip || ""}`.toLowerCase();
    const matchesSearch = !masterSearchQuery || haystack.includes(masterSearchQuery);
    const visible = matchesPick && matchesOnline && matchesSearch;
    entry.card.style.display = visible ? "flex" : "none";
    if (visible) visibleCount += 1;
  }

  const totalAccepted = pcMap.size;
  if (selectedLocalPcs === null) {
    btnToolbarPick.textContent = `Elegir PCs: Todas (${totalAccepted})`;
    btnToolbarResetPick.style.display = "none";
  } else {
    btnToolbarPick.textContent = `Elegir PCs: ${visibleCount} de ${totalAccepted}`;
    btnToolbarResetPick.style.display = "inline-flex";
  }

  if (totalAccepted === 0) {
    emptyTitleEl.textContent = "Sin equipos aceptados";
    emptyEl.style.display = "flex";
  } else if (visibleCount === 0) {
    emptyTitleEl.textContent = "Ningún equipo coincide con la vista";
    emptyEl.style.display = "flex";
  } else {
    emptyEl.style.display = "none";
  }
}

btnToolbarResetPick.addEventListener("click", () => {
  selectedLocalPcs = null;
  applyLocalVisibilityFilter();
});

function updateCount() {
  let online = 0;
  for (const item of pcMap.values()) {
    if (item.data.online) online += 1;
  }
  const pendingCnt = Array.from(allPcStore.values()).filter((p) => p.status === "pending").length;
  pcCountEl.textContent = `${online} / ${pcMap.size} Conectados`;
  if (navBadgeEl) navBadgeEl.textContent = String(pcMap.size);

  const kOnline = document.getElementById("kpi-online-val");
  const kSub = document.getElementById("kpi-total-sub");
  const kPending = document.getElementById("kpi-pending-val");
  const kTvVal = document.getElementById("kpi-tv-val");
  const kTvSub = document.getElementById("kpi-tv-sub");
  if (kOnline) kOnline.textContent = String(online);
  if (kSub) kSub.textContent = `${pcMap.size} aceptado(s)`;
  if (kPending) kPending.textContent = String(pendingCnt);
  if (kTvVal && kTvSub) {
    const eff = getEffectiveFocusForTarget(selectedTvTarget);
    const ovCount = Object.values(tvConfig.tv_overrides || {}).filter((v) => v && v.mode === "focus").length;
    if (eff.mode === "focus" && eff.pcId) {
      const fEntry = pcMap.get(eff.pcId);
      kTvVal.textContent = eff.pinned ? "Prioridad Fija" : "Enfoque 15s";
      const tObj = selectedTvTarget !== "all" ? pairedTvs.find((t) => t.tv_id === selectedTvTarget) : null;
      const pcLbl = fEntry ? fEntry.data.name : eff.pcId;
      kTvSub.textContent = tObj ? `${tObj.name}: ${pcLbl}` : pcLbl;
    } else if (selectedTvTarget === "all" && ovCount > 0) {
      kTvVal.textContent = `${ovCount} TV(s) fija(s)`;
      kTvSub.textContent = "Control individual";
    } else {
      kTvVal.textContent = "Cuadrícula";
      kTvSub.textContent = tvConfig.fit_mode === "cover" ? "Llenar pantalla" : "Auto-ajuste";
    }
  }
  applyLocalVisibilityFilter();
}

const kpiPendingCard = document.getElementById("kpi-pending-card");
if (kpiPendingCard) {
  kpiPendingCard.addEventListener("click", () => {
    switchMasterView("config");
    const pendTab = document.getElementById("tab-eq-pending");
    if (pendTab) pendTab.click();
  });
}

// ====== SOLICITUDES PENDIENTES ======
function renderPending() {
  const pendingItems = Array.from(allPcStore.values()).filter((p) => p.status === "pending");
  pendingListEl.innerHTML = "";
  if (pendingItems.length === 0) {
    pendingSection.style.display = "none";
    return;
  }
  pendingSection.style.display = "block";
  for (const pc of pendingItems) {
    const item = document.createElement("div");
    item.className = "pending-item";
    item.innerHTML = `
      <div>
        <strong>${pc.name}</strong> <span style="color:#71717a;font-size:0.84rem;">(${pc.ip || pc.hostname})</span>
      </div>
      <div style="display:flex;gap:8px;">
        <button class="btn-mini btn-cyan" data-acc="${pc.pc_id}">Aceptar</button>
        <button class="btn-mini btn-coral" data-rej="${pc.pc_id}">Rechazar</button>
      </div>
    `;
    item.querySelector("[data-acc]").addEventListener("click", async () => {
      await fetch(`/api/pcs/${encodeURIComponent(pc.pc_id)}/accept`, { method: "POST" });
    });
    item.querySelector("[data-rej]").addEventListener("click", async () => {
      await fetch(`/api/pcs/${encodeURIComponent(pc.pc_id)}/reject`, { method: "POST" });
    });
    pendingListEl.appendChild(item);
  }
}

// ====== LISTA RÁPIDA EN SIDEBAR (SOLO ACCESO DIRECTO A ZOOM HD) ======
function renderQuickPcList() {
  quickPcListEl.innerHTML = "";
  if (pcMap.size === 0) {
    quickPcListEl.innerHTML = `<div style="font-size:0.78rem;color:#71717a;padding:4px 6px;">Sin equipos</div>`;
    return;
  }
  for (const [pcId, entry] of pcMap.entries()) {
    const pc = entry.data;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `fin-pc-pill ${zoomedPcId === pcId ? "selected" : ""}`;
    btn.innerHTML = `
      <span class="dot ${pc.online ? "dot-green" : "dot-red"}"></span>
      <span class="fin-pc-pill-name">${pc.name}</span>
    `;
    btn.addEventListener("click", () => {
      switchMasterView("equipos");
      openHdZoom(pcId);
    });
    quickPcListEl.appendChild(btn);
  }
}

// ====== GESTIÓN UNIFICADA DE EQUIPOS (INCLUYE VISIBILIDAD EN TV) ======
document.querySelectorAll(".settings-tab[data-eqtab]").forEach((btn) => {
  btn.addEventListener("click", () => {
    currentEqTab = btn.dataset.eqtab;
    document.querySelectorAll(".settings-tab[data-eqtab]").forEach((b) => {
      b.classList.toggle("active", b === btn);
    });
    renderEqManagementList();
  });
});

function renderEqManagementList() {
  renderQuickPcList();
  refreshTvFilterButtonsUI();

  const all = Array.from(allPcStore.values());
  const accepted = all.filter((p) => (p.status || "accepted") === "accepted");
  const pending = all.filter((p) => p.status === "pending");
  const rejected = all.filter((p) => p.status === "rejected");
  const hiddenSet = new Set(tvConfig.hidden_pcs || []);

  const tabAcc = document.getElementById("tab-eq-accepted");
  if (tabAcc) tabAcc.textContent = `Aceptadas (${accepted.length})`;
  const tabPen = document.getElementById("tab-eq-pending");
  if (tabPen) tabPen.textContent = `Pendientes (${pending.length})`;
  const tabRej = document.getElementById("tab-eq-rejected");
  if (tabRej) tabRej.textContent = `Rechazadas (${rejected.length})`;

  const listEl = document.getElementById("eq-tab-list");
  listEl.innerHTML = "";
  const currentList = currentEqTab === "pending" ? pending : currentEqTab === "rejected" ? rejected : accepted;

  if (currentList.length === 0) {
    listEl.innerHTML = `<div style="color:#71717a;font-size:0.86rem;padding:10px 4px;">No hay equipos en esta categoría.</div>`;
    return;
  }

  const effTarget = getEffectiveFocusForTarget(selectedTvTarget);
  for (const pc of currentList) {
    const row = document.createElement("div");
    const isFocused = effTarget.mode === "focus" && effTarget.pcId === pc.pc_id && !effTarget.pinned;
    const isPinned = effTarget.mode === "focus" && effTarget.pcId === pc.pc_id && Boolean(effTarget.pinned);
    const isVisibleOnTv = !hiddenSet.has(pc.pc_id);
    row.className = `sidebar-item ${currentEqTab === "accepted" && isFocused ? "active" : ""}`;
    const infoTxt = `${pc.ip || pc.hostname || pc.pc_id} • ${pc.online ? "En línea" : "Sin servicio"}`;

    let actionsHtml = "";
    if (currentEqTab === "pending") {
      actionsHtml = `
        <button class="btn-mini btn-cyan" data-op="accept">Aceptar</button>
        <button class="btn-mini btn-coral" data-op="reject">Rechazar</button>
      `;
    } else if (currentEqTab === "rejected") {
      actionsHtml = `
        <button class="btn-mini btn-cyan" data-op="accept">Re-aceptar</button>
        <button class="icon-btn icon-btn-danger" data-op="delete" title="Eliminar">${TRASH_SVG}</button>
      `;
    } else {
      actionsHtml = `
        <label class="tv-check-label" title="Mostrar esta PC en TV">
          <input type="checkbox" data-op="tv-chk" ${isVisibleOnTv ? "checked" : ""} />
          <span>TV</span>
        </label>
        <button class="btn-mini ${isPinned ? "btn-cyan" : "btn-slate"}" data-op="tv-pin">${isPinned ? "Fijada" : "Fijar TV"}</button>
        <button class="btn-mini ${isFocused ? "btn-cyan" : "btn-slate"}" data-op="tv-only">${isFocused ? "15s activo" : "Solo 15s"}</button>
        <button class="icon-btn" data-op="rename" title="Editar apodo">${EDIT_SVG}</button>
        <button class="btn-mini btn-coral" data-op="reject">Rechazar</button>
        <button class="icon-btn icon-btn-danger" data-op="delete" title="Eliminar">${TRASH_SVG}</button>
      `;
    }

    row.innerHTML = `
      <div class="sidebar-item-top">
        <div class="sidebar-item-info">
          <span class="dot ${pc.online ? "dot-green" : "dot-red"}"></span>
          <div style="min-width:0;">
            <div class="sidebar-item-name">${pc.name}</div>
            <div style="font-size:0.74rem;color:#71717a;">${infoTxt}</div>
          </div>
        </div>
        <div class="sidebar-item-tools">${actionsHtml}</div>
      </div>
    `;

    const accBtn = row.querySelector('[data-op="accept"]');
    if (accBtn) accBtn.addEventListener("click", () => fetch(`/api/pcs/${encodeURIComponent(pc.pc_id)}/accept`, { method: "POST" }));
    const rejBtn = row.querySelector('[data-op="reject"]');
    if (rejBtn) rejBtn.addEventListener("click", () => fetch(`/api/pcs/${encodeURIComponent(pc.pc_id)}/reject`, { method: "POST" }));
    const renBtn = row.querySelector('[data-op="rename"]');
    if (renBtn) renBtn.addEventListener("click", () => openRenameModal(pc));
    const delBtn = row.querySelector('[data-op="delete"]');
    if (delBtn) delBtn.addEventListener("click", () => deletePc(pc.pc_id, pc.name));
    const tvChk = row.querySelector('[data-op="tv-chk"]');
    if (tvChk) {
      tvChk.addEventListener("change", () => {
        const hidden = new Set(tvConfig.hidden_pcs || []);
        if (tvChk.checked) hidden.delete(pc.pc_id);
        else hidden.add(pc.pc_id);
        updateTvConfig({ hidden_pcs: Array.from(hidden) });
      });
    }
    const tvPin = row.querySelector('[data-op="tv-pin"]');
    if (tvPin) {
      tvPin.addEventListener("click", () => {
        updateTvConfig({
          mode: isPinned ? "grid" : "focus",
          focused_pc_id: isPinned ? null : pc.pc_id,
          pinned: !isPinned,
          target_tv_id: selectedTvTarget,
        });
      });
    }
    const tvOnly = row.querySelector('[data-op="tv-only"]');
    if (tvOnly) {
      tvOnly.addEventListener("click", () => {
        updateTvConfig({
          mode: isFocused ? "grid" : "focus",
          focused_pc_id: isFocused ? null : pc.pc_id,
          pinned: false,
          target_tv_id: selectedTvTarget,
        });
      });
    }

    listEl.appendChild(row);
  }
}

async function deletePc(pcId, pcName) {
  if (!confirm(`¿Eliminar "${pcName}" de la lista de equipos?`)) return;
  await fetch(`/api/pcs/${encodeURIComponent(pcId)}`, { method: "DELETE" });
}

function refreshAllCardButtons() {
  const hiddenSet = new Set(tvConfig.hidden_pcs || []);
  const eff = getEffectiveFocusForTarget(selectedTvTarget);
  for (const [pcId, entry] of pcMap.entries()) {
    const isThis = eff.mode === "focus" && eff.pcId === pcId;
    const isPinned = isThis && Boolean(eff.pinned);
    const isTimedFocus = isThis && !eff.pinned;
    const isHidden = hiddenSet.has(pcId);
    const isAudioOn = tvConfig.audio_pc_id === pcId;

    if (entry.btnPin) {
      entry.btnPin.textContent = isPinned ? "Fijada" : "Fijar TV";
      entry.btnPin.className = `btn-mini ${isPinned ? "btn-cyan" : "btn-slate"}`;
    }
    if (entry.btnFocus) {
      entry.btnFocus.textContent = isTimedFocus ? "En TV 15s" : "15s";
      entry.btnFocus.className = `btn-mini ${isTimedFocus ? "btn-cyan" : "btn-slate"}`;
    }
    if (entry.btnAudio) {
      entry.btnAudio.textContent = isAudioOn ? "Audio ON" : "Audio";
      entry.btnAudio.className = `btn-mini ${isAudioOn ? "btn-cyan" : "btn-slate"}`;
    }
    if (entry.btnHide) {
      entry.btnHide.textContent = isHidden ? "Mostrar TV" : "Ocultar";
      entry.btnHide.className = `btn-mini ${isHidden ? "btn-cyan" : "btn-slate"}`;
    }
  }
  updateReleaseTargetBtn();
}

// ====== VISOR FULL HD ZOOM ======
const modalZoom = document.getElementById("modal-hd-zoom");
const zoomImg = document.getElementById("zoom-img");
const zoomPlaceholder = document.getElementById("zoom-placeholder");
const zoomPcName = document.getElementById("zoom-pc-name");
const zoomPcMeta = document.getElementById("zoom-pc-meta");
const zoomDot = document.getElementById("zoom-dot");
const zoomTvPinBtn = document.getElementById("zoom-tv-pin");
const zoomTvFocusBtn = document.getElementById("zoom-tv-focus");
const zoomTvAudioBtn = document.getElementById("zoom-tv-audio");

function syncHdZoomContent() {
  if (!zoomedPcId) return;
  const entry = pcMap.get(zoomedPcId);
  if (!entry) {
    closeHdZoom();
    return;
  }
  const pc = entry.data;
  zoomPcName.textContent = pc.name;
  zoomPcMeta.textContent = [pc.ip || "", pc.resolution || ""].filter(Boolean).join(" • ");
  zoomDot.className = `dot ${pc.online ? "dot-green" : "dot-red"}`;
  const eff = getEffectiveFocusForTarget(selectedTvTarget);
  const isThis = eff.mode === "focus" && eff.pcId === zoomedPcId;
  const isPinned = isThis && Boolean(eff.pinned);
  const isFocused = isThis && !eff.pinned;
  if (zoomTvPinBtn) {
    zoomTvPinBtn.textContent = isPinned ? "Desfijar TV" : "Fijar en TV";
    zoomTvPinBtn.className = `btn-mini ${isPinned ? "btn-cyan" : "btn-slate"}`;
  }
  zoomTvFocusBtn.textContent = isFocused ? "Quitar 15s" : "Solo 15s";
  zoomTvFocusBtn.className = `btn-mini ${isFocused ? "btn-cyan" : "btn-slate"}`;
  if (zoomTvAudioBtn) {
    const isAud = tvConfig.audio_pc_id === zoomedPcId;
    zoomTvAudioBtn.textContent = isAud ? "Audio ON" : "Audio";
    zoomTvAudioBtn.className = `btn-mini ${isAud ? "btn-cyan" : "btn-slate"}`;
  }

  if (pc.online && pc.frame) {
    zoomImg.src = frameDataUrl(pc.frame, pc.frame_format);
    zoomImg.style.display = "block";
    zoomPlaceholder.style.display = "none";
  } else {
    zoomImg.style.display = "none";
    zoomPlaceholder.style.display = "flex";
  }
}

function openHdZoom(pcId) {
  zoomedPcId = pcId;
  syncHdZoomContent();
  renderQuickPcList();
  modalZoom.style.display = "flex";
}

function closeHdZoom() {
  zoomedPcId = null;
  modalZoom.style.display = "none";
  renderQuickPcList();
}

document.getElementById("zoom-close").addEventListener("click", closeHdZoom);
modalZoom.addEventListener("click", (e) => {
  if (e.target === modalZoom) closeHdZoom();
});
if (zoomTvPinBtn) {
  zoomTvPinBtn.addEventListener("click", () => {
    if (!zoomedPcId) return;
    const eff = getEffectiveFocusForTarget(selectedTvTarget);
    const isPinned = eff.mode === "focus" && eff.pcId === zoomedPcId && Boolean(eff.pinned);
    updateTvConfig({
      mode: isPinned ? "grid" : "focus",
      focused_pc_id: isPinned ? null : zoomedPcId,
      pinned: !isPinned,
      target_tv_id: selectedTvTarget,
    });
    syncHdZoomContent();
  });
}
zoomTvFocusBtn.addEventListener("click", () => {
  if (!zoomedPcId) return;
  const eff = getEffectiveFocusForTarget(selectedTvTarget);
  const isFocused = eff.mode === "focus" && eff.pcId === zoomedPcId && !eff.pinned;
  updateTvConfig({
    mode: isFocused ? "grid" : "focus",
    focused_pc_id: isFocused ? null : zoomedPcId,
    pinned: false,
    target_tv_id: selectedTvTarget,
  });
  syncHdZoomContent();
});
if (zoomTvAudioBtn) {
  zoomTvAudioBtn.addEventListener("click", () => {
    if (!zoomedPcId) return;
    const isAud = tvConfig.audio_pc_id === zoomedPcId;
    updateTvConfig({ audio_pc_id: isAud ? null : zoomedPcId });
    syncHdZoomContent();
  });
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && zoomedPcId) closeHdZoom();
});

// ====== MANEJO DE PCS EN TIEMPO REAL ======
function handlePcUpdate(pc) {
  allPcStore.set(pc.pc_id, { ...(allPcStore.get(pc.pc_id) || {}), ...pc });
  const status = pc.status || "accepted";
  if (status !== "accepted") {
    removeCard(pc.pc_id, true);
    renderPending();
    renderEqManagementList();
    return;
  }

  renderPending();

  let entry = pcMap.get(pc.pc_id);
  if (!entry) {
    const card = document.createElement("article");
    card.className = `pc-card ${pc.online ? "online" : "offline"}`;

    const screenWrap = document.createElement("div");
    screenWrap.className = "pc-screen-wrap";
    screenWrap.style.cursor = "pointer";
    screenWrap.title = "Clic para ampliar en alta definición";
    screenWrap.addEventListener("click", () => openHdZoom(pc.pc_id));

    const img = document.createElement("img");
    img.className = "pc-screen-img";
    img.alt = pc.name;
    img.style.display = "none";

    const vid = document.createElement("video");
    vid.className = "webrtc-video";
    vid.autoplay = true;
    vid.playsInline = true;
    vid.muted = true;

    const placeholder = document.createElement("div");
    placeholder.className = "pc-placeholder";
    placeholder.innerHTML = `${MONITOR_SVG}<div>Sin servicio</div>`;

    screenWrap.appendChild(img);
    screenWrap.appendChild(vid);
    screenWrap.appendChild(placeholder);

    const footer = document.createElement("div");
    footer.className = "pc-footer";

    const nameWrap = document.createElement("div");
    nameWrap.className = "pc-name-wrap";
    const dot = document.createElement("span");
    dot.className = `dot ${pc.online ? "dot-green" : "dot-red"}`;
    const nameEl = document.createElement("span");
    nameEl.className = "pc-name";
    nameEl.textContent = pc.name;
    const metaEl = document.createElement("span");
    metaEl.className = "pc-meta";
    metaEl.textContent = pc.worker_user ? `${pc.ip || ""} · @${pc.worker_user}` : (pc.ip || "");
    nameWrap.appendChild(dot);
    nameWrap.appendChild(nameEl);
    nameWrap.appendChild(metaEl);

    const badge = document.createElement("span");
    badge.className = `status-badge ${pc.online ? "online" : "offline"}`;
    badge.textContent = pc.online ? "Conectado" : "Sin servicio";

    footer.appendChild(nameWrap);
    footer.appendChild(badge);
    card.appendChild(screenWrap);
    card.appendChild(footer);

    const pnlStrip = document.createElement("div");
    pnlStrip.className = "pnl-strip";
    renderPnlStripElement(pnlStrip, pc.pnl);
    card.appendChild(pnlStrip);

    const actions = document.createElement("div");
    actions.className = "pc-actions";

    const btnZoom = document.createElement("button");
    btnZoom.type = "button";
    btnZoom.className = "btn-mini btn-slate";
    btnZoom.innerHTML = `${ZOOM_SVG} Ampliar`;
    btnZoom.addEventListener("click", () => openHdZoom(pc.pc_id));

    const btnPin = document.createElement("button");
    btnPin.type = "button";
    btnPin.title = "Fijar esta PC en la TV seleccionada (o en todas)";
    btnPin.addEventListener("click", () => {
      const eff = getEffectiveFocusForTarget(selectedTvTarget);
      const alreadyPinned = eff.mode === "focus" && eff.pcId === pc.pc_id && Boolean(eff.pinned);
      updateTvConfig({
        mode: alreadyPinned ? "grid" : "focus",
        focused_pc_id: alreadyPinned ? null : pc.pc_id,
        pinned: !alreadyPinned,
        target_tv_id: selectedTvTarget,
      });
    });

    const btnFocus = document.createElement("button");
    btnFocus.type = "button";
    btnFocus.title = "Mostrar esta PC en TV por 15 segundos";
    btnFocus.addEventListener("click", () => {
      const eff = getEffectiveFocusForTarget(selectedTvTarget);
      const alreadyFocused = eff.mode === "focus" && eff.pcId === pc.pc_id && !eff.pinned;
      updateTvConfig({
        mode: alreadyFocused ? "grid" : "focus",
        focused_pc_id: alreadyFocused ? null : pc.pc_id,
        pinned: false,
        target_tv_id: selectedTvTarget,
      });
    });

    const btnAudio = document.createElement("button");
    btnAudio.type = "button";
    btnAudio.title = "Activar o desactivar el audio de esta PC en la TV";
    btnAudio.addEventListener("click", () => {
      const isAud = tvConfig.audio_pc_id === pc.pc_id;
      updateTvConfig({ audio_pc_id: isAud ? null : pc.pc_id });
    });

    const btnHide = document.createElement("button");
    btnHide.type = "button";
    btnHide.addEventListener("click", () => {
      const hidden = new Set(tvConfig.hidden_pcs || []);
      if (hidden.has(pc.pc_id)) hidden.delete(pc.pc_id);
      else hidden.add(pc.pc_id);
      updateTvConfig({ hidden_pcs: Array.from(hidden) });
    });

    const btnRename = document.createElement("button");
    btnRename.type = "button";
    btnRename.className = "icon-btn";
    btnRename.title = "Editar equipo y usuario PnL";
    btnRename.innerHTML = EDIT_SVG;
    btnRename.addEventListener("click", () => openRenameModal(entry.data));

    const btnRemove = document.createElement("button");
    btnRemove.type = "button";
    btnRemove.className = "icon-btn icon-btn-danger";
    btnRemove.style.marginLeft = "auto";
    btnRemove.title = "Eliminar equipo";
    btnRemove.innerHTML = TRASH_SVG;
    btnRemove.addEventListener("click", () => deletePc(pc.pc_id, entry.data.name));

    actions.appendChild(btnZoom);
    actions.appendChild(btnPin);
    actions.appendChild(btnFocus);
    actions.appendChild(btnAudio);
    actions.appendChild(btnHide);
    actions.appendChild(btnRename);
    actions.appendChild(btnRemove);
    card.appendChild(actions);

    gridEl.appendChild(card);
    entry = { card, img, placeholder, dot, nameEl, metaEl, badge, pnlStrip, btnPin, btnFocus, btnAudio, btnHide, data: pc };
    pcMap.set(pc.pc_id, entry);
  } else {
    entry.data = { ...entry.data, ...pc };
    entry.card.className = `pc-card ${pc.online ? "online" : "offline"}`;
    entry.dot.className = `dot ${pc.online ? "dot-green" : "dot-red"}`;
    entry.nameEl.textContent = pc.name;
    entry.metaEl.textContent = pc.worker_user ? `${pc.ip || ""} · @${pc.worker_user}` : (pc.ip || "");
    entry.badge.className = `status-badge ${pc.online ? "online" : "offline"}`;
    entry.badge.textContent = pc.online ? "Conectado" : "Sin servicio";
    renderPnlStripElement(entry.pnlStrip, entry.data.pnl);
  }

  if (pc.online && pc.frame) {
    entry.img.src = frameDataUrl(pc.frame, pc.frame_format);
    entry.img.style.display = "block";
    entry.placeholder.style.display = "none";
  }
  const vidEl = entry.card.querySelector("video.webrtc-video");
  if (vidEl && window.ThalixWebRTC) {
    if (pc.online && pc.webrtc_ready) {
      window.ThalixWebRTC.attach(pc.pc_id, vidEl, false, Number(pc.sfu_session || 0));
    } else {
      window.ThalixWebRTC.detach(pc.pc_id);
    }
  } else if (!pc.online) {
    entry.img.style.display = "none";
    entry.placeholder.style.display = "flex";
  }

  if (zoomedPcId === pc.pc_id) syncHdZoomContent();
  updateCount();
  renderEqManagementList();
  refreshAllCardButtons();
}

function removeCard(pcId, keepStore = false) {
  if (!keepStore) allPcStore.delete(pcId);
  if (selectedLocalPcs) selectedLocalPcs.delete(pcId);
  const entry = pcMap.get(pcId);
  if (!entry) return;
  entry.card.remove();
  pcMap.delete(pcId);
  if (zoomedPcId === pcId) closeHdZoom();
  updateCount();
  renderEqManagementList();
}

function updateFrame(pcId, base64Data, fmt) {
  const entry = pcMap.get(pcId);
  if (!entry) return;
  entry.data.online = true;
  entry.data.frame = base64Data;
  entry.data.frame_format = fmt || "jpeg";
  entry.img.src = frameDataUrl(base64Data, entry.data.frame_format);
  entry.img.style.display = "block";
  entry.placeholder.style.display = "none";
  if (zoomedPcId === pcId) {
    zoomImg.src = entry.img.src;
    zoomImg.style.display = "block";
    zoomPlaceholder.style.display = "none";
  }
}

function connectWebSocket() {
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${window.location.host}/ws/master`);

  ws.onopen = () => {
    ws._ping = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send("ping");
    }, 15000);
  };

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === "init") {
      if (msg.tv_config) tvConfig = msg.tv_config;
      if (Array.isArray(msg.company_boards)) {
        window.__thalixCompanyBoards = msg.company_boards;
      }
      if (Array.isArray(msg.tvs)) {
        pairedTvs = msg.tvs;
        syncTvTargetSelectors();
        renderPairedTvsBox(pairedTvs);
      }
      if (typeof msg.tv_connected === "number") updateTvStatusUI(msg.tv_connected);
      if (Array.isArray(msg.pcs)) msg.pcs.forEach(handlePcUpdate);
      if (typeof renderCompanyBoardCards === "function") renderCompanyBoardCards();
      updateCount();
      renderEqManagementList();
      refreshAllCardButtons();
    } else if (msg.type === "company_boards" && Array.isArray(msg.company_boards)) {
      window.__thalixCompanyBoards = msg.company_boards;
      if (typeof renderCompanyBoardCards === "function") renderCompanyBoardCards();
    } else if (msg.type === "users_updated") {
      loadUsersPreview();
      if (typeof modalUsers !== "undefined" && modalUsers && modalUsers.style.display !== "none") {
        loadUsersModal();
      }
    } else if (msg.type === "tv_status") {
      if (msg.tv_config) tvConfig = msg.tv_config;
      if (typeof renderCompanyBoardCards === "function") renderCompanyBoardCards();
      if (Array.isArray(msg.tvs)) {
        pairedTvs = msg.tvs;
        syncTvTargetSelectors();
        renderPairedTvsBox(pairedTvs);
      }
      if (typeof msg.tv_connected === "number") updateTvStatusUI(msg.tv_connected);
      renderEqManagementList();
      refreshAllCardButtons();
      updateCount();
      if (zoomedPcId) syncHdZoomContent();
    } else if (msg.type === "pc_status" && msg.pc) {
      handlePcUpdate(msg.pc);
    } else if (msg.type === "pc_removed" && msg.pc_id) {
      if (msg.tv_config) tvConfig = msg.tv_config;
      removeCard(msg.pc_id, false);
      renderPending();
      renderEqManagementList();
    } else if (msg.type === "app_update") {
      renderUpdateStatus(msg);
      checkAdminLocalUpdate();
    } else if (msg.type === "frame" && msg.pc_id && msg.data) {
      updateFrame(msg.pc_id, msg.data, msg.format);
    }
  };

  ws.onclose = (ev) => {
    if (ws._ping) clearInterval(ws._ping);
    if (ev.code === 4401 || ev.code === 4403) {
      window.location.href = "/login";
      return;
    }
    setTimeout(connectWebSocket, 2500);
  };
}

// ===== PANTALLAS DE EMPRESA Y ORDEN PERSONALIZADO =====
window.__thalixCompanyBoards = window.__thalixCompanyBoards || [];
const companyCardMap = new Map();

function applyGridScreenOrder() {
  if (!gridEl || !window.ThalixBoards) return;
  const boards = Array.isArray(window.__thalixCompanyBoards) ? window.__thalixCompanyBoards : [];
  const pcsList = Array.from(pcMap.values()).map((e) => e.data);
  const ordered = window.ThalixBoards.orderScreens(boards, pcsList, tvConfig);
  const desiredEls = [];
  ordered.forEach((item) => {
    const el = item.kind === "company" ? companyCardMap.get(item.id) : (pcMap.get(item.id) && pcMap.get(item.id).card);
    if (el) desiredEls.push(el);
  });
  const currentEls = Array.from(gridEl.children);
  if (
    currentEls.length === desiredEls.length &&
    currentEls.every((c, idx) => c === desiredEls[idx])
  ) {
    return; // Ya está en orden: no mover nodos DOM para nunca pausar <video>
  }
  desiredEls.forEach((el) => {
    gridEl.appendChild(el);
    const v = el.querySelector && el.querySelector("video.webrtc-video");
    if (v && v.srcObject && v.paused) {
      v.play().catch(() => {});
    }
  });
}

function _syncCompanyPillsUI() {
  const pills = document.querySelectorAll("#tv-company-pills [data-comp-preset]");
  if (!pills.length) return;
  const vc = Array.isArray(tvConfig.visible_companies)
    ? tvConfig.visible_companies.map((c) => String(c).toLowerCase())
    : tvConfig.show_company_screens === false
      ? []
      : ["agencia", "backster"];
  const hasA = vc.includes("agencia");
  const hasB = vc.includes("backster");
  const activeKey = hasA && hasB ? "both" : hasA ? "agencia" : hasB ? "backster" : "none";
  pills.forEach((btn) => {
    const isAct = btn.dataset.compPreset === activeKey;
    btn.classList.toggle("btn-cyan", isAct);
    btn.classList.toggle("btn-slate", !isAct);
  });
}

document.querySelectorAll("#tv-company-pills [data-comp-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const p = btn.dataset.compPreset;
    const vc = p === "agencia" ? ["agencia"] : p === "backster" ? ["backster"] : p === "both" ? ["agencia", "backster"] : [];
    updateTvConfig({ visible_companies: vc });
  });
});

function renderCompanyBoardCards() {
  _syncCompanyPillsUI();
  if (!gridEl || !window.ThalixBoards) return;
  const vc = Array.isArray(tvConfig.visible_companies)
    ? new Set(tvConfig.visible_companies.map((c) => String(c).toLowerCase()))
    : tvConfig.show_company_screens === false
      ? new Set()
      : null;
  const rawBoards = Array.isArray(window.__thalixCompanyBoards) ? window.__thalixCompanyBoards : [];
  const boards = vc === null
    ? rawBoards
    : rawBoards.filter((b) => {
        const cid = String(b.company_id || b.id || "").toLowerCase();
        const sid = String(b.screen_id || "").toLowerCase();
        return vc.has(cid) || (sid.includes("agencia") && vc.has("agencia")) || (sid.includes("backster") && vc.has("backster"));
      });
  const activeIds = new Set(boards.map((b) => b.screen_id));
  for (const [id, el] of companyCardMap.entries()) {
    if (!activeIds.has(id)) {
      el.remove();
      companyCardMap.delete(id);
    }
  }
  boards.forEach((b) => {
    let card = companyCardMap.get(b.screen_id);
    if (!card) {
      card = document.createElement("article");
      card.className = "pc-card online company-board-card";
      card.dataset.screenId = b.screen_id;
      card.innerHTML = `
        <div class="pc-screen-wrap" style="min-height:200px;"></div>
        <div class="pc-footer">
          <div class="pc-name-wrap">
            <span class="dot dot-green"></span>
            <span class="pc-name"></span>
            <span class="pc-meta">Stock · Tiempo real</span>
          </div>
          <span class="status-badge online">En vivo</span>
        </div>
        <div class="pc-actions">
          <button type="button" class="btn-mini btn-slate" data-cb-pin>Fijar TV</button>
          <button type="button" class="btn-mini btn-slate" data-cb-focus>15s</button>
          <button type="button" class="btn-mini btn-slate" data-cb-hide>Ocultar</button>
        </div>
      `;
      card.querySelector("[data-cb-pin]").addEventListener("click", () => {
        const isPinned = tvConfig.mode === "focus" && tvConfig.focused_pc_id === b.screen_id && Boolean(tvConfig.focus_pinned);
        updateTvConfig({
          mode: isPinned ? "grid" : "focus",
          focused_pc_id: isPinned ? null : b.screen_id,
          pinned: !isPinned,
          target_tv_id: selectedTvTarget,
        });
      });
      card.querySelector("[data-cb-focus]").addEventListener("click", () => {
        updateTvConfig({
          mode: "focus",
          focused_pc_id: b.screen_id,
          pinned: false,
          target_tv_id: selectedTvTarget,
        });
      });
      card.querySelector("[data-cb-hide]").addEventListener("click", () => {
        const curHidden = new Set(tvConfig.hidden_pcs || []);
        if (curHidden.has(b.screen_id)) curHidden.delete(b.screen_id);
        else curHidden.add(b.screen_id);
        updateTvConfig({ hidden_pcs: Array.from(curHidden) });
      });
      companyCardMap.set(b.screen_id, card);
      gridEl.appendChild(card);
    }
    const wrap = card.querySelector(".pc-screen-wrap");
    if (wrap) wrap.innerHTML = window.ThalixBoards.renderBoardHtml(b, true);
    const nameEl = card.querySelector(".pc-name");
    if (nameEl) nameEl.textContent = b.name;
    const isPinned = tvConfig.mode === "focus" && tvConfig.focused_pc_id === b.screen_id && Boolean(tvConfig.focus_pinned);
    const isHidden = (tvConfig.hidden_pcs || []).includes(b.screen_id);
    const pinBtn = card.querySelector("[data-cb-pin]");
    if (pinBtn) {
      pinBtn.textContent = isPinned ? "Fijada" : "Fijar TV";
      pinBtn.className = isPinned ? "btn-mini btn-cyan" : "btn-mini btn-slate";
    }
    const hideBtn = card.querySelector("[data-cb-hide]");
    if (hideBtn) {
      hideBtn.textContent = isHidden ? "Oculta" : "Ocultar";
      hideBtn.className = isHidden ? "btn-mini btn-cyan" : "btn-mini btn-slate";
    }
  });
  const emptyEl = document.getElementById("master-empty");
  if (emptyEl && (companyCardMap.size > 0 || pcMap.size > 0)) {
    emptyEl.style.display = "none";
  }
  applyGridScreenOrder();
}

let draftOrderIds = [];
function openOrderModal() {
  const modal = document.getElementById("order-modal");
  const chk = document.getElementById("order-show-companies");
  if (!modal) return;
  if (chk) chk.checked = tvConfig.show_company_screens !== false;
  const boards = Array.isArray(window.__thalixCompanyBoards) ? window.__thalixCompanyBoards : [];
  const pcsList = Array.from(allPcStore.values()).filter((p) => p.status === "accepted");
  const ordered = window.ThalixBoards
    ? window.ThalixBoards.orderScreens(boards, pcsList, { ...tvConfig, show_company_screens: true })
    : [];
  draftOrderIds = ordered.map((x) => ({ id: x.id, name: x.name, kind: x.kind }));
  renderOrderModalList();
  modal.style.display = "flex";
}

function renderOrderModalList() {
  const listEl = document.getElementById("order-list");
  if (!listEl) return;
  listEl.innerHTML = draftOrderIds
    .map(
      (item, idx) => `
      <div class="sidebar-row" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;">
        <div style="display:flex;align-items:center;gap:8px;min-width:0;">
          <span style="font-weight:800;min-width:20px;color:#52525b;">${idx + 1}</span>
          <span style="font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(item.name)}</span>
          <span style="font-size:0.7rem;padding:2px 7px;border-radius:999px;background:#f4f4f5;color:#52525b;font-weight:700;">${item.kind === "company" ? "Empresa" : "Equipo"}</span>
        </div>
        <div style="display:flex;gap:4px;">
          <button type="button" class="btn-mini btn-slate" data-ord-up="${idx}" ${idx === 0 ? "disabled" : ""}>↑</button>
          <button type="button" class="btn-mini btn-slate" data-ord-dn="${idx}" ${idx === draftOrderIds.length - 1 ? "disabled" : ""}>↓</button>
        </div>
      </div>`
    )
    .join("");
  listEl.querySelectorAll("[data-ord-up]").forEach((b) =>
    b.addEventListener("click", () => {
      const i = Number(b.dataset.ordUp);
      if (i > 0) {
        const tmp = draftOrderIds[i - 1];
        draftOrderIds[i - 1] = draftOrderIds[i];
        draftOrderIds[i] = tmp;
        renderOrderModalList();
      }
    })
  );
  listEl.querySelectorAll("[data-ord-dn]").forEach((b) =>
    b.addEventListener("click", () => {
      const i = Number(b.dataset.ordDn);
      if (i < draftOrderIds.length - 1) {
        const tmp = draftOrderIds[i + 1];
        draftOrderIds[i + 1] = draftOrderIds[i];
        draftOrderIds[i] = tmp;
        renderOrderModalList();
      }
    })
  );
}

document.getElementById("btn-toolbar-order")?.addEventListener("click", openOrderModal);
document.getElementById("btn-order-close")?.addEventListener("click", () => {
  const m = document.getElementById("order-modal");
  if (m) m.style.display = "none";
});
document.getElementById("btn-order-reset")?.addEventListener("click", () => {
  const comps = draftOrderIds.filter((x) => x.kind === "company");
  const rest = draftOrderIds.filter((x) => x.kind !== "company");
  draftOrderIds = [...comps, ...rest];
  renderOrderModalList();
});
document.getElementById("btn-order-save")?.addEventListener("click", async () => {
  const chk = document.getElementById("order-show-companies");
  await updateTvConfig({
    screen_order: draftOrderIds.map((x) => x.id),
    show_company_screens: chk ? chk.checked : true,
  });
  const m = document.getElementById("order-modal");
  if (m) m.style.display = "none";
  renderCompanyBoardCards();
});

// ====== MODALES ======
function bindBackdropClose(modalEl) {
  modalEl.addEventListener("click", (e) => {
    if (e.target === modalEl) modalEl.style.display = "none";
  });
}

// Modal Elegir PCs
const modalPickPcs = document.getElementById("modal-pick-pcs");
const pickPcsList = document.getElementById("pick-pcs-list");
bindBackdropClose(modalPickPcs);

function openPickPcsModal() {
  pickPcsList.innerHTML = "";
  const activeSet = selectedLocalPcs || new Set(Array.from(pcMap.keys()));
  if (pcMap.size === 0) {
    pickPcsList.innerHTML = `<div style="color:#71717a;font-size:0.86rem;">No hay equipos aceptados todavía.</div>`;
  } else {
    for (const [pcId, entry] of pcMap.entries()) {
      const pc = entry.data;
      const row = document.createElement("label");
      row.className = "sidebar-item";
      row.style.cursor = "pointer";
      row.innerHTML = `
        <div class="sidebar-item-top">
          <div class="sidebar-item-info">
            <input type="checkbox" class="pick-chk" data-pc="${pcId}" ${activeSet.has(pcId) ? "checked" : ""} style="accent-color:#111111;" />
            <span class="dot ${pc.online ? "dot-green" : "dot-red"}"></span>
            <span class="sidebar-item-name">${pc.name}</span>
          </div>
          <span style="font-size:0.76rem;color:#71717a;">${pc.ip || ""}</span>
        </div>
      `;
      pickPcsList.appendChild(row);
    }
  }
  modalPickPcs.style.display = "flex";
}

btnToolbarPick.addEventListener("click", openPickPcsModal);
document.getElementById("pick-pcs-close").addEventListener("click", () => {
  modalPickPcs.style.display = "none";
});

document.getElementById("pick-all-btn").addEventListener("click", () => {
  pickPcsList.querySelectorAll(".pick-chk").forEach((c) => { c.checked = true; });
});
document.getElementById("pick-online-btn").addEventListener("click", () => {
  pickPcsList.querySelectorAll(".pick-chk").forEach((c) => {
    const entry = pcMap.get(c.dataset.pc);
    c.checked = Boolean(entry && entry.data.online);
  });
});
document.getElementById("pick-clear-btn").addEventListener("click", () => {
  pickPcsList.querySelectorAll(".pick-chk").forEach((c) => { c.checked = false; });
});
document.getElementById("pick-pcs-apply").addEventListener("click", () => {
  const chosen = new Set();
  pickPcsList.querySelectorAll(".pick-chk").forEach((c) => {
    if (c.checked) chosen.add(c.dataset.pc);
  });
  selectedLocalPcs = chosen.size === pcMap.size ? null : chosen;
  modalPickPcs.style.display = "none";
  switchMasterView("equipos");
  applyLocalVisibilityFilter();
});

// Modal Agregar PC
const modalAddPc = document.getElementById("modal-add-pc");
const addPcName = document.getElementById("add-pc-name");
const addPcIp = document.getElementById("add-pc-ip");
const addPcMsg = document.getElementById("add-pc-msg");
bindBackdropClose(modalAddPc);

function openAddPcModal() {
  addPcName.value = "";
  addPcIp.value = "";
  addPcMsg.textContent = "";
  modalAddPc.style.display = "flex";
  addPcName.focus();
}

const btnCfgAddPc = document.getElementById("btn-cfg-add-pc");
if (btnCfgAddPc) btnCfgAddPc.addEventListener("click", openAddPcModal);
document.getElementById("add-pc-cancel").addEventListener("click", () => {
  modalAddPc.style.display = "none";
});

async function submitAddPc() {
  const name = addPcName.value.trim();
  const ip = addPcIp.value.trim();
  if (!name) {
    addPcMsg.textContent = "Escribe el nombre o apodo del equipo.";
    addPcMsg.style.color = "#991b1b";
    return;
  }
  const res = await fetch("/api/pcs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, ip }),
  });
  if (res.ok) {
    modalAddPc.style.display = "none";
  } else {
    const d = await res.json().catch(() => ({}));
    addPcMsg.textContent = d.detail || "No se pudo agregar.";
    addPcMsg.style.color = "#991b1b";
  }
}

document.getElementById("add-pc-save").addEventListener("click", submitAddPc);
addPcName.addEventListener("keydown", (e) => { if (e.key === "Enter") submitAddPc(); });
addPcIp.addEventListener("keydown", (e) => { if (e.key === "Enter") submitAddPc(); });

// Modal Renombrar PC
let renamingPcId = null;
const modalRename = document.getElementById("modal-rename");
const renameInput = document.getElementById("rename-input");
const renameWorkerInput = document.getElementById("rename-worker-user");
const renameCompanyUrlsEl = document.getElementById("rename-company-urls");
const renamePnlInput = document.getElementById("rename-pnl-url");
const renamePnlEnabled = document.getElementById("rename-pnl-enabled");
const renamePcIdEl = document.getElementById("rename-pc-id");
bindBackdropClose(modalRename);

function openRenameModal(pcObjOrId, fallbackName = "", fallbackPnlUrl = "") {
  const pc = typeof pcObjOrId === "object" && pcObjOrId ? pcObjOrId : { pc_id: pcObjOrId, name: fallbackName, pnl: { pnl_url: fallbackPnlUrl } };
  renamingPcId = pc.pc_id;
  const pnl = pc.pnl || {};
  renamePcIdEl.textContent = `ID: ${pc.pc_id}${pc.ip ? ` · IP: ${pc.ip}` : ""}`;
  renameInput.value = pc.name || "";
  if (renameWorkerInput) renameWorkerInput.value = pc.worker_user || pnl.worker_user || "";
  if (renamePnlInput) renamePnlInput.value = pnl.pnl_url || "";
  if (renamePnlEnabled) renamePnlEnabled.checked = pnl.enabled !== false;

  if (renameCompanyUrlsEl) {
    const perComp = pnl.pnl_urls || {};
    const comps = pnlCompaniesDraft && pnlCompaniesDraft.length ? pnlCompaniesDraft : [];
    renameCompanyUrlsEl.innerHTML = comps.map((c) => `
      <div class="field-group">
        <label>API propia para ${escapeHtml(c.name || c.id)} (opcional)</label>
        <input type="text" class="modal-input" data-pc-comp-url="${escapeHtml(c.id)}" placeholder="Ej: http://${escapeHtml(pc.ip || "192.168.0.50")}:7878/api/metrics/${escapeHtml(c.id)}" value="${escapeHtml(perComp[c.id] || "")}" />
      </div>
    `).join("");
  }

  modalRename.style.display = "flex";
  renameInput.focus();
}

document.getElementById("rename-cancel").addEventListener("click", () => {
  modalRename.style.display = "none";
});

async function submitRenamePc() {
  if (!renamingPcId) return;
  const name = renameInput.value.trim();
  if (!name) return;
  const workerUser = renameWorkerInput ? renameWorkerInput.value.trim() : "";
  const pnlUrl = renamePnlInput ? renamePnlInput.value.trim() : "";
  const pnlEnabled = renamePnlEnabled ? renamePnlEnabled.checked : true;
  const pnlUrls = {};
  if (renameCompanyUrlsEl) {
    renameCompanyUrlsEl.querySelectorAll("[data-pc-comp-url]").forEach((inp) => {
      const val = inp.value.trim();
      if (val) pnlUrls[inp.dataset.pcCompUrl] = val;
    });
  }
  const [res] = await Promise.all([
    fetch(`/api/pcs/${encodeURIComponent(renamingPcId)}/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }),
    fetch(`/api/pcs/${encodeURIComponent(renamingPcId)}/pnl`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        worker_user: workerUser,
        pnl_url: pnlUrl,
        pnl_urls: pnlUrls,
        pnl_enabled: pnlEnabled,
      }),
    }),
  ]);
  if (res.ok) modalRename.style.display = "none";
}

document.getElementById("rename-save").addEventListener("click", submitRenamePc);
renameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") submitRenamePc(); });

// Cambio de contraseña en Vista Mi Perfil
const newPassInput = document.getElementById("new-pass-input");
const passMsgEl = document.getElementById("pass-msg");

async function submitNewPassword() {
  const password = newPassInput.value;
  if (!password || password.length < 4) {
    passMsgEl.textContent = "La contraseña debe tener al menos 4 caracteres.";
    passMsgEl.style.color = "#991b1b";
    return;
  }
  const res = await fetch(`/api/users/${encodeURIComponent(currentUser.username)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  const data = await res.json();
  passMsgEl.textContent = res.ok ? "✓ Contraseña actualizada correctamente." : (data.detail || "Error");
  passMsgEl.style.color = res.ok ? "#166534" : "#991b1b";
  if (res.ok) newPassInput.value = "";
}

document.getElementById("pass-save").addEventListener("click", submitNewPassword);
newPassInput.addEventListener("keydown", (e) => { if (e.key === "Enter") submitNewPassword(); });

// Modal Administrar Usuarios
const modalUsers = document.getElementById("modal-users");
const usersListEl = document.getElementById("users-list");
const usersMsgEl = document.getElementById("users-msg");
bindBackdropClose(modalUsers);

async function loadUsersPreview() {
  const previewEl = document.getElementById("cfg-users-preview");
  if (!previewEl) return;
  try {
    const res = await fetch("/api/users");
    if (!res.ok) return;
    const data = await res.json();
    const list = data.users || [];
    if (!list.length) {
      previewEl.innerHTML = `<div style="color:#71717a;font-size:0.84rem;padding:6px 2px;">Sin usuarios registrados</div>`;
      return;
    }
    previewEl.innerHTML = list.map((u) => {
      const isAdmin = u.role === "admin";
      const roleLabel = isAdmin ? "Admin" : u.role === "tv" ? "TV" : "Cliente";
      const activeBadge = u.active_session
        ? `<span class="badge-chip" style="background:#f0fdf4;border-color:#bbf7d0;color:#166534;">En uso</span>`
        : "";
      return `
        <div class="sidebar-item">
          <div class="sidebar-item-top">
            <div class="sidebar-item-info">
              <span class="role-chip ${isAdmin ? "" : "role-client"}">${roleLabel}</span>
              <span class="sidebar-item-name">${escapeHtml(u.display_name || u.username)} (@${escapeHtml(u.username)})</span>
            </div>
            ${activeBadge}
          </div>
        </div>
      `;
    }).join("");
  } catch {}
}

async function loadUsersModal() {
  usersMsgEl.textContent = "";
  const res = await fetch("/api/users");
  if (!res.ok) return;
  const data = await res.json();
  usersListEl.innerHTML = "";
  for (const u of data.users || []) {
    const row = document.createElement("div");
    row.className = "sidebar-item";
    const isPending = u.status === "pending";
    const isAdmin = u.role === "admin";
    const roleLabel = isPending ? "Pendiente" : isAdmin ? "Admin" : u.role === "tv" ? "TV" : "Cliente";
    const activeBadge = !isPending && u.active_session
      ? `<span class="badge-chip" style="background:#f0fdf4;border-color:#bbf7d0;color:#166534;">En uso (${u.active_sessions || 1})</span>`
      : "";
    if (isPending) {
      row.innerHTML = `
        <div class="sidebar-item-top">
          <div class="sidebar-item-info">
            <span class="role-chip role-client">Pendiente</span>
            <span class="sidebar-item-name">${escapeHtml(u.display_name || u.username)} (@${escapeHtml(u.username)})</span>
          </div>
          <div class="sidebar-item-tools">
            <button class="btn-mini btn-cyan" data-u-admit="client">Admitir Cliente</button>
            <button class="btn-mini btn-slate" data-u-admit="admin">Admitir Admin</button>
            <button class="btn-mini btn-coral" data-u-reject>Rechazar</button>
          </div>
        </div>
      `;
      row.querySelectorAll("[data-u-admit]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const r = await fetch(`/api/users/${encodeURIComponent(u.username)}/admit`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ role: btn.dataset.uAdmit }),
          });
          if (r.ok) { loadUsersModal(); loadUsersPreview(); }
        });
      });
      row.querySelector("[data-u-reject]").addEventListener("click", async () => {
        const r = await fetch(`/api/users/${encodeURIComponent(u.username)}/reject`, { method: "POST" });
        if (r.ok) { loadUsersModal(); loadUsersPreview(); }
      });
      usersListEl.appendChild(row);
      continue;
    }
    const forceBtn = u.active_session
      ? `<button class="btn-mini btn-slate" data-force-logout="${u.username}">Desconectar</button>`
      : "";
    row.innerHTML = `
      <div class="sidebar-item-top">
        <div class="sidebar-item-info">
          <span class="role-chip ${isAdmin ? "" : "role-client"}">${roleLabel}</span>
          <span class="sidebar-item-name">${u.display_name} (@${u.username})</span>
          ${activeBadge}
        </div>
        <div class="sidebar-item-tools">
          ${forceBtn}
          <button class="btn-mini btn-slate" data-role-toggle="${u.username}">${isAdmin ? "Pasar a Cliente" : "Hacer Admin"}</button>
          <button class="icon-btn icon-btn-danger" data-u-del="${u.username}" title="Eliminar">${TRASH_SVG}</button>
        </div>
      </div>
    `;
    const flBtn = row.querySelector("[data-force-logout]");
    if (flBtn) {
      flBtn.addEventListener("click", async () => {
        const r = await fetch(`/api/users/${encodeURIComponent(u.username)}/force-logout`, { method: "POST" });
        if (r.ok) {
          usersMsgEl.style.color = "#166534";
          usersMsgEl.textContent = `Sesión de @${u.username} desconectada.`;
          loadUsersModal();
        }
      });
    }
    row.querySelector("[data-role-toggle]").addEventListener("click", async () => {
      const nextRole = isAdmin ? "client" : "admin";
      const r = await fetch(`/api/users/${encodeURIComponent(u.username)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: nextRole }),
      });
      const d = await r.json();
      if (!r.ok) {
        usersMsgEl.style.color = "#991b1b";
        usersMsgEl.textContent = d.detail || "No se pudo cambiar el rol.";
      } else {
        loadUsersModal();
      }
    });
    row.querySelector("[data-u-del]").addEventListener("click", async () => {
      const r = await fetch(`/api/users/${encodeURIComponent(u.username)}`, { method: "DELETE" });
      const d = await r.json();
      if (!r.ok) {
        usersMsgEl.style.color = "#991b1b";
        usersMsgEl.textContent = d.detail || "No se pudo eliminar.";
      } else {
        loadUsersModal();
      }
    });
    usersListEl.appendChild(row);
  }
  loadUsersPreview();
}

document.getElementById("btn-open-users").addEventListener("click", () => {
  modalUsers.style.display = "flex";
  loadUsersModal();
});
document.getElementById("users-close").addEventListener("click", () => {
  modalUsers.style.display = "none";
});
const btnCreateUserEl = document.getElementById("btn-create-user");
if (btnCreateUserEl) {
  btnCreateUserEl.addEventListener("click", async () => {
    const displayInput = document.getElementById("new-u-display");
    const displayName = displayInput ? displayInput.value.trim() : "";
    const username = document.getElementById("new-u-name").value.trim();
    const password = document.getElementById("new-u-pass").value;
    const role = document.getElementById("new-u-role").value;
    const res = await fetch("/api/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, display_name: displayName || username, role }),
    });
    const d = await res.json();
    if (!res.ok) {
      usersMsgEl.style.color = "#991b1b";
      usersMsgEl.textContent = d.detail || "No se pudo crear el usuario.";
      return;
    }
    if (displayInput) displayInput.value = "";
    document.getElementById("new-u-name").value = "";
    document.getElementById("new-u-pass").value = "";
    usersMsgEl.style.color = "#166534";
    usersMsgEl.textContent = "Usuario creado.";
    loadUsersModal();
  });
}

let pnlCompaniesDraft = [];

function renderPnlCompaniesEditor() {
  const listEl = document.getElementById("pnl-companies-list");
  if (!listEl) return;
  if (!pnlCompaniesDraft.length) {
    pnlCompaniesDraft = [{ id: "comp-1", name: "Empresa 1", api_url: "", api_key: "" }];
  }
  listEl.innerHTML = "";
  pnlCompaniesDraft.forEach((comp, idx) => {
    const box = document.createElement("div");
    box.className = "stat-card";
    box.style.display = "flex";
    box.style.flexDirection = "column";
    box.style.gap = "6px";
    box.innerHTML = `
      <div style="display:flex;align-items:center;gap:6px;">
        <input type="text" class="modal-input" data-pf="name" placeholder="Nombre empresa" value="${escapeHtml(comp.name || "")}" style="flex:1;" />
        ${pnlCompaniesDraft.length > 1 ? `<button type="button" class="btn-mini btn-coral" data-pdel="${idx}">Quitar</button>` : ""}
      </div>
      <input type="text" class="modal-input" data-pf="api_url" placeholder="API PnL: http://{ip}:7878/api/metrics/agencia" value="${escapeHtml(comp.api_url || "")}" />
      <input type="password" class="modal-input" data-pf="api_key" placeholder="Token / API Key (opcional)" value="${escapeHtml(comp.api_key || "")}" />
    `;
    box.querySelectorAll("[data-pf]").forEach((inp) => {
      inp.addEventListener("input", () => {
        pnlCompaniesDraft[idx][inp.dataset.pf] = inp.value;
      });
    });
    const delBtn = box.querySelector("[data-pdel]");
    if (delBtn) {
      delBtn.addEventListener("click", () => {
        pnlCompaniesDraft.splice(idx, 1);
        renderPnlCompaniesEditor();
      });
    }
    listEl.appendChild(box);
  });
}

async function loadPnlApiConfig() {
  try {
    const res = await fetch("/api/pnl/config");
    if (!res.ok) return;
    const d = await res.json();
    const cfg = d.config || {};
    const sUrlEl = document.getElementById("stock-global-url");
    const sKeyEl = document.getElementById("stock-global-key");
    if (sUrlEl) sUrlEl.value = cfg.stock_api_url || "";
    if (sKeyEl) sKeyEl.value = cfg.stock_api_key || "";
    pnlCompaniesDraft = Array.isArray(cfg.companies) && cfg.companies.length
      ? cfg.companies.map((c) => ({ ...c }))
      : [{ id: "comp-1", name: "Empresa 1", api_url: "", api_key: "" }];
    renderPnlCompaniesEditor();
    const msgEl = document.getElementById("pnl-api-msg");
    if (msgEl && d.last_error) {
      msgEl.style.color = "#991b1b";
      msgEl.textContent = d.last_error;
    }
  } catch {}
}

const btnPresetAgencia = document.getElementById("btn-preset-agencia");
if (btnPresetAgencia) {
  btnPresetAgencia.addEventListener("click", () => {
    pnlCompaniesDraft = [
      { id: "agencia", name: "Agencia Textil", api_url: "http://{ip}:7878/api/metrics/agencia", api_key: "" },
      { id: "backster", name: "BACKSTER", api_url: "http://{ip}:7878/api/metrics/backster", api_key: "" },
    ];
    renderPnlCompaniesEditor();
  });
}

const btnPresetAgenciaUser = document.getElementById("btn-preset-agencia-user");
if (btnPresetAgenciaUser) {
  btnPresetAgenciaUser.addEventListener("click", () => {
    const srvIp = (document.getElementById("cfg-server-ip")?.textContent || "").trim();
    const host = srvIp && srvIp !== "--" ? srvIp : "127.0.0.1";
    pnlCompaniesDraft = [
      { id: "agencia", name: "Agencia Textil", api_url: `http://${host}:7878/api/metrics/agencia?asesor={user}`, api_key: "" },
      { id: "backster", name: "BACKSTER", api_url: `http://${host}:7878/api/metrics/backster?asesor={user}`, api_key: "" },
    ];
    renderPnlCompaniesEditor();
  });
}

const btnAddPnlCompany = document.getElementById("btn-add-pnl-company");
if (btnAddPnlCompany) {
  btnAddPnlCompany.addEventListener("click", () => {
    const n = pnlCompaniesDraft.length + 1;
    pnlCompaniesDraft.push({ id: `comp-${Date.now()}`, name: `Empresa ${n}`, api_url: "", api_key: "" });
    renderPnlCompaniesEditor();
  });
}

const btnSaveStockApi = document.getElementById("btn-save-stock-api");
if (btnSaveStockApi) {
  btnSaveStockApi.addEventListener("click", async () => {
    const msgEl = document.getElementById("stock-api-msg");
    if (msgEl) { msgEl.style.color = "#52525b"; msgEl.textContent = "Guardando Stock..."; }
    try {
      const stock_api_url = (document.getElementById("stock-global-url")?.value || "").trim();
      const stock_api_key = (document.getElementById("stock-global-key")?.value || "").trim();
      const res = await fetch("/api/pnl/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stock_api_url, stock_api_key }),
      });
      if (!res.ok) {
        if (msgEl) { msgEl.style.color = "#991b1b"; msgEl.textContent = "No se pudo guardar."; }
        return;
      }
      if (msgEl) { msgEl.style.color = "#166534"; msgEl.textContent = "✓ API de Stock guardada y sincronizada a todas las TVs."; }
    } catch {
      if (msgEl) { msgEl.style.color = "#991b1b"; msgEl.textContent = "Error de conexión."; }
    }
  });
}

const btnTestStockApi = document.getElementById("btn-test-stock-api");
if (btnTestStockApi) {
  btnTestStockApi.addEventListener("click", async () => {
    const msgEl = document.getElementById("stock-api-msg");
    if (msgEl) { msgEl.style.color = "#52525b"; msgEl.textContent = "Probando conexión..."; }
    try {
      const res = await fetch("/api/stock/test", { method: "POST" });
      const d = await res.json();
      if (res.ok && d.connected) {
        if (msgEl) {
          msgEl.style.color = "#166534";
          msgEl.textContent = `✓ Conectado (${d.working_base || "LAN"}) · Agencia Textil: ${d.agencia_count} · BACKSTER: ${d.backster_count}`;
        }
      } else if (msgEl) {
        msgEl.style.color = "#991b1b";
        msgEl.textContent = "Sin respuesta de la API de Stock.";
      }
    } catch {
      if (msgEl) { msgEl.style.color = "#991b1b"; msgEl.textContent = "Error probando conexión."; }
    }
  });
}

const btnSavePnlApi = document.getElementById("btn-save-pnl-api");
if (btnSavePnlApi) {
  btnSavePnlApi.addEventListener("click", async () => {
    const msgEl = document.getElementById("pnl-api-msg");
    msgEl.style.color = "#52525b";
    msgEl.textContent = "Guardando...";
    try {
      const res = await fetch("/api/pnl/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          companies: pnlCompaniesDraft,
          poll_interval: 3,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        msgEl.style.color = "#991b1b";
        msgEl.textContent = d.detail || "Error guardando.";
        return;
      }
      if (d.last_error) {
        msgEl.style.color = "#991b1b";
        msgEl.textContent = `Guardado (API: ${d.last_error})`;
      } else {
        msgEl.style.color = "#166534";
        msgEl.textContent = d.matched_count ? `✓ Conectado (${d.matched_count} registros)` : "✓ Empresas guardadas";
      }
    } catch {
      msgEl.style.color = "#991b1b";
      msgEl.textContent = "Error de conexión.";
    }
  });
}

let admMyApisDraft = [];

function getAdminOwnPcId() {
  return (localAppState && localAppState.pc_info && localAppState.pc_info.hostname)
    ? String(localAppState.pc_info.hostname).toLowerCase()
    : "";
}

function renderAdminOwnApis() {
  const listEl = document.getElementById("adm-my-apis-list");
  if (!listEl) return;
  listEl.innerHTML = "";
  if (!admMyApisDraft.length) {
    listEl.innerHTML = `<div style="font-size:0.82rem;color:#71717a;">Sin APIs propias configuradas.</div>`;
    return;
  }
  admMyApisDraft.forEach((comp, idx) => {
    const box = document.createElement("div");
    box.className = "stat-card";
    box.style.display = "flex";
    box.style.flexDirection = "column";
    box.style.gap = "6px";
    box.innerHTML = `
      <div style="display:flex;align-items:center;gap:6px;">
        <input type="text" class="modal-input" data-amf="name" placeholder="Nombre empresa" value="${escapeHtml(comp.name || "")}" style="flex:1;" />
        <button type="button" class="btn-mini btn-coral" data-amdel="${idx}">Quitar</button>
      </div>
      <input type="text" class="modal-input" data-amf="api_url" placeholder="http://192.168.0.50:7878/api/metrics/agencia" value="${escapeHtml(comp.api_url || "")}" />
      <input type="password" class="modal-input" data-amf="api_key" placeholder="Token / API Key (opcional)" value="${escapeHtml(comp.api_key || "")}" />
    `;
    box.querySelectorAll("[data-amf]").forEach((inp) => {
      inp.addEventListener("input", () => { admMyApisDraft[idx][inp.dataset.amf] = inp.value; });
    });
    box.querySelector("[data-amdel]").addEventListener("click", () => {
      admMyApisDraft.splice(idx, 1);
      renderAdminOwnApis();
    });
    listEl.appendChild(box);
  });
}

async function loadAdminOwnApis() {
  try {
    const pid = getAdminOwnPcId();
    const res = await fetch(`/api/my-device/pnl-apis${pid ? `?pc_id=${encodeURIComponent(pid)}` : ""}`);
    if (!res.ok) return;
    const d = await res.json();
    const chk = document.getElementById("adm-my-pnl-enabled");
    if (chk) chk.checked = d.pnl_enabled !== false;
    admMyApisDraft = Array.isArray(d.apis) ? d.apis.map((a) => ({ ...a })) : [];
    renderAdminOwnApis();
  } catch {}
}

document.getElementById("btn-adm-my-add")?.addEventListener("click", () => {
  admMyApisDraft.push({ id: `api-${Date.now()}`, name: `Empresa ${admMyApisDraft.length + 1}`, api_url: "", api_key: "" });
  renderAdminOwnApis();
});

document.getElementById("btn-adm-my-preset")?.addEventListener("click", () => {
  const srvIp = (document.getElementById("cfg-server-ip")?.textContent || "").trim();
  const host = srvIp && srvIp !== "--" ? srvIp : "127.0.0.1";
  admMyApisDraft = [
    { id: "agencia", name: "Agencia Textil", api_url: `http://${host}:7878/api/metrics/agencia`, api_key: "" },
    { id: "backster", name: "BACKSTER", api_url: `http://${host}:7878/api/metrics/backster`, api_key: "" },
  ];
  renderAdminOwnApis();
});

document.getElementById("btn-adm-my-save")?.addEventListener("click", async () => {
  const msgEl = document.getElementById("adm-my-apis-msg");
  if (msgEl) { msgEl.style.color = "#52525b"; msgEl.textContent = "Guardando..."; }
  try {
    const res = await fetch("/api/my-device/pnl-apis", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pc_id: getAdminOwnPcId(),
        pnl_enabled: Boolean(document.getElementById("adm-my-pnl-enabled")?.checked),
        apis: admMyApisDraft.filter((a) => String(a.api_url || "").trim()),
      }),
    });
    if (msgEl) {
      msgEl.style.color = res.ok ? "#166534" : "#991b1b";
      msgEl.textContent = res.ok ? "✓ Mis APIs guardadas" : "Error guardando.";
    }
  } catch {
    if (msgEl) { msgEl.style.color = "#991b1b"; msgEl.textContent = "Error de conexión."; }
  }
});

// ====== ACTUALIZACIONES EN RED LOCAL (PC, TV, MÓVIL) ======
let pendingUploadTarget = "pc";

function renderUpdateStatus(data) {
  if (!data) return;
  const svEl = document.getElementById("upd-server-ver");
  if (svEl && data.server_version) svEl.textContent = `v${data.server_version}`;
  const verInp = document.getElementById("upd-ver-input");
  if (verInp && data.server_version && !verInp.value.trim()) {
    verInp.value = data.server_version;
    verInp.placeholder = `Versión a publicar (ej. ${data.server_version})`;
  }
  const t = data.targets || {};
  const fmt = (label, info) => {
    if (!info || !info.available) return `${label}: Sin archivo`;
    const mb = (Number(info.size || 0) / (1024 * 1024)).toFixed(1);
    const src = info.source === "github" ? "GitHub" : "LAN";
    return `${label}: v${info.version} (${mb} MB · ${src})`;
  };
  const sPc = document.getElementById("upd-status-pc");
  const sTv = document.getElementById("upd-status-tv");
  const sMob = document.getElementById("upd-status-mobile");
  if (sPc) sPc.textContent = fmt("PC (.exe)", t.pc);
  if (sTv) sTv.textContent = fmt("TV (.apk)", t.tv);
  if (sMob) sMob.textContent = fmt("Celular (.apk)", t.mobile);
}

async function loadUpdateStatus(force = false) {
  try {
    const res = await fetch(force ? "/api/update/latest?force=1" : "/api/update/latest");
    if (res.ok) renderUpdateStatus(await res.json());
  } catch {}
}

async function checkAdminLocalUpdate(force = false) {
  try {
    const res = await fetch(force ? `${LOCAL_API}/api/local/check-update?force=1` : `${LOCAL_API}/api/local/check-update`);
    if (!res.ok) return;
    const u = await res.json();
    const banner = document.getElementById("adm-update-banner");
    const txt = document.getElementById("adm-update-text");
    const canShow = u && u.ok && u.update_available && (!u.is_host || u.source === "github");
    if (banner && canShow) {
      const originLbl = u.source === "github" ? "GitHub" : "la PC madre";
      if (txt) txt.textContent = `Nueva versión disponible en ${originLbl} (v${u.remote_version})`;
      banner.style.display = "flex";
    } else if (banner) {
      banner.style.display = "none";
    }
  } catch {}
}

const updFileInput = document.getElementById("upd-file-input");
function triggerUpdateUpload(target, acceptExt) {
  pendingUploadTarget = target;
  if (!updFileInput) return;
  updFileInput.accept = acceptExt;
  updFileInput.value = "";
  updFileInput.click();
}
document.getElementById("btn-upd-pc")?.addEventListener("click", () => triggerUpdateUpload("pc", ".exe"));
document.getElementById("btn-upd-tv")?.addEventListener("click", () => triggerUpdateUpload("tv", ".apk"));
document.getElementById("btn-upd-mobile")?.addEventListener("click", () => triggerUpdateUpload("mobile", ".apk"));

updFileInput?.addEventListener("change", async () => {
  const file = updFileInput.files && updFileInput.files[0];
  if (!file) return;
  const ver = (document.getElementById("upd-ver-input")?.value || "").trim();
  setSrvMsg("upd-msg", `Subiendo ${file.name}...`);
  try {
    const headers = { "Content-Type": "application/octet-stream" };
    if (ver) headers["X-Update-Version"] = ver;
    const res = await fetch(`/api/update/upload/${encodeURIComponent(pendingUploadTarget)}`, {
      method: "POST",
      headers,
      body: file,
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      setSrvMsg("upd-msg", d.detail || "No se pudo subir el archivo.", false);
      return;
    }
    renderUpdateStatus(d);
    setSrvMsg("upd-msg", `✓ Publicado v${d.version} (${pendingUploadTarget.toUpperCase()}) y notificado en red.`, true);
  } catch {
    setSrvMsg("upd-msg", "Error de conexión subiendo el archivo.", false);
  }
});

document.getElementById("btn-upd-notify")?.addEventListener("click", async () => {
  setSrvMsg("upd-msg", "Notificando a los equipos...");
  try {
    const res = await fetch("/api/update/notify", { method: "POST" });
    const d = await res.json().catch(() => ({}));
    if (res.ok) {
      setSrvMsg("upd-msg", `✓ Aviso enviado (${d.notified_agents || 0} PCs, ${d.notified_tvs || 0} TVs).`, true);
    } else {
      setSrvMsg("upd-msg", d.detail || "Error al notificar.", false);
    }
  } catch {
    setSrvMsg("upd-msg", "Error de conexión.", false);
  }
});

document.getElementById("btn-upd-sync-gh")?.addEventListener("click", async () => {
  setSrvMsg("upd-msg", "Descargando último Release desde GitHub...");
  try {
    const res = await fetch("/api/update/sync-github", { method: "POST" });
    const d = await res.json().catch(() => ({}));
    if (res.ok) {
      renderUpdateStatus(d);
      setSrvMsg("upd-msg", `✓ Sincronizado v${d.version} desde GitHub (${(d.synced || []).join(", ").toUpperCase()}) y notificado en LAN.`, true);
    } else {
      setSrvMsg("upd-msg", d.detail || "No se pudo sincronizar desde GitHub.", false);
    }
  } catch {
    setSrvMsg("upd-msg", "Error de conexión con GitHub.", false);
  }
});

document.getElementById("btn-adm-check-update")?.addEventListener("click", async () => {
  setSrvMsg("upd-msg", "Buscando actualizaciones (LAN y GitHub)...");
  await loadUpdateStatus(true);
  try {
    const res = await fetch(`${LOCAL_API}/api/local/check-update?force=1`);
    if (!res.ok) {
      setSrvMsg("upd-msg", "No se pudo consultar la versión local.", false);
      return;
    }
    const u = await res.json();
    const banner = document.getElementById("adm-update-banner");
    const txt = document.getElementById("adm-update-text");
    const canShow = u && u.ok && u.update_available && (!u.is_host || u.source === "github");
    if (canShow) {
      const originLbl = u.source === "github" ? "GitHub" : "la PC madre";
      if (txt) txt.textContent = `Nueva versión disponible en ${originLbl} (v${u.remote_version})`;
      if (banner) banner.style.display = "flex";
      setSrvMsg("upd-msg", `Nueva versión disponible en ${originLbl}: v${u.remote_version} (actual v${u.local_version}).`, true);
    } else if (u && u.ok) {
      setSrvMsg("upd-msg", `✓ Estás actualizado (v${u.local_version}).`, true);
    } else {
      setSrvMsg("upd-msg", "No se pudo verificar.", false);
    }
  } catch {
    setSrvMsg("upd-msg", "No se pudo consultar la app local.", false);
  }
});

document.getElementById("btn-adm-apply-update")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = "Actualizando...";
  try {
    await fetch(`${LOCAL_API}/api/local/apply-update`, { method: "POST" });
  } catch {
    btn.disabled = false;
    btn.textContent = "Reintentar";
  }
});

initSession();
