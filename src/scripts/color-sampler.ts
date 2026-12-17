/* Color sampler: reads the color inside the ring of a live camera feed.
   Each tick resamples the ring to 40x40, sorts the pixels by luminance and
   averages the middle 70% in linear light (the trimmed tails are shadows
   and glints), then eases that over time: hard while the color holds
   still, fast when it jumps. The result is read back as a hex code, the
   nearest xkcd color-survey name, and the star that would shine that
   color, if any could. Frames never leave the browser; the camera starts
   only on a click and stops when the toy leaves the screen. */

import { COLOR_NAMES } from '../data/color-names';
import {
  hex8,
  hsl,
  labDist,
  nearestName,
  oklab,
  parseNames,
  starFor,
  to8bit,
  toLinear,
  type Lab,
  type Named,
  type RGB,
} from './color-math';

const SIDE = 40; /* the ring is resampled to SIDE x SIDE pixels */
const TRIM = 0.15; /* dropped from each end of the luminance order */
const TICK_MS = 80; /* about twelve readings a second */
const MIXED = 0.07; /* mean OKLab spread above which the ring sees two colors */

type Mode = 'off' | 'starting' | 'live' | 'held';

export default function init(section: HTMLElement) {
  const $ = <T extends Element>(sel: string) => section.querySelector<T>(sel);
  const panel = $<HTMLElement>('.panel');
  const stage = $<HTMLElement>('.stage');
  const video = $<HTMLVideoElement>('video.cam');
  const ring = $<HTMLElement>('.ring');
  const startBtn = $<HTMLButtonElement>('[data-action="start"]');
  const holdBtn = $<HTMLButtonElement>('[data-action="hold"]');
  const copyBtn = $<HTMLButtonElement>('[data-action="copy"]');
  const flipBtn = $<HTMLButtonElement>('[data-action="flip"]');
  const stopBtn = $<HTMLButtonElement>('[data-action="stop"]');
  const chip = $<HTMLElement>('.chip');
  const hexEl = $<HTMLElement>('.hex');
  const nameEl = $<HTMLElement>('.cname');
  const valsEl = $<HTMLElement>('.vals');
  const starEl = $<HTMLElement>('.star');
  const hintEl = $<HTMLElement>('.hint');
  const status = $<HTMLElement>('.status');
  if (
    !panel || !stage || !video || !ring || !startBtn || !holdBtn || !copyBtn || !flipBtn ||
    !stopBtn || !chip || !hexEl || !nameEl || !valsEl || !starEl || !hintEl || !status
  )
    return;
  /* the untouched readout, for Stop camera to return to */
  const idle = { hex: hexEl.textContent ?? '', name: nameEl.textContent ?? '', status: status.textContent ?? '' };

  if (!navigator.mediaDevices?.getUserMedia) {
    startBtn.disabled = true;
    status.textContent = window.isSecureContext
      ? 'this browser has no camera access'
      : 'the camera needs a secure (https) page';
    return;
  }

  const names = parseNames(COLOR_NAMES);

  /* ---- reading the ring ---- */
  const can = document.createElement('canvas');
  can.width = can.height = SIDE;
  const cx = can.getContext('2d', { willReadFrequently: true })!;
  cx.imageSmoothingQuality = 'high';
  const mask: number[] = [];
  const rad = SIDE / 2;
  for (let y = 0; y < SIDE; y++)
    for (let x = 0; x < SIDE; x++)
      if ((x + 0.5 - rad) ** 2 + (y + 0.5 - rad) ** 2 <= rad * rad) mask.push(y * SIDE + x);
  const N = mask.length;
  const lr = new Float32Array(N);
  const lg = new Float32Array(N);
  const lb = new Float32Array(N);
  const lum = new Float32Array(N);
  const order = new Uint16Array(N);

  function readRing(): { rgb: RGB; spread: number } | null {
    const vw = video!.videoWidth;
    const vh = video!.videoHeight;
    if (!vw || !vh) return null;
    /* the video is object-fit: cover and centered, so the ring's center is
       the frame's center and only the scale needs working out */
    const scale = Math.max(stage!.clientWidth / vw, stage!.clientHeight / vh);
    const d = ring!.offsetWidth / scale;
    if (!(d >= 2)) return null;
    cx.drawImage(video!, (vw - d) / 2, (vh - d) / 2, d, d, 0, 0, SIDE, SIDE);
    const px = cx.getImageData(0, 0, SIDE, SIDE).data;
    for (let k = 0; k < N; k++) {
      const o = mask[k] * 4;
      lr[k] = toLinear(px[o]);
      lg[k] = toLinear(px[o + 1]);
      lb[k] = toLinear(px[o + 2]);
      lum[k] = 0.2126729 * lr[k] + 0.7151522 * lg[k] + 0.072175 * lb[k];
      order[k] = k;
    }
    order.sort((a, b) => lum[a] - lum[b]);
    const lo = Math.floor(N * TRIM);
    const hi = N - lo;
    let r = 0;
    let g = 0;
    let b = 0;
    for (let i = lo; i < hi; i++) {
      const k = order[i];
      r += lr[k];
      g += lg[k];
      b += lb[k];
    }
    const n = hi - lo;
    const rgb: RGB = [r / n, g / n, b / n];
    /* how mixed the ring is: mean distance from the mean, every 4th pixel */
    const mean = oklab(rgb);
    let s = 0;
    let m = 0;
    for (let i = lo; i < hi; i += 4) {
      const k = order[i];
      s += labDist(oklab([lr[k], lg[k], lb[k]]), mean);
      m++;
    }
    return { rgb, spread: s / m };
  }

  /* ---- easing and the readout ---- */
  let cur: RGB | null = null;
  let curLab: Lab | null = null;
  let spread = 0;
  let shownLab: Lab | null = null;
  let shownHex = '';
  let named: Named | null = null;

  function ease(sample: RGB) {
    const lab = oklab(sample);
    if (!cur || !curLab) {
      cur = sample;
      curLab = lab;
      return;
    }
    /* still: average hard; moved to something new: catch up fast */
    const a = Math.min(1, Math.max(0.12, labDist(lab, curLab) / 0.1));
    cur = [cur[0] + (sample[0] - cur[0]) * a, cur[1] + (sample[1] - cur[1]) * a, cur[2] + (sample[2] - cur[2]) * a];
    curLab = oklab(cur);
  }

  function show(rgb: RGB, lab: Lab) {
    /* below a just-noticeable difference the readout keeps still */
    if (shownLab && labDist(lab, shownLab) < 0.004) return;
    shownLab = lab;
    const r = to8bit(rgb[0]);
    const g = to8bit(rgb[1]);
    const b = to8bit(rgb[2]);
    shownHex = hex8(r, g, b);
    chip!.style.backgroundColor = shownHex;
    chip!.style.setProperty('--glow', `rgb(${r} ${g} ${b} / 0.5)`);
    chip!.classList.add('lit');
    hexEl!.textContent = shownHex;
    named = nearestName(names, lab, named).named;
    nameEl!.textContent = named.name;
    const [h, s, l] = hsl(r, g, b);
    valsEl!.textContent = `rgb ${r} ${g} ${b} · hsl ${h}° ${s}% ${l}%`;
    starEl!.textContent = `✦ ${starFor(rgb)}`;
    copyBtn!.disabled = false;
  }

  let raf = 0;
  let last = 0;
  function loop(t: number) {
    raf = requestAnimationFrame(loop);
    if (t - last < TICK_MS || video!.readyState < 2) return;
    last = t;
    const read = readRing();
    if (!read) return;
    ease(read.rgb);
    spread += (read.spread - spread) * 0.3;
    show(cur!, curLab!);
    hintEl!.textContent = spread > MIXED ? 'more than one color in the ring · fill it with one' : '';
  }

  /* ---- the camera ---- */
  let mode: Mode = 'off';
  let stream: MediaStream | null = null;
  let cams: MediaDeviceInfo[] = [];
  let camId = '';
  let onscreen = true;

  function setMode(m: Mode) {
    mode = m;
    const on = m === 'live' || m === 'held';
    stage!.classList.toggle('on', on);
    startBtn!.disabled = m === 'starting';
    holdBtn!.disabled = !on;
    holdBtn!.setAttribute('aria-pressed', String(m === 'held'));
    flipBtn!.hidden = !on || cams.length < 2;
    stopBtn!.hidden = !on;
    cancelAnimationFrame(raf);
    if (m === 'live') raf = requestAnimationFrame(loop);
  }

  function release() {
    const s = stream;
    stream = null;
    s?.getTracks().forEach((t) => t.stop());
    video!.srcObject = null;
  }

  function stop(msg: string) {
    release();
    startBtn!.textContent = shownHex ? 'Resume camera' : 'Start camera';
    setMode('off');
    status!.textContent = msg;
  }

  /* back to the very start: camera off, the readout cleared */
  function reset() {
    cur = curLab = shownLab = null;
    named = null;
    shownHex = '';
    spread = 0;
    chip!.classList.remove('lit');
    chip!.style.removeProperty('background-color');
    chip!.style.removeProperty('--glow');
    hexEl!.textContent = idle.hex;
    nameEl!.textContent = idle.name;
    valsEl!.textContent = starEl!.textContent = hintEl!.textContent = '';
    copyBtn!.disabled = true;
    stop(idle.status);
  }

  function fail(err: unknown) {
    const name = (err as { name?: string } | null)?.name ?? '';
    stop(
      name === 'NotAllowedError'
        ? 'no camera permission · allow it for this site, then try again'
        : name === 'NotFoundError' || name === 'OverconstrainedError'
          ? 'no camera found'
          : name === 'NotReadableError'
            ? 'the camera is busy in another app'
            : 'the camera didn’t start'
    );
    startBtn!.textContent = 'Try again';
  }

  async function start(deviceId?: string) {
    if (mode === 'starting') return;
    setMode('starting');
    startBtn!.textContent = 'Starting…';
    status!.textContent = 'asking for the camera…';
    const want: MediaTrackConstraints = { width: { ideal: 1280 }, height: { ideal: 720 } };
    if (deviceId) want.deviceId = { exact: deviceId };
    else want.facingMode = { ideal: 'environment' }; /* phones: the back camera */
    let s: MediaStream;
    try {
      s = await navigator.mediaDevices.getUserMedia({ video: want, audio: false });
    } catch (err) {
      fail(err);
      return;
    }
    stream = s;
    const track = s.getVideoTracks()[0];
    const settings = track.getSettings();
    camId = settings.deviceId ?? '';
    /* a camera facing you reads more naturally as a mirror */
    video!.classList.toggle('mirror', settings.facingMode !== 'environment');
    track.addEventListener('ended', () => {
      if (stream === s) stop('the camera disconnected');
    });
    video!.srcObject = s;
    try {
      await video!.play();
    } catch {
      /* muted inline video may play anyway; frames are what matter */
    }
    try {
      cams = (await navigator.mediaDevices.enumerateDevices()).filter((dv) => dv.kind === 'videoinput' && dv.deviceId);
    } catch {
      cams = [];
    }
    if (stream !== s) return; /* stopped while we waited */
    /* scrolled away or switched tabs while the permission prompt was up */
    if (!onscreen || document.hidden) {
      stop('camera off while out of view');
      return;
    }
    startBtn!.textContent = 'Start camera';
    setMode('live');
    status!.textContent = 'reading as your camera sees it · fill the ring, not the frame';
  }

  startBtn.addEventListener('click', () => start());

  holdBtn.addEventListener('click', () => {
    if (mode === 'live') {
      setMode('held');
      status!.textContent = shownHex && named ? `held · ${shownHex}, ${named.name}` : 'held';
    } else if (mode === 'held') {
      setMode('live');
      status!.textContent = 'reading';
    }
  });

  copyBtn.addEventListener('click', async () => {
    if (!shownHex) return;
    const hex = shownHex;
    try {
      await navigator.clipboard.writeText(hex);
      status!.textContent = `copied ${hex}`;
    } catch {
      status!.textContent = `couldn’t copy · select ${hex} by hand`;
    }
  });

  flipBtn.addEventListener('click', () => {
    if (cams.length < 2 || (mode !== 'live' && mode !== 'held')) return;
    const i = cams.findIndex((c) => c.deviceId === camId);
    const next = cams[(i + 1) % cams.length];
    release();
    cur = curLab = null;
    start(next.deviceId);
  });

  stopBtn.addEventListener('click', () => {
    reset();
    /* the button just hid itself; keep keyboard focus where the next step is */
    startBtn!.focus({ preventScroll: true });
  });

  /* the camera light goes off with the toy out of view or the tab hidden;
     that only pauses (Resume keeps the reading), unlike Stop camera */
  new IntersectionObserver((ents) => {
    onscreen = ents[0]?.isIntersecting ?? true;
    if (!onscreen && (mode === 'live' || mode === 'held')) stop('camera off while out of view');
  }).observe(panel);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && (mode === 'live' || mode === 'held')) stop('camera off while the tab was hidden');
  });
  window.addEventListener('pagehide', () => {
    if (stream) stop('camera off');
  });
}
