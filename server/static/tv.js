(() => {
  "use strict";

  const gridEl = document.getElementById("tv-grid");
  const emptyEl = document.getElementById("empty-state");
  const emptyTitleEl = document.getElementById("empty-title-text");
  const connIndicator = document.getElementById("conn-indicator");
  const clockEl = document.getElementById("tv-clock");
  const pageBadgeEl = document.getElementById("tv-page-badge");
  const hintPillEl = document.getElementById("tv-hint-pill");

  const focusBar = document.getElementById("focus-bar");
  const focusProgress = document.getElementById("focus-progress");
  const focusBadge = document.getElementById("focus-badge");
  const focusName = document.getElementById("focus-name");
  const focusTimer = document.getElementById("focus-timer");

  const drawerEl = document.getElementById("tv-drawer");
  const drawerBackdrop = document.getElementById("tv-drawer-backdrop");
  const drawerControls = Array.from(drawerEl.querySelectorAll(".tv-drawer-focusable"));
  const drawerCodeInput = document.getElementById("tv-drawer-code-input");
  const drawerNameInput = document.getElementById("tv-drawer-name-input");
  const drawerCodeApply = document.getElementById("tv-drawer-code-apply");
  const drawerPairStatus = document.getElementById("tv-drawer-pair-status");
  const drawerMsg = document.getElementById("tv-drawer-msg");
  let autoOpenedForPair = false;

  const PER_VIEW_OPTIONS = [0, 1, 2, 4, 6, 9];
  const TIMEOUT_OPTIONS = [15, 60, 180, 300];
  const PINNED_SAFETY_SEC = 600; // 10 min de seguridad si se olvida fijada

  const pcMap = new Map();
  let companyBoards = [];
  let companyMap = new Map();
  let tvConfig = {
    mode: "grid",
    focused_pc_id: null,
    hidden_pcs: [],
    fit_mode: "contain",
    focus_until: null,
    focus_pinned: false,
    only_online: false,
    audio_pc_id: null,
    screen_order: [],
    show_company_screens: true,
    tv_overrides: {},
    auto_return_seconds: 15,
  };
  let tvSession = {
    paired: true,
    tv_id: "",
    screens_per_view: 0,
    pc_ids: [],
    fit_mode: "contain",
    show_pnl: true,
    focus_timeout_sec: 15,
    port: window.location.port || "8080",
  };

  function getTvToken() {
    try {
      const params = new URLSearchParams(window.location.search);
      const qTok = (params.get("token") || "").trim();
      if (qTok) {
        sessionStorage.setItem("thalix_tv_token", qTok);
        return qTok;
      }
    } catch (_) {}
    try {
      const sTok = (sessionStorage.getItem("thalix_tv_token") || "").trim();
      if (sTok) return sTok;
    } catch (_) {}
    if (window.ThalixAndroidTV && typeof window.ThalixAndroidTV.getTvToken === "function") {
      try {
        const nTok = String(window.ThalixAndroidTV.getTvToken() || "").trim();
        if (nTok) {
          try { sessionStorage.setItem("thalix_tv_token", nTok); } catch (_) {}
          return nTok;
        }
      } catch (_) {}
    }
    try {
      const lTok = (localStorage.getItem("thalix_tv_token") || "").trim();
      if (lTok) return lTok;
    } catch (_) {}
    return "";
  }

  function tvHeaders(extra = {}) {
    const h = Object.assign({}, extra);
    const tok = getTvToken();
    if (tok) h["X-TV-Token"] = tok;
    return h;
  }

  function clearStoredTvTokens() {
    try {
      sessionStorage.removeItem("thalix_tv_token");
      localStorage.removeItem("thalix_tv_token");
      localStorage.removeItem("thalix_tv_remember");
      localStorage.removeItem("thalix_tv_user");
      localStorage.removeItem("thalix_tv_pass");
      localStorage.removeItem("thalix_tv_name");
    } catch (_) {}
    if (window.ThalixAndroidTV && typeof window.ThalixAndroidTV.clearTvCredentials === "function") {
      try { window.ThalixAndroidTV.clearTvCredentials(); } catch (_) {}
    }
  }

  let currentPage = 0;
  let selectedIdx = 0;
  let lastCols = 1;
  let lastRenderedKey = "";
  let topBarFocused = false;
  let localFocus = { pcId: null, until: 0, totalSec: 15, pinned: false, timer: null };
  let drawerOpen = false;
  let drawerIdx = 0;
  let ws = null;
  let reconnectTimer = null;
  let pingTimer = null;
  let countdownTimer = null;

  function updateClock() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    clockEl.textContent = `${hh}:${mm}:${ss}`;
  }
  updateClock();
  setInterval(updateClock, 1000);

  function frameDataUrl(base64Data, fmt) {
    const safeFmt = fmt === "webp" || fmt === "png" ? fmt : "jpeg";
    return `data:image/${safeFmt};base64,${base64Data}`;
  }

  function formatDurationLabel(sec) {
    const s = Number(sec || 15);
    if (s >= 60) return `${Math.round(s / 60)} min`;
    return `${s} s`;
  }

  function buildSparkSvg(series, deltaPct, status = "") {
    const pts = Array.isArray(series) ? series.map(Number).filter(Number.isFinite) : [];
    if (pts.length < 2) return "";
    const min = Math.min(...pts);
    const max = Math.max(...pts);
    const span = max - min;
    const w = 44;
    const h = 15;
    const coords = pts.map((v, i) => {
      const x = (i / (pts.length - 1)) * w;
      const y = span < 1e-6 ? h / 2 : h - 2 - ((v - min) / span) * (h - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(" ");
    const st = status || (Number(deltaPct) > 0 ? "pos" : (Number(deltaPct) < 0 ? "neg" : "neu"));
    const color = st === "pos" ? "#22c55e" : (st === "neg" ? "#ef4444" : "#a1a1aa");
    return `<svg class="tv-pnl-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline fill="none" stroke="${color}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" points="${coords}"/></svg>`;
  }

  function buildDualPnlHtml(pnl) {
    if (tvSession.show_pnl === false || !pnl || pnl.enabled === false) return "";
    const list = Array.isArray(pnl.companies) && pnl.companies.length > 0 ? pnl.companies : [];
    if (!list.length) {
      return `<span class="tv-pnl-item"><span class="tv-pnl-neu-dash"></span><span class="tv-pnl-pct neu">Neutro</span></span>`;
    }
    return list.map((c) => {
      const tag = String(c.name || "E").replace(/[<>&"]/g, "");
      const pts = Array.isArray(c.series) ? c.series : [];
      const isNeutral = Boolean(c.neutral) || c.waiting || c.source === "unlinked" || c.source === "empty" || pts.length < 2;
      if (isNeutral) {
        return `<span class="tv-pnl-item"><span class="tv-pnl-tag">${tag}</span><span class="tv-pnl-neu-dash"></span><span class="tv-pnl-pct neu">${c.waiting ? "Sin datos" : "Neutro"}</span></span>`;
      }
      const d = Number(c.delta_pct || 0);
      const st = c.status || (d > 0 ? "pos" : (d < 0 ? "neg" : "neu"));
      const sign = d > 0 ? "+" : "";
      return `<span class="tv-pnl-item"><span class="tv-pnl-tag">${tag}</span>${buildSparkSvg(pts, d, st)}<span class="tv-pnl-pct ${st}">${sign}${d}%</span></span>`;
    }).join("");
  }

  function getAllowedPcs() {
    const hiddenSet = new Set(tvConfig.hidden_pcs || []);
    const keyPcFilter = Array.isArray(tvSession.pc_ids) && tvSession.pc_ids.length > 0 ? new Set(tvSession.pc_ids) : null;
    const pcsAllowed = Array.from(pcMap.values()).filter((p) => {
      if (p.status !== "accepted") return false;
      if (tvConfig.only_online && !p.online) return false;
      if (hiddenSet.has(p.pc_id)) return false;
      if (keyPcFilter && !keyPcFilter.has(p.pc_id)) return false;
      return true;
    });
    const visibleBoards = (companyBoards || []).filter((b) => !hiddenSet.has(b.screen_id));
    if (window.ThalixBoards && typeof window.ThalixBoards.orderScreens === "function") {
      return window.ThalixBoards.orderScreens(visibleBoards, pcsAllowed, tvConfig).map((item) =>
        item.kind === "company"
          ? { pc_id: item.id, name: item.name, _isCompany: true, board: item.board, online: true, status: "accepted" }
          : item.pc
      );
    }
    return pcsAllowed;
  }

  function hasScreenId(id) {
    return Boolean(id && (pcMap.has(id) || companyMap.has(id)));
  }

  function getScreenById(id) {
    if (!id) return null;
    if (companyMap.has(id)) {
      const b = companyMap.get(id);
      return { pc_id: b.screen_id, name: b.name, _isCompany: true, board: b, online: true, status: "accepted" };
    }
    return pcMap.get(id) || null;
  }

  function getActiveFocus() {
    const myTvId = tvSession.tv_id || "";
    const overrides = tvConfig.tv_overrides || {};
    const ov = myTvId && overrides[myTvId] ? overrides[myTvId] : null;
    if (ov) {
      if (ov.mode === "focus" && ov.focused_pc_id && hasScreenId(ov.focused_pc_id)) {
        return {
          pcId: ov.focused_pc_id,
          until: ov.focus_pinned ? null : Number(ov.focus_until || 0),
          totalSec: ov.focus_pinned ? 0 : Number(tvConfig.auto_return_seconds || 15),
          pinned: Boolean(ov.focus_pinned),
          adminPinned: Boolean(ov.focus_pinned),
        };
      }
      // ov.mode === "grid": esta TV fue soltada explícitamente del enfoque global
    } else if (tvConfig.mode === "focus" && tvConfig.focused_pc_id && hasScreenId(tvConfig.focused_pc_id)) {
      return {
        pcId: tvConfig.focused_pc_id,
        until: tvConfig.focus_pinned ? null : Number(tvConfig.focus_until || 0),
        totalSec: tvConfig.focus_pinned ? 0 : Number(tvConfig.auto_return_seconds || 15),
        pinned: Boolean(tvConfig.focus_pinned),
        adminPinned: Boolean(tvConfig.focus_pinned),
      };
    }
    if (localFocus.pcId && (localFocus.pinned || localFocus.until > Date.now() / 1000) && hasScreenId(localFocus.pcId)) {
      return { pcId: localFocus.pcId, until: localFocus.pinned ? null : localFocus.until, totalSec: localFocus.totalSec, pinned: localFocus.pinned, adminPinned: false };
    }
    return null;
  }

  function clearLocalFocus() {
    if (localFocus.timer) clearTimeout(localFocus.timer);
    localFocus = { pcId: null, until: 0, totalSec: 15, pinned: false, timer: null };
  }

  function setLocalFocus(pcId, pinned = false) {
    clearLocalFocus();
    if (!pcId) {
      renderGrid(true);
      updateFocusCountdown();
      return;
    }
    localFocus.pcId = pcId;
    localFocus.pinned = Boolean(pinned);
    if (pinned) {
      // Fija permanente: no tiene temporizador ni se quita hasta que el usuario la desfije
      localFocus.totalSec = 0;
      localFocus.until = 0;
      localFocus.timer = null;
    } else {
      const sec = Number(tvSession.focus_timeout_sec || 15);
      localFocus.totalSec = sec;
      localFocus.until = Date.now() / 1000 + sec;
      localFocus.timer = setTimeout(() => {
        clearLocalFocus();
        renderGrid(true);
        updateFocusCountdown();
      }, sec * 1000);
    }
    renderGrid(true);
    updateFocusCountdown();
  }

  function computeGrid(count) {
    if (count <= 1) return [1, 1];
    let bestCols = 1;
    let bestRows = count;
    let bestScore = Infinity;
    const stageH = Math.max(1, window.innerHeight - 34);
    for (let cols = 1; cols <= count; cols++) {
      const rows = Math.ceil(count / cols);
      const cellRatio = (window.innerWidth / cols) / Math.max(1, stageH / rows);
      const dist = Math.abs(Math.log(cellRatio / (16 / 9)));
      const emptyCells = cols * rows - count;
      const score = dist + emptyCells * 0.22;
      if (score < bestScore) {
        bestScore = score;
        bestCols = cols;
        bestRows = rows;
      }
    }
    return [bestCols, bestRows];
  }

  function getVisibleSlice() {
    const allowed = getAllowedPcs();
    const activeFocus = getActiveFocus();
    if (activeFocus) {
      const fItem = getScreenById(activeFocus.pcId);
      if (fItem) return { items: [fItem], totalPages: 1, isFocus: true, all: allowed };
    }
    const perView = Number(tvSession.screens_per_view || 0);
    if (perView <= 0 || allowed.length <= perView) {
      currentPage = 0;
      return { items: allowed, totalPages: 1, isFocus: false, all: allowed };
    }
    const totalPages = Math.max(1, Math.ceil(allowed.length / perView));
    if (currentPage >= totalPages) currentPage = totalPages - 1;
    if (currentPage < 0) currentPage = 0;
    const start = currentPage * perView;
    return {
      items: allowed.slice(start, start + perView),
      totalPages,
      isFocus: false,
      all: allowed,
    };
  }

  function highlightSelectedTile() {
    hintPillEl.classList.toggle("tv-pill-focused", !drawerOpen && topBarFocused);
    const tiles = Array.from(gridEl.querySelectorAll(".tv-tile"));
    if (!tiles.length) return;
    if (selectedIdx >= tiles.length) selectedIdx = tiles.length - 1;
    if (selectedIdx < 0) selectedIdx = 0;
    tiles.forEach((t, i) => t.classList.toggle("tv-focused", !drawerOpen && !topBarFocused && i === selectedIdx));
  }

  function updateTileMetaInPlace(pc) {
    const tile = gridEl.querySelector(`.tv-tile[data-pc-id="${CSS.escape(pc.pc_id)}"]`);
    if (!tile) return false;
    if (pc._isCompany) {
      const isFocus = Boolean(getActiveFocus());
      if (window.ThalixBoards) {
        tile.innerHTML = window.ThalixBoards.renderBoardHtml(pc.board, !isFocus);
      }
      return true;
    }
    const dot = tile.querySelector(".dot");
    if (dot) dot.className = `dot ${pc.online ? "dot-green" : "dot-red"}`;
    const nameSpan = tile.querySelector(".tv-tile-name");
    if (nameSpan) nameSpan.textContent = pc.name;
    const ph = tile.querySelector(".tv-tile-ph");
    if (ph) {
      ph.textContent = pc.online ? "Esperando imagen…" : "Sin conexión";
      ph.hidden = Boolean(pc.frame) || Boolean(window.ThalixWebRTC && window.ThalixWebRTC.isConnected(pc.pc_id));
    }
    const pnlBox = tile.querySelector(".tv-pnl-box");
    if (pnlBox) pnlBox.innerHTML = buildDualPnlHtml(pc.pnl);
    if (window.ThalixWebRTC) {
      if (pc.online && pc.webrtc_ready) {
        const nextSess = Number(pc.sfu_session || 0);
        if (!window.ThalixWebRTC.hasPeer(pc.pc_id) || (nextSess > 0 && window.ThalixWebRTC.getSession(pc.pc_id) !== nextSess)) {
          const vid = tile.querySelector("video.webrtc-video");
          if (vid) {
            window.ThalixWebRTC.attach(pc.pc_id, vid, tvConfig.audio_pc_id === pc.pc_id && !tvLocalMuted, nextSess);
          }
        }
      } else {
        if (window.ThalixWebRTC.hasPeer(pc.pc_id)) {
          window.ThalixWebRTC.detach(pc.pc_id);
        }
      }
    }
    return true;
  }

  function renderGrid(force = false) {
    const { items: visible, totalPages, isFocus } = getVisibleSlice();
    const effFit = tvSession.fit_mode || tvConfig.fit_mode || "contain";
    gridEl.classList.toggle("fit-cover", effFit === "cover");

    if (totalPages > 1 && !isFocus) {
      pageBadgeEl.textContent = `${currentPage + 1} / ${totalPages}`;
      pageBadgeEl.hidden = false;
    } else {
      pageBadgeEl.hidden = true;
    }

    if (tvSession.paired === false) {
      lastRenderedKey = "";
      gridEl.innerHTML = "";
      emptyTitleEl.textContent = "Ingresa la Clave de conexión en Ajustes TV";
      emptyEl.hidden = false;
      if (!autoOpenedForPair && !drawerOpen) {
        autoOpenedForPair = true;
        openDrawer();
      }
      return;
    }

    if (visible.length === 0) {
      lastRenderedKey = "";
      gridEl.innerHTML = "";
      emptyTitleEl.textContent = pcMap.size === 0 ? "Sin equipos registrados" : "Equipos ocultos";
      emptyEl.hidden = false;
      highlightSelectedTile();
      return;
    }
    emptyEl.hidden = true;

    const renderKey = `${visible.map((p) => p.pc_id).join(",")}|${tvSession.show_pnl}|${window.innerWidth}x${window.innerHeight}`;
    if (!force && renderKey === lastRenderedKey) {
      visible.forEach(updateTileMetaInPlace);
      highlightSelectedTile();
      return;
    }
    lastRenderedKey = renderKey;

    const [cols, rows] = computeGrid(visible.length);
    lastCols = cols;
    gridEl.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    gridEl.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;

    gridEl.innerHTML = "";
    visible.forEach((pc, idx) => {
      const tile = document.createElement("div");
      tile.className = pc._isCompany ? "tv-tile tv-tile-company" : "tv-tile";
      tile.dataset.pcId = pc.pc_id;

      if (pc._isCompany) {
        if (window.ThalixBoards) {
          tile.innerHTML = window.ThalixBoards.renderBoardHtml(pc.board, !isFocus);
        }
      } else {
        const img = document.createElement("img");
        img.dataset.pcId = pc.pc_id;
        img.alt = pc.name;
        if (pc.frame) {
          img.src = frameDataUrl(pc.frame, pc.frame_format);
        } else {
          img.style.display = "none";
        }
        tile.appendChild(img);

        const vid = document.createElement("video");
        vid.className = "webrtc-video";
        vid.autoplay = true;
        vid.playsInline = true;
        vid.muted = !(tvConfig.audio_pc_id === pc.pc_id && !tvLocalMuted);
        tile.appendChild(vid);
        if (pc.webrtc_ready && window.ThalixWebRTC) {
          window.ThalixWebRTC.attach(pc.pc_id, vid, tvConfig.audio_pc_id === pc.pc_id && !tvLocalMuted, Number(pc.sfu_session || 0));
        }

        const ph = document.createElement("div");
        ph.className = "tv-tile-ph";
        ph.textContent = pc.online ? "Esperando imagen…" : "Sin conexión";
        ph.hidden = Boolean(pc.frame);
        tile.appendChild(ph);

        const bar = document.createElement("div");
        bar.className = "tv-tile-bar";

        const nameWrap = document.createElement("div");
        nameWrap.className = "tv-tile-name-wrap";
        const dot = document.createElement("span");
        dot.className = `dot ${pc.online ? "dot-green" : "dot-red"}`;
        const nameSpan = document.createElement("span");
        nameSpan.className = "tv-tile-name";
        nameSpan.textContent = pc.name;
        nameWrap.append(dot, nameSpan);
        bar.appendChild(nameWrap);

        const pnlBox = document.createElement("div");
        pnlBox.className = "tv-pnl-box";
        pnlBox.innerHTML = buildDualPnlHtml(pc.pnl);
        bar.appendChild(pnlBox);

        tile.appendChild(bar);
      }

      tile.addEventListener("click", () => {
        topBarFocused = false;
        selectedIdx = idx;
        if (localFocus.pcId === pc.pc_id) {
          if (!localFocus.pinned) setLocalFocus(pc.pc_id, true);
          else clearLocalFocus(), renderGrid(true), updateFocusCountdown();
        } else {
          setLocalFocus(pc.pc_id, false);
        }
      });

      gridEl.appendChild(tile);
    });

    const canUseNative = Boolean(
      isFocus &&
      visible.length === 1 &&
      !visible[0]._isCompany &&
      visible[0].online &&
      visible[0].webrtc_ready &&
      window.ThalixAndroidTV &&
      typeof window.ThalixAndroidTV.startNativeStream === "function"
    );

    if (canUseNative) {
      const targetPc = visible[0];
      const audioOn = tvConfig.audio_pc_id === targetPc.pc_id && !tvLocalMuted;
      if (window.ThalixWebRTC) {
        window.ThalixWebRTC.sync([]);
      }
      window.ThalixAndroidTV.startNativeStream(
        window.location.hostname,
        8085,
        targetPc.pc_id,
        targetPc.name || targetPc.pc_id,
        audioOn
      );
    } else {
      if (window.ThalixAndroidTV && typeof window.ThalixAndroidTV.stopNativeStream === "function") {
        window.ThalixAndroidTV.stopNativeStream();
      }
      if (window.ThalixWebRTC) {
        const rtcVisible = visible.filter((p) => !p._isCompany && p.online && p.webrtc_ready);
        window.ThalixWebRTC.sync(rtcVisible.map((p) => p.pc_id));
        rtcVisible.forEach((p) => {
          if (!window.ThalixWebRTC.hasPeer(p.pc_id)) {
            const tile = gridEl.querySelector(`.tv-tile[data-pc-id="${CSS.escape(p.pc_id)}"]`);
            const vid = tile && tile.querySelector("video.webrtc-video");
            if (vid) {
              window.ThalixWebRTC.attach(p.pc_id, vid, tvConfig.audio_pc_id === p.pc_id && !tvLocalMuted, Number(p.sfu_session || 0));
            }
          }
        });
        window.ThalixWebRTC.setAudioTarget(tvConfig.audio_pc_id, tvLocalMuted);
      }
    }

    highlightSelectedTile();
  }

  window.__thalixNativeBack = () => {
    if (localFocus.pcId) {
      clearLocalFocus();
      renderGrid(true);
      updateFocusCountdown();
    }
  };

  function updateFocusCountdown() {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
    const active = getActiveFocus();
    if (!active) {
      focusBar.hidden = true;
      focusBadge.hidden = true;
      return;
    }
    const pc = getScreenById(active.pcId);
    if (active.pinned) {
      focusName.textContent = `${pc ? pc.name : active.pcId} · FIJA (Prioridad)`;
      focusTimer.textContent = active.adminPinned ? "Fijada por Admin" : "OK / Atrás: Desfijar";
      focusProgress.style.transform = "scaleX(1)";
      focusBar.hidden = false;
      focusBadge.hidden = false;
      return;
    }
    if (!active.until) {
      focusBar.hidden = true;
      focusBadge.hidden = true;
      return;
    }
    const total = Math.max(1, Number(active.totalSec || 15));
    focusName.textContent = `${pc ? pc.name : active.pcId} · OK: Fijar`;
    focusBar.hidden = false;
    focusBadge.hidden = false;

    const tick = () => {
      const rem = Math.max(0, Number(active.until) - Date.now() / 1000);
      const mins = Math.floor(rem / 60);
      const secs = Math.ceil(rem % 60);
      focusTimer.textContent = mins > 0 ? `${mins}m ${String(secs % 60).padStart(2, "0")}s` : `${Math.ceil(rem)} s`;
      focusProgress.style.transform = `scaleX(${Math.max(0, Math.min(1, rem / total))})`;
      if (rem <= 0 && countdownTimer) {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }
    };
    tick();
    countdownTimer = setInterval(tick, 250);
  }

  function updateFrameInPlace(pcId, b64, fmt) {
    const pc = pcMap.get(pcId);
    if (pc) {
      pc.frame = b64;
      pc.frame_format = fmt;
      pc.online = true;
    }
    const img = gridEl.querySelector(`img[data-pc-id="${CSS.escape(pcId)}"]`);
    if (img) {
      img.src = frameDataUrl(b64, fmt);
      img.style.display = "block";
      const ph = img.parentElement.querySelector(".tv-tile-ph");
      if (ph) ph.hidden = true;
    }
  }

  // ---------- PANEL IZQUIERDO DE AJUSTES ----------
  function focusDrawerIndex(idx) {
    if (!drawerControls.length) return;
    drawerIdx = ((idx % drawerControls.length) + drawerControls.length) % drawerControls.length;
    drawerControls.forEach((el, i) => el.classList.toggle("focused", drawerOpen && i === drawerIdx));
    const target = drawerControls[drawerIdx];
    if (drawerOpen && target) {
      try {
        target.focus();
        target.scrollIntoView({ block: "nearest" });
      } catch (_) {}
    }
  }

  let tvLocalMuted = false;
  let audioCtx = null;
  let nextAudioAt = 0;

  function ensureAudioCtx() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) audioCtx = new AC();
    }
    if (audioCtx && audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playPcm16Audio(b64, sampleRate = 16000) {
    if (tvLocalMuted || !b64) return;
    const ctx = ensureAudioCtx();
    if (!ctx) return;
    try {
      const bin = atob(b64);
      const len = bin.length >> 1;
      if (len <= 0) return;
      const f32 = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        let s = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
        if (s >= 0x8000) s -= 0x10000;
        f32[i] = s / 32768;
      }
      const buf = ctx.createBuffer(1, len, sampleRate || 16000);
      buf.getChannelData(0).set(f32);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      const now = ctx.currentTime;
      if (nextAudioAt < now || nextAudioAt - now > 0.18) {
        nextAudioAt = now + 0.03;
      }
      src.start(nextAudioAt);
      nextAudioAt += buf.duration;
    } catch (_) {}
  }

  function syncAudioPillUI() {
    const pill = document.getElementById("tv-audio-pill");
    const val = document.getElementById("tv-val-audio");
    if (val) val.textContent = tvLocalMuted ? "Silenciado" : "Activo";
    if (!pill) return;
    const aid = tvConfig.audio_pc_id;
    if (aid && !tvLocalMuted) {
      const pc = pcMap.get(aid);
      pill.textContent = `Audio: ${pc ? pc.name : aid}`;
      pill.hidden = false;
    } else {
      pill.hidden = true;
    }
    if (window.ThalixWebRTC) {
      window.ThalixWebRTC.setAudioTarget(aid, tvLocalMuted);
    }
  }

  document.addEventListener("click", () => ensureAudioCtx(), { passive: true });

  function syncDrawerUI() {
    const pv = Number(tvSession.screens_per_view || 0);
    document.getElementById("tv-val-perview").textContent = pv === 0 ? "Auto" : `${pv}`;
    document.getElementById("tv-val-fit").textContent = tvSession.fit_mode === "cover" ? "Llenar" : "Ajustar";
    document.getElementById("tv-val-pnl").textContent = tvSession.show_pnl === false ? "Oculta" : "Visible";
    document.getElementById("tv-val-timeout").textContent = formatDurationLabel(tvSession.focus_timeout_sec || 15);
    document.getElementById("tv-val-net").textContent = window.location.host || `:${tvSession.port}`;
    syncAudioPillUI();
    if (drawerPairStatus) {
      if (tvSession.paired === false) {
        drawerPairStatus.textContent = "Sin clave de conexión";
        drawerPairStatus.classList.add("unpaired");
      } else {
        drawerPairStatus.textContent = `Vinculada: ${tvSession.name || tvSession.group_label || "TV"}`;
        drawerPairStatus.classList.remove("unpaired");
      }
    }
    drawerControls.forEach((el, i) => el.classList.toggle("focused", drawerOpen && i === drawerIdx));
  }

  function openDrawer() {
    drawerOpen = true;
    topBarFocused = false;
    drawerEl.classList.add("open");
    drawerBackdrop.classList.add("open");
    drawerEl.setAttribute("aria-hidden", "false");
    syncDrawerUI();
    focusDrawerIndex(0);
    highlightSelectedTile();
  }

  function closeDrawer() {
    drawerOpen = false;
    drawerEl.classList.remove("open");
    drawerBackdrop.classList.remove("open");
    drawerEl.setAttribute("aria-hidden", "true");
    drawerCodeInput.blur();
    if (drawerNameInput) drawerNameInput.blur();
    highlightSelectedTile();
  }

  window.__thalixToggleTvDrawer = () => {
    if (drawerOpen) closeDrawer();
    else openDrawer();
  };

  async function savePreferences(patch) {
    Object.assign(tvSession, patch);
    syncDrawerUI();
    renderGrid(true);
    try {
      await fetch("/api/tv/preferences", {
        method: "POST",
        credentials: "same-origin",
        headers: tvHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(patch),
      });
    } catch {}
  }

  async function loadTvSession() {
    try {
      const res = await fetch("/api/tv/session", {
        credentials: "same-origin",
        headers: tvHeaders(),
      });
      if (!res.ok) return;
      const d = await res.json();
      tvSession = Object.assign(tvSession, d);
      syncDrawerUI();
      renderGrid(true);
      updateFocusCountdown();
    } catch {}
  }

  function activateDrawerAction(action) {
    if (action === "perview") {
      const cur = Number(tvSession.screens_per_view || 0);
      const pos = PER_VIEW_OPTIONS.indexOf(cur);
      const next = PER_VIEW_OPTIONS[(pos + 1) % PER_VIEW_OPTIONS.length];
      currentPage = 0;
      selectedIdx = 0;
      savePreferences({ screens_per_view: next });
    } else if (action === "fit") {
      const nextFit = tvSession.fit_mode === "cover" ? "contain" : "cover";
      savePreferences({ fit_mode: nextFit });
    } else if (action === "pnl") {
      savePreferences({ show_pnl: tvSession.show_pnl === false });
    } else if (action === "timeout") {
      const cur = Number(tvSession.focus_timeout_sec || 15);
      const pos = TIMEOUT_OPTIONS.indexOf(cur);
      const next = TIMEOUT_OPTIONS[(pos + 1) % TIMEOUT_OPTIONS.length];
      savePreferences({ focus_timeout_sec: next });
    } else if (action === "net") {
      if (window.ThalixAndroidTV && typeof window.ThalixAndroidTV.openNetworkSetup === "function") {
        window.ThalixAndroidTV.openNetworkSetup();
      } else {
        drawerMsg.style.color = "#d4d4d8";
        drawerMsg.textContent = `Conectado a ${window.location.host}`;
      }
    } else if (action === "audio") {
      tvLocalMuted = !tvLocalMuted;
      if (!tvLocalMuted) ensureAudioCtx();
      syncAudioPillUI();
    } else if (action === "update") {
      if (tvPendingUpdateUrl) {
        drawerMsg.style.color = "#d4d4d8";
        drawerMsg.textContent = "Descargando actualización...";
        if (window.ThalixAndroidTV && typeof window.ThalixAndroidTV.downloadAndInstallUpdate === "function") {
          window.ThalixAndroidTV.downloadAndInstallUpdate(tvPendingUpdateUrl);
        } else {
          window.location.href = tvPendingUpdateUrl;
        }
      } else {
        checkTvUpdate(true);
      }
    } else if (action === "logout") {
      clearStoredTvTokens();
      Promise.all([
        fetch("/api/tv/logout", { method: "POST", credentials: "same-origin" }).catch(() => {}),
        fetch("/api/logout", { method: "POST", credentials: "same-origin" }).catch(() => {}),
      ]).finally(() => {
        window.location.href = "/tv";
      });
    }
  }

  drawerControls.forEach((el, i) => {
    el.addEventListener("focus", () => {
      drawerIdx = i;
      drawerControls.forEach((c, ci) => c.classList.toggle("focused", drawerOpen && ci === drawerIdx));
    });
    if (el.dataset.action) {
      el.addEventListener("click", () => {
        drawerIdx = i;
        activateDrawerAction(el.dataset.action);
      });
    }
  });

  hintPillEl.addEventListener("click", () => {
    if (drawerOpen) closeDrawer();
    else openDrawer();
  });
  drawerBackdrop.addEventListener("click", closeDrawer);

  drawerCodeInput.addEventListener("input", () => {
    const clean = drawerCodeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
    drawerCodeInput.value = clean.length > 4 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
  });

  async function applyDrawerKey() {
    const code = drawerCodeInput.value.trim().toUpperCase();
    if (!code) { drawerMsg.style.color = "#fca5a5"; drawerMsg.textContent = "Ingresa una clave."; return; }
    const tvName = drawerNameInput ? drawerNameInput.value.trim() : "";
    drawerMsg.style.color = "#d4d4d8";
    drawerMsg.textContent = "Validando…";
    try {
      const res = await fetch("/api/tv/pair", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, name: tvName }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        drawerMsg.style.color = "#fca5a5";
        drawerMsg.textContent = d.detail || "Clave inválida.";
        return;
      }
      const tok = String(d.tv_token || "").trim();
      const finalName = (d.tv && d.tv.name) || tvName || "TV";
      if (tok) {
        try { sessionStorage.setItem("thalix_tv_token", tok); } catch (_) {}
        const isRem = (window.ThalixAndroidTV && typeof window.ThalixAndroidTV.getRememberAccess === "function")
          ? Boolean(window.ThalixAndroidTV.getRememberAccess())
          : (localStorage.getItem("thalix_tv_remember") === "1");
        if (isRem) {
          try { localStorage.setItem("thalix_tv_token", tok); } catch (_) {}
          if (window.ThalixAndroidTV && typeof window.ThalixAndroidTV.saveTvCredentials === "function") {
            window.ThalixAndroidTV.saveTvCredentials(true, tok, code, finalName);
          }
        }
      }
      window.location.href = tok ? `/tv?token=${encodeURIComponent(tok)}` : "/tv";
    } catch {
      drawerMsg.style.color = "#fca5a5";
      drawerMsg.textContent = "Sin conexión.";
    }
  }
  drawerCodeApply.addEventListener("click", applyDrawerKey);

  // ---------- CONTROL REMOTO (D-PAD COMPLETO) ----------
  document.addEventListener("keydown", (e) => {
    const activeTag = document.activeElement ? document.activeElement.tagName : "";
    const inInput = activeTag === "INPUT";

    if (e.key === "0" || e.key === "ContextMenu" || e.key === "F2") {
      e.preventDefault();
      window.__thalixToggleTvDrawer();
      return;
    }

    if (drawerOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        focusDrawerIndex(drawerIdx + 1);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        focusDrawerIndex(drawerIdx - 1);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeDrawer();
        return;
      }
      if (e.key === "Backspace" && !inInput) {
        e.preventDefault();
        closeDrawer();
        return;
      }
      if (e.key === "ArrowRight" && !inInput) {
        e.preventDefault();
        closeDrawer();
        return;
      }
      if (e.key === "Enter") {
        if (document.activeElement === drawerCodeInput) {
          e.preventDefault();
          if (drawerCodeInput.value.trim().length >= 6) applyDrawerKey();
          else focusDrawerIndex(drawerIdx + 1);
          return;
        }
        if (drawerNameInput && document.activeElement === drawerNameInput) {
          e.preventDefault();
          focusDrawerIndex(drawerIdx + 1);
          return;
        }
        if (document.activeElement === drawerCodeApply) {
          e.preventDefault();
          applyDrawerKey();
          return;
        }
        const curEl = drawerControls[drawerIdx];
        if (curEl && curEl.dataset.action) {
          e.preventDefault();
          activateDrawerAction(curEl.dataset.action);
        }
      }
      return;
    }

    if (inInput) return;

    if (e.key === "Escape" || e.key === "Backspace") {
      e.preventDefault();
      if (topBarFocused) { topBarFocused = false; highlightSelectedTile(); return; }
      if (localFocus.pcId) { clearLocalFocus(); renderGrid(true); updateFocusCountdown(); }
      return;
    }

    if (topBarFocused) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        topBarFocused = false;
        highlightSelectedTile();
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openDrawer();
      }
      return;
    }

    const { items: pageItems, totalPages, all } = getVisibleSlice();
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (localFocus.pcId && all.length > 1) {
        const curPos = all.findIndex((p) => p.pc_id === localFocus.pcId);
        const prevPc = all[(curPos - 1 + all.length) % all.length];
        if (prevPc) setLocalFocus(prevPc.pc_id, localFocus.pinned);
        return;
      }
      if (selectedIdx > 0) {
        selectedIdx--;
        highlightSelectedTile();
      } else if (currentPage > 0) {
        currentPage--;
        selectedIdx = Math.max(0, Number(tvSession.screens_per_view || 1) - 1);
        renderGrid(true);
      }
      return;
    }

    if (e.key === "ArrowRight") {
      e.preventDefault();
      if (localFocus.pcId && all.length > 1) {
        const curPos = all.findIndex((p) => p.pc_id === localFocus.pcId);
        const nextPc = all[(curPos + 1) % all.length];
        if (nextPc) setLocalFocus(nextPc.pc_id, localFocus.pinned);
        return;
      }
      if (selectedIdx < pageItems.length - 1) {
        selectedIdx++;
        highlightSelectedTile();
      } else if (currentPage < totalPages - 1) {
        currentPage++;
        selectedIdx = 0;
        renderGrid(true);
      }
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (localFocus.pcId && all.length > 1) {
        const curPos = all.findIndex((p) => p.pc_id === localFocus.pcId);
        const nextPc = all[(curPos + 1) % all.length];
        if (nextPc) setLocalFocus(nextPc.pc_id, localFocus.pinned);
        return;
      }
      if (selectedIdx + lastCols < pageItems.length) {
        selectedIdx += lastCols;
        highlightSelectedTile();
      } else if (currentPage < totalPages - 1) {
        currentPage++;
        selectedIdx = 0;
        renderGrid(true);
      }
      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (localFocus.pcId) {
        topBarFocused = true;
        highlightSelectedTile();
        return;
      }
      if (selectedIdx - lastCols >= 0) {
        selectedIdx -= lastCols;
        highlightSelectedTile();
      } else if (currentPage > 0) {
        currentPage--;
        selectedIdx = 0;
        renderGrid(true);
      } else {
        topBarFocused = true;
        highlightSelectedTile();
      }
      return;
    }

    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const target = pageItems[selectedIdx];
      if (!target) return;
      if (localFocus.pcId === target.pc_id) {
        if (!localFocus.pinned) {
          setLocalFocus(target.pc_id, true);
        } else {
          clearLocalFocus();
          renderGrid(true);
          updateFocusCountdown();
        }
      } else {
        setLocalFocus(target.pc_id, false);
      }
    }
  });

  // ---------- WEBSOCKET SOLO LECTURA ----------
  function connect() {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const tok = getTvToken();
    const qs = tok ? `?token=${encodeURIComponent(tok)}` : "";
    ws = new WebSocket(`${proto}//${window.location.host}/ws/tv${qs}`);

    ws.addEventListener("open", () => {
      connIndicator.hidden = true;
      pingTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) ws.send("ping");
      }, 15000);
    });

    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === "init") {
        if (typeof msg.paired === "boolean") tvSession.paired = msg.paired;
        if (msg.tv_id) tvSession.tv_id = msg.tv_id;
        pcMap.clear();
        (msg.pcs || []).forEach((p) => pcMap.set(p.pc_id, p));
        if (Array.isArray(msg.company_boards)) {
          companyBoards = msg.company_boards;
          companyMap = new Map(companyBoards.map((b) => [b.screen_id, b]));
        }
        if (msg.tv_config) tvConfig = Object.assign(tvConfig, msg.tv_config);
        syncDrawerUI();
        renderGrid(true);
        updateFocusCountdown();
      } else if (msg.type === "company_boards" && Array.isArray(msg.company_boards)) {
        companyBoards = msg.company_boards;
        companyMap = new Map(companyBoards.map((b) => [b.screen_id, b]));
        renderGrid(false);
      } else if (msg.type === "pc_status" && msg.pc) {
        const prev = pcMap.get(msg.pc.pc_id);
        const merged = Object.assign({}, prev || {}, msg.pc);
        if (!msg.pc.frame && prev && prev.frame) {
          merged.frame = prev.frame;
          merged.frame_format = prev.frame_format;
        }
        const prevOnline = prev ? Boolean(prev.online) : null;
        pcMap.set(msg.pc.pc_id, merged);
        renderGrid(Boolean(tvConfig.only_online) && prevOnline !== Boolean(merged.online));
      } else if (msg.type === "pc_removed" && msg.pc_id) {
        pcMap.delete(msg.pc_id);
        if (msg.tv_config) tvConfig = Object.assign(tvConfig, msg.tv_config);
        renderGrid(true);
        updateFocusCountdown();
      } else if (msg.type === "tv_config" && msg.tv_config) {
        tvConfig = Object.assign(tvConfig, msg.tv_config);
        syncAudioPillUI();
        renderGrid(true);
        updateFocusCountdown();
      } else if (msg.type === "audio" && msg.pc_id && msg.data) {
        const rtcHasAudio = window.ThalixWebRTC && window.ThalixWebRTC.isConnected(msg.pc_id);
        if (!rtcHasAudio && tvConfig.audio_pc_id === msg.pc_id && !tvLocalMuted) {
          playPcm16Audio(msg.data, msg.sample_rate || 16000);
        }
      } else if (msg.type === "tv_session_sync") {
        loadTvSession();
      } else if (msg.type === "app_update") {
        applyTvUpdateInfo(msg);
      } else if (msg.type === "frame" && msg.pc_id && msg.data) {
        updateFrameInPlace(msg.pc_id, msg.data, msg.format || "jpeg");
      }
    });

    ws.addEventListener("close", (ev) => {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (ev.code === 4403) {
        clearStoredTvTokens();
        window.location.href = "/tv";
        return;
      }
      connIndicator.hidden = false;
      reconnectTimer = setTimeout(connect, 2000);
    });

    ws.addEventListener("error", () => {
      connIndicator.hidden = false;
    });
  }

  let tvPendingUpdateUrl = "";
  function cmpVer(a, b) {
    const pa = String(a || "0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    const pb = String(b || "0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d !== 0) return d;
    }
    return 0;
  }
  function applyTvUpdateInfo(data, manual = false) {
    const tvInfo = data && data.targets && data.targets.tv;
    const pill = document.getElementById("tv-update-pill");
    const opt = document.getElementById("tv-opt-update");
    const lbl = document.getElementById("tv-lbl-update");
    const val = document.getElementById("tv-val-update");
    const localVer = (window.ThalixAndroidTV && typeof window.ThalixAndroidTV.getAppVersion === "function")
      ? window.ThalixAndroidTV.getAppVersion()
      : "6.0.1";
    if (tvInfo && tvInfo.available && cmpVer(tvInfo.version, localVer) > 0) {
      tvPendingUpdateUrl = /^https?:\/\//i.test(tvInfo.download_url)
        ? tvInfo.download_url
        : `${window.location.origin}${tvInfo.download_url}`;
      if (pill) { pill.textContent = `Actualizar v${tvInfo.version}`; pill.hidden = false; }
      if (opt) { opt.hidden = false; opt.style.background = "#ffffff"; opt.style.color = "#111111"; }
      if (lbl) lbl.textContent = "Instalar actualización";
      if (val) val.textContent = `v${tvInfo.version}`;
      if (manual && drawerMsg) {
        drawerMsg.style.color = "#86efac";
        drawerMsg.textContent = `Disponible v${tvInfo.version}. Pulsa OK de nuevo para instalar.`;
      }
    } else {
      tvPendingUpdateUrl = "";
      if (pill) pill.hidden = true;
      if (opt) { opt.hidden = false; opt.style.background = ""; opt.style.color = ""; }
      if (lbl) lbl.textContent = "Buscar actualizaciones";
      if (val) val.textContent = `v${localVer}`;
      if (manual && drawerMsg) {
        drawerMsg.style.color = "#d4d4d8";
        drawerMsg.textContent = `Ya tienes la última versión (v${localVer}).`;
      }
    }
  }
  async function checkTvUpdate(manual = false) {
    if (manual && drawerMsg) {
      drawerMsg.style.color = "#d4d4d8";
      drawerMsg.textContent = "Buscando actualizaciones...";
    }
    try {
      const r = await fetch(manual ? "/api/update/latest?force=1" : "/api/update/latest");
      if (r.ok) applyTvUpdateInfo(await r.json(), manual);
    } catch {
      if (manual && drawerMsg) {
        drawerMsg.style.color = "#fca5a5";
        drawerMsg.textContent = "Error al consultar la PC Madre.";
      }
    }
  }
  window.__thalixUpdateError = (m) => {
    drawerMsg.style.color = "#fca5a5";
    drawerMsg.textContent = m || "Error al actualizar.";
  };
  document.getElementById("tv-update-pill")?.addEventListener("click", () => {
    openDrawer();
  });

  window.addEventListener("resize", () => renderGrid(true));
  loadTvSession();
  checkTvUpdate();
  setInterval(() => checkTvUpdate(false), 25000);
  connect();
})();
