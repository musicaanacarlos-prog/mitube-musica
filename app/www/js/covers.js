// Busca carátulas en catálogos públicos (Deezer y, si falla, iTunes), sin cuenta ni clave, a partir de artista y título.
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/\b(feat|ft)\.?\b.*$/, ' ').replace(/[^a-z0-9ñ ]+/g, ' ').replace(/\s+/g, ' ').trim();

function jsonp(url) {
  return new Promise((resolve) => {
    const cb = '__itunes' + Math.random().toString(36).slice(2);
    const s = document.createElement('script');
    const timer = setTimeout(() => done(null), 9000);
    function done(r) { clearTimeout(timer); try { delete window[cb]; } catch { window[cb] = undefined; } s.remove(); resolve(r); }
    window[cb] = (d) => done(d);
    s.onerror = () => done(null);
    s.src = `${url}&callback=${cb}`;
    document.head.appendChild(s);
  });
}

const artistParts = (a) => norm(a).split(/\s*(?:,|&| y | x | and )\s*/).filter(Boolean);

function score(song, r) {
  const t = norm(song.title); const rt = norm(r.trackName);
  if (!t || !rt) return 0;
  const titleOk = rt === t || rt.startsWith(t) || t.startsWith(rt) || (t.length > 6 && rt.includes(t));
  if (!titleOk) return 0;
  const parts = artistParts(song.artist);
  if (!parts.length) return 1;
  const ra = norm(r.artistName);
  const artistOk = parts.some((p) => p.length > 1 && (ra.includes(p) || p.includes(ra)));
  return artistOk ? 3 : 0;
}

function jsonpDeezer(q) {
  return jsonp(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=10&output=jsonp`);
}

async function fromDeezer(song, terms) {
  let reached = false;
  for (const term of terms) {
    const d = await jsonpDeezer(term);
    if (!d || d.error) continue;
    reached = true;
    let best = null; let bestScore = 0;
    for (const r of d.data || []) {
      const sc = score(song, { trackName: r.title_short || r.title, artistName: r.artist && r.artist.name });
      if (sc > bestScore && r.album && (r.album.cover_xl || r.album.cover_big)) { best = r; bestScore = sc; }
    }
    if (best && (bestScore >= 3 || (!song.artist && bestScore >= 1))) return { reached, url: best.album.cover_xl || best.album.cover_big };
  }
  return { reached, url: null };
}

async function fromItunes(song, terms) {
  let reached = false;
  for (const term of terms) {
    const d = await jsonp(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=10&country=ES`);
    if (!d) continue;
    reached = true;
    let best = null; let bestScore = 0;
    for (const r of d.results || []) { const sc = score(song, r); if (sc > bestScore) { best = r; bestScore = sc; } }
    if (best && best.artworkUrl100 && (bestScore >= 3 || (!song.artist && bestScore >= 1))) {
      return { reached, url: best.artworkUrl100.replace(/\/\d+x\d+bb\./, '/600x600bb.') };
    }
  }
  return { reached, url: null };
}

export async function findCover(song) {
  const terms = [`${song.artist || ''} ${song.title}`.trim(), song.title];
  const dz = await fromDeezer(song, terms);
  if (dz.url) return dz.url;
  const it = await fromItunes(song, terms);
  if (it.url) return it.url;
  if (!dz.reached && !it.reached) throw new Error('sin conexión con el catálogo');
  return null;
}
