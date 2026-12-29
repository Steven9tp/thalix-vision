(() => {
  const loginView = document.getElementById("mob-login-view");
  const clientView = document.getElementById("mob-client-view");
  const adminView = document.getElementById("mob-admin-view");

  let me = null;
  let pcs = new Map();
  let pairedTvs = [];
  let selectedDetailTvTarget = "all";
  let tvConfig = { mode: "grid", focused_pc_id: null, focus_pinned: false, only_online: false, audio_pc_id: null, tv_overrides: {} };
  let ws = null;
  let wsPingTimer = null;
  let wsReconnectTimer = null;
  let adminPollTimer = null;
  let isLoggedOut = false;
  let toastTimer = null;
  let agentWs = null;
  let shareStream = null;
  let shareTimer = null;
  let pnlTimer = null;
  let lastAuthUser = "";
  let lastAuthPass = "";
  let admSearchQuery = "";
  let eqFilter = "accepted";
  let detailPcId = null;

  function showMobToast(msg, isErr = false) {
    const el = document.getElementById("mob-toast");
    if (!el) return;
    el.textContent = msg;
    el.style.background = isErr ? "#b91c1c" : "#111111";
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2400);
  }

  function getMobileEffectiveFocus(targetId = selectedDetailTvTarget) {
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

  function syncDetailTvSelect() {
    const sel = document.getElementById("mob-detail-tv-target");
    if (!sel) return;
    const valid = (pairedTvs || []).filter((t) => !t.revoked);
    if (selectedDetailTvTarget !== "all" && !valid.some((t) => t.tv_id === selectedDetailTvTarget)) {
      selectedDetailTvTarget = "all";
    }
    sel.innerHTML = `<option value="all">Todas las TVs</option>` + valid.map((t) =>
      `<option value="${escapeHtml(t.tv_id)}">${escapeHtml(t.name || t.tv_id)}${t.online ? " ●" : " (offline)"}</option>`
    ).join("");
    sel.value = selectedDetailTvTarget;
  }

  function showView(el) {
    [loginView, clientView, adminView].forEach((v) => {
      if (v) v.hidden = v !== el;
    });
  }

  function hasNativeBridge() {
    return Boolean(window.ThalixAndroidMobile && typeof window.ThalixAndroidMobile.isNativeSupported === "function" && window.ThalixAndroidMobile.isNativeSupported());
  }

  function getMobileId() {
    if (hasNativeBridge() && typeof window.ThalixAndroidMobile.getSavedState === "function") {
      try {
        const st = JSON.parse(window.ThalixAndroidMobile.getSavedState() || "{}");
        if (st.device_id) {
          localStorage.setItem("thalix_mob_id", st.device_id);
          return st.device_id;
        }
      } catch (_) {}
    }
    let id = localStorage.getItem("thalix_mob_id");
    if (!id) {
      id = `MOB-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      localStorage.setItem("thalix_mob_id", id);
    }
    return id;
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, Object.assign({
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
    }, opts));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `Error ${res.status}`);
    return data;
  }

  function readSavedWebCreds() {
    try { return JSON.parse(localStorage.getItem("thalix_mob_creds") || "null"); }
    catch (_) { return null; }
  }

  function syncRememberBoxes(checked, user = "", pass = "") {
    ["mob-remember", "mob-cli-remember", "mob-adm-remember"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.checked = Boolean(checked);
    });
    if (user) lastAuthUser = user;
    if (pass) lastAuthPass = pass;
    if (checked) {
      if (lastAuthUser && lastAuthPass) {
        localStorage.setItem("thalix_mob_creds", JSON.stringify({ u: lastAuthUser, p: lastAuthPass }));
      }
      if (window.ThalixAndroidMobile && window.ThalixAndroidMobile.setRememberCredentials) {
        window.ThalixAndroidMobile.setRememberCredentials(true, lastAuthUser, lastAuthPass);
      }
    } else {
      localStorage.removeItem("thalix_mob_creds");
      if (window.ThalixAndroidMobile && window.ThalixAndroidMobile.setRememberCredentials) {
        window.ThalixAndroidMobile.setRememberCredentials(false, "", "");
      }
    }
  }

  function fillServerInputs() {
    const host = window.location.hostname || "";
    const port = window.location.port || "8080";
    const hostPort = host ? `${host}:${port}` : port;
    const badge = document.getElementById("mob-cli-host-badge");
    if (badge) badge.textContent = hostPort;
    const profHost = document.getElementById("mob-cli-prof-host");
    if (profHost) profHost.textContent = hostPort;
    [["mob-cli-srv-ip", "mob-cli-srv-port"], ["mob-adm-srv-ip", "mob-adm-srv-port"]].forEach(([ipId, pId]) => {
      const iEl = document.getElementById(ipId);
      const pEl = document.getElementById(pId);
      if (iEl && !iEl.value && host) iEl.value = host;
      if (pEl && port) pEl.value = port;
    });
  }

  async function init() {
    fillServerInputs();
    if (hasNativeBridge() && typeof window.ThalixAndroidMobile.getSavedState === "function") {
      try {
        const st = JSON.parse(window.ThalixAndroidMobile.getSavedState() || "{}");
        ["mob-remember", "mob-cli-remember", "mob-adm-remember"].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.checked = Boolean(st.remember);
        });
      } catch (_) {}
    }

    try {
      me = await api("/api/me");
      if (me && me.role) {
        if (me.role === "admin") enterAdmin();
        else enterClient();
        return;
      }
    } catch (_) {}

    if (hasNativeBridge() && typeof window.ThalixAndroidMobile.goToEntryScreen === "function") {
      window.ThalixAndroidMobile.goToEntryScreen();
      return;
    }

    const saved = readSavedWebCreds();
    const uEl = document.getElementById("mob-user");
    const pEl = document.getElementById("mob-pass");
    const rEl = document.getElementById("mob-remember");
    if (saved && saved.u && saved.p) {
      if (uEl) uEl.value = saved.u;
      if (pEl) pEl.value = saved.p;
      if (rEl) rEl.checked = true;
    } else {
      if (uEl) uEl.value = "";
      if (pEl) pEl.value = "";
      if (rEl) rEl.checked = false;
    }
    showView(loginView);
  }

  document.getElementById("mob-login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("mob-login-err");
    errEl.textContent = "";
    const username = document.getElementById("mob-user").value.trim();
    const password = document.getElementById("mob-pass").value;
    const remember = Boolean(document.getElementById("mob-remember")?.checked);
    try {
      const res = await api("/api/login", {
        method: "POST",
        body: JSON.stringify({ username, password, device_id: getMobileId() }),
      });
      me = res.user;
      syncRememberBoxes(remember, username, password);
      if (me.role === "admin") enterAdmin();
      else enterClient();
    } catch (err) {
      errEl.textContent = err.message || "Error al iniciar sesión";
    }
  });

  async function logout() {
    isLoggedOut = true;
    stopShare();
    if (wsPingTimer) { clearInterval(wsPingTimer); wsPingTimer = null; }
    if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
    if (adminPollTimer) { clearInterval(adminPollTimer); adminPollTimer = null; }
    if (ws) { try { ws.close(); } catch (_) {} ws = null; }
    if (pnlTimer) { clearInterval(pnlTimer); pnlTimer = null; }
    await fetch("/api/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
    me = null;
    if (hasNativeBridge() && typeof window.ThalixAndroidMobile.goToEntryScreen === "function") {
      window.ThalixAndroidMobile.goToEntryScreen();
      return;
    }
    const saved = readSavedWebCreds();
    if (!saved) {
      document.getElementById("mob-user").value = "";
      document.getElementById("mob-pass").value = "";
      const rEl = document.getElementById("mob-remember");
      if (rEl) rEl.checked = false;
    }
    showView(loginView);
  }
  document.getElementById("mob-cli-logout").addEventListener("click", logout);
  document.getElementById("mob-adm-logout").addEventListener("click", logout);

  function navigateToServer(ip, port, msgEl = null) {
    const cleanIp = String(ip || "").trim();
    const cleanPort = parseInt(String(port || "8080"), 10) || 8080;
    if (!cleanIp) {
      if (msgEl) msgEl.textContent = "Ingresa una IP válida.";
      return;
    }
    if (hasNativeBridge() && typeof window.ThalixAndroidMobile.setServerAddress === "function") {
      if (msgEl) msgEl.textContent = `Conectando a ${cleanIp}:${cleanPort}...`;
      window.ThalixAndroidMobile.setServerAddress(cleanIp, cleanPort);
    } else {
      window.location.href = `${window.location.protocol}//${cleanIp}:${cleanPort}/mobile`;
    }
  }

  document.getElementById("mob-cli-srv-save")?.addEventListener("click", () => {
    navigateToServer(document.getElementById("mob-cli-srv-ip")?.value, document.getElementById("mob-cli-srv-port")?.value, document.getElementById("mob-cli-srv-msg"));
  });
  document.getElementById("mob-adm-srv-save")?.addEventListener("click", () => {
    navigateToServer(document.getElementById("mob-adm-srv-ip")?.value, document.getElementById("mob-adm-srv-port")?.value);
  });
  document.getElementById("mob-cli-srv-scan")?.addEventListener("click", () => {
    const msgEl = document.getElementById("mob-cli-srv-msg");
    if (hasNativeBridge() && typeof window.ThalixAndroidMobile.discoverServerForEntry === "function") {
      if (msgEl) msgEl.textContent = "Buscando servidor en la red...";
      const port = parseInt(document.getElementById("mob-cli-srv-port")?.value || "8080", 10) || 8080;
      window.ThalixAndroidMobile.discoverServerForEntry(port);
    } else if (msgEl) {
      msgEl.textContent = "Ingresa la IP del servidor manualmente.";
    }
  });
  window.__thalixEntryDiscovered = (ip) => {
    const msgEl = document.getElementById("mob-cli-srv-msg");
    const ipEl = document.getElementById("mob-cli-srv-ip");
    if (ip) {
      if (ipEl) ipEl.value = ip;
      if (msgEl) msgEl.textContent = `Servidor detectado: ${ip}`;
    } else if (msgEl) {
      msgEl.textContent = "No se encontró servidor automáticamente.";
    }
  };
  window.__thalixEntryError = (msg) => {
    const msgEl = document.getElementById("mob-cli-srv-msg");
    if (msgEl) msgEl.textContent = msg || "Servidor no disponible.";
  };

  document.getElementById("mob-cli-remember")?.addEventListener("change", (e) => {
    syncRememberBoxes(Boolean(e.target.checked));
    showMobToast(e.target.checked ? "Credenciales guardadas" : "Credenciales borradas");
  });
  document.getElementById("mob-adm-remember")?.addEventListener("change", (e) => {
    syncRememberBoxes(Boolean(e.target.checked));
    showMobToast(e.target.checked ? "Credenciales guardadas" : "Credenciales borradas");
  });

  function buildMobSparkSvg(series, deltaPct, status = "") {
    const pts = Array.isArray(series) && series.length >= 2 ? series : [0, 0];
    const min = Math.min(...pts);
    const max = Math.max(...pts);
    const span = max - min || 1;
    const coords = pts.map((v, i) => {
      const x = ((i / (pts.length - 1)) * 64).toFixed(1);
      const y = (16 - ((v - min) / span) * 14).toFixed(1);
      return `${x},${y}`;
    }).join(" ");
    const color = status === "neg" || Number(deltaPct) < 0 ? "#b91c1c" : "#15803d";
    return `<svg class="pnl-spark" viewBox="0 0 64 18" preserveAspectRatio="none"><polyline fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" points="${coords}"/></svg>`;
  }

  function applyShareUiState(status, running) {
    const cliPill = document.getElementById("mob-cli-pill");
    const cliNote = document.getElementById("mob-share-note");
    const cliStart = document.getElementById("mob-btn-share");
    const cliStop = document.getElementById("mob-btn-stop");

    const admPill = document.getElementById("mob-adm-share-pill");
    const admNote = document.getElementById("mob-adm-share-note");
    const admStart = document.getElementById("mob-adm-btn-share");
    const admStop = document.getElementById("mob-adm-btn-stop");

    let text = "En espera";
    let cls = "mob-pill idle";
    let note = "";

    if (status === "streaming" || running) {
      text = "Transmitiendo";
      cls = "mob-pill live";
      note = "Visible en TV y Admin";
    } else if (status === "pending") {
      text = "Pendiente";
      cls = "mob-pill pend";
      note = "Esperando aprobación";
    } else if (status === "rejected") {
      text = "Rechazado";
      cls = "mob-pill err";
    } else if (status === "connecting" || status === "permission") {
      text = "Conectando...";
      cls = "mob-pill pend";
    } else if (status === "error") {
      text = "Sin conexión";
      cls = "mob-pill err";
    }

    if (cliPill) { cliPill.textContent = text; cliPill.className = cls; }
    if (cliNote) cliNote.textContent = note;
    if (cliStart) cliStart.hidden = Boolean(running || status === "pending" || status === "connecting");
    if (cliStop) cliStop.hidden = !Boolean(running || status === "pending" || status === "connecting");

    if (admPill) { admPill.textContent = text; admPill.className = cls; }
    if (admNote) admNote.textContent = note;
    if (admStart) admStart.hidden = Boolean(running || status === "connecting");
    if (admStop) admStop.hidden = !Boolean(running || status === "connecting");
  }

  window.__thalixNativeShareStatus = (status, running) => applyShareUiState(status, running);

  function renderMobPnlMarkup(pnl, compact = false) {
    const companies = pnl && Array.isArray(pnl.companies) && pnl.companies.length > 0 ? pnl.companies : [];
    if (companies.length === 0) {
      return compact
        ? `<span class="pnl-val neu">Neutro</span>`
        : `<div class="pnl-strip"><span class="pnl-tag">Estado</span><span class="pnl-neutral-line"></span><span class="pnl-val neu">Neutro</span></div>`;
    }
    const subset = compact ? companies.slice(0, 1) : companies.slice(0, 4);
    return subset.map((c) => {
      const pts = Array.isArray(c.series) ? c.series : [];
      const tag = escapeHtml(String(c.name || c.label || "Empresa").slice(0, 14));
      if (c.status === "neutral" || c.neutral || c.waiting || pts.length < 2) {
        return compact
          ? `<span class="pnl-val neu">${c.waiting ? "Sin datos" : "Neutro"}</span>`
          : `<div class="pnl-strip"><span class="pnl-tag">${tag}</span><span class="pnl-neutral-line"></span><span class="pnl-val neu">${c.waiting ? "Sin datos" : "Neutro"}</span></div>`;
      }
      const d = Number(c.delta_pct || 0);
      const st = c.status || (d >= 0 ? "pos" : "neg");
      const sign = d >= 0 ? "+" : "";
      if (compact) return `<span class="pnl-val ${st}">${sign}${d}%</span>`;
      return `<div class="pnl-strip"><span class="pnl-tag">${tag}</span><div style="display:flex;align-items:center;gap:8px;">${buildMobSparkSvg(pts, d, st)}<span class="pnl-val ${st}">${sign}${d}%</span></div></div>`;
    }).join("");
  }

  async function refreshClientPnl() {
    const cliPnl = document.getElementById("mob-cli-pnl");
    if (!cliPnl) return;
    try {
      const res = await api(`/api/pcs/${encodeURIComponent(getMobileId())}/pnl`);
      cliPnl.innerHTML = renderMobPnlMarkup(res.pnl || null);
    } catch (_) {}
  }

  /* ---- CLIENTE ---- */
  function switchClientTab(tab) {
    document.querySelectorAll("[data-ctab]").forEach((b) => b.classList.toggle("active", b.dataset.ctab === tab));
    document.getElementById("mob-cli-pane-share").hidden = tab !== "share";
    document.getElementById("mob-cli-pane-server").hidden = tab !== "server";
    document.getElementById("mob-cli-pane-profile").hidden = tab !== "profile";
  }

  function enterClient() {
    showView(clientView);
    const dName = me.display_name || me.username || "Cliente";
    const initial = dName.trim().charAt(0).toUpperCase();
    const devName = localStorage.getItem("thalix_mob_name") || dName;
    document.getElementById("mob-dev-name").value = devName;
    document.getElementById("mob-cli-greeting").textContent = dName;
    document.getElementById("mob-cli-dev-badge").textContent = devName;
    document.getElementById("mob-cli-avatar-btn").textContent = initial;
    document.getElementById("mob-cli-avatar-lg").textContent = initial;
    document.getElementById("mob-cli-name-lg").textContent = dName;
    document.getElementById("mob-cli-user-lbl").textContent = `@${me.username || "cliente"}`;

    const cliPnl = document.getElementById("mob-cli-pnl");
    if (cliPnl) cliPnl.innerHTML = renderMobPnlMarkup(null);
    refreshClientPnl();
    loadMobOwnApis("cli");
    if (pnlTimer) clearInterval(pnlTimer);
    pnlTimer = setInterval(refreshClientPnl, 5000);

    if (hasNativeBridge()) {
      applyShareUiState(window.ThalixAndroidMobile.getShareStatus(), window.ThalixAndroidMobile.isScreenSharing());
    } else if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      document.getElementById("mob-share-note").textContent = "Usa Thalix_Vision_Movil.apk para compartir pantalla.";
    }
  }

  document.querySelectorAll("[data-ctab]").forEach((btn) => btn.addEventListener("click", () => switchClientTab(btn.dataset.ctab)));
  document.getElementById("mob-cli-avatar-btn")?.addEventListener("click", () => switchClientTab("profile"));
  document.getElementById("mob-dev-name")?.addEventListener("input", (e) => {
    const val = e.target.value.trim() || "Celular";
    document.getElementById("mob-cli-dev-badge").textContent = val;
    localStorage.setItem("thalix_mob_name", val);
  });

  async function startShare(customName = "") {
    const devId = getMobileId();
    const devName = customName || document.getElementById("mob-dev-name")?.value.trim() || me?.display_name || "Celular";
    localStorage.setItem("thalix_mob_name", devName);

    if (hasNativeBridge()) {
      try {
        const reg = await api("/api/devices/register-mobile", {
          method: "POST",
          body: JSON.stringify({ pc_id: devId, name: devName, resolution: `${window.screen.width}x${window.screen.height}` }),
        });
        if (reg.device_token) localStorage.setItem("thalix_mob_token", reg.device_token);
        const tok = reg.device_token || localStorage.getItem("thalix_mob_token") || "";
        applyShareUiState("permission", false);
        window.ThalixAndroidMobile.startScreenShare(devId, devName, tok);
      } catch (err) {
        const note = document.getElementById("mob-share-note");
        if (note) note.textContent = err.message || "Error al iniciar captura.";
      }
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      const note = document.getElementById("mob-share-note");
      if (note) note.textContent = "Usa Thalix_Vision_Movil.apk para compartir pantalla.";
      return;
    }
    try {
      shareStream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false });
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      agentWs = new WebSocket(`${proto}//${window.location.host}/ws/agent`);
      const video = document.createElement("video");
      video.srcObject = shareStream;
      video.muted = true;
      await video.play();
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");

      agentWs.onopen = () => {
        agentWs.send(JSON.stringify({ type: "register", pc_id: devId, name: devName, username: me.username, resolution: `${video.videoWidth}x${video.videoHeight}`, token: localStorage.getItem("thalix_mob_token") || "" }));
      };
      agentWs.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === "agent_status") {
          if (msg.device_token) localStorage.setItem("thalix_mob_token", msg.device_token);
          if (msg.status === "accepted") applyShareUiState("streaming", true);
          else if (msg.status === "pending") applyShareUiState("pending", true);
          else if (msg.status === "rejected") { applyShareUiState("rejected", false); stopShare(); }
        } else if (msg.type === "app_update") {
          applyMobUpdateInfo(msg, false);
        }
      };

      shareTimer = setInterval(() => {
        if (!agentWs || agentWs.readyState !== WebSocket.OPEN || video.videoWidth === 0) return;
        const scale = Math.min(1, 960 / video.videoWidth);
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        agentWs.send(JSON.stringify({ type: "frame", pc_id: devId, format: "jpeg", data: canvas.toDataURL("image/jpeg", 0.56).split(",")[1] }));
      }, 150);

      shareStream.getVideoTracks()[0].onended = stopShare;
    } catch (_) {
      document.getElementById("mob-share-note").textContent = "Permiso denegado.";
    }
  }

  function stopShare() {
    if (hasNativeBridge()) {
      window.ThalixAndroidMobile.stopScreenShare();
      applyShareUiState("idle", false);
      return;
    }
    if (shareTimer) { clearInterval(shareTimer); shareTimer = null; }
    if (shareStream) { shareStream.getTracks().forEach((t) => t.stop()); shareStream = null; }
    if (agentWs) { try { agentWs.close(); } catch (_) {} agentWs = null; }
    applyShareUiState("idle", false);
  }

  document.getElementById("mob-btn-share").addEventListener("click", () => startShare());
  document.getElementById("mob-btn-stop").addEventListener("click", stopShare);
  document.getElementById("mob-adm-btn-share")?.addEventListener("click", () => startShare(me?.display_name || "Admin Móvil"));
  document.getElementById("mob-adm-btn-stop")?.addEventListener("click", stopShare);

  /* ---- ADMIN ---- */
  function switchAdminTab(tab) {
    document.querySelectorAll("[data-mtab]").forEach((b) => b.classList.toggle("active", b.dataset.mtab === tab));
    document.getElementById("mob-tab-screens").hidden = tab !== "screens";
    document.getElementById("mob-tab-tv").hidden = tab !== "tv";
    document.getElementById("mob-tab-devices").hidden = tab !== "devices";
    document.getElementById("mob-tab-settings").hidden = tab !== "settings";
  }

  function enterAdmin() {
    if (pnlTimer) { clearInterval(pnlTimer); pnlTimer = null; }
    showView(adminView);
    const dName = me.display_name || me.username || "Administrador";
    const initial = dName.trim().charAt(0).toUpperCase();
    document.getElementById("mob-adm-greeting").textContent = dName;
    document.getElementById("mob-adm-avatar-btn").textContent = initial;
    document.getElementById("mob-adm-avatar-lg").textContent = initial;
    document.getElementById("mob-adm-name-lg").textContent = dName;
    document.getElementById("mob-adm-user-lbl").textContent = `@${me.username || "admin"}`;

    if (hasNativeBridge()) {
      applyShareUiState(window.ThalixAndroidMobile.getShareStatus(), window.ThalixAndroidMobile.isScreenSharing());
    }
    loadAdmin();
    loadMobOwnApis("adm");
    connectAdminWs();
  }

  document.querySelectorAll("[data-mtab]").forEach((btn) => btn.addEventListener("click", () => switchAdminTab(btn.dataset.mtab)));
  document.getElementById("mob-adm-avatar-btn")?.addEventListener("click", () => switchAdminTab("settings"));
  document.getElementById("mob-adm-search")?.addEventListener("input", (e) => {
    admSearchQuery = e.target.value.trim().toLowerCase();
    renderScreens();
  });

  document.querySelectorAll("#mob-eq-filters [data-eqf]").forEach((btn) => {
    btn.addEventListener("click", () => {
      eqFilter = btn.dataset.eqf || "all";
      document.querySelectorAll("#mob-eq-filters [data-eqf]").forEach((b) => b.classList.toggle("active", b === btn));
      const devList = document.getElementById("mob-devices-list");
      const usrList = document.getElementById("mob-users-list");
      if (eqFilter === "users") {
        devList.hidden = true;
        usrList.hidden = false;
      } else {
        devList.hidden = false;
        usrList.hidden = true;
        renderDevices();
      }
    });
  });

  async function loadAdmin() {
    try {
      const [info, pcsResp, tvs, users] = await Promise.all([
        api("/api/info"),
        api("/api/pcs"),
        api("/api/tvs"),
        api("/api/users"),
      ]);
      document.getElementById("mob-port-lbl").textContent = String(info.port);
      if (info.tv_code) {
        document.getElementById("mob-key-val").textContent = info.tv_code;
        document.getElementById("mob-key-box").hidden = false;
      }
      if (pcsResp && Array.isArray(pcsResp.pcs)) {
        const nextIds = new Set();
        pcsResp.pcs.forEach((p) => {
          nextIds.add(p.pc_id);
          const prev = pcs.get(p.pc_id);
          pcs.set(p.pc_id, Object.assign({}, prev || {}, p, prev && prev.frame && !p.frame ? { frame: prev.frame, frame_format: prev.frame_format } : {}));
        });
        for (const id of [...pcs.keys()]) {
          if (!nextIds.has(id)) pcs.delete(id);
        }
      }
      if (tvs && tvs.tv_config) tvConfig = tvs.tv_config;
      pairedTvs = (tvs && tvs.tvs) || [];
      syncDetailTvSelect();
      renderPendingMobile();
      renderScreens();
      renderDevices();
      renderTvs(pairedTvs);
      renderUsers((users && users.users) || []);
    } catch (_) {}
  }

  function connectAdminWs() {
    isLoggedOut = false;
    if (wsPingTimer) { clearInterval(wsPingTimer); wsPingTimer = null; }
    if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
    if (ws) { try { ws.close(); } catch (_) {} }
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${window.location.host}/ws/master`);
    ws.onopen = () => {
      wsPingTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) ws.send("ping");
      }, 15000);
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.type === "init") {
        pcs.clear();
        (msg.pcs || []).forEach((p) => pcs.set(p.pc_id, p));
        if (Array.isArray(msg.company_boards)) {
          window.__thalixMobCompanyBoards = msg.company_boards;
        }
        if (msg.tv_config) tvConfig = msg.tv_config;
        if (Array.isArray(msg.tvs)) {
          pairedTvs = msg.tvs;
          syncDetailTvSelect();
          renderTvs(pairedTvs);
        }
        renderPendingMobile();
        renderScreens();
        renderDevices();
      } else if (msg.type === "company_boards" && Array.isArray(msg.company_boards)) {
        window.__thalixMobCompanyBoards = msg.company_boards;
        renderScreens();
      } else if (msg.type === "users_updated") {
        renderUsers(msg.users || []);
      } else if (msg.type === "tv_status") {
        if (msg.tv_config) tvConfig = msg.tv_config;
        if (Array.isArray(msg.tvs)) {
          pairedTvs = msg.tvs;
          syncDetailTvSelect();
          renderTvs(pairedTvs);
        }
        renderScreens();
        if (detailPcId) syncDetailButtons();
      } else if (msg.type === "pc_status" && msg.pc) {
        const prev = pcs.get(msg.pc.pc_id);
        const merged = Object.assign({}, prev || {}, msg.pc);
        if (!msg.pc.frame && prev && prev.frame) {
          merged.frame = prev.frame;
          merged.frame_format = prev.frame_format;
        }
        pcs.set(msg.pc.pc_id, merged);
        renderPendingMobile();
        renderScreens();
        renderDevices();
      } else if (msg.type === "pc_removed") {
        pcs.delete(msg.pc_id);
        renderPendingMobile();
        renderScreens();
        renderDevices();
      } else if (msg.type === "app_update") {
        applyMobUpdateInfo(msg);
      } else if (msg.type === "frame" && msg.pc_id && msg.data) {
        const p = pcs.get(msg.pc_id);
        if (p) { p.frame = msg.data; p.frame_format = msg.format || "jpeg"; p.online = true; }
        const dataUrl = `data:image/${msg.format === "webp" ? "webp" : "jpeg"};base64,${msg.data}`;
        const img = document.querySelector(`#mob-screens-list img[data-id="${CSS.escape(msg.pc_id)}"]`);
        if (img) { img.src = dataUrl; img.style.display = "block"; }
        if (detailPcId === msg.pc_id) {
          const dImg = document.getElementById("mob-detail-img");
          if (dImg) dImg.src = dataUrl;
        }
      }
    };
    ws.onclose = (ev) => {
      if (wsPingTimer) { clearInterval(wsPingTimer); wsPingTimer = null; }
      if (isLoggedOut || ev.code === 4401 || ev.code === 4403) return;
      wsReconnectTimer = setTimeout(connectAdminWs, 2500);
    };
    if (!adminPollTimer) {
      adminPollTimer = setInterval(() => {
        if (!isLoggedOut && me && me.role === "admin" && (!ws || ws.readyState !== WebSocket.OPEN)) {
          loadAdmin();
        }
      }, 8000);
    }
  }

  function syncDetailButtons() {
    if (!detailPcId) return;
    const eff = getMobileEffectiveFocus(selectedDetailTvTarget);
    const isFija = eff.mode === "focus" && eff.pcId === detailPcId && Boolean(eff.pinned);
    const is15s = eff.mode === "focus" && eff.pcId === detailPcId && !eff.pinned;
    const pinBtn = document.getElementById("mob-detail-pin");
    const focBtn = document.getElementById("mob-detail-focus");
    if (pinBtn) {
      pinBtn.textContent = isFija ? "Soltar fija" : "Fijar en TV";
      pinBtn.dataset.pinned = isFija ? "1" : "0";
      pinBtn.className = isFija ? "mob-btn" : "mob-btn-outline";
    }
    if (focBtn) {
      focBtn.textContent = is15s ? "Quitar 15 s" : "Solo 15 s";
      focBtn.dataset.focused = is15s ? "1" : "0";
      focBtn.className = is15s ? "mob-btn" : "mob-btn-outline";
    }
    const audBtn = document.getElementById("mob-detail-audio");
    if (audBtn) {
      const isAud = tvConfig.audio_pc_id === detailPcId;
      audBtn.textContent = isAud ? "Audio TV: Activado" : "Audio TV: Desactivado";
      audBtn.dataset.audio = isAud ? "1" : "0";
      audBtn.className = isAud ? "mob-btn" : "mob-btn-outline";
    }
  }

  document.getElementById("mob-detail-tv-target")?.addEventListener("change", (e) => {
    selectedDetailTvTarget = e.target.value || "all";
    syncDetailButtons();
  });

  function openDetailSheet(pcId) {
    const p = pcs.get(pcId);
    if (!p) return;
    detailPcId = pcId;
    document.getElementById("mob-detail-title").textContent = p.name || pcId;
    const dImg = document.getElementById("mob-detail-img");
    dImg.src = p.frame ? `data:image/${p.frame_format === "webp" ? "webp" : "jpeg"};base64,${p.frame}` : "";
    document.getElementById("mob-detail-pnl").innerHTML = renderMobPnlMarkup(p.pnl, false);
    syncDetailTvSelect();
    syncDetailButtons();
    document.getElementById("mob-detail-sheet").hidden = false;
  }

  document.getElementById("mob-detail-close")?.addEventListener("click", () => {
    detailPcId = null;
    document.getElementById("mob-detail-sheet").hidden = true;
  });
  document.getElementById("mob-detail-pin")?.addEventListener("click", async (e) => {
    if (!detailPcId) return;
    const isUnpin = e.currentTarget.dataset.pinned === "1";
    try {
      const res = await api("/api/tv/config", {
        method: "POST",
        body: JSON.stringify({
          mode: isUnpin ? "grid" : "focus",
          focused_pc_id: isUnpin ? null : detailPcId,
          pinned: !isUnpin,
          target_tv_id: selectedDetailTvTarget,
        }),
      });
      if (res.tv_config) tvConfig = res.tv_config;
      if (Array.isArray(res.tvs)) { pairedTvs = res.tvs; renderTvs(pairedTvs); }
      renderScreens();
      showMobToast(isUnpin ? "TV liberada" : "Pantalla fijada en TV");
      document.getElementById("mob-detail-sheet").hidden = true;
      detailPcId = null;
    } catch (err) {
      showMobToast(err.message || "Error al fijar en TV", true);
    }
  });
  document.getElementById("mob-detail-focus")?.addEventListener("click", async (e) => {
    if (!detailPcId) return;
    const isOff = e.currentTarget.dataset.focused === "1";
    try {
      const res = await api("/api/tv/config", {
        method: "POST",
        body: JSON.stringify({
          mode: isOff ? "grid" : "focus",
          focused_pc_id: isOff ? null : detailPcId,
          pinned: false,
          target_tv_id: selectedDetailTvTarget,
        }),
      });
      if (res.tv_config) tvConfig = res.tv_config;
      if (Array.isArray(res.tvs)) { pairedTvs = res.tvs; renderTvs(pairedTvs); }
      renderScreens();
      showMobToast(isOff ? "TV liberada" : "Mostrando en TV por 15 s");
      document.getElementById("mob-detail-sheet").hidden = true;
      detailPcId = null;
    } catch (err) {
      showMobToast(err.message || "Error al proyectar en TV", true);
    }
  });

  document.getElementById("mob-detail-audio")?.addEventListener("click", async (e) => {
    if (!detailPcId) return;
    const isOn = e.currentTarget.dataset.audio === "1";
    try {
      const res = await api("/api/tv/config", {
        method: "POST",
        body: JSON.stringify({ audio_pc_id: isOn ? null : detailPcId }),
      });
      if (res.tv_config) tvConfig = res.tv_config;
      syncDetailButtons();
      showMobToast(isOn ? "Audio desactivado" : "Audio activado en TV");
    } catch (err) {
      showMobToast(err.message || "Error al cambiar audio", true);
    }
  });

  async function handlePcAction(pcId, action, btnEl = null) {
    if (btnEl) btnEl.disabled = true;
    try {
      if (action === "accept") {
        const res = await api(`/api/pcs/${encodeURIComponent(pcId)}/accept`, { method: "POST" });
        if (res && res.pc) pcs.set(pcId, res.pc);
        else if (pcs.has(pcId)) pcs.get(pcId).status = "accepted";
        showMobToast("Equipo aceptado");
      } else if (action === "reject") {
        await api(`/api/pcs/${encodeURIComponent(pcId)}/reject`, { method: "POST" });
        if (pcs.has(pcId)) {
          pcs.get(pcId).status = "rejected";
          pcs.get(pcId).online = false;
        }
        showMobToast("Equipo rechazado");
      } else if (action === "delete") {
        await api(`/api/pcs/${encodeURIComponent(pcId)}`, { method: "DELETE" });
        pcs.delete(pcId);
        showMobToast("Equipo eliminado");
      }
      renderPendingMobile();
      renderScreens();
      renderDevices();
      loadAdmin();
    } catch (err) {
      if (btnEl) btnEl.disabled = false;
      showMobToast(err.message || "No se pudo completar la acción", true);
    }
  }

  function renderPendingMobile() {
    const sec = document.getElementById("mob-pending-section");
    const listEl = document.getElementById("mob-pending-list");
    const cntEl = document.getElementById("mob-pending-count");
    if (!sec || !listEl) return;
    const pending = [...pcs.values()].filter((p) => p.status === "pending");
    if (cntEl) cntEl.textContent = String(pending.length);
    if (pending.length === 0) {
      sec.hidden = true;
      listEl.innerHTML = "";
      return;
    }
    sec.hidden = false;
    listEl.innerHTML = pending.map((p) => `
      <div class="mob-item-row">
        <div class="mob-item-meta">
          <span class="mob-item-title">${escapeHtml(p.name)}</span>
          <span class="mob-item-sub">${escapeHtml(p.ip || p.hostname || "")}</span>
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;">
          <button type="button" class="mob-btn" style="width:auto;padding:7px 12px;font-size:0.78rem;" data-p-acc="${escapeHtml(p.pc_id)}">Aceptar</button>
          <button type="button" class="mob-btn-outline" style="width:auto;padding:7px 12px;font-size:0.78rem;" data-p-rej="${escapeHtml(p.pc_id)}">Rechazar</button>
        </div>
      </div>`).join("");
    listEl.querySelectorAll("[data-p-acc]").forEach((b) => b.addEventListener("click", () => handlePcAction(b.dataset.pAcc, "accept", b)));
    listEl.querySelectorAll("[data-p-rej]").forEach((b) => b.addEventListener("click", () => handlePcAction(b.dataset.pRej, "reject", b)));
  }

  let lastMobScreensKey = "";

  function renderScreens() {
    const el = document.getElementById("mob-screens-list");
    const onlyOn = Boolean(tvConfig.only_online);
    const btnOnly = document.getElementById("mob-btn-only-online");
    if (btnOnly) btnOnly.textContent = onlyOn ? "Solo activas" : "Todas";
    const acceptedAll = [...pcs.values()].filter((p) => p.status === "accepted");
    const onlineAll = acceptedAll.filter((p) => p.online);
    const admPill = document.getElementById("mob-adm-pill");
    if (admPill) admPill.textContent = `${onlineAll.length} activa(s)`;
    const baseList = onlyOn ? onlineAll : acceptedAll;
    const filteredPcs = baseList.filter((p) => !admSearchQuery || `${p.name || ""} ${p.worker_user || ""} ${p.ip || ""}`.toLowerCase().includes(admSearchQuery));
    const boards = Array.isArray(window.__thalixMobCompanyBoards) ? window.__thalixMobCompanyBoards : [];
    const orderedItems = window.ThalixBoards
      ? window.ThalixBoards.orderScreens(boards, filteredPcs, tvConfig)
      : filteredPcs.map((p) => ({ id: p.pc_id, kind: "pc", pc: p, name: p.name }));
    if (orderedItems.length === 0) {
      lastMobScreensKey = "";
      el.innerHTML = `<div class="mob-card" style="grid-column:1/-1;text-align:center;color:var(--muted);">${onlyOn ? "Ninguna pantalla activa" : "Sin equipos aceptados"}</div>`;
      if (window.ThalixWebRTC) window.ThalixWebRTC.sync([]);
      return;
    }
    const overrides = tvConfig.tv_overrides || {};
    const nextKey = orderedItems.map((it) => `${it.kind}:${it.id}`).join("|");

    if (nextKey === lastMobScreensKey && el.children.length === orderedItems.length) {
      // Actualizar en sitio SIN destruir nodos <video>
      const rtcIds = [];
      orderedItems.forEach((item) => {
        const card = el.querySelector(`.mob-screen-card[data-screen-id="${CSS.escape(item.id)}"]`);
        if (!card) return;
        if (item.kind === "company") {
          const b = item.board;
          const body = card.querySelector(".mob-cb-body");
          if (body && window.ThalixBoards) body.innerHTML = window.ThalixBoards.renderBoardHtml(b, true);
          const isFija = tvConfig.mode === "focus" && tvConfig.focused_pc_id === b.screen_id && Boolean(tvConfig.focus_pinned);
          const btn = card.querySelector("[data-cb-pin]");
          if (btn) {
            btn.className = `mob-filter-pill ${isFija ? "active" : ""}`;
            btn.textContent = isFija ? "Fijada TV" : "Fijar TV";
          }
          return;
        }
        const p = item.pc;
        const globalPinned = tvConfig.mode === "focus" && tvConfig.focused_pc_id === p.pc_id && Boolean(tvConfig.focus_pinned);
        const anyTvPinned = Object.values(overrides).some((ov) => ov && ov.mode === "focus" && ov.focused_pc_id === p.pc_id && Boolean(ov.focus_pinned));
        const isFija = globalPinned || anyTvPinned;
        const badge = card.querySelector(".mob-screen-badge");
        if (badge) badge.textContent = isFija ? "Fija TV" : (p.online ? "En vivo" : "Sin servicio");
        const nameEl = card.querySelector(".mob-screen-name");
        if (nameEl) nameEl.textContent = p.name;
        const pnlEl = card.querySelector(".mob-screen-pnl");
        if (pnlEl) pnlEl.innerHTML = renderMobPnlMarkup(p.pnl, true);
        const vid = card.querySelector("video[data-webrtc-id]");
        if (vid && window.ThalixWebRTC) {
          if (p.online && p.webrtc_ready) {
            rtcIds.push(p.pc_id);
            window.ThalixWebRTC.attach(p.pc_id, vid, false, Number(p.sfu_session || 0));
          } else if (window.ThalixWebRTC.hasPeer(p.pc_id)) {
            window.ThalixWebRTC.detach(p.pc_id);
          }
        }
      });
      if (window.ThalixWebRTC) window.ThalixWebRTC.sync(rtcIds);
      return;
    }

    lastMobScreensKey = nextKey;
    el.innerHTML = orderedItems.map((item) => {
      if (item.kind === "company") {
        const b = item.board;
        const isFija = tvConfig.mode === "focus" && tvConfig.focused_pc_id === b.screen_id && Boolean(tvConfig.focus_pinned);
        return `
        <div class="mob-screen-card" data-screen-id="${escapeHtml(b.screen_id)}" style="grid-column:1/-1;background:#ffffff;border:1px solid var(--border);border-radius:16px;overflow:hidden;">
          <div class="mob-cb-body" style="max-height:240px;overflow:hidden;">${window.ThalixBoards.renderBoardHtml(b, true)}</div>
          <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-top:1px solid #f4f4f5;">
            <span style="font-size:0.78rem;font-weight:800;">${escapeHtml(b.name)}</span>
            <button type="button" class="mob-filter-pill ${isFija ? "active" : ""}" data-cb-pin="${escapeHtml(b.screen_id)}">${isFija ? "Fijada TV" : "Fijar TV"}</button>
          </div>
        </div>`;
      }
      const p = item.pc;
      const globalPinned = tvConfig.mode === "focus" && tvConfig.focused_pc_id === p.pc_id && Boolean(tvConfig.focus_pinned);
      const anyTvPinned = Object.values(overrides).some((ov) => ov && ov.mode === "focus" && ov.focused_pc_id === p.pc_id && Boolean(ov.focus_pinned));
      const isFija = globalPinned || anyTvPinned;
      const badgeTxt = isFija ? "Fija TV" : (p.online ? "En vivo" : "Sin servicio");
      return `
      <div class="mob-screen-card" data-screen-id="${escapeHtml(p.pc_id)}">
        <div class="mob-screen-thumb" data-open-detail="${escapeHtml(p.pc_id)}">
          <img data-id="${escapeHtml(p.pc_id)}" src="${p.online && p.frame ? `data:image/${p.frame_format === "webp" ? "webp" : "jpeg"};base64,${p.frame}` : ""}" style="${p.online && p.frame ? "" : "display:none"}" />
          <video class="webrtc-video" data-webrtc-id="${escapeHtml(p.pc_id)}" autoplay playsinline muted></video>
          <span class="mob-screen-badge">${badgeTxt}</span>
        </div>
        <div class="mob-screen-name">${escapeHtml(p.name)}</div>
        <div class="mob-screen-foot">
          <div class="mob-screen-pnl">${renderMobPnlMarkup(p.pnl, true)}</div>
          <button class="mob-mini-circle" data-open-detail="${escapeHtml(p.pc_id)}" title="Ver detalle">›</button>
        </div>
      </div>`;
    }).join("");

    el.querySelectorAll("[data-open-detail]").forEach((t) => t.addEventListener("click", () => openDetailSheet(t.dataset.openDetail)));
    el.querySelectorAll("[data-cb-pin]").forEach((btn) => btn.addEventListener("click", async () => {
      const sid = btn.dataset.cbPin;
      const isPinned = tvConfig.mode === "focus" && tvConfig.focused_pc_id === sid && Boolean(tvConfig.focus_pinned);
      try {
        const res = await api("/api/tv/config", {
          method: "POST",
          body: JSON.stringify({ mode: isPinned ? "grid" : "focus", focused_pc_id: isPinned ? null : sid, pinned: !isPinned }),
        });
        if (res.tv_config) tvConfig = res.tv_config;
        renderScreens();
      } catch (_) {}
    }));
    if (window.ThalixWebRTC) {
      const rtcIds = [];
      el.querySelectorAll("video[data-webrtc-id]").forEach((v) => {
        const pid = v.getAttribute("data-webrtc-id");
        const pcObj = pid && pcs.get(pid);
        if (pcObj && pcObj.online && pcObj.webrtc_ready) {
          rtcIds.push(pid);
          window.ThalixWebRTC.attach(pid, v, false, Number(pcObj.sfu_session || 0));
        }
      });
      window.ThalixWebRTC.sync(rtcIds);
    }
  }

  document.getElementById("mob-btn-only-online")?.addEventListener("click", async () => {
    const nextOnly = !Boolean(tvConfig.only_online);
    try {
      const res = await api("/api/tv/config", {
        method: "POST",
        body: JSON.stringify(nextOnly ? { only_online: true } : { only_online: false, hidden_pcs: [] }),
      });
      if (res.tv_config) tvConfig = res.tv_config;
      renderScreens();
      showMobToast(nextOnly ? "Mostrando solo activas en TV" : "Mostrando todas en TV");
    } catch (err) {
      showMobToast(err.message || "Error", true);
    }
  });

  document.getElementById("mob-btn-grid").addEventListener("click", async () => {
    try {
      const res = await api("/api/tv/config", { method: "POST", body: JSON.stringify({ mode: "grid", focused_pc_id: null, target_tv_id: "all" }) });
      if (res.tv_config) tvConfig = res.tv_config;
      if (Array.isArray(res.tvs)) { pairedTvs = res.tvs; renderTvs(pairedTvs); }
      renderScreens();
      showMobToast("Todas las TVs en cuadrícula");
    } catch (err) {
      showMobToast(err.message || "Error", true);
    }
  });

  document.getElementById("mob-key-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const tv_label = document.getElementById("mob-tv-label").value.trim() || "TV";
    const screens_per_view = Number(document.getElementById("mob-key-perview").value || 0);
    const reusable = document.getElementById("mob-key-reusable").checked;
    try {
      const res = await api("/api/tv/keys", {
        method: "POST",
        body: JSON.stringify({ tv_label, screens_per_view, reusable, ttl_minutes: reusable ? 43200 : 10 }),
      });
      document.getElementById("mob-key-val").textContent = res.key.code;
      document.getElementById("mob-key-box").hidden = false;
      showMobToast(reusable ? `Clave Multi-TV: ${res.key.code}` : `Clave creada: ${res.key.code}`);
      loadAdmin();
    } catch (err) {
      showMobToast(err.message || "No se pudo crear la clave", true);
    }
  });

  document.getElementById("mob-copy-key").addEventListener("click", () => {
    const k = document.getElementById("mob-key-val").textContent;
    if (navigator.clipboard) navigator.clipboard.writeText(k).catch(() => {});
    showMobToast("Clave copiada");
  });

  document.getElementById("mob-btn-reset")?.addEventListener("click", async () => {
    if (!confirm("¿Limpiar equipos, claves TV y caché PnL para empezar desde cero?")) return;
    await api("/api/system/reset", { method: "POST" });
    pcs.clear();
    renderPendingMobile();
    renderScreens();
    renderDevices();
    loadAdmin();
  });

  function renderTvs(tvs = []) {
    const el = document.getElementById("mob-tvs-list");
    if (!el) return;
    if (!tvs || tvs.length === 0) {
      el.innerHTML = `<div style="color:var(--muted);font-size:0.84rem;text-align:center;">Ninguna TV conectada</div>`;
      return;
    }
    el.innerHTML = tvs.map((t) => {
      const isFocused = t.active_mode === "focus" && t.active_pc_id;
      const modeLbl = isFocused
        ? (t.active_pinned ? `Fijada: ${t.active_pc_name || t.active_pc_id}` : `15s: ${t.active_pc_name || t.active_pc_id}`)
        : "Libre";
      return `
      <div class="mob-item-row">
        <div class="mob-item-meta">
          <span class="mob-item-title">${escapeHtml(t.label || t.name || "TV")}</span>
          <span class="mob-item-sub">${t.revoked ? "Revocada" : (t.online ? "En línea" : "Inactiva")} · ${escapeHtml(modeLbl)}</span>
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;">
          ${!t.revoked && isFocused ? `<button type="button" class="mob-btn-outline" style="width:auto;padding:7px 11px;font-size:0.78rem;" data-rel-tv="${escapeHtml(t.tv_id)}">Soltar</button>` : ""}
          ${t.revoked ? "" : `<button type="button" class="mob-btn-outline" style="width:auto;padding:7px 11px;font-size:0.78rem;color:var(--danger);border-color:#fecaca;" data-rev-tv="${escapeHtml(t.tv_id)}">Quitar</button>`}
        </div>
      </div>`;
    }).join("");
    el.querySelectorAll("[data-rel-tv]").forEach((b) => b.addEventListener("click", async () => {
      try {
        const res = await api("/api/tv/config", { method: "POST", body: JSON.stringify({ mode: "grid", focused_pc_id: null, target_tv_id: b.dataset.relTv }) });
        if (res.tv_config) tvConfig = res.tv_config;
        if (Array.isArray(res.tvs)) { pairedTvs = res.tvs; renderTvs(pairedTvs); }
        renderScreens();
        showMobToast("TV liberada");
      } catch (err) {
        showMobToast(err.message || "Error", true);
      }
    }));
    el.querySelectorAll("[data-rev-tv]").forEach((b) => b.addEventListener("click", async () => {
      try {
        await api(`/api/tvs/${encodeURIComponent(b.dataset.revTv)}/revoke`, { method: "POST" });
        showMobToast("TV desvinculada");
        loadAdmin();
      } catch (err) {
        showMobToast(err.message || "Error", true);
      }
    }));
  }

  function renderDevices() {
    const el = document.getElementById("mob-devices-list");
    let list = [...pcs.values()];
    if (eqFilter === "pending") list = list.filter((p) => p.status === "pending");
    else if (eqFilter === "accepted") list = list.filter((p) => p.status === "accepted");
    else if (eqFilter === "rejected") list = list.filter((p) => p.status === "rejected");
    if (list.length === 0) {
      el.innerHTML = `<div class="mob-card" style="text-align:center;color:var(--muted);font-size:0.86rem;">Sin dispositivos</div>`;
      return;
    }
    el.innerHTML = list.map((p) => `
      <div class="mob-item-row">
        <div class="mob-item-meta">
          <span class="mob-item-title">${escapeHtml(p.name)}</span>
          <span class="mob-item-sub">${escapeHtml(p.ip || "")} · ${escapeHtml(p.status)}</span>
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;">
          ${p.status !== "accepted" ? `<button type="button" class="mob-btn" style="width:auto;padding:7px 12px;font-size:0.78rem;" data-acc="${escapeHtml(p.pc_id)}">Aceptar</button>` : ""}
          ${p.status !== "rejected" ? `<button type="button" class="mob-btn-outline" style="width:auto;padding:7px 12px;font-size:0.78rem;" data-rej="${escapeHtml(p.pc_id)}">${p.status === "accepted" ? "Revocar" : "Rechazar"}</button>` : ""}
          ${p.status === "rejected" ? `<button type="button" class="mob-btn-outline" style="width:auto;padding:7px 12px;font-size:0.78rem;color:var(--danger);border-color:#fecaca;" data-del="${escapeHtml(p.pc_id)}">Eliminar</button>` : ""}
        </div>
      </div>`).join("");
    el.querySelectorAll("[data-acc]").forEach((b) => b.addEventListener("click", () => handlePcAction(b.dataset.acc, "accept", b)));
    el.querySelectorAll("[data-rej]").forEach((b) => b.addEventListener("click", () => handlePcAction(b.dataset.rej, "reject", b)));
    el.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", () => handlePcAction(b.dataset.del, "delete", b)));
  }

  document.querySelectorAll("#mob-company-pills [data-comp-preset]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const p = btn.dataset.compPreset;
      const vc = p === "agencia" ? ["agencia"] : p === "backster" ? ["backster"] : p === "both" ? ["agencia", "backster"] : [];
      document.querySelectorAll("#mob-company-pills [data-comp-preset]").forEach((b) => b.classList.toggle("active", b === btn));
      try {
        await api("/api/tv/config", { method: "POST", body: JSON.stringify({ visible_companies: vc }) });
      } catch (_) {}
    });
  });

  function renderUsers(users = []) {
    const el = document.getElementById("mob-users-list");
    const pending = users.filter((u) => u.status === "pending");
    const admitted = users.filter((u) => u.status !== "pending");
    let html = "";
    if (pending.length) {
      html += `<div style="font-size:0.78rem;font-weight:700;color:#71717a;margin:4px 0;">Solicitudes por admitir (${pending.length})</div>`;
      html += pending.map((u) => `
        <div class="mob-item-row">
          <div class="mob-item-meta">
            <span class="mob-item-title">${escapeHtml(u.display_name || u.username)}</span>
            <span class="mob-item-sub">@${escapeHtml(u.username)} · Pendiente</span>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="mob-btn" data-u-admit="${escapeHtml(u.username)}" style="width:auto;padding:6px 10px;font-size:0.75rem;">Admitir</button>
            <button type="button" class="mob-btn-outline" data-u-reject="${escapeHtml(u.username)}" style="width:auto;padding:6px 10px;font-size:0.75rem;color:var(--danger);border-color:#fecaca;">Rechazar</button>
          </div>
        </div>`).join("");
    }
    html += admitted.map((u) => `
      <div class="mob-item-row">
        <div class="mob-item-meta">
          <span class="mob-item-title">${escapeHtml(u.display_name || u.username)}</span>
          <span class="mob-item-sub">@${escapeHtml(u.username)}</span>
        </div>
        <select class="mob-select" data-u-role="${escapeHtml(u.username)}">
          <option value="admin" ${u.role === "admin" ? "selected" : ""}>Admin</option>
          <option value="tv" ${u.role === "tv" ? "selected" : ""}>TV</option>
          <option value="client" ${u.role === "client" ? "selected" : ""}>Cliente</option>
        </select>
      </div>`).join("");
    el.innerHTML = html;
    el.querySelectorAll("[data-u-admit]").forEach((btn) => btn.addEventListener("click", async () => {
      try { await api(`/api/users/${encodeURIComponent(btn.dataset.uAdmit)}/admit`, { method: "POST", body: JSON.stringify({ role: "client" }) }); loadAdmin(); }
      catch (_) {}
    }));
    el.querySelectorAll("[data-u-reject]").forEach((btn) => btn.addEventListener("click", async () => {
      try { await api(`/api/users/${encodeURIComponent(btn.dataset.uReject)}/reject`, { method: "POST" }); loadAdmin(); }
      catch (_) {}
    }));
    el.querySelectorAll("[data-u-role]").forEach((sel) => sel.addEventListener("change", async () => {
      try { await api(`/api/users/${encodeURIComponent(sel.dataset.uRole)}`, { method: "PATCH", body: JSON.stringify({ role: sel.value }) }); }
      catch (_) { loadAdmin(); }
    }));
  }

  const mobApisDraft = { cli: [], adm: [] };

  function renderMobOwnApis(prefix) {
    const listEl = document.getElementById(`mob-${prefix}-apis-list`);
    if (!listEl) return;
    const arr = mobApisDraft[prefix] || [];
    listEl.innerHTML = "";
    if (!arr.length) {
      listEl.innerHTML = `<div style="font-size:0.8rem;color:var(--muted);">Sin APIs agregadas.</div>`;
      return;
    }
    arr.forEach((item, idx) => {
      const card = document.createElement("div");
      card.style.cssText = "display:flex;flex-direction:column;gap:7px;padding:10px;border:1px solid var(--border);border-radius:14px;background:#fafafa;";
      card.innerHTML = `
        <div style="display:flex;gap:6px;align-items:center;">
          <input class="mob-input" data-mf="name" placeholder="Nombre empresa" value="${escapeHtml(item.name || "")}" style="flex:1;padding:9px 11px;" />
          <button type="button" class="mob-btn-outline" data-mdel="${idx}" style="width:auto;padding:8px 11px;font-size:0.76rem;color:var(--danger);border-color:#fecaca;">Quitar</button>
        </div>
        <input class="mob-input" data-mf="api_url" placeholder="http://192.168.0.50:7878/api/metrics/agencia" value="${escapeHtml(item.api_url || "")}" style="padding:9px 11px;" />
        <input class="mob-input" type="password" data-mf="api_key" placeholder="Token / API Key (opcional)" value="${escapeHtml(item.api_key || "")}" style="padding:9px 11px;" />
      `;
      card.querySelectorAll("[data-mf]").forEach((inp) => {
        inp.addEventListener("input", () => { mobApisDraft[prefix][idx][inp.dataset.mf] = inp.value; });
      });
      card.querySelector("[data-mdel]").addEventListener("click", () => {
        mobApisDraft[prefix].splice(idx, 1);
        renderMobOwnApis(prefix);
      });
      listEl.appendChild(card);
    });
  }

  async function loadMobOwnApis(prefix) {
    try {
      const d = await api(`/api/my-device/pnl-apis?pc_id=${encodeURIComponent(getMobileId().toLowerCase())}`);
      const chk = document.getElementById(`mob-${prefix}-pnl-enabled`);
      if (chk) chk.checked = d.pnl_enabled !== false;
      mobApisDraft[prefix] = Array.isArray(d.apis) ? d.apis.map((a) => ({ ...a })) : [];
      renderMobOwnApis(prefix);
    } catch (_) {}
  }

  ["cli", "adm"].forEach((prefix) => {
    document.getElementById(`mob-${prefix}-add-api`)?.addEventListener("click", () => {
      mobApisDraft[prefix].push({ id: `api-${Date.now()}`, name: `Empresa ${mobApisDraft[prefix].length + 1}`, api_url: "", api_key: "" });
      renderMobOwnApis(prefix);
    });
    document.getElementById(`mob-${prefix}-save-apis`)?.addEventListener("click", async () => {
      const msgEl = document.getElementById(`mob-${prefix}-apis-msg`);
      if (msgEl) msgEl.textContent = "Guardando...";
      try {
        await api("/api/my-device/pnl-apis", {
          method: "POST",
          body: JSON.stringify({
            pc_id: getMobileId().toLowerCase(),
            pnl_enabled: Boolean(document.getElementById(`mob-${prefix}-pnl-enabled`)?.checked),
            apis: mobApisDraft[prefix].filter((a) => String(a.api_url || "").trim()),
          }),
        });
        if (msgEl) msgEl.textContent = "APIs guardadas";
        if (prefix === "cli") refreshClientPnl();
      } catch (err) {
        if (msgEl) msgEl.textContent = err.message || "Error";
      }
    });
  });

  let mobPendingUpdateUrl = "";
  function cmpMobVer(a, b) {
    const pa = String(a || "0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    const pb = String(b || "0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d !== 0) return d;
    }
    return 0;
  }
  function applyMobUpdateInfo(data, manual = false) {
    const targetKey = window.ThalixIOSMobile ? "ios" : "mobile";
    const info = data && data.targets && data.targets[targetKey];
    const banner = document.getElementById("mob-update-banner");
    const txt = document.getElementById("mob-update-text");
    const localVer = (window.ThalixAndroidMobile && typeof window.ThalixAndroidMobile.getAppVersion === "function")
      ? window.ThalixAndroidMobile.getAppVersion()
      : "6.0.1";
    const vCli = document.getElementById("mob-cli-ver-lbl");
    const vAdm = document.getElementById("mob-adm-ver-lbl");
    if (vCli) vCli.textContent = `v${localVer}`;
    if (vAdm) vAdm.textContent = `v${localVer}`;
    if (info && info.available && cmpMobVer(info.version, localVer) > 0) {
      mobPendingUpdateUrl = /^https?:\/\//i.test(info.download_url)
        ? info.download_url
        : `${window.location.origin}${info.download_url}`;
      if (txt) txt.textContent = `Actualización disponible (v${info.version})`;
      if (banner) banner.hidden = false;
      if (manual) showMobToast(`Actualización v${info.version} disponible`);
    } else {
      mobPendingUpdateUrl = "";
      if (banner) banner.hidden = true;
      if (manual) showMobToast(`Ya tienes la última versión (v${localVer})`);
    }
  }
  async function checkMobUpdate(manual = false) {
    if (manual) showMobToast("Buscando actualizaciones...");
    try {
      const d = await api(manual ? "/api/update/latest?force=1" : "/api/update/latest");
      applyMobUpdateInfo(d, manual);
    } catch (_) {
      if (manual) showMobToast("No se pudo verificar con el servidor", true);
    }
  }
  document.getElementById("mob-cli-check-update")?.addEventListener("click", () => checkMobUpdate(true));
  document.getElementById("mob-adm-check-update")?.addEventListener("click", () => checkMobUpdate(true));
  window.__thalixUpdateError = (m) => showMobToast(m || "Error al actualizar", true);
  document.getElementById("mob-btn-apply-update")?.addEventListener("click", () => {
    if (!mobPendingUpdateUrl) return;
    showMobToast("Descargando actualización...");
    if (window.ThalixAndroidMobile && typeof window.ThalixAndroidMobile.downloadAndInstallUpdate === "function") {
      window.ThalixAndroidMobile.downloadAndInstallUpdate(mobPendingUpdateUrl);
    } else {
      window.location.href = mobPendingUpdateUrl;
    }
  });

  init();
  checkMobUpdate(false);
  setInterval(() => checkMobUpdate(false), 25000);
})();
