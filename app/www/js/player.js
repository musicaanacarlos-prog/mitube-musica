// Reproductor con dos motores:
//  - En el APK: reproductor nativo de Android (Media3). La cola vive en Android, así que sigue
//    sonando y pasando de canción con la pantalla apagada, sale en la pantalla de bloqueo
//    y responde a los botones del coche / auriculares. El fundido, igualar volumen, temporizador
//    y el registro de escuchas también los hace Android.
//  - En la web: <audio> del navegador (para usarla desde el ordenador).

const Cap = window.Capacitor;
export const isNative = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
export const NativeMusic = isNative ? Cap.registerPlugin('MusicPlayer') : null;

const REPEAT = { off: 0, one: 1, all: 2 };
const REPEAT_NAME = { 0: 'off', 1: 'one', 2: 'all' };
const gainToLinear = (db) => Math.max(0.05, Math.min(1, Math.pow(10, (db || 0) / 20)));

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
      error: !!s.error,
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
  setNativeShuffle(on) { return NativeMusic.setShuffle({ enabled: on }); }
  setRepeat(mode) { return NativeMusic.setRepeat({ mode: REPEAT[mode] }); }
  async getQueue() { const r = await NativeMusic.getQueue(); return { ids: r.ids || [], index: r.index ?? -1 }; }
  insert(index, items) { return NativeMusic.insertItems({ index, items }); }
  move(from, to) { return NativeMusic.moveItem({ from, to }); }
  removeRange(from, to) { return NativeMusic.removeItems({ from, to }); }
  async takePlays() { try { const r = await NativeMusic.takePlays(); return r.plays || []; } catch { return []; } }
  setSleep(at, endOfTrack) {
    return Promise.all([
      NativeMusic.setPref({ key: 'sleepAt', value: at ? String(at) : '' }),
      NativeMusic.setPref({ key: 'sleepEnd', value: endOfTrack ? '1' : '' }),
    ]);
  }
  setAudioPrefs({ crossfade, normalize }) {
    return Promise.all([
      NativeMusic.setPref({ key: 'crossfade', value: String(crossfade || 0) }),
      NativeMusic.setPref({ key: 'normalize', value: normalize ? '1' : '0' }),
    ]);
  }
}

class WebEngine {
  constructor(onChange) {
    this.onChange = onChange;
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.items = [];
    this.pos = -1;
    this.repeat = 'off';
    this.normalize = true;
    this.plays = [];
    this.sleepAt = 0;
    this.sleepEnd = false;
    this._listened = 0;
    this._lastTick = 0;
    const a = this.audio;
    ['play', 'pause', 'loadedmetadata', 'durationchange'].forEach((ev) => a.addEventListener(ev, () => this._emit()));
    a.addEventListener('ended', () => this._ended());
    a.addEventListener('error', () => {
      // al pasar canciones muy rápido el navegador cancela la anterior: eso no es un fallo de verdad
      if (!this.items.length || !a.error || a.error.code === 1) return;
      const failed = this.pos;
      setTimeout(() => { if (this.pos === failed) this.next(true); }, 600);
    });
    setInterval(() => this._tick(), 500);
    if ('mediaSession' in navigator) {
      const ms = navigator.mediaSession;
      ms.setActionHandler('play', () => this.play());
      ms.setActionHandler('pause', () => this.pause());
      ms.setActionHandler('nexttrack', () => this.next());
      ms.setActionHandler('previoustrack', () => this.prev());
      try { ms.setActionHandler('seekto', (d) => this.seek(d.seekTime)); } catch { /* no soportado */ }
    }
  }
  get current() { return this.items[this.pos] || null; }
  _tick() {
    const now = Date.now();
    const a = this.audio;
    if (!a.paused && this._lastTick) this._listened += Math.min(1000, now - this._lastTick);
    this._lastTick = now;
    if (this.sleepAt && now >= this.sleepAt) { this.sleepAt = 0; a.pause(); }
    if (this.sleepEnd && !a.paused && a.duration && a.duration - a.currentTime < 0.4) { this.sleepEnd = false; a.pause(); }
    if (!a.paused) this._emit();
  }
  _flush() {
    const cur = this.current;
    if (cur && this._listened >= 5000) {
      const dur = (this.audio.duration || 0) * 1000;
      this.plays.push({ id: cur.id, ts: Date.now(), ms: this._listened, count: this._listened >= 30000 || (dur && this._listened >= dur / 2) });
    }
    this._listened = 0;
  }
  _emit() {
    const a = this.audio;
    const cur = this.current;
    this.onChange({
      mediaId: cur ? cur.id : null,
      index: cur ? this.pos : -1,
      isPlaying: !a.paused && !a.ended,
      position: a.currentTime || 0,
      duration: isFinite(a.duration) ? a.duration : 0,
      shuffle: false,
      repeat: this.repeat,
      count: this.items.length,
    });
    if ('mediaSession' in navigator && cur) navigator.mediaSession.playbackState = a.paused ? 'paused' : 'playing';
  }
  _load(play, position = 0) {
    this._flush();
    const cur = this.current;
    if (!cur) return;
    this.audio.src = cur.uri;
    this.audio.volume = this.normalize ? gainToLinear(cur.gain) : 1;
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
    this.items = items.slice();
    this.pos = Math.max(0, Math.min(startIndex || 0, items.length - 1));
    this._load(opts.play !== false, opts.position || 0);
  }
  play() { if (this.current) return this.audio.play().catch(() => {}); }
  pause() { this.audio.pause(); }
  toggle() { return this.audio.paused ? this.play() : this.pause(); }
  _ended() {
    if (this.repeat === 'one') { this._flush(); this.audio.currentTime = 0; this.audio.play(); return; }
    this.next(true);
  }
  next(auto = false) {
    if (!this.items.length) return;
    if (this.pos + 1 < this.items.length) this.pos++;
    else if (this.repeat === 'all' || !auto) this.pos = 0;
    else { this._flush(); this._emit(); return; }
    this._load(true);
  }
  prev() {
    if (!this.items.length) return;
    if (this.audio.currentTime > 3) { this.audio.currentTime = 0; return; }
    this.pos = this.pos > 0 ? this.pos - 1 : (this.repeat === 'all' ? this.items.length - 1 : 0);
    this._load(true);
  }
  seek(sec) { this.audio.currentTime = sec; this._emit(); }
  setNativeShuffle() { /* en la web el aleatorio lo hace la app reordenando la cola */ }
  setRepeat(mode) { this.repeat = mode; this._emit(); }
  async getQueue() { return { ids: this.items.map((x) => x.id), index: this.pos }; }
  insert(index, items) {
    const at = index < 0 || index > this.items.length ? this.items.length : index;
    this.items.splice(at, 0, ...items);
    if (at <= this.pos && this.items.length > items.length) this.pos += items.length;
    if (this.pos < 0) { this.pos = 0; this._load(false); }
    this._emit();
  }
  move(from, to) {
    const [it] = this.items.splice(from, 1);
    this.items.splice(to, 0, it);
    if (from === this.pos) this.pos = to;
    else if (from < this.pos && to >= this.pos) this.pos--;
    else if (from > this.pos && to <= this.pos) this.pos++;
    this._emit();
  }
  removeRange(from, to) {
    const n = to - from;
    if (n <= 0) return;
    const curInside = this.pos >= from && this.pos < to;
    this.items.splice(from, n);
    if (curInside) { this.pos = Math.min(from, this.items.length - 1); this._load(!this.audio.paused); }
    else if (this.pos >= to) this.pos -= n;
    this._emit();
  }
  async takePlays() { const p = this.plays; this.plays = []; return p; }
  setSleep(at, endOfTrack) { this.sleepAt = at || 0; this.sleepEnd = !!endOfTrack; }
  setAudioPrefs({ normalize }) {
    this.normalize = normalize;
    const cur = this.current;
    if (cur) this.audio.volume = normalize ? gainToLinear(cur.gain) : 1;
  }
}

export function createPlayer(onChange) {
  return isNative ? new NativeEngine(onChange) : new WebEngine(onChange);
}
