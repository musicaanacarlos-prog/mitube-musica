// Lee título, artista, álbum y carátula de un archivo de audio (MP3 con ID3v2, o M4A/MP4).
// Si el archivo no trae etiquetas, se deduce del nombre ("Artista - Título.mp3").

const latin1 = new TextDecoder('latin1');
const utf8 = new TextDecoder('utf-8');

function syncsafe(b, o) { return (b[o] << 21) | (b[o + 1] << 14) | (b[o + 2] << 7) | b[o + 3]; }
function u32(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }

function decodeText(enc, bytes) {
  let s;
  if (enc === 0) s = latin1.decode(bytes);
  else if (enc === 3) s = utf8.decode(bytes);
  else if (enc === 1 || enc === 2) {
    let le = enc === 1;
    let start = 0;
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) { le = true; start = 2; }
    else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) { le = false; start = 2; }
    s = new TextDecoder(le ? 'utf-16le' : 'utf-16be').decode(bytes.subarray(start));
  } else s = latin1.decode(bytes);
  return s.replace(/\u0000+$/g, '').split('\u0000')[0].trim();
}

function parseApic(frame, v22) {
  const enc = frame[0];
  let i = 1;
  let mime;
  if (v22) { mime = 'image/' + latin1.decode(frame.subarray(1, 4)).toLowerCase().replace('jpg', 'jpeg'); i = 4; }
  else { const end = frame.indexOf(0, i); mime = latin1.decode(frame.subarray(i, end)) || 'image/jpeg'; i = end + 1; }
  i += 1; // tipo de imagen
  // descripción terminada en 0 (o 00 00 en UTF-16)
  if (enc === 1 || enc === 2) { while (i + 1 < frame.length && !(frame[i] === 0 && frame[i + 1] === 0)) i += 2; i += 2; }
  else { while (i < frame.length && frame[i] !== 0) i++; i += 1; }
  if (!mime.includes('/')) mime = 'image/jpeg';
  if (mime === 'image/jpg') mime = 'image/jpeg';
  return new Blob([frame.slice(i)], { type: mime });
}

function parseId3(buf) {
  const b = new Uint8Array(buf);
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return null;
  const ver = b[3];
  const flags = b[5];
  const size = syncsafe(b, 6);
  const end = Math.min(10 + size, b.length);
  let p = 10;
  if (flags & 0x40 && ver >= 3) p += ver === 4 ? syncsafe(b, p) : u32(b, p) + 4; // cabecera extendida
  const tags = {};
  const v22 = ver === 2;
  const map = v22 ? { TT2: 'title', TP1: 'artist', TAL: 'album', TP2: 'albumArtist' }
                  : { TIT2: 'title', TPE1: 'artist', TALB: 'album', TPE2: 'albumArtist' };
  while (p + (v22 ? 6 : 10) <= end) {
    const id = latin1.decode(b.subarray(p, p + (v22 ? 3 : 4)));
    if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
    let fsize;
    if (v22) fsize = (b[p + 3] << 16) | (b[p + 4] << 8) | b[p + 5];
    else fsize = ver === 4 ? syncsafe(b, p + 4) : u32(b, p + 4);
    const hdr = v22 ? 6 : 10;
    const data = b.subarray(p + hdr, p + hdr + fsize);
    if (fsize <= 0 || p + hdr + fsize > end) break;
    if (map[id]) tags[map[id]] = decodeText(data[0], data.subarray(1));
    else if ((id === 'APIC' || id === 'PIC') && !tags.cover) {
      try { tags.cover = parseApic(data, v22); } catch { /* carátula rara: se ignora */ }
    }
    p += hdr + fsize;
  }
  return { tags, tagSize: 10 + size };
}

// ---- M4A / MP4 (iTunes) ----
function findAtoms(b, start, end, path) {
  let p = start;
  while (p + 8 <= end) {
    let size = u32(b, p);
    const type = latin1.decode(b.subarray(p + 4, p + 8));
    let hdr = 8;
    if (size === 1) { size = Number(new DataView(b.buffer, b.byteOffset + p + 8, 8).getBigUint64(0)); hdr = 16; }
    else if (size === 0) size = end - p;
    if (size < hdr) return null;
    if (type === path[0]) {
      if (path.length === 1) return { start: p + hdr, end: p + size };
      const innerStart = type === 'meta' ? p + hdr + 4 : p + hdr;
      return findAtoms(b, innerStart, p + size, path.slice(1));
    }
    p += size;
  }
  return null;
}

function parseMp4(buf) {
  const b = new Uint8Array(buf);
  if (b.length < 12 || latin1.decode(b.subarray(4, 8)) !== 'ftyp') return null;
  const ilst = findAtoms(b, 0, b.length, ['moov', 'udta', 'meta', 'ilst']);
  if (!ilst) return { tags: {} };
  const tags = {};
  const names = { '\u00a9nam': 'title', '\u00a9ART': 'artist', '\u00a9alb': 'album', aART: 'albumArtist', covr: 'cover' };
  let p = ilst.start;
  while (p + 8 <= ilst.end) {
    const size = u32(b, p);
    const type = latin1.decode(b.subarray(p + 4, p + 8));
    if (size < 8) break;
    const key = names[type];
    if (key) {
      const data = findAtoms(b, p + 8, p + size, ['data']);
      if (data) {
        const kind = u32(b, data.start) & 0xffffff;
        const payload = b.subarray(data.start + 8, data.end);
        if (key === 'cover') tags.cover = new Blob([payload.slice()], { type: kind === 14 ? 'image/png' : 'image/jpeg' });
        else tags[key] = utf8.decode(payload).trim();
      }
    }
    p += size;
  }
  return { tags };
}

// Quita la "basura" típica de nombres de archivo: (Official Video), (youtube), - CanalVEVO, [HD]...
export function cleanTitle(s) {
  return String(s || '')
    .replace(/\s*[\(\[][^\)\]]*\b(official|oficial|video|v[ií]deo|audio|lyrics?|letra|hd|hq|4k|youtube|visuali[sz]er|vevo|clip)\b[^\)\]]*[\)\]]/gi, '')
    .replace(/\s*[\(\[]\s*v?\d+(\.\d+)?\s*[\)\]]/gi, '')
    .replace(/\s+[-–|]\s+[^-–|]*vevo\s*$/i, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/[\s\-–|]+$/, '')
    .trim();
}

export function parseFileName(name) {
  let base = name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  base = base.replace(/^\d{1,3}\s*[-.)]\s*/, ''); // "01 - ", "02. "
  base = cleanTitle(base);
  const parts = base.split(/\s+[-–]\s+/);
  if (parts.length >= 2) return { artist: parts[0].trim(), title: cleanTitle(parts.slice(1).join(' - ')) };
  return { artist: '', title: base };
}

export async function readTags(file) {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  let tags = {};
  try {
    if (ext === 'm4a' || ext === 'mp4' || ext === 'aac' || file.type === 'audio/mp4') {
      const r = parseMp4(await file.arrayBuffer());
      if (r) tags = r.tags;
    } else {
      const head = await file.slice(0, 10).arrayBuffer();
      const h = new Uint8Array(head);
      if (h[0] === 0x49 && h[1] === 0x44 && h[2] === 0x33) {
        const size = syncsafe(h, 6) + 10;
        const r = parseId3(await file.slice(0, Math.min(size, 20 * 1024 * 1024)).arrayBuffer());
        if (r) tags = r.tags;
      }
    }
  } catch { tags = {}; }
  const fromName = parseFileName(file.name);
  return {
    title: cleanTitle(tags.title) || fromName.title || file.name,
    artist: tags.artist || tags.albumArtist || fromName.artist || '',
    album: tags.album || '',
    cover: tags.cover && tags.cover.size > 200 ? tags.cover : null,
  };
}

export function audioDuration(file) {
  return new Promise((resolve) => {
    const a = new Audio();
    const url = URL.createObjectURL(file);
    const done = (v) => { URL.revokeObjectURL(url); resolve(v); };
    a.preload = 'metadata';
    a.onloadedmetadata = () => done(isFinite(a.duration) ? Math.round(a.duration) : 0);
    a.onerror = () => done(0);
    setTimeout(() => done(0), 8000);
    a.src = url;
  });
}
