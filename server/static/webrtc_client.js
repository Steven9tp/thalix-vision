(() => {
  const peers = new Map();

  function cleanupEntry(pcId) {
    const entry = peers.get(pcId);
    if (!entry) return;
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    if (entry.watchdogTimer) {
      clearTimeout(entry.watchdogTimer);
      entry.watchdogTimer = null;
    }
    if (entry.statsTimer) {
      clearInterval(entry.statsTimer);
      entry.statsTimer = null;
    }
    try {
      entry.pc.ontrack = null;
      entry.pc.oniceconnectionstatechange = null;
      entry.pc.close();
    } catch (_) {}
    if (entry.videoEl) {
      try {
        entry.videoEl.onloadeddata = null;
        entry.videoEl.onplaying = null;
        entry.videoEl.onresize = null;
        entry.videoEl.srcObject = null;
      } catch (_) {}
      const wrap = entry.videoEl.parentElement;
      if (wrap) wrap.classList.remove("webrtc-active");
    }
    peers.delete(pcId);
  }

  function applyAudioState(entry) {
    if (!entry || !entry.videoEl) return;
    const vid = entry.videoEl;
    if (entry.isAudioActive && entry.connected) {
      vid.muted = false;
      vid.play().catch(() => {
        // Fallback: keep video playing muted if WebView blocks unmuted play
        vid.muted = true;
        vid.play().catch(() => {});
      });
    } else {
      vid.muted = true;
    }
  }

  function revealWhenDecoded(pcId, entry) {
    const vid = entry.videoEl;
    if (!vid) return;
    const tryReveal = () => {
      const cur = peers.get(pcId);
      if (!cur || cur !== entry || !cur.videoEl) return;
      if (cur.videoEl.videoWidth > 0 && cur.videoEl.videoHeight > 0) {
        if (cur.watchdogTimer) {
          clearTimeout(cur.watchdogTimer);
          cur.watchdogTimer = null;
        }
        cur.connected = true;
        const wrap = cur.videoEl.parentElement;
        if (wrap) wrap.classList.add("webrtc-active");
        applyAudioState(cur);
      }
    };
    vid.onloadeddata = tryReveal;
    vid.onplaying = tryReveal;
    vid.onresize = tryReveal;
    tryReveal();
  }

  function scheduleRetry(pcId, delayMs = 2500) {
    const cur = peers.get(pcId);
    if (!cur || cur.retryTimer) return;
    cur.connected = false;
    const wrap = cur.videoEl && cur.videoEl.parentElement;
    if (wrap) wrap.classList.remove("webrtc-active");
    cur.retryTimer = setTimeout(() => {
      const latest = peers.get(pcId);
      if (latest && latest.videoEl && document.contains(latest.videoEl)) {
        startPeer(pcId, latest.videoEl, latest.isAudioActive);
      } else {
        cleanupEntry(pcId);
      }
    }, delayMs);
  }

  async function startPeer(pcId, videoEl, isAudioActive) {
    cleanupEntry(pcId);
    if (!window.RTCPeerConnection || !videoEl) return;

    const pc = new RTCPeerConnection({ iceServers: [] });
    const entry = {
      pc,
      videoEl,
      isAudioActive: Boolean(isAudioActive),
      connected: false,
      retryTimer: null,
      watchdogTimer: null,
      statsTimer: null,
      lastFramesDecoded: -1,
      stallCount: 0,
    };
    peers.set(pcId, entry);

    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });

    const remoteStream = new MediaStream();

    pc.ontrack = (ev) => {
      const cur = peers.get(pcId);
      if (!cur || cur.pc !== pc) return;
      if (ev.track) {
        remoteStream.addTrack(ev.track);
      }
      if (cur.videoEl.srcObject !== remoteStream) {
        cur.videoEl.srcObject = remoteStream;
      }
      // Always start muted so autoplay NEVER pauses or shows a Play icon
      cur.videoEl.muted = true;
      cur.videoEl.playsInline = true;
      cur.videoEl.autoplay = true;
      cur.videoEl.controls = false;
      revealWhenDecoded(pcId, cur);
      cur.videoEl.play().catch(() => {});
      // If only audio track arrived and audio is requested, allow audio even before video decodes
      if (ev.track && ev.track.kind === "audio" && cur.isAudioActive) {
        cur.videoEl.muted = false;
        cur.videoEl.play().catch(() => {
          cur.videoEl.muted = true;
          cur.videoEl.play().catch(() => {});
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      const cur = peers.get(pcId);
      if (!cur || cur.pc !== pc) return;
      const st = pc.iceConnectionState;
      if (st === "failed" || st === "disconnected" || st === "closed") {
        scheduleRetry(pcId, 800);
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const res = await fetch(`/api/webrtc/subscribe/${encodeURIComponent(pcId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sdp: offer.sdp, type: offer.type }),
      });
      if (!res.ok) throw new Error("SFU unavailable");
      const answer = await res.json();
      const cur = peers.get(pcId);
      if (!cur || cur.pc !== pc) return;
      await pc.setRemoteDescription(new RTCSessionDescription(answer));

      // Watchdog: if no video frame decodes within 6s, keep fallback <img> visible and retry
      cur.watchdogTimer = setTimeout(() => {
        const latest = peers.get(pcId);
        if (!latest || latest !== cur) return;
        if (!latest.connected || !latest.videoEl || latest.videoEl.videoWidth === 0) {
          scheduleRetry(pcId, 2500);
        }
      }, 6000);

      // Continuous freeze detector: if decoded video frames stall for ~12s, auto-recover
      cur.statsTimer = setInterval(async () => {
        const latest = peers.get(pcId);
        if (!latest || latest !== cur || !latest.connected) return;
        try {
          const stats = await pc.getStats();
          let decoded = -1;
          stats.forEach((r) => {
            if (r.type === "inbound-rtp" && r.kind === "video" && typeof r.framesDecoded === "number") {
              decoded = r.framesDecoded;
            }
          });
          if (decoded >= 0) {
            if (decoded > latest.lastFramesDecoded) {
              latest.lastFramesDecoded = decoded;
              latest.stallCount = 0;
            } else {
              latest.stallCount += 1;
              if (latest.stallCount >= 5) {
                scheduleRetry(pcId, 600);
              }
            }
          }
        } catch (_) {}
      }, 4000);
    } catch (_) {
      scheduleRetry(pcId, 3000);
    }
  }

  window.ThalixWebRTC = {
    attach(pcId, videoEl, isAudioActive = false) {
      if (!pcId || !videoEl || !window.RTCPeerConnection) return;
      const existing = peers.get(pcId);
      if (existing) {
        existing.isAudioActive = Boolean(isAudioActive);
        if (existing.videoEl === videoEl) {
          applyAudioState(existing);
          if (existing.connected && videoEl.videoWidth > 0) {
            const wrap = videoEl.parentElement;
            if (wrap) wrap.classList.add("webrtc-active");
          }
          return;
        }
        if (existing.connected && existing.videoEl && existing.videoEl.srcObject) {
          const stream = existing.videoEl.srcObject;
          existing.videoEl = videoEl;
          videoEl.srcObject = stream;
          videoEl.muted = true;
          videoEl.controls = false;
          revealWhenDecoded(pcId, existing);
          videoEl.play().catch(() => {});
          return;
        }
      }
      startPeer(pcId, videoEl, isAudioActive);
    },

    setAudioTarget(audioPcId, localMuted = false) {
      for (const [id, entry] of peers.entries()) {
        entry.isAudioActive = !localMuted && Boolean(audioPcId) && id === audioPcId;
        applyAudioState(entry);
      }
    },

    isConnected(pcId) {
      const entry = peers.get(pcId);
      return Boolean(entry && entry.connected);
    },

    hasPeer(pcId) {
      return peers.has(pcId);
    },

    detach(pcId) {
      cleanupEntry(pcId);
    },

    sync(activePcIds) {
      const keep = new Set(activePcIds || []);
      for (const id of Array.from(peers.keys())) {
        if (!keep.has(id)) cleanupEntry(id);
      }
    },
  };
})();
