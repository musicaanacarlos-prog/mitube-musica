// Estadísticas de escucha de cada perfil: más escuchadas, recientes y datos para el Wrapped.

export function emptyStats() {
  return { v: 1, plays: {}, ms: {}, years: {}, recent: [] };
}

export function mergePlays(prof, plays) {
  if (!plays || !plays.length) return false;
  const st = prof.stats || (prof.stats = emptyStats());
  st.plays = st.plays || {}; st.ms = st.ms || {}; st.years = st.years || {}; st.recent = st.recent || [];
  for (const p of plays) {
    if (!p || !p.id) continue;
    const ms = Math.max(0, Number(p.ms) || 0);
    const d = new Date(p.ts || Date.now());
    const y = String(d.getFullYear());
    const yr = st.years[y] || (st.years[y] = { plays: {}, ms: {}, months: Array(12).fill(0) });
    st.ms[p.id] = (st.ms[p.id] || 0) + ms;
    yr.ms[p.id] = (yr.ms[p.id] || 0) + ms;
    yr.months[d.getMonth()] += ms;
    if (p.count) {
      st.plays[p.id] = (st.plays[p.id] || 0) + 1;
      yr.plays[p.id] = (yr.plays[p.id] || 0) + 1;
      st.recent = st.recent.filter((r) => r.id !== p.id);
      st.recent.unshift({ id: p.id, ts: p.ts || Date.now() });
    }
  }
  st.recent = st.recent.slice(0, 60);
  return true;
}

export function topSongs(stats, byId, n = 10, year = null) {
  const src = year ? (stats?.years?.[year]?.plays || {}) : (stats?.plays || {});
  return Object.entries(src).filter(([id]) => byId.has(id)).sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([id, plays]) => ({ song: byId.get(id), plays }));
}

export function recentSongs(stats, byId, n = 12) {
  return (stats?.recent || []).map((r) => byId.get(r.id)).filter(Boolean).slice(0, n);
}

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

function artistKey(s) { return String(s || 'Desconocido').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim(); }

// Resumen de un año (o de varios perfiles juntos) listo para pintar el Wrapped.
export function wrappedData(statsList, byId, year) {
  const plays = {}; const ms = {}; const months = Array(12).fill(0);
  for (const st of statsList) {
    const yr = st?.years?.[year];
    if (!yr) continue;
    for (const [id, n] of Object.entries(yr.plays || {})) plays[id] = (plays[id] || 0) + n;
    for (const [id, v] of Object.entries(yr.ms || {})) ms[id] = (ms[id] || 0) + v;
    (yr.months || []).forEach((v, i) => { months[i] += v || 0; });
  }
  const totalMs = Object.values(ms).reduce((a, b) => a + b, 0);
  const songs = Object.entries(plays).filter(([id]) => byId.has(id)).sort((a, b) => b[1] - a[1])
    .map(([id, n]) => ({ song: byId.get(id), plays: n, ms: ms[id] || 0 }));
  const artists = new Map();
  for (const [id, v] of Object.entries(ms)) {
    const s = byId.get(id);
    if (!s) continue;
    const k = artistKey(s.artist);
    if (!artists.has(k)) artists.set(k, { key: k, name: s.artist || 'Desconocido', ms: 0, songs: [] });
    const a = artists.get(k); a.ms += v; a.songs.push(s);
  }
  const topArtists = [...artists.values()].sort((a, b) => b.ms - a.ms);
  const bestMonth = months.indexOf(Math.max(...months));
  return {
    year,
    minutes: Math.round(totalMs / 60000),
    songs: songs.slice(0, 5),
    distinctSongs: Object.keys(ms).filter((id) => byId.has(id)).length,
    artists: topArtists.slice(0, 5),
    distinctArtists: topArtists.length,
    bestMonth: months[bestMonth] > 0 ? { name: MONTHS[bestMonth], minutes: Math.round(months[bestMonth] / 60000) } : null,
    totalPlays: Object.values(plays).reduce((a, b) => a + b, 0),
  };
}

// Canción que más habéis escuchado entre todos (cuenta solo si la escuchó más de un perfil).
export function sharedTop(statsList, byId, year) {
  const per = statsList.map((st) => st?.years?.[year]?.plays || {});
  if (per.length < 2) return null;
  let best = null;
  const ids = new Set(per.flatMap((p) => Object.keys(p)));
  for (const id of ids) {
    if (!byId.has(id)) continue;
    const listeners = per.filter((p) => p[id]).length;
    if (listeners < 2) continue;
    const total = per.reduce((a, p) => a + (p[id] || 0), 0);
    if (!best || total > best.plays) best = { song: byId.get(id), plays: total };
  }
  return best;
}
