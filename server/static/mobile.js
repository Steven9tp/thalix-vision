(() => {
  const loginView = document.getElementById("mob-login-view");
  const clientView = document.getElementById("mob-client-view");
  const adminView = document.getElementById("mob-admin-view");

  let me = null;
  let pcs = new Map();
  let tvConfig = { mode: "grid", focused_pc_id: null, pinned: false };
  let ws = null;
  let agentWs = null;
  let shareStream = null;
  let shareTimer = null;
  let pnlTimer = null;
  let lastAuthUser = "";
  let lastAuthPass = "";
  let admSearchQuery = "";
  let eqFilter = "all";
  let detailPcId = null;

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
    stopShare();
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

  document.getElementById("mob-cli-remember")?.addEventListener("change", (e) => syncRememberBoxes(Boolean(e.target.checked)));
  document.getElementById("mob-adm-remember")?.addEventListener("change", (e) => syncRememberBoxes(Boolean(e.target.checked)));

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
      const [info, tvs, users] = await Promise.all([api("/api/info"), api("/api/tvs"), api("/api/users")]);
      document.getElementById("mob-port-lbl").textContent = String(info.port);
      if (info.tv_code) {
        document.getElementById("mob-key-val").textContent = info.tv_code;
        document.getElementById("mob-key-box").hidden = false;
      }
      (info.pcs || []).forEach((p) => pcs.set(p.pc_id, p));
      if (info.tv_config) tvConfig = info.tv_config;
      renderScreens();
      renderDevices();
      renderTvs(tvs.tvs || []);
      renderUsers(users.users || []);
    } catch (_) {}
  }

  function connectAdminWs() {
    if (ws) ws.close();
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${window.location.host}/ws/master`);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "init") {
        pcs.clear();
        (msg.pcs || []).forEach((p) => pcs.set(p.pc_id, p));
        if (msg.tv_config) tvConfig = msg.tv_config;
        renderScreens();
        renderDevices();
      } else if (msg.type === "tv_status" && msg.tv_config) {
        tvConfig = msg.tv_config;
        renderScreens();
      } else if (msg.type === "pc_status" && msg.pc) {
        pcs.set(msg.pc.pc_id, msg.pc);
        renderScreens();
        renderDevices();
      } else if (msg.type === "pc_removed") {
        pcs.delete(msg.pc_id);
        renderScreens();
        renderDevices();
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
  }

  function openDetailSheet(pcId) {
    const p = pcs.get(pcId);
    if (!p) return;
    detailPcId = pcId;
    document.getElementById("mob-detail-title").textContent = p.name || pcId;
    const dImg = document.getElementById("mob-detail-img");
    dImg.src = p.frame ? `data:image/${p.frame_format === "webp" ? "webp" : "jpeg"};base64,${p.frame}` : "";
    document.getElementById("mob-detail-pnl").innerHTML = renderMobPnlMarkup(p.pnl, false);
    const isFija = tvConfig.mode === "focus" && tvConfig.focused_pc_id === pcId && tvConfig.pinned;
    const pinBtn = document.getElementById("mob-detail-pin");
    pinBtn.textContent = isFija ? "Soltar fija" : "Fijar en TV";
    pinBtn.dataset.pinned = isFija ? "1" : "0";
    document.getElementById("mob-detail-sheet").hidden = false;
  }

  document.getElementById("mob-detail-close")?.addEventListener("click", () => {
    detailPcId = null;
    document.getElementById("mob-detail-sheet").hidden = true;
  });
  document.getElementById("mob-detail-pin")?.addEventListener("click", async (e) => {
    if (!detailPcId) return;
    const isUnpin = e.currentTarget.dataset.pinned === "1";
    await api("/api/tv/config", {
      method: "POST",
      body: JSON.stringify({ mode: isUnpin ? "grid" : "focus", focused_pc_id: isUnpin ? null : detailPcId, pinned: !isUnpin }),
    });
    document.getElementById("mob-detail-sheet").hidden = true;
    detailPcId = null;
  });
  document.getElementById("mob-detail-focus")?.addEventListener("click", async () => {
    if (!detailPcId) return;
    await api("/api/tv/config", {
      method: "POST",
      body: JSON.stringify({ mode: "focus", focused_pc_id: detailPcId, pinned: false }),
    });
    document.getElementById("mob-detail-sheet").hidden = true;
    detailPcId = null;
  });

  function renderScreens() {
    const el = document.getElementById("mob-screens-list");
    const onlineAll = [...pcs.values()].filter((p) => p.online && p.status === "accepted");
    const admPill = document.getElementById("mob-adm-pill");
    if (admPill) admPill.textContent = `${onlineAll.length} activa(s)`;
    const online = onlineAll.filter((p) => !admSearchQuery || `${p.name || ""} ${p.worker_user || ""} ${p.ip || ""}`.toLowerCase().includes(admSearchQuery));
    if (online.length === 0) {
      el.innerHTML = `<div class="mob-card" style="grid-column:1/-1;text-align:center;color:var(--muted);">Ninguna pantalla transmitiendo</div>`;
      return;
    }
    el.innerHTML = online.map((p) => {
      const isFija = tvConfig.mode === "focus" && tvConfig.focused_pc_id === p.pc_id && tvConfig.pinned;
      return `
      <div class="mob-screen-card">
        <div class="mob-screen-thumb" data-open-detail="${escapeHtml(p.pc_id)}">
          <img data-id="${escapeHtml(p.pc_id)}" src="${p.frame ? `data:image/${p.frame_format === "webp" ? "webp" : "jpeg"};base64,${p.frame}` : ""}" style="${p.frame ? "" : "display:none"}" />
          <span class="mob-screen-badge">${isFija ? "Fija TV" : "En vivo"}</span>
        </div>
        <div class="mob-screen-name">${escapeHtml(p.name)}</div>
        <div class="mob-screen-foot">
          <div>${renderMobPnlMarkup(p.pnl, true)}</div>
          <button class="mob-mini-circle" data-open-detail="${escapeHtml(p.pc_id)}" title="Ver detalle">›</button>
        </div>
      </div>`;
    }).join("");

    el.querySelectorAll("[data-open-detail]").forEach((t) => t.addEventListener("click", () => openDetailSheet(t.dataset.openDetail)));
  }

  document.getElementById("mob-btn-grid").addEventListener("click", () => {
    api("/api/tv/config", { method: "POST", body: JSON.stringify({ mode: "grid", focused_pc_id: null }) });
  });

  document.getElementById("mob-key-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const label = document.getElementById("mob-tv-label").value.trim() || "TV";
    const per_view = Number(document.getElementById("mob-key-perview").value || 0);
    const reusable = document.getElementById("mob-key-reusable").checked;
    const res = await api("/api/tv/keys", {
      method: "POST",
      body: JSON.stringify({ label, per_view, reusable }),
    });
    document.getElementById("mob-key-val").textContent = res.key.code;
    document.getElementById("mob-key-box").hidden = false;
    loadAdmin();
  });

  document.getElementById("mob-copy-key").addEventListener("click", () => {
    const k = document.getElementById("mob-key-val").textContent;
    if (navigator.clipboard) navigator.clipboard.writeText(k).catch(() => {});
  });

  document.getElementById("mob-btn-reset")?.addEventListener("click", async () => {
    if (!confirm("¿Limpiar equipos, claves TV y caché PnL para empezar desde cero?")) return;
    await api("/api/system/reset", { method: "POST" });
    pcs.clear();
    renderScreens();
    renderDevices();
    loadAdmin();
  });

  function renderTvs(tvs = []) {
    const el = document.getElementById("mob-tvs-list");
    if (!tvs || tvs.length === 0) {
      el.innerHTML = `<div style="color:var(--muted);font-size:0.84rem;text-align:center;">Ninguna TV conectada</div>`;
      return;
    }
    el.innerHTML = tvs.map((t) => `
      <div class="mob-item-row">
        <div class="mob-item-meta">
          <span class="mob-item-title">${escapeHtml(t.label || t.name || "TV")}</span>
          <span class="mob-item-sub">${t.online ? "En línea" : "Inactiva"}</span>
        </div>
        <button class="mob-btn-outline" style="width:auto;padding:7px 12px;color:var(--danger);border-color:#fecaca;" data-rev-tv="${escapeHtml(t.tv_id)}">Quitar</button>
      </div>`).join("");
    el.querySelectorAll("[data-rev-tv]").forEach((b) => b.addEventListener("click", async () => {
      await api(`/api/tvs/${encodeURIComponent(b.dataset.revTv)}/revoke`, { method: "POST" });
      loadAdmin();
    }));
  }

  function renderDevices() {
    const el = document.getElementById("mob-devices-list");
    let list = [...pcs.values()];
    if (eqFilter === "pending") list = list.filter((p) => p.status === "pending");
    else if (eqFilter === "accepted") list = list.filter((p) => p.status === "accepted");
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
          ${p.status !== "accepted" ? `<button class="mob-btn" style="width:auto;padding:7px 12px;font-size:0.78rem;" data-acc="${escapeHtml(p.pc_id)}">Aceptar</button>` : ""}
          <button class="mob-btn-outline" style="width:auto;padding:7px 12px;font-size:0.78rem;" data-rej="${escapeHtml(p.pc_id)}">${p.status === "accepted" ? "Revocar" : "Rechazar"}</button>
        </div>
      </div>`).join("");
    el.querySelectorAll("[data-acc]").forEach((b) => b.addEventListener("click", () => api(`/api/pcs/${encodeURIComponent(b.dataset.acc)}/accept`, { method: "POST" })));
    el.querySelectorAll("[data-rej]").forEach((b) => b.addEventListener("click", () => api(`/api/pcs/${encodeURIComponent(b.dataset.rej)}/reject`, { method: "POST" })));
  }

  function renderUsers(users = []) {
    const el = document.getElementById("mob-users-list");
    el.innerHTML = users.map((u) => `
      <div class="mob-item-row">
        <div class="mob-item-meta">
          <span class="mob-item-title">${escapeHtml(u.display_name || u.username)}</span>
          <span class="mob-item-sub">@${escapeHtml(u.username)}</span>
        </div>
        <select class="mob-select" data-u-role="${escapeHtml(u.username)}">
          <option value="admin" ${u.role === "admin" ? "selected" : ""}>Admin</option>
          <option value="client" ${u.role === "client" ? "selected" : ""}>Cliente</option>
        </select>
      </div>`).join("");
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

  init();
})();
