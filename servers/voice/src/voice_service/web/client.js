(() => {
  const params = new URLSearchParams(location.search);
  const ticket = params.get('ticket') || '';
  if (ticket) history.replaceState(null, '', location.pathname);
  const orb = document.getElementById('orb');
  const label = document.getElementById('state');
  const bridge = window.PortableVoice || {};
  const state = (value) => { try { bridge.state && bridge.state(value); } catch (_) {} };
  const activity = (value) => { try { bridge.activity && bridge.activity(value); } catch (_) {} };
  const transcript = (role, text) => { try { bridge.transcript && bridge.transcript(role, text); } catch (_) {} };

  if (!ticket) { label.textContent = '缺少语音票据'; state('error'); return; }

  let pc;
  let stream;
  let audio;
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    try { stream && stream.getTracks().forEach((track) => track.stop()); } catch (_) {}
    try { pc && pc.close(); } catch (_) {}
    try { audio && audio.pause(); audio && audio.remove(); } catch (_) {}
    state('closed');
  };
  window.addEventListener('pagehide', close, { once: true });

  async function start() {
    const guard = setTimeout(() => {
      if (!closed) {
        label.textContent = '等待麦克风权限…';
        state('error');
        close();
      }
    }, 12000);
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
      pc = new RTCPeerConnection({ iceServers: [] });
      window.__pc = pc;
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));
      audio = new Audio();
      audio.autoplay = true;
      audio.muted = false;
      audio.volume = 1;
      audio.setAttribute('playsinline', '');
      audio.style.display = 'none';
      document.body.appendChild(audio);
      pc.ontrack = (event) => {
        audio.srcObject = event.streams[0];
        void audio.play().catch((error) => console.error('audio play failed', error));
      };
      pc.onconnectionstatechange = () => {
        if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
          label.textContent = '连接已断开';
          close();
        }
      };
      pc.createDataChannel('chat');
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (pc.iceGatheringState !== 'complete') {
        await new Promise((resolve) => {
          const deadline = setTimeout(resolve, 8000);
          pc.addEventListener('icegatheringstatechange', () => {
            if (pc.iceGatheringState === 'complete') { clearTimeout(deadline); resolve(); }
          });
        });
      }
      clearTimeout(guard);
      const response = await fetch('/offer', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ticket}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'offer', sdp: pc.localDescription.sdp })
      });
      if (!response.ok) throw new Error(`offer ${response.status}`);
      const answer = await response.json();
      await pc.setRemoteDescription(answer);
      label.textContent = '已连接';
      activity('listening');
      state('connected');
    } catch (error) {
      clearTimeout(guard);
      label.textContent = '连接失败';
      console.error(error);
      state('error');
      close();
    }
  }

  start();
})();
