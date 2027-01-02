// Both clients tap the existing WebRTC tracks locally. No extra microphone or network request.
(function (host) {
  host.createCallRecorder = function (save, failure) {
    const ctx = new AudioContext({ sampleRate: 16000 });
    const tracks = {};
    let closed = false;
    const resumeDeadline = setTimeout(() => {
      if (!closed && ctx.state === 'suspended') { close(); failure(); }
    }, 2500);
    const rate = ctx.sampleRate;
    const lead = Math.ceil(rate * .8 / 2048);
    function attach(role, stream) {
      if (!stream || closed || tracks[role]) return;
      const source = ctx.createMediaStreamSource(stream);
      const node = ctx.createScriptProcessor(2048, 1, 1);
      const track = tracks[role] = {source, node, frames: [], active: false};
      node.onaudioprocess = event => {
        if (closed) return;
        const samples = event.inputBuffer.getChannelData(0);
        const pcm = new Int16Array(samples.length);
        for (let i=0; i<samples.length; i++) pcm[i] = Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767);
        track.frames.push(pcm);
        if (!track.active && track.frames.length > lead) track.frames.shift();
        if (track.frames.length * 2048 > rate * 180) { close(); failure(); }
      };
      source.connect(node);
      node.connect(ctx.destination); // output buffer stays silent
    }
    function finish(role) {
      const track = tracks[role];
      if (!track?.active) return;
      track.active = false;
      const frames = track.frames.splice(0);
      const id = track.id;
      track.id = undefined;
      if (!id || !frames.length) return;
      const bytes = frames.length * 4096;
      const wav = new Uint8Array(44 + bytes);
      const view = new DataView(wav.buffer);
      const tag = (at, text) => { for (let i=0;i<text.length;i++) wav[at+i]=text.charCodeAt(i); };
      tag(0,'RIFF'); tag(8,'WAVEfmt '); tag(36,'data');
      for (const [at,n] of [[4,bytes+36],[16,16],[24,rate],[28,rate*2],[40,bytes]]) view.setUint32(at,n,true);
      for (const [at,n] of [[20,1],[22,1],[32,2],[34,16]]) view.setUint16(at,n,true);
      const target = new Int16Array(wav.buffer,44);
      frames.forEach((frame,i)=>target.set(frame,i*2048));
      try { save(id,wav); } catch { failure(); }
    }
    function message(data) {
      if (closed) return;
      const user = tracks.user, bot = tracks.assistant;
      if (data.type === 'voice') {
        if (data.event === 'user_started' && user) user.active=true;
        if (data.event === 'bot_started' && bot) {
          clearTimeout(bot.tail);
          bot.active=true;
        }
        if (data.event === 'bot_stopped' && bot) {
          clearTimeout(bot.tail);
          bot.tail=setTimeout(()=>finish('assistant'),250);
        }
      }
      if (data.type !== 'transcript' || !data.eventId) return;
      if (data.role === 'user' && user) {
        user.id=data.eventId;
        finish('user');
      } else if (data.role === 'assistant' && bot) {
        bot.id ??= data.eventId;
      }
    }
    function close() {
      if (closed) return;
      closed=true;
      clearTimeout(resumeDeadline);
      for (const track of Object.values(tracks)) {
        clearTimeout(track.tail);
        track.source.disconnect(); track.node.disconnect(); track.node.onaudioprocess=null;
        track.frames.length=0;
      }
      void ctx.close().catch(()=>{});
    }
    void ctx.resume().catch(()=>{close();failure();});
    return {attach,message,close,flush:()=>finish('assistant')};
  };
})(window);
