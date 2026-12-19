// "Wrapped": resumen del año en pantallas tipo historias. Toca a la derecha para avanzar, a la izquierda para volver.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => Number(n || 0).toLocaleString('es-ES');

function coverBox(url, cls = '') {
  return url ? `<span class="w-cover ${cls}" style="background-image:url('${url}')"></span>`
    : `<span class="w-cover ${cls} w-cover-empty"><svg><use href="#i-music"/></svg></span>`;
}

export async function openWrapped({ name, data, joint, shared, coverUrl }) {
  const year = data.year;
  const slides = [];
  const empty = !data.minutes && !data.songs.length;

  slides.push({ theme: 't1', html: `<p class="w-kicker">MiTube Música</p><h1 class="w-big">Tu ${esc(year)}<br>en música</h1><p class="w-sub">${esc(name)}, esto es lo que más ha sonado en tu móvil.</p>` });
  if (empty) {
    slides.push({ theme: 't2', html: `<h2 class="w-mid">Aún no hay suficientes escuchas</h2><p class="w-sub">La app empezó a contar hace poco. Escucha unos días y vuelve: esto se irá llenando solo.</p>` });
  } else {
    const hours = Math.floor(data.minutes / 60);
    slides.push({ theme: 't2', html: `<p class="w-kicker">Tiempo escuchando</p><h1 class="w-huge">${num(data.minutes)}</h1><p class="w-sub">minutos de música${hours >= 2 ? `, unas ${num(hours)} horas` : ''}.</p>` });
    const top = data.songs[0];
    if (top) {
      const u = await coverUrl(top.song);
      slides.push({ theme: 't3', html: `<p class="w-kicker">Tu canción del año</p>${coverBox(u, 'w-cover-xl')}<h2 class="w-mid">${esc(top.song.title)}</h2><p class="w-sub">${esc(top.song.artist || 'Desconocido')}: la pusiste ${num(top.plays)} ${top.plays === 1 ? 'vez' : 'veces'}.</p>` });
    }
    if (data.songs.length > 1) {
      const rows = await Promise.all(data.songs.map(async (x, i) => `<li><span class="w-rank">${i + 1}</span>${coverBox(await coverUrl(x.song), 'w-cover-sm')}<span class="w-row-text"><strong>${esc(x.song.title)}</strong><span>${esc(x.song.artist || 'Desconocido')}</span></span><span class="w-count">${num(x.plays)}</span></li>`));
      slides.push({ theme: 't4', html: `<p class="w-kicker">Tus canciones más escuchadas</p><ol class="w-list">${rows.join('')}</ol>` });
    }
    const ta = data.artists[0];
    if (ta) {
      const withCover = ta.songs.find((s) => s.cover || s.art) || ta.songs[0];
      const u = await coverUrl(withCover);
      slides.push({ theme: 't5', html: `<p class="w-kicker">Tu artista del año</p>${coverBox(u, 'w-cover-xl w-round')}<h2 class="w-mid">${esc(ta.name)}</h2><p class="w-sub">${num(Math.round(ta.ms / 60000))} minutos juntos.</p>` });
    }
    if (data.artists.length > 1) {
      const rows = data.artists.map((a, i) => `<li><span class="w-rank">${i + 1}</span><span class="w-row-text"><strong>${esc(a.name)}</strong><span>${num(Math.round(a.ms / 60000))} min</span></span></li>`);
      slides.push({ theme: 't1', html: `<p class="w-kicker">Tus artistas más escuchados</p><ol class="w-list w-list-plain">${rows.join('')}</ol>` });
    }
    if (data.bestMonth) {
      slides.push({ theme: 't2', html: `<p class="w-kicker">Tu mes más musical</p><h1 class="w-big w-cap">${esc(data.bestMonth.name)}</h1><p class="w-sub">${num(data.bestMonth.minutes)} minutos ese mes.</p>` });
    }
    slides.push({ theme: 't3', html: `<p class="w-kicker">Variedad</p><h1 class="w-huge">${num(data.distinctSongs)}</h1><p class="w-sub">canciones distintas de ${num(data.distinctArtists)} artistas.</p>` });
  }
  if (joint && joint.minutes) {
    let h = `<p class="w-kicker">Entre todos</p><h1 class="w-huge">${num(joint.minutes)}</h1><p class="w-sub">minutos sumando todos los perfiles.</p>`;
    if (shared) h += `<div class="w-shared">${coverBox(await coverUrl(shared.song), 'w-cover-sm')}<span class="w-row-text"><strong>${esc(shared.song.title)}</strong><span>La que más habéis escuchado juntos · ${num(shared.plays)} veces</span></span></div>`;
    slides.push({ theme: 't4', html: h });
  }
  slides.push({ theme: 't5', html: `<h1 class="w-big">Gracias por escuchar</h1><p class="w-sub">Nos vemos en el Wrapped del año que viene.</p><button class="w-close-btn" data-wclose>Cerrar</button>` });

  const root = document.createElement('section');
  root.className = 'wrapped';
  root.innerHTML = `<div class="w-bars">${slides.map(() => '<span><i></i></span>').join('')}</div>
    <button class="w-x" data-wclose aria-label="Cerrar"><svg><use href="#i-x"/></svg></button>
    <div class="w-stage"></div>`;
  document.body.appendChild(root);
  const stage = root.querySelector('.w-stage');
  const bars = [...root.querySelectorAll('.w-bars i')];
  let i = 0; let timer = null;
  const DURATION = 6500;
  const close = () => { clearTimeout(timer); root.remove(); };
  const show = (n) => {
    i = Math.max(0, Math.min(slides.length - 1, n));
    root.className = `wrapped ${slides[i].theme}`;
    stage.innerHTML = `<div class="w-slide">${slides[i].html}</div>`;
    bars.forEach((b, k) => { b.style.transition = 'none'; b.style.width = k < i ? '100%' : '0%'; });
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const b = bars[i]; b.style.transition = `width ${DURATION}ms linear`; b.style.width = '100%';
    }));
    clearTimeout(timer);
    if (i < slides.length - 1) timer = setTimeout(() => show(i + 1), DURATION);
  };
  root.addEventListener('click', (e) => {
    if (e.target.closest('[data-wclose]')) return close();
    const x = e.clientX / window.innerWidth;
    show(x < 0.3 ? i - 1 : i + 1);
  });
  show(0);
}
