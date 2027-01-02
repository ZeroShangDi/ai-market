(() => {
  const ticket = new URLSearchParams(location.search).get('ticket') || '';
  if (ticket) history.replaceState(null, '', location.pathname);
  const label = document.getElementById('state');
  const bridge = window.PortableVoice || {};
  const state = value => { try { bridge.state?.(value); } catch (_) {} };
  const activity = value => { try { bridge.activity?.(value); } catch (_) {} };
  let pc, stream, audio, timer, disconnectTimer;
  let recorder;
  const recordingFailed = () => {
    recorder?.close();
    state('recording-error');
  };
  let connected = false;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    recorder?.close();
    clearTimeout(timer);
    clearTimeout(disconnectTimer);
    stream?.getTracks().forEach(track => track.stop());
    pc?.close();
    if (audio) { audio.pause(); audio.srcObject = null; audio.remove(); }
    state('closed');
  };
  const fail = () => { label.textContent = '连接失败'; state('error'); close(); };
  window.addEventListener('pagehide', close, { once: true });
  window.portableHost = payload => {
    try {
      const control = JSON.parse(payload);
      if (control.type !== 'call-control' || closed) return;
      if (control.record === false) { recorder?.close(); recorder = undefined; }
      if (control.record === true && !recorder && bridge.saveVoiceClip) {
        try {
          recorder = window.createCallRecorder((id, wav) => {
            const parts = [];
            for (let i=0;i<wav.length;i+=24576) parts.push(btoa(String.fromCharCode(...wav.subarray(i,i+24576))));
            if (!bridge.saveVoiceClip(id, parts.join(''))) recordingFailed();
          }, recordingFailed);
          recorder.attach('user', stream);
          recorder.attach('assistant', audio?.srcObject);
          state('recording');
        } catch { recordingFailed(); }
      }
      if (audio && typeof control.playbackMuted === 'boolean') audio.muted = control.playbackMuted;
      if (typeof control.muted === 'boolean') stream?.getAudioTracks().forEach(track => { track.enabled = !control.muted; });
    } catch (_) {}
  };
  const transcriptIds = new Set();
  const message = event => {
    try {
      const envelope = JSON.parse(event.data);
      const payload = envelope.type === 'app-message' ? envelope.data : envelope;
      if (payload.type === 'transcript' && ['user', 'assistant'].includes(payload.role) && typeof payload.text === 'string') {
        if (typeof payload.eventId === 'string' && payload.eventId) {
          if (transcriptIds.has(payload.eventId)) return;
          transcriptIds.add(payload.eventId);
        }
        if (recorder && payload.eventId) {
          bridge.task?.(JSON.stringify({type:'transcript',role:payload.role,text:payload.text.slice(0,6000),eventId:payload.eventId}));
          recorder.message(payload);
        } else bridge.transcript?.(payload.role, payload.text.slice(0, 6000));
      } else if (payload.type === 'voice') {
        recorder?.message(payload);
        if (payload.state === 'error') { fail(); return; }
        if (payload.state === 'warning') bridge.task?.(JSON.stringify({ type: 'voice', state: 'warning' }));
        if (['listening', 'thinking', 'speaking', 'working'].includes(payload.state)) activity(payload.state);
      }
    } catch (_) {}
  };
  if (!ticket) { fail(); return; }
  async function start() {
    timer = setTimeout(fail, 30000);
    try {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch (_) {
        if (!closed) {
          label.textContent = '无法使用麦克风';
          state(bridge.hasLanRoute ? 'microphone-error' : 'error');
          close();
        }
        return;
      }
      if (closed) { stream.getTracks().forEach(track => track.stop()); return; }
      pc = new RTCPeerConnection({ iceServers: [] });
      stream.getTracks().forEach(track => pc.addTrack(track, stream));
      audio = new Audio();
      audio.autoplay = true;
      audio.setAttribute('playsinline', '');
      document.body.appendChild(audio);
      pc.ontrack = event => {
        audio.srcObject = event.streams[0] || new MediaStream([event.track]);
        void audio.play().catch(fail);
        try { recorder?.attach('assistant', audio.srcObject); } catch { recordingFailed(); }
      };
      pc.onconnectionstatechange = () => {
        if (closed) return;
        const connectionState = pc.connectionState;
        if (connectionState === 'connected') {
          clearTimeout(disconnectTimer);
          disconnectTimer = undefined;
          clearTimeout(timer);
          if (!connected) {
            connected = true;
            label.textContent = '已连接'; activity('listening'); state('connected');
          }
        } else if (connectionState === 'disconnected' && connected) {
          disconnectTimer ??= setTimeout(fail, 12000);
        } else if (connectionState === 'failed' || connectionState === 'closed') fail();
      };
      const channel = pc.createDataChannel('chat');
      channel.onmessage = message;
      pc.ondatachannel = event => { event.channel.onmessage = message; };
      await pc.setLocalDescription(await pc.createOffer());
      if (pc.iceGatheringState !== 'complete') await new Promise(resolve => {
        const deadline = setTimeout(resolve, 8000);
        pc.addEventListener('icegatheringstatechange', () => {
          if (pc.iceGatheringState === 'complete') { clearTimeout(deadline); resolve(); }
        });
      });
      if (closed) return;
      const offer = JSON.stringify({ type: 'offer', sdp: pc.localDescription.sdp });
      let answer;
      if (bridge.hasLanRoute?.()) {
        answer = JSON.parse(bridge.lanOffer(offer));
      } else {
        const response = await fetch('/offer', {
          method: 'POST', headers: { Authorization: `Bearer ${ticket}`, 'Content-Type': 'application/json' },
          body: offer,
          signal: AbortSignal.timeout(20000)
        });
        if (!response.ok) throw new Error('offer failed');
        answer = await response.json();
      }
      if (!closed) await pc.setRemoteDescription(answer);
    } catch (_) { if (!closed) fail(); }
  }
  start();
})();
