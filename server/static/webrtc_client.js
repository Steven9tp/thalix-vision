(() => {
  const peers = new Map();

  function cleanupEntry(pcId) {
    const entry = peers.get(pcId);
    if (!entry) return;
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    try {
      entry.pc.ontrack = null;
      entry.pc.oniceconnectionstatechange = null;
      entry.pc.close();
    } catch (_) {}
    if (entry.videoEl) {
      try {
        entry.videoEl.srcObject = null;
      } catch (_) {}
      const wrap = entry.videoEl.parentElement;
      if (wrap) wrap.classList.remove("webrtc-active");
    }
    peers.delete(pcId);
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
    };
    peers.set(pcId, entry);

    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });

    pc.ontrack = (ev) => {
      const cur = peers.get(pcId);
      if (!cur || cur.pc !== pc) return;
      const stream = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);
      if (cur.videoEl.srcObject !== stream) {
        cur.videoEl.srcObject = stream;
      }
      cur.videoEl.muted = !cur.isAudioActive;
      cur.videoEl.playsInline = true;
      cur.videoEl.autoplay = true;
      cur.videoEl.play().catch(() => {});
      cur.connected = true;
      const wrap = cur.videoEl.parentElement;
      if (wrap) wrap.classList.add("webrtc-active");
    };

    pc.oniceconnectionstatechange = () => {
      const cur = peers.get(pcId);
      if (!cur || cur.pc !== pc) return;
      const st = pc.iceConnectionState;
      if (st === "failed" || st === "disconnected" || st === "closed") {
        cur.connected = false;
        const wrap = cur.videoEl && cur.videoEl.parentElement;
        if (wrap) wrap.classList.remove("webrtc-active");
        if (!cur.retryTimer) {
          cur.retryTimer = setTimeout(() => {
            const latest = peers.get(pcId);
            if (latest && latest.videoEl && document.contains(latest.videoEl)) {
              startPeer(pcId, latest.videoEl, latest.isAudioActive);
            } else {
              cleanupEntry(pcId);
            }
          }, 2200);
        }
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
    } catch (_) {
      const cur = peers.get(pcId);
      if (!cur || cur.pc !== pc) return;
      cur.connected = false;
      const wrap = cur.videoEl && cur.videoEl.parentElement;
      if (wrap) wrap.classList.remove("webrtc-active");
      if (!cur.retryTimer) {
        cur.retryTimer = setTimeout(() => {
          const latest = peers.get(pcId);
          if (latest && latest.videoEl && document.contains(latest.videoEl)) {
            startPeer(pcId, latest.videoEl, latest.isAudioActive);
          } else {
            cleanupEntry(pcId);
          }
        }, 3000);
      }
    }
  }

  window.ThalixWebRTC = {
    attach(pcId, videoEl, isAudioActive = false) {
      if (!pcId || !videoEl || !window.RTCPeerConnection) return;
      const existing = peers.get(pcId);
      if (existing) {
        existing.isAudioActive = Boolean(isAudioActive);
        if (existing.videoEl === videoEl) {
          videoEl.muted = !existing.isAudioActive;
          if (existing.connected) {
            const wrap = videoEl.parentElement;
            if (wrap) wrap.classList.add("webrtc-active");
          }
          return;
        }
        // Re-bind existing stream to new DOM element without renegotiating
        if (existing.connected && existing.videoEl && existing.videoEl.srcObject) {
          const stream = existing.videoEl.srcObject;
          existing.videoEl = videoEl;
          videoEl.srcObject = stream;
          videoEl.muted = !existing.isAudioActive;
          videoEl.play().catch(() => {});
          const wrap = videoEl.parentElement;
          if (wrap) wrap.classList.add("webrtc-active");
          return;
        }
      }
      startPeer(pcId, videoEl, isAudioActive);
    },

    setAudioTarget(audioPcId, localMuted = false) {
      for (const [id, entry] of peers.entries()) {
        const shouldPlay = !localMuted && Boolean(audioPcId) && id === audioPcId;
        entry.isAudioActive = shouldPlay;
        if (entry.videoEl) {
          entry.videoEl.muted = !shouldPlay;
          if (shouldPlay) {
            entry.videoEl.play().catch(() => {});
          }
        }
      }
    },

    isConnected(pcId) {
      const entry = peers.get(pcId);
      return Boolean(entry && entry.connected);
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
