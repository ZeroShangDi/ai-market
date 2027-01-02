// Keep frame updates inside the view WebView, off the audio and Vue logic threads.
interface OrbView {
  $el: HTMLElement;
  animator?: ReturnType<typeof animate>;
  pendingPhase?: string;
}

export const orbRenderer = {
  mounted(this: OrbView) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 860;
    canvas.style.cssText = 'width:100%;height:100%;display:block';
    this.$el.appendChild(canvas);
    this.animator = animate(canvas);
    this.animator.set(this.pendingPhase);
  },
  beforeUnmount(this: OrbView) {
    this.animator?.stop();
  },
  methods: {
    change(this: OrbView, value: string) {
      this.pendingPhase = value;
      this.animator?.set(value);
    },
  },
};

function animate(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')!,
    tau = Math.PI * 2,
    { sin, cos } = Math;
  ctx.setTransform(2, 0, 0, 2, 430, 430);
  let mode = 0,
    last = -100,
    weights = [1, 0, 0],
    handle: number;
  function halo(x: number, y: number, r: number, color: string) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, color);
    g.addColorStop(1, 'transparent');
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
  }
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  function frame(ms: number) {
    if (!canvas.isConnected) return;
    handle = requestAnimationFrame(frame);
    if (ms - last < 40 || (reduced && last > 0)) return;
    last = ms;
    const t = ms / 1000,
      v = 0.65 + 0.24 * sin(3 * t) + 0.11 * sin(8 * t);
    ctx.clearRect(-215, -215, 430, 430);
    ctx.globalCompositeOperation = 'lighter';
    halo(-54, -14, 155, '#007dda52');
    halo(57, 42, 143, '#582fff50');
    for (let i = 0; i < 370; i++) {
      const a = i * 1.71 + t * 0.017,
        r = 48 + 154 * (0.5 + 0.5 * sin(i * i * 3.39)),
        w = i % 11 ? 0.9 : 1.6;
      ctx.fillStyle = 'rgba(115,214,255,' + (0.3 + 0.26 * sin(i + t)) + ')';
      ctx.fillRect(r * cos(a), r * sin(a), w, w);
    }
    weights = weights.map((w, k) =>
      reduced ? +(mode === k) : w + 0.14 * (+(mode === k) - w),
    );
    const [listen, think, speak] = weights;
    if (think > 0.002) {
      ctx.save();
      ctx.globalAlpha = think;
      halo(0, 0, 164, '#6629ff66');
      for (let k = 0; k < 4; k++) {
        ctx.save();
        ctx.rotate(t * 0.43 + (k * Math.PI) / 4);
        for (let j = 0; j < 13; j++) {
          const rx = 132 - j * 2 + 10 * sin(t * 2 + k),
            ry = 32 + j * 2 + 12 * cos(t + k);
          ctx.beginPath();
          ctx.ellipse(0, 0, rx, ry, 0.014 * j, 0, tau);
          ctx.strokeStyle = k % 2 ? '#a48aff38' : '#598aff38';
          ctx.lineWidth = 0.72;
          ctx.stroke();
        }
        for (let i = 0; i < 55; i++) {
          const a = t * 2.7 + k * 1.6 - i * 0.022,
            x = (132 + 10 * sin(t * 2 + k)) * cos(a),
            y = (32 + 12 * cos(t + k)) * sin(a);
          ctx.globalAlpha = think * (1 - i / 55);
          ctx.fillStyle = k % 2 ? '#f4dfff' : '#9defff';
          ctx.beginPath();
          ctx.arc(x, y, 2.1 - i * 0.033, 0, tau);
          ctx.fill();
          if (!i) halo(x, y, 18, '#916affee');
        }
        ctx.restore();
      }
      for (let i = 0; i < 260; i++) {
        const f = (i * 0.618 + t * 0.32) % 1,
          a = i * 2.4 + f * 3,
          r = 157 * (1 - f);
        ctx.globalAlpha = think * sin(f * Math.PI);
        ctx.fillStyle = '#bd99ff';
        ctx.fillRect(r * cos(a), r * sin(a), 1.4, 1.4);
      }
      halo(0, 0, 46 + 9 * sin(t * 4), '#ae60ff');
      halo(0, 0, 17, '#fffaff');
      ctx.restore();
    }
    if (listen + speak < 0.002) return;
    ctx.save();
    const scale = 1.14 + listen * 0.075 * sin(t * 1.8) + speak * 0.12 * v;
    ctx.scale(scale, scale);
    const g = ctx.createLinearGradient(-95, -72, 95, 72);
    g.addColorStop(0, '#18faff');
    g.addColorStop(0.4, '#339dff');
    g.addColorStop(0.72, listen > 0.5 ? '#16ddbb' : '#8865ff');
    g.addColorStop(1, '#72daff');
    ctx.strokeStyle = g;
    for (let i = 0; i < 76; i++) {
      const z = (i * tau) / 76;
      ctx.beginPath();
      for (let j = 0; j <= 220; j++) {
        const a = (j * tau) / 220;
        const r =
          listen *
            (94 +
              14 * cos(z + 2 * a + t * 0.4) +
              6 * sin(3 * a - t * 0.7 + sin(z)) +
              3 * cos(4 * a + t + z)) +
          speak *
            (88 +
              21 * cos(z + 2 * a + t * 0.72) +
              12 * sin(3 * a - t + sin(z)) +
              v * 10 * cos(5 * a + t + z)) +
          think * 44;
        ctx.lineTo(r * cos(a), r * sin(a) + 14 * sin(z));
      }
      ctx.closePath();
      ctx.lineWidth = i % 5 ? 0.64 : 1.2;
      ctx.globalAlpha = (1 - think) * (0.13 + 0.08 * cos(z + t));
      ctx.stroke();
    }
    ctx.globalAlpha = listen;
    const breath = sin(t * 1.8);
    halo(0, 0, 76 + breath * 12, '#00cfff87');
    halo(0, 0, 26 + breath * 7, '#36f9ffcc');
    halo(0, 0, 8 + breath * 2, '#eeffff');
    ctx.globalAlpha = speak;
    halo(0, 0, 74, '#146aff85');
    for (let i = -19; i <= 19; i++) {
      const h =
        1.4 +
        Math.pow(cos(i * 0.079), 2) *
          (8 + 25 * v) *
          (0.54 + 0.24 * cos(i * 0.81 + t * 4) + 0.22 * sin(i * 1.9 - t * 5));
      ctx.fillStyle = i % 3 ? '#8effff' : '#f1ffff';
      ctx.fillRect(i * 3.8 - 1, -h, 2, h * 2);
    }
    ctx.restore();
  }
  handle = requestAnimationFrame(frame);
  return {
    set(phase?: string) {
      mode = phase === 'speaking' ? 2 : phase === 'thinking' ? 1 : 0;
      last = -100;
    },
    stop() {
      cancelAnimationFrame(handle);
    },
  };
}
