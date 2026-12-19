// Reproductor con dos motores:
//  - En el APK: reproductor nativo de Android (Media3). La cola vive en Android, así que sigue
//    sonando y pasando de canción con la pantalla apagada, sale en la pantalla de bloqueo
//    y responde a los botones del coche / auriculares.
//  - En la web: <audio> del navegador (para usarla desde el ordenador).

const Cap = window.Capacitor;
export const isNative = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
export const NativeMusic = isNative ? Cap.registerPlugin('MusicPlayer') : null;

const REPEAT = { off: 0, one: 1, all: 2 };
const REPEAT_NAME = { 0: 'off', 1: 'one', 2: 'all' };

function emptyState() {
  return { mediaId: null, index: -1, isPlaying: false, position: 0, duration: 0, shuffle: false, repeat: 'off', count: 0 };
}

class NativeEngine {
  constructor(onChange) {
    this.onChange = onChange;
    this.state = emptyState();
    NativeMusic.addListener('stateChange', (s) => this._apply(s));
    this.refresh();
    // La posición no genera eventos: la pedimos cada segundo solo mientras se ve la app y suena.
    setInterval(() => { if (this.state.isPlaying && document.visibilityState === 'visible') this.refresh(); }, 1000);
  }
  _apply(s) {
    this.state = {
      mediaId: s.mediaId || null,
      index: s.index ?? -1,
      isPlaying: !!s.isPlaying,
      position: s.position || 0,
      duration: s.duration || 0,
      shuffle: !!s.shuffle,
      repeat: REPEAT_NAME[s.repeat] || 'off',
      count: s.count || 0,
    };
    this.onChange(this.state);
  }
  async refresh() { try { this._apply(await NativeMusic.getState()); } catch { /* aún conectando */ } }
  async setQueue(items, startIndex, opts = {}) {
    await NativeMusic.setQueue({ items, startIndex, startPosition: opts.position || 0, play: opts.play !== false });
  }
  play() { return NativeMusic.play(); }
  pause() { return NativeMusic.pause(); }
  toggle() { return this.state.isPlaying ? this.pause() : this.play(); }
  next() { return NativeMusic.next(); }
  prev() { return NativeMusic.previous(); }
  seek(sec) { return NativeMusic.seekTo({ position: sec }); }
  setShuffle(on) { return NativeMusic.setShuffle({ enabled: on }); }
  setRepeat(mode) { return NativeMusic.setRepeat({ mode: REPEAT[mode] }); }
}

class WebEngine {
  constructor(onChange) {
    this.onChange = onChange;
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.items = [];
    this.order = [];
    this.pos = -1; // posición dentro de order
    this.shuffle = false;
    this.repeat = 'off';
    const a = this.audio;
    ['play', 'pause', 'loadedmetadata', 'durationchange'].forEach((ev) => a.addEventListener(ev, () => this._emit()));
    a.addEventListener('ended', () => this._ended());
    a.addEventListener('error', () => { if (this.items.length) setTimeout(() => this.next(true), 600); });
    setInterval(() => { if (!a.paused) this._emit(); }, 1000);
    if ('mediaSession' in navigator) {
      const ms = navigator.mediaSession;
      ms.setActionHandler('play', () => this.play());
      ms.setActionHandler('pause', () => this.pause());
      ms.setActionHandler('nexttrack', () => this.next());
      ms.setActionHandler('previoustrack', () => this.prev());
      try { ms.setActionHandler('seekto', (d) => this.seek(d.seekTime)); } catch { /* no soportado */ }
    }
  }
  get current() { return this.items[this.order[this.pos]] || null; }
  _emit() {
    const a = this.audio;
    const cur = this.current;
    this.onChange({
      mediaId: cur ? cur.id : null,
      index: cur ? this.order[this.pos] : -1,
      isPlaying: !a.paused && !a.ended,
      position: a.currentTime || 0,
      duration: isFinite(a.duration) ? a.duration : 0,
      shuffle: this.shuffle,
      repeat: this.repeat,
      count: this.items.length,
    });
    if ('mediaSession' in navigator && cur) {
      navigator.mediaSession.playbackState = a.paused ? 'paused' : 'playing';
    }
  }
  _buildOrder(keepIndex) {
    const idx = this.items.map((_, i) => i);
    if (this.shuffle) {
      for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
      if (keepIndex != null) { idx.splice(idx.indexOf(keepIndex), 1); idx.unshift(keepIndex); }
    }
    this.order = idx;
    this.pos = keepIndex == null ? 0 : this.order.indexOf(keepIndex);
  }
  _load(play, position = 0) {
    const cur = this.current;
    if (!cur) return;
    this.audio.src = cur.uri;
    if (position) this.audio.addEventListener('loadedmetadata', () => { this.audio.currentTime = position; }, { once: true });
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: cur.title, artist: cur.artist, album: cur.album || 'MiTube Música',
        artwork: cur.artwork ? [{ src: cur.artwork, sizes: '512x512' }] : [{ src: 'icon.png', sizes: '512x512', type: 'image/png' }],
      });
    }
    if (play) this.audio.play().catch(() => this._emit());
    this._emit();
  }
  async setQueue(items, startIndex, opts = {}) {
    this.items = items;
    this._buildOrder(startIndex);
    this._load(opts.play !== false, opts.position || 0);
  }
  play() { if (this.current) return this.audio.play().catch(() => {}); }
  pause() { this.audio.pause(); }
  toggle() { return this.audio.paused ? this.play() : this.pause(); }
  _ended() {
    if (this.repeat === 'one') { this.audio.currentTime = 0; this.audio.play(); return; }
    this.next(true);
  }
  next(auto = false) {
    if (!this.items.length) return;
    if (this.pos + 1 < this.order.length) this.pos++;
    else if (this.repeat === 'all' || !auto) this.pos = 0;
    else { this._emit(); return; }
    this._load(true);
  }
  prev() {
    if (!this.items.length) return;
    if (this.audio.currentTime > 3) { this.audio.currentTime = 0; return; }
    this.pos = this.pos > 0 ? this.pos - 1 : (this.repeat === 'all' ? this.order.length - 1 : 0);
    this._load(true);
  }
  seek(sec) { this.audio.currentTime = sec; this._emit(); }
  setShuffle(on) {
    this.shuffle = on;
    const curIndex = this.order[this.pos];
    this._buildOrder(curIndex);
    this._emit();
  }
  setRepeat(mode) { this.repeat = mode; this._emit(); }
}

export function createPlayer(onChange) {
  return isNative ? new NativeEngine(onChange) : new WebEngine(onChange);
}
