import { decryptConfig } from './crypto.js';
import { ENCRYPTED_CONFIG, REPO } from './config.js';
import { APP_VERSION } from './version.js';
import { Cloud, mutateLibrary } from './cloud.js';
import { readTags, audioDuration } from './id3.js';
import { createPlayer, isNative, NativeMusic } from './player.js';

/* ================= utilidades ================= */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const slug = (s) => norm(s).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'perfil';
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)).replace(/-/g, '').slice(0, 16);
const fmt = (sec) => { sec = Math.max(0, Math.floor(sec || 0)); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; };
const icon = (name, filled) => `<svg><use href="#${filled ? 'f' : 'i'}-${name}"/></svg>`;
const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sin espacio */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* nada */ } },
};

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

/* ================= estado ================= */
const S = {
  cloud: null,
  profile: null,               // { name, slug }
  library: { songs: [] },
  byId: new Map(),
  prof: { favorites: [], playlists: [] },
  view: { name: 'home' },
  stack: [],
  lists: {},                   // listas de ids que se ven en pantalla (para reproducir en orden)
  queueIds: [],
  player: null,
  ps: { mediaId: null, isPlaying: false, position: 0, duration: 0, shuffle: false, repeat: 'off', count: 0 },
  dl: new Map(),               // nombre de archivo -> ruta local (solo APK)
  dlState: { running: false, done: 0, total: 0 },
  settings: ls.get('mt_settings', { autoDownload: true, mobileData: false }),
  upload: { items: [], running: false },
  seeking: false,
};

/* ================= sesión ================= */
async function loadSession() {
  let s = ls.get('mt_session', null);
  if (!s && isNative) {
    try { const r = await NativeMusic.getPref({ key: 'session' }); if (r && r.value) s = JSON.parse(r.value); } catch { /* sin copia */ }
  }
  return s;
}
async function saveSession(s) {
  ls.set('mt_session', s);
  if (isNative) { try { await NativeMusic.setPref({ key: 'session', value: JSON.stringify(s) }); } catch { /* nada */ } }
}
async function clearSession() {
  ls.del('mt_session');
  if (isNative) { try { await NativeMusic.setPref({ key: 'session', value: '' }); } catch { /* nada */ } }
}

/* ================= arranque ================= */
async function init() {
  try {
    const sprite = await fetch('vendor/icons.svg').then((r) => r.text());
    $('#sprite').innerHTML = sprite;
  } catch { /* sin iconos */ }

  const session = await loadSession();
  if (session && session.cfg && session.profile) {
    start(session);
  } else {
    showLogin();
  }
}

function showLogin() {
  $('#app').hidden = true;
  $('#login').hidden = false;
  const last = ls.get('mt_last_name', '');
  if (last) $('#login-name').value = last;
  $('#login-form').onsubmit = async (e) => {
    e.preventDefault();
    const name = $('#login-name').value.trim();
    const pass = $('#login-pass').value;
    const err = $('#login-error');
    err.hidden = true;
    if (!name) return;
    if (!ENCRYPTED_CONFIG) { err.textContent = 'La app aún no tiene la nube configurada.'; err.hidden = false; return; }
    const btn = $('#login-btn');
    btn.disabled = true; btn.textContent = 'Entrando…';
    try {
      const cfg = await decryptConfig(pass, ENCRYPTED_CONFIG);
      const session = { cfg, profile: { name, slug: slug(name) } };
      await saveSession(session);
      ls.set('mt_last_name', name);
      $('#login-pass').value = '';
      start(session);
    } catch {
      err.textContent = 'Contraseña incorrecta.';
      err.hidden = false;
    } finally {
      btn.disabled = false; btn.textContent = 'Entrar';
    }
  };
}

function start(session) {
  S.cloud = new Cloud(session.cfg);
  S.profile = session.profile;
  $('#login').hidden = true;
  $('#app').hidden = false;

  // datos guardados en el móvil para arrancar al instante, incluso sin conexión
  setLibrary(ls.get('mt_library', { songs: [] }), false);
  S.prof = ls.get(`mt_prof_${S.profile.slug}`, { name: S.profile.name, favorites: [], playlists: [] });

  S.player = createPlayer(onPlayerState);
  bindChrome();
  navigate('home', null, true);

  refreshDownloads().then(() => render());
  syncAll();
  restoreLastQueue();
  if (isNative) setTimeout(() => checkUpdate(false), 4000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      syncAll();
      if (S.player.refresh) S.player.refresh();
    }
  });
}

async function syncAll() {
  try {
    const [lib, prof] = await Promise.all([
      S.cloud.getJSON('data/library.json'),
      S.cloud.getJSON(`profiles/${S.profile.slug}.json`),
    ]);
    if (lib) setLibrary(lib, true);
    if (prof && (prof.updatedAt || 0) >= (S.prof.updatedAt || 0)) {
      S.prof = { favorites: [], playlists: [], ...prof };
      ls.set(`mt_prof_${S.profile.slug}`, S.prof);
    } else if (!prof && (S.prof.favorites.length || S.prof.playlists.length)) {
      saveProfileSoon();
    }
    if (S.view.name !== 'upload') render();
    autoDownload();
    pushAutoLibrary();
  } catch (e) {
    console.warn('sync', e);
    if (!S.library.songs.length) toast('No se pudo conectar con la nube. Revisa la conexión.');
  }
}

function setLibrary(lib, persist) {
  S.library = { songs: [], ...lib };
  S.library.songs = (S.library.songs || []).filter((s) => s && s.id && s.file);
  S.byId = new Map(S.library.songs.map((s) => [s.id, s]));
  if (persist) ls.set('mt_library', S.library);
}

let profTimer;
function saveProfileSoon() {
  S.prof.updatedAt = Date.now();
  S.prof.name = S.profile.name;
  ls.set(`mt_prof_${S.profile.slug}`, S.prof);
  clearTimeout(profTimer);
  profTimer = setTimeout(async () => {
    try { await S.cloud.putJSON(`profiles/${S.profile.slug}.json`, S.prof); } catch { /* se reintenta en el próximo cambio */ }
  }, 1200);
}

/* ================= datos derivados ================= */
const songsSorted = () => [...S.library.songs].sort((a, b) => norm(a.title).localeCompare(norm(b.title)));
const recentSongs = (n) => [...S.library.songs].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)).slice(0, n);
function artists() {
  const map = new Map();
  for (const s of S.library.songs) {
    const name = (s.artist || 'Desconocido').trim();
    const key = norm(name);
    if (!map.has(key)) map.set(key, { key, name, songs: [] });
    map.get(key).songs.push(s);
  }
  return [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
}
const isFav = (id) => S.prof.favorites.includes(id);
const extOf = (s) => (s.file.split('.').pop() || 'mp3').toLowerCase();
const localName = (s) => `${s.id}.${extOf(s)}`;
const localCover = (s) => `${s.id}.jpg`;

async function songUri(s) {
  const p = S.dl.get(localName(s));
  if (p) return 'file://' + p;
  return S.cloud.presign(s.file);
}
async function coverUrl(s, forNative) {
  if (!s || !s.cover) return null;
  const p = S.dl.get(localCover(s));
  if (p) return forNative ? 'file://' + p : window.Capacitor.convertFileSrc(p);
  return S.cloud.presign(s.cover);
}

/* ================= carátulas perezosas ================= */
const coverObserver = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    coverObserver.unobserve(e.target);
    paintCover(e.target);
  }
}, { rootMargin: '200px' }) : null;

function coverHtml(s, cls = 'cover-md', round = false) {
  const has = s && s.cover;
  return `<span class="cover ${cls} ${round ? 'cover-round' : ''} ${has ? '' : 'empty'}" ${has ? `data-cover="${esc(s.id)}"` : ''}>${has ? '' : icon(round ? 'microphone-2' : 'music')}</span>`;
}
async function paintCover(el) {
  const s = S.byId.get(el.dataset.cover);
  if (!s) return;
  try {
    const url = await coverUrl(s);
    if (url) el.style.backgroundImage = `url("${url}")`;
  } catch { /* sin carátula */ }
}
function hydrateCovers(root) {
  $$('[data-cover]', root).forEach((el) => (coverObserver ? coverObserver.observe(el) : paintCover(el)));
}

/* ================= navegación ================= */
const TITLES = { home: 'Inicio', search: 'Buscar', library: 'Biblioteca', upload: 'Subir música', settings: 'Ajustes', favorites: 'Favoritas', all: 'Todas las canciones', artists: 'Artistas' };

function navigate(name, param = null, root = false) {
  if (root) S.stack = [];
  else S.stack.push(S.view);
  S.view = { name, param };
  render();
  window.scrollTo(0, 0);
}
function goBack() {
  if (!S.stack.length) return navigate('home', null, true);
  S.view = S.stack.pop();
  render();
}

function bindChrome() {
  $$('.tabbar button').forEach((b) => { b.onclick = () => navigate(b.dataset.tab, null, true); });
  $('#back-btn').onclick = goBack;
  $('#settings-btn').onclick = () => navigate('settings');
  $('#mini-open').onclick = openPlayer;
  $('#mini-play').onclick = () => S.player.toggle();
  $('#mini-next').onclick = () => S.player.next();
  $('#player-close').onclick = closePlayer;
  $('#btn-play').onclick = () => S.player.toggle();
  $('#btn-next').onclick = () => S.player.next();
  $('#btn-prev').onclick = () => S.player.prev();
  $('#btn-shuffle').onclick = () => S.player.setShuffle(!S.ps.shuffle);
  $('#btn-repeat').onclick = () => S.player.setRepeat(S.ps.repeat === 'off' ? 'all' : S.ps.repeat === 'all' ? 'one' : 'off');
  $('#player-fav').onclick = () => { if (S.ps.mediaId) toggleFav(S.ps.mediaId); };
  $('#player-artist').onclick = () => {
    const s = S.byId.get(S.ps.mediaId);
    if (s) { closePlayer(); navigate('artist', norm(s.artist || 'Desconocido')); }
  };
  $('#player-more').onclick = () => { const s = S.byId.get(S.ps.mediaId); if (s) songSheet(s); };
  const seek = $('#seek');
  seek.oninput = () => { S.seeking = true; $('#t-cur').textContent = fmt((seek.value / 1000) * S.ps.duration); };
  seek.onchange = () => { S.player.seek((seek.value / 1000) * S.ps.duration); S.seeking = false; };
  $('#sheet-wrap').onclick = (e) => { if (e.target.id === 'sheet-wrap') closeSheet(); };
  window.addEventListener('popstate', () => {});

  // Botón "atrás" de Android: cierra primero hojas y reproductor
  document.addEventListener('backbutton', (e) => { e.preventDefault(); handleBack(); });
  if (isNative && window.Capacitor.Plugins && window.Capacitor.Plugins.App) {
    window.Capacitor.Plugins.App.addListener('backButton', handleBack);
  }
}
function handleBack() {
  if (!$('#sheet-wrap').hidden) return closeSheet();
  if (!$('#player').hidden) return closePlayer();
  if (S.stack.length) return goBack();
  if (S.view.name !== 'home') return navigate('home', null, true);
  if (window.Capacitor.Plugins && window.Capacitor.Plugins.App) window.Capacitor.Plugins.App.minimizeApp?.();
}

/* ================= render ================= */
function render() {
  const v = S.view;
  const main = $('#view');
  const tab = ['home', 'search', 'library', 'upload'].includes(v.name) ? v.name
    : ['favorites', 'all', 'artists', 'artist', 'playlist', 'settings'].includes(v.name) ? 'library' : 'home';
  $$('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab && S.stack.length === 0));
  $('#back-btn').hidden = S.stack.length === 0;
  $('#settings-btn').hidden = v.name === 'settings';
  S.lists = {};

  let title = TITLES[v.name] || '';
  let html = '';
  switch (v.name) {
    case 'home': html = viewHome(); break;
    case 'search': html = viewSearch(); break;
    case 'library': html = viewLibrary(); break;
    case 'favorites': html = viewSongList(S.prof.favorites.map((id) => S.byId.get(id)).filter(Boolean), 'fav', { emptyTitle: 'Aún no tienes favoritas', emptyText: 'Pulsa el corazón en cualquier canción para guardarla aquí.' }); break;
    case 'all': html = viewSongList(songsSorted(), 'all', { emptyTitle: 'No hay canciones', emptyText: 'Sube la primera desde la pestaña Subir.' }); break;
    case 'artists': html = viewArtists(); break;
    case 'artist': { const r = viewArtist(v.param); title = r.title; html = r.html; break; }
    case 'playlist': { const r = viewPlaylist(v.param); title = r.title; html = r.html; break; }
    case 'upload': html = viewUpload(); break;
    case 'settings': html = viewSettings(); break;
    default: html = viewHome();
  }
  $('#view-title').textContent = title;
  main.innerHTML = html;
  bindView(main);
  hydrateCovers(main);
  markPlaying();
}

function songRow(s, list, i, extra = '') {
  const downloaded = S.dl.has(localName(s));
  return `<div class="song" data-list="${list}" data-i="${i}" data-id="${esc(s.id)}" role="button" tabindex="0">
    ${coverHtml(s, 'cover-sm')}
    <span class="song-text"><strong>${esc(s.title)}</strong><span>${downloaded ? `<i class="dl">${icon('circle-check', true)}</i>` : ''}${esc(s.artist || 'Desconocido')}</span></span>
    ${extra}
    <button class="icon-btn" data-more="${esc(s.id)}" aria-label="Opciones">${icon('dots-vertical')}</button>
  </div>`;
}
function songListHtml(songs, list) {
  S.lists[list] = songs.map((s) => s.id);
  return `<div class="songs">${songs.map((s, i) => songRow(s, list, i)).join('')}</div>`;
}
function emptyState(ic, title, text, cta) {
  return `<div class="empty-state">${icon(ic)}<h3>${esc(title)}</h3><p>${esc(text)}</p>${cta || ''}</div>`;
}

function viewHome() {
  const songs = S.library.songs;
  const hour = new Date().getHours();
  const greet = hour < 6 ? 'Buenas noches' : hour < 14 ? 'Buenos días' : hour < 21 ? 'Buenas tardes' : 'Buenas noches';
  let h = `<p class="hello">${greet}, ${esc(S.profile.name)}</p>`;
  if (!songs.length) {
    return h + emptyState('music', 'Aún no hay música', 'Sube canciones desde el móvil o el ordenador y aparecerán aquí para todos.',
      '<button class="btn btn-primary" data-go="upload">Subir música</button>');
  }
  h += `<div class="quick">
    <button data-action="shuffle-all">${icon('arrows-shuffle')}<span>Mezclar todo</span></button>
    <button data-go="favorites">${icon('heart', true)}<span>Favoritas</span></button>
  </div>`;
  const recent = recentSongs(12);
  S.lists.recent = recent.map((s) => s.id);
  h += `<div class="section"><h2>Añadidas hace poco</h2><button class="link" data-go="all">Ver todas</button></div>
    <div class="hscroll">${recent.map((s, i) => `<button class="card" data-list="recent" data-i="${i}" data-id="${esc(s.id)}">${coverHtml(s, '')}<strong>${esc(s.title)}</strong><span>${esc(s.artist || 'Desconocido')}</span></button>`).join('')}</div>`;
  const arts = artists().sort((a, b) => b.songs.length - a.songs.length).slice(0, 9);
  h += `<div class="section"><h2>Artistas</h2><button class="link" data-go="artists">Ver todos</button></div>
    <div class="artist-grid">${arts.map((a) => artistCard(a)).join('')}</div>`;
  if (S.prof.playlists.length) {
    h += `<div class="section"><h2>Tus listas</h2></div><div class="rows">${S.prof.playlists.slice(0, 4).map(playlistRow).join('')}</div>`;
  }
  return h;
}
function artistCard(a) {
  const withCover = a.songs.find((s) => s.cover) || a.songs[0];
  return `<button class="artist" data-artist="${esc(a.key)}">${coverHtml(withCover.cover ? withCover : null, '', true)}<strong>${esc(a.name)}</strong></button>`;
}
function playlistRow(p) {
  return `<button class="row" data-playlist="${esc(p.id)}"><span class="row-ic">${icon('playlist')}</span><span class="row-text"><strong>${esc(p.name)}</strong><span>${p.songs.length} canciones</span></span>${icon('chevron-right')}</button>`;
}

function viewSearch() {
  const q = S.view.param || '';
  let h = `<div class="search-box">${icon('search')}<input type="search" id="search-input" placeholder="Canción, artista o álbum" value="${esc(q)}" autocomplete="off"></div><div id="search-results"></div>`;
  return h;
}
function searchResults(q) {
  const nq = norm(q);
  if (!nq) return '<p class="hint" style="margin-top:12px">Escribe para buscar entre toda vuestra música.</p>';
  const songs = S.library.songs.filter((s) => norm(`${s.title} ${s.artist} ${s.album}`).includes(nq))
    .sort((a, b) => norm(a.title).localeCompare(norm(b.title)));
  const arts = artists().filter((a) => a.key.includes(nq)).slice(0, 6);
  let h = '';
  if (arts.length) h += `<div class="section"><h2>Artistas</h2></div><div class="artist-grid">${arts.map(artistCard).join('')}</div>`;
  if (songs.length) h += `<div class="section"><h2>Canciones</h2></div>${songListHtml(songs.slice(0, 200), 'search')}`;
  if (!h) h = emptyState('search', 'Sin resultados', `No hay nada que coincida con "${q}".`);
  return h;
}

function viewLibrary() {
  const total = S.library.songs.length;
  let h = `<div class="rows">
    <button class="row" data-go="favorites"><span class="row-ic">${icon('heart', true)}</span><span class="row-text"><strong>Favoritas</strong><span>${S.prof.favorites.filter((id) => S.byId.has(id)).length} canciones</span></span>${icon('chevron-right')}</button>
    <button class="row" data-go="all"><span class="row-ic">${icon('music')}</span><span class="row-text"><strong>Todas las canciones</strong><span>${total} canciones</span></span>${icon('chevron-right')}</button>
    <button class="row" data-go="artists"><span class="row-ic">${icon('microphone-2')}</span><span class="row-text"><strong>Artistas</strong><span>${artists().length} artistas</span></span>${icon('chevron-right')}</button>
  </div>`;
  h += `<div class="section"><h2>Tus listas</h2><button class="link" data-action="new-playlist">Nueva lista</button></div>`;
  h += S.prof.playlists.length ? `<div class="rows">${S.prof.playlists.map(playlistRow).join('')}</div>`
    : `<p class="hint">Crea listas para agrupar canciones a tu gusto. Son solo tuyas.</p>`;
  if (isNative) {
    const have = S.library.songs.filter((s) => S.dl.has(localName(s))).length;
    const d = S.dlState;
    h += `<div class="section"><h2>Sin conexión</h2></div>
      <p class="hint">${have} de ${total} canciones guardadas en este móvil. ${d.running ? `Descargando ${d.done} de ${d.total}…` : have < total ? 'Las que faltan se descargan solas con wifi.' : 'Todo listo para escuchar sin internet.'}</p>
      ${have < total && !d.running ? `<button class="btn btn-small" data-action="download-now">${icon('download')}Descargar ahora</button>` : ''}`;
  }
  return h;
}

function viewSongList(songs, list, empty) {
  if (!songs.length) return emptyState('music', empty.emptyTitle, empty.emptyText);
  return `<div class="actions-row">
      <button class="btn btn-primary btn-small" data-action="play-list" data-list="${list}">${icon('player-play', true)}Reproducir</button>
      <button class="btn btn-small" data-action="shuffle-list" data-list="${list}">${icon('arrows-shuffle')}Aleatorio</button>
    </div>${songListHtml(songs, list)}`;
}

function viewArtists() {
  const arts = artists();
  if (!arts.length) return emptyState('microphone-2', 'Aún no hay artistas', 'Aparecerán al subir canciones.');
  return `<div class="artist-grid">${arts.map(artistCard).join('')}</div>`;
}
function viewArtist(key) {
  const a = artists().find((x) => x.key === key);
  if (!a) return { title: 'Artista', html: emptyState('microphone-2', 'Artista no encontrado', 'Puede que se hayan borrado sus canciones.') };
  const songs = [...a.songs].sort((x, y) => norm(x.album).localeCompare(norm(y.album)) || norm(x.title).localeCompare(norm(y.title)));
  const withCover = songs.find((s) => s.cover);
  return {
    title: '',
    html: `<div class="hero-head">${coverHtml(withCover || null, '', true)}<div><h2>${esc(a.name)}</h2><p>${songs.length} canciones</p></div></div>
      ${viewSongList(songs, 'artist', {})}`,
  };
}
function viewPlaylist(id) {
  const p = S.prof.playlists.find((x) => x.id === id);
  if (!p) return { title: 'Lista', html: emptyState('playlist', 'Lista no encontrada', 'Puede que la hayas borrado.') };
  const songs = p.songs.map((sid) => S.byId.get(sid)).filter(Boolean);
  return {
    title: '',
    html: `<div class="hero-head"><span class="cover empty" style="width:112px;height:112px">${icon('playlist')}</span><div><h2>${esc(p.name)}</h2><p>${songs.length} canciones</p></div></div>
      <div class="actions-row" style="margin-top:-4px"><button class="btn btn-small" data-action="rename-playlist" data-pl="${esc(p.id)}">${icon('pencil')}Renombrar</button><button class="btn btn-small btn-danger" data-action="delete-playlist" data-pl="${esc(p.id)}">${icon('trash')}Borrar lista</button></div>
      ${songs.length ? viewSongList(songs, 'playlist', {}) : emptyState('playlist-add', 'Lista vacía', 'Añade canciones desde el menú de tres puntos de cualquier canción.')}`,
  };
}

/* ---------- subir ---------- */
function viewUpload() {
  const u = S.upload;
  let h = `<p class="hint">Las canciones que subas aparecen para todos los que usan la app, en cualquier móvil.</p>`;
  if (!u.items.length) {
    h += `<div class="upload-pick">
      <button class="btn btn-primary" data-action="pick-files">${icon('music')}Elegir canciones</button>
      ${!isNative ? `<button class="btn" data-action="pick-folder">${icon('folder')}Elegir una carpeta entera</button>` : ''}
    </div>
    <p class="hint">Consejo: si eliges canciones de un mismo cantante, podrás ponerle el nombre a todas de golpe antes de subirlas.</p>`;
  } else {
    const pending = u.items.filter((x) => x.status === 'pending').length;
    h += `<div class="batch-artist"><div><label for="batch-artist">Artista para todas (opcional)</label><input type="text" id="batch-artist" placeholder="Por ejemplo, Rosalía"></div>
      <button class="btn" data-action="apply-artist" ${u.running ? 'disabled' : ''}>Aplicar</button></div>
      <div class="pending">${u.items.map((it, i) => pendingRow(it, i)).join('')}</div>
      <div class="sticky-bottom actions-row">
        ${pending || u.running ? `<button class="btn btn-primary" data-action="start-upload" ${u.running ? 'disabled' : ''}>${u.running ? 'Subiendo…' : `Subir ${pending} ${pending === 1 ? 'canción' : 'canciones'}`}</button>` : ''}
        <button class="btn" data-action="clear-upload" ${u.running ? 'disabled' : ''}>${pending ? 'Cancelar' : 'Listo'}</button>
      </div>`;
  }
  return h;
}
function pendingRow(it, i) {
  const st = { pending: '', reading: 'Leyendo…', uploading: `Subiendo ${Math.round(it.progress * 100)}%`, done: 'Subida', dup: 'Ya estaba en la biblioteca', error: it.error || 'Error' }[it.status];
  const cls = it.status === 'done' ? 'ok' : (it.status === 'error' ? 'err' : '');
  const locked = it.status !== 'pending';
  return `<div class="pending-item" data-up="${i}">
    <span class="cover cover-sm ${it.coverUrl ? '' : 'empty'}" ${it.coverUrl ? `style="background-image:url('${it.coverUrl}')"` : ''}>${it.coverUrl ? '' : icon('music')}</span>
    <div class="fields">
      <input type="text" data-field="title" value="${esc(it.title)}" placeholder="Título" ${locked ? 'disabled' : ''}>
      <input type="text" data-field="artist" value="${esc(it.artist)}" placeholder="Artista" ${locked ? 'disabled' : ''}>
      ${it.status === 'uploading' ? `<div class="bar"><span style="width:${Math.round(it.progress * 100)}%"></span></div>` : ''}
      ${st ? `<span class="status ${cls}">${esc(st)}</span>` : ''}
    </div>
    ${!locked ? `<button class="icon-btn" data-remove-up="${i}" aria-label="Quitar">${icon('x')}</button>` : ''}
  </div>`;
}

/* ---------- ajustes ---------- */
function viewSettings() {
  const st = S.settings;
  let h = `<div class="box">
    <div class="setting"><div><strong>${esc(S.profile.name)}</strong><p>Tu perfil: favoritas y listas</p></div><button class="btn btn-small" data-action="logout">${icon('logout')}Cambiar</button></div>`;
  if (isNative) {
    h += `<div class="setting"><div><strong>Descargar para escuchar sin internet</strong><p>Guarda las canciones en el móvil automáticamente</p></div><button class="switch ${st.autoDownload ? 'on' : ''}" data-toggle="autoDownload" aria-label="Descargas automáticas"></button></div>
    <div class="setting"><div><strong>Descargar también con datos</strong><p>Si está apagado, solo descarga con wifi</p></div><button class="switch ${st.mobileData ? 'on' : ''}" data-toggle="mobileData" aria-label="Descargar con datos"></button></div>
    <div class="setting"><div><strong>Canciones guardadas</strong><p>${S.library.songs.filter((s) => S.dl.has(localName(s))).length} en este móvil</p></div><button class="btn btn-small" data-action="clear-downloads">Borrar</button></div>`;
  }
  h += `<div class="setting"><div><strong>Versión ${esc(APP_VERSION)}</strong><p>${isNative ? 'La app avisa sola cuando hay una nueva' : 'Versión web'}</p></div>${isNative ? `<button class="btn btn-small" data-action="check-update">${icon('refresh')}Buscar</button>` : ''}</div>
  </div>`;
  if (isNative) h += `<p class="hint">Para subir muchas canciones de golpe desde el ordenador, abre la versión web: <strong>musicaanacarlos-prog.github.io/mitube-musica/app/www/</strong></p>`;
  return h;
}

/* ================= eventos de cada vista ================= */
function bindView(main) {
  main.onclick = (e) => {
    const t = e.target.closest('[data-more],[data-go],[data-artist],[data-playlist],[data-action],[data-toggle],[data-remove-up],.song,.card');
    if (!t) return;
    if (t.dataset.more) { e.stopPropagation(); const s = S.byId.get(t.dataset.more); if (s) songSheet(s); return; }
    if (t.dataset.go) return navigate(t.dataset.go);
    if (t.dataset.artist) return navigate('artist', t.dataset.artist);
    if (t.dataset.playlist) return navigate('playlist', t.dataset.playlist);
    if (t.dataset.toggle) { S.settings[t.dataset.toggle] = !S.settings[t.dataset.toggle]; ls.set('mt_settings', S.settings); render(); autoDownload(); return; }
    if (t.dataset.removeUp) { S.upload.items.splice(+t.dataset.removeUp, 1); return render(); }
    if (t.dataset.action) return doAction(t.dataset.action, t);
    if (t.dataset.list) return playList(S.lists[t.dataset.list] || [], +t.dataset.i);
  };
  const si = $('#search-input', main);
  if (si) {
    const res = $('#search-results', main);
    const run = () => { S.view.param = si.value; res.innerHTML = searchResults(si.value); hydrateCovers(res); markPlaying(); };
    si.oninput = run;
    run();
    if (!si.value) setTimeout(() => si.focus(), 50);
  }
  $$('.pending-item input', main).forEach((inp) => {
    inp.oninput = () => { const it = S.upload.items[+inp.closest('[data-up]').dataset.up]; if (it) it[inp.dataset.field] = inp.value; };
  });
}

async function doAction(a, el) {
  switch (a) {
    case 'shuffle-all': return playList(S.library.songs.map((s) => s.id), null, true);
    case 'play-list': return playList(S.lists[el.dataset.list] || [], 0, false);
    case 'shuffle-list': return playList(S.lists[el.dataset.list] || [], null, true);
    case 'new-playlist': return newPlaylist();
    case 'rename-playlist': return renamePlaylist(el.dataset.pl);
    case 'delete-playlist': return deletePlaylist(el.dataset.pl);
    case 'download-now': S.settings.mobileData = S.settings.mobileData; return autoDownload(true);
    case 'pick-files': return pickFiles(false);
    case 'pick-folder': return pickFiles(true);
    case 'apply-artist': {
      const v = $('#batch-artist').value.trim();
      if (!v) return toast('Escribe el nombre del artista');
      S.upload.items.forEach((it) => { if (it.status === 'pending') it.artist = v; });
      return render();
    }
    case 'start-upload': return startUpload();
    case 'clear-upload': S.upload.items.forEach((it) => it.coverUrl && URL.revokeObjectURL(it.coverUrl)); S.upload.items = []; return render();
    case 'logout': return confirmSheet('¿Cambiar de perfil?', 'Volverás a la pantalla de entrada. La música descargada se queda en el móvil.', 'Cambiar', async () => { await clearSession(); location.reload(); });
    case 'clear-downloads': return confirmSheet('¿Borrar las canciones guardadas?', 'Se borran solo de este móvil. Seguirán en la nube y se pueden volver a descargar.', 'Borrar', clearDownloads, true);
    case 'check-update': return checkUpdate(true);
  }
}

/* ================= reproducir ================= */
async function playList(ids, startIndex, shuffle = false) {
  const songs = ids.map((id) => S.byId.get(id)).filter(Boolean);
  if (!songs.length) return;
  if (shuffle) startIndex = Math.floor(Math.random() * songs.length);
  const items = await Promise.all(songs.map(async (s) => ({
    id: s.id, title: s.title, artist: s.artist || 'Desconocido', album: s.album || '',
    uri: await songUri(s), artwork: (await coverUrl(s, true)) || '',
  })));
  S.queueIds = songs.map((s) => s.id);
  await S.player.setShuffle(!!shuffle);
  await S.player.setQueue(items, startIndex || 0, { play: true });
  ls.set('mt_lastqueue', { ids: S.queueIds, index: startIndex || 0, position: 0 });
}

async function restoreLastQueue() {
  const last = ls.get('mt_lastqueue', null);
  if (!last || !last.ids || !last.ids.length) return;
  setTimeout(async () => {
    if (S.ps.count > 0) { S.queueIds = last.ids; return; } // el reproductor nativo ya tiene su cola
    const songs = last.ids.map((id) => S.byId.get(id)).filter(Boolean);
    if (!songs.length) return;
    const idx = Math.min(last.index || 0, songs.length - 1);
    const items = await Promise.all(songs.map(async (s) => ({ id: s.id, title: s.title, artist: s.artist || 'Desconocido', album: s.album || '', uri: await songUri(s), artwork: (await coverUrl(s, true)) || '' })));
    S.queueIds = songs.map((s) => s.id);
    await S.player.setQueue(items, idx, { play: false, position: last.position || 0 });
  }, 900);
}

let lastSave = 0;
function onPlayerState(ps) {
  S.ps = ps;
  const s = S.byId.get(ps.mediaId);
  const mini = $('#mini');
  mini.hidden = !s;
  if (s) {
    $('#mini-title').textContent = s.title;
    $('#mini-artist').textContent = s.artist || 'Desconocido';
    const mc = $('#mini-cover');
    if (mc.dataset.for !== s.id) {
      mc.dataset.for = s.id;
      mc.style.backgroundImage = '';
      mc.className = `cover cover-sm ${s.cover ? '' : 'empty'}`;
      mc.innerHTML = s.cover ? '' : icon('music');
      if (s.cover) coverUrl(s).then((u) => { if (u && mc.dataset.for === s.id) mc.style.backgroundImage = `url("${u}")`; });
      updateFullPlayer(s, true);
    }
  }
  const playIcon = ps.isPlaying ? icon('player-pause', true) : icon('player-play', true);
  $('#mini-play').innerHTML = playIcon;
  $('#btn-play').innerHTML = playIcon;
  const pct = ps.duration ? (ps.position / ps.duration) * 100 : 0;
  $('#mini-bar').style.width = `${pct}%`;
  if (!S.seeking) {
    $('#seek').value = ps.duration ? Math.round((ps.position / ps.duration) * 1000) : 0;
    $('#t-cur').textContent = fmt(ps.position);
  }
  $('#t-dur').textContent = fmt(ps.duration);
  $('#btn-shuffle').classList.toggle('on', ps.shuffle);
  const rep = $('#btn-repeat');
  rep.classList.toggle('on', ps.repeat !== 'off');
  rep.innerHTML = icon(ps.repeat === 'one' ? 'repeat-once' : 'repeat');
  if (s) $('#player-fav').classList.toggle('on', isFav(s.id));
  $('#player-fav').innerHTML = s && isFav(s.id) ? icon('heart', true) : icon('heart');
  markPlaying();

  const now = Date.now();
  if (S.queueIds.length && now - lastSave > 5000) {
    lastSave = now;
    ls.set('mt_lastqueue', { ids: S.queueIds, index: Math.max(0, S.queueIds.indexOf(ps.mediaId)), position: ps.position });
  }
}
function markPlaying() {
  $$('.song.playing').forEach((el) => el.classList.remove('playing'));
  if (S.ps.mediaId) $$(`.song[data-id="${CSS.escape(S.ps.mediaId)}"]`).forEach((el) => el.classList.add('playing'));
}
function updateFullPlayer(s, coverChanged) {
  $('#player-title').textContent = s.title;
  $('#player-artist').textContent = s.artist || 'Desconocido';
  if (coverChanged) {
    const box = $('#player-cover');
    box.innerHTML = coverHtml(s, '');
    const el = $('[data-cover]', box);
    if (el) paintCover(el);
  }
}
function openPlayer() {
  const s = S.byId.get(S.ps.mediaId);
  if (!s) return;
  updateFullPlayer(s, true);
  $('#player').hidden = false;
}
function closePlayer() { $('#player').hidden = true; }

/* ================= favoritas y listas ================= */
function toggleFav(id) {
  const i = S.prof.favorites.indexOf(id);
  if (i >= 0) { S.prof.favorites.splice(i, 1); toast('Quitada de favoritas'); }
  else { S.prof.favorites.unshift(id); toast('Añadida a favoritas'); }
  saveProfileSoon();
  onPlayerState(S.ps);
  if (S.view.name === 'favorites' || S.view.name === 'library') render();
}
function newPlaylist(thenAdd) {
  promptSheet('Nueva lista', 'Nombre de la lista', '', 'Crear', (name) => {
    const p = { id: uid(), name, songs: thenAdd ? [thenAdd] : [] };
    S.prof.playlists.push(p);
    saveProfileSoon();
    toast(thenAdd ? `Añadida a "${name}"` : 'Lista creada');
    render();
  });
}
function renamePlaylist(id) {
  const p = S.prof.playlists.find((x) => x.id === id);
  if (!p) return;
  promptSheet('Renombrar lista', 'Nombre de la lista', p.name, 'Guardar', (name) => { p.name = name; saveProfileSoon(); render(); });
}
function deletePlaylist(id) {
  const p = S.prof.playlists.find((x) => x.id === id);
  if (!p) return;
  confirmSheet(`¿Borrar "${p.name}"?`, 'Las canciones no se borran, solo la lista.', 'Borrar', () => {
    S.prof.playlists = S.prof.playlists.filter((x) => x.id !== id);
    saveProfileSoon();
    goBack();
  }, true);
}

/* ================= hojas y diálogos ================= */
function openSheet(html) {
  $('#sheet').innerHTML = html;
  $('#sheet-wrap').hidden = false;
}
function closeSheet() { $('#sheet-wrap').hidden = true; $('#sheet').innerHTML = ''; }

function songSheet(s) {
  const fav = isFav(s.id);
  const inPl = S.view.name === 'playlist' ? S.view.param : null;
  openSheet(`<div class="sheet-head">${coverHtml(s, 'cover-md')}<span class="song-text"><strong>${esc(s.title)}</strong><span>${esc(s.artist || 'Desconocido')}${s.album ? ' · ' + esc(s.album) : ''}</span></span></div>
    <button class="sheet-item" data-s="fav">${icon('heart', fav)}${fav ? 'Quitar de favoritas' : 'Añadir a favoritas'}</button>
    <button class="sheet-item" data-s="add">${icon('playlist-add')}Añadir a una lista</button>
    ${inPl ? `<button class="sheet-item" data-s="unlist">${icon('x')}Quitar de esta lista</button>` : ''}
    <button class="sheet-item" data-s="artist">${icon('microphone-2')}Ir al artista</button>
    <button class="sheet-item" data-s="edit">${icon('pencil')}Editar título y artista</button>
    <button class="sheet-item danger" data-s="delete">${icon('trash')}Borrar canción para todos</button>`);
  hydrateCovers($('#sheet'));
  $('#sheet').onclick = (e) => {
    const b = e.target.closest('[data-s]');
    if (!b) return;
    const a = b.dataset.s;
    if (a === 'fav') { closeSheet(); toggleFav(s.id); }
    else if (a === 'add') addToPlaylistSheet(s);
    else if (a === 'unlist') {
      const p = S.prof.playlists.find((x) => x.id === inPl);
      if (p) { p.songs = p.songs.filter((id) => id !== s.id); saveProfileSoon(); }
      closeSheet(); render();
    } else if (a === 'artist') { closeSheet(); closePlayer(); navigate('artist', norm(s.artist || 'Desconocido')); }
    else if (a === 'edit') editSongSheet(s);
    else if (a === 'delete') confirmSheet('¿Borrar esta canción?', `"${s.title}" se borrará de la nube para todos los que usan la app.`, 'Borrar', () => deleteSong(s), true);
  };
}
function addToPlaylistSheet(s) {
  openSheet(`<h3>Añadir a una lista</h3>
    <button class="sheet-item" data-pl="__new">${icon('plus')}Nueva lista</button>
    ${S.prof.playlists.map((p) => `<button class="sheet-item" data-pl="${esc(p.id)}">${icon('playlist')}${esc(p.name)}</button>`).join('')}`);
  $('#sheet').onclick = (e) => {
    const b = e.target.closest('[data-pl]');
    if (!b) return;
    if (b.dataset.pl === '__new') { closeSheet(); return newPlaylist(s.id); }
    const p = S.prof.playlists.find((x) => x.id === b.dataset.pl);
    if (p) {
      if (!p.songs.includes(s.id)) p.songs.push(s.id);
      saveProfileSoon();
      toast(`Añadida a "${p.name}"`);
    }
    closeSheet();
  };
}
function editSongSheet(s) {
  openSheet(`<h3>Editar canción</h3>
    <label for="ed-title">Título</label><input type="text" id="ed-title" value="${esc(s.title)}">
    <label for="ed-artist">Artista</label><input type="text" id="ed-artist" value="${esc(s.artist || '')}">
    <label for="ed-album">Álbum</label><input type="text" id="ed-album" value="${esc(s.album || '')}">
    <div class="btn-row"><button class="btn" data-c="no">Cancelar</button><button class="btn btn-primary" data-c="yes">Guardar</button></div>`);
  $('#sheet').onclick = async (e) => {
    const b = e.target.closest('[data-c]');
    if (!b) return;
    if (b.dataset.c === 'no') return closeSheet();
    const title = $('#ed-title').value.trim() || s.title;
    const artist = $('#ed-artist').value.trim();
    const album = $('#ed-album').value.trim();
    b.disabled = true;
    try {
      const lib = await mutateLibrary(S.cloud, (l) => { const x = l.songs.find((y) => y.id === s.id); if (x) Object.assign(x, { title, artist, album }); });
      setLibrary(lib, true);
      closeSheet(); render(); toast('Guardado');
    } catch { b.disabled = false; toast('No se pudo guardar. Revisa la conexión.'); }
  };
}
function confirmSheet(title, text, okLabel, onOk, danger) {
  openSheet(`<h3>${esc(title)}</h3><p>${esc(text)}</p><div class="btn-row"><button class="btn" data-c="no">Cancelar</button><button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-c="yes">${esc(okLabel)}</button></div>`);
  $('#sheet').onclick = async (e) => {
    const b = e.target.closest('[data-c]');
    if (!b) return;
    if (b.dataset.c === 'yes') { b.disabled = true; await onOk(); }
    closeSheet();
  };
}
function promptSheet(title, label, value, okLabel, onOk) {
  openSheet(`<h3>${esc(title)}</h3><label for="pr-input">${esc(label)}</label><input type="text" id="pr-input" maxlength="60" value="${esc(value)}"><div class="btn-row"><button class="btn" data-c="no">Cancelar</button><button class="btn btn-primary" data-c="yes">${esc(okLabel)}</button></div>`);
  const inp = $('#pr-input');
  setTimeout(() => inp.focus(), 50);
  const ok = () => { const v = inp.value.trim(); if (!v) return; closeSheet(); onOk(v); };
  inp.onkeydown = (e) => { if (e.key === 'Enter') ok(); };
  $('#sheet').onclick = (e) => { const b = e.target.closest('[data-c]'); if (!b) return; if (b.dataset.c === 'yes') ok(); else closeSheet(); };
}

async function deleteSong(s) {
  try {
    const lib = await mutateLibrary(S.cloud, (l) => { l.songs = l.songs.filter((x) => x.id !== s.id); });
    setLibrary(lib, true);
    S.cloud.remove(s.file).catch(() => {});
    if (s.cover) S.cloud.remove(s.cover).catch(() => {});
    if (isNative) {
      NativeMusic.deleteDownload({ name: localName(s) }).catch(() => {});
      NativeMusic.deleteDownload({ name: localCover(s) }).catch(() => {});
      S.dl.delete(localName(s)); S.dl.delete(localCover(s));
    }
    toast('Canción borrada');
    render();
  } catch { toast('No se pudo borrar. Revisa la conexión.'); }
}

/* ================= subir canciones ================= */
const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav', 'flac', 'mp4', 'webm'];
function pickFiles(folder) {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.accept = 'audio/*,.mp3,.m4a,.aac,.ogg,.opus,.wav,.flac';
  if (folder) input.webkitdirectory = true;
  input.onchange = async () => {
    const files = [...input.files].filter((f) => AUDIO_EXT.includes((f.name.split('.').pop() || '').toLowerCase()) || f.type.startsWith('audio/'));
    if (!files.length) return toast('No se encontraron audios');
    for (const f of files) S.upload.items.push({ file: f, title: f.name, artist: '', album: '', status: 'reading', progress: 0 });
    render();
    for (const it of S.upload.items.filter((x) => x.status === 'reading')) {
      const tags = await readTags(it.file);
      Object.assign(it, { title: tags.title, artist: tags.artist, album: tags.album, cover: tags.cover, status: 'pending' });
      if (tags.cover) it.coverUrl = URL.createObjectURL(tags.cover);
    }
    render();
  };
  input.click();
}

async function startUpload() {
  const u = S.upload;
  if (u.running) return;
  u.running = true;
  render();
  let ok = 0;
  for (const it of u.items) {
    if (it.status !== 'pending') continue;
    const title = (it.title || '').trim() || it.file.name;
    const artist = (it.artist || '').trim();
    const dup = S.library.songs.find((s) => norm(s.title) === norm(title) && norm(s.artist) === norm(artist) && Math.abs((s.size || 0) - it.file.size) < 1024);
    if (dup) { it.status = 'dup'; render(); continue; }
    it.status = 'uploading'; it.progress = 0; render();
    const id = uid();
    const ext = (it.file.name.split('.').pop() || 'mp3').toLowerCase();
    const song = { id, title, artist, album: (it.album || '').trim(), file: `songs/${id}.${ext}`, cover: null, size: it.file.size, addedBy: S.profile.name, addedAt: Date.now() };
    try {
      song.duration = await audioDuration(it.file);
      let lastPaint = 0;
      await S.cloud.putFile(song.file, it.file, it.file.type || 'audio/mpeg', (p) => {
        it.progress = p;
        const now = Date.now();
        if (now - lastPaint > 250) { lastPaint = now; paintUploadRow(it); }
      });
      if (it.cover) {
        try { song.cover = `covers/${id}.jpg`; await S.cloud.putFile(song.cover, it.cover, it.cover.type || 'image/jpeg'); }
        catch { song.cover = null; }
      }
      const lib = await mutateLibrary(S.cloud, (l) => { l.songs.push(song); });
      setLibrary(lib, true);
      it.status = 'done'; ok++;
    } catch (e) {
      it.status = 'error'; it.error = e.message || 'Error al subir';
      S.cloud.remove(song.file).catch(() => {});
    }
    render();
  }
  u.running = false;
  render();
  if (ok) { toast(`${ok} ${ok === 1 ? 'canción subida' : 'canciones subidas'}`); autoDownload(); }
}
function paintUploadRow(it) {
  const i = S.upload.items.indexOf(it);
  const row = $(`[data-up="${i}"]`);
  if (!row) return;
  const bar = $('.bar span', row);
  const st = $('.status', row);
  if (bar) bar.style.width = `${Math.round(it.progress * 100)}%`;
  if (st) st.textContent = `Subiendo ${Math.round(it.progress * 100)}%`;
}

/* ================= descargas (solo APK) ================= */
async function refreshDownloads() {
  if (!isNative) return;
  try {
    const r = await NativeMusic.listDownloads();
    S.dl = new Map((r.files || []).map((f) => [f.name, f.path]));
  } catch { /* nada */ }
}
function canAutoDownload(force) {
  if (!isNative) return false;
  if (force) return true;
  if (!S.settings.autoDownload) return false;
  const c = navigator.connection;
  if (c && c.type === 'cellular' && !S.settings.mobileData) return false;
  if (c && c.saveData && !S.settings.mobileData) return false;
  return true;
}
async function autoDownload(force = false) {
  if (!canAutoDownload(force) || S.dlState.running) return;
  const missing = S.library.songs.filter((s) => !S.dl.has(localName(s)) || (s.cover && !S.dl.has(localCover(s))));
  if (!missing.length) return;
  S.dlState = { running: true, done: 0, total: missing.length };
  if (S.view.name === 'library') render();
  for (const s of missing) {
    if (!S.byId.has(s.id)) continue;
    try {
      if (!S.dl.has(localName(s))) {
        const r = await NativeMusic.download({ url: await S.cloud.presign(s.file), name: localName(s) });
        S.dl.set(localName(s), r.path);
      }
      if (s.cover && !S.dl.has(localCover(s))) {
        const r = await NativeMusic.download({ url: await S.cloud.presign(s.cover), name: localCover(s) });
        S.dl.set(localCover(s), r.path);
      }
    } catch { /* se reintenta la próxima vez */ }
    S.dlState.done++;
    if (S.view.name === 'library' && S.dlState.done % 3 === 0) render();
    if (!canAutoDownload(force)) break;
  }
  S.dlState.running = false;
  // limpia archivos de canciones que ya no existen
  const valid = new Set(S.library.songs.flatMap((s) => [localName(s), localCover(s)]));
  for (const name of [...S.dl.keys()]) {
    if (!valid.has(name)) { NativeMusic.deleteDownload({ name }).catch(() => {}); S.dl.delete(name); }
  }
  if (['library', 'settings', 'all'].includes(S.view.name)) render();
  pushAutoLibrary();
}

// Pasa la biblioteca al reproductor nativo para que Android Auto pueda mostrarla en el coche.
let autoLibTimer;
function pushAutoLibrary() {
  if (!isNative) return;
  clearTimeout(autoLibTimer);
  autoLibTimer = setTimeout(async () => {
    try {
      const items = await Promise.all(songsSorted().map(async (s) => ({
        id: s.id, title: s.title, artist: s.artist || 'Desconocido', album: s.album || '',
        uri: await songUri(s), artwork: (await coverUrl(s, true)) || '',
      })));
      await NativeMusic.setLibrary({ items });
    } catch { /* no es crítico */ }
  }, 1500);
}
async function clearDownloads() {
  for (const name of [...S.dl.keys()]) { try { await NativeMusic.deleteDownload({ name }); } catch { /* nada */ } }
  S.dl.clear();
  S.settings.autoDownload = false;
  ls.set('mt_settings', S.settings);
  toast('Descargas borradas');
  render();
}

/* ================= actualizaciones del APK ================= */
const verNum = (v) => String(v || '').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
function isNewer(a, b) {
  const x = verNum(a); const y = verNum(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}
async function checkUpdate(manual) {
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { cache: 'no-store' });
    if (!r.ok) throw new Error();
    const j = await r.json();
    const apk = (j.assets || []).find((a) => a.name.endsWith('.apk'));
    if (apk && isNewer(j.tag_name, APP_VERSION)) {
      $('#update-banner').hidden = false;
      $('#update-btn').onclick = () => NativeMusic.openUrl({ url: apk.browser_download_url });
      if (manual) toast('Hay una versión nueva');
    } else if (manual) toast('Ya tienes la última versión');
  } catch { if (manual) toast('No se pudo comprobar ahora'); }
}

init();
