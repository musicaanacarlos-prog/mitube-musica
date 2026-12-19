// Acceso a la nube (Backblaze B2 vía su API compatible con S3).
import { AwsClient } from '../vendor/aws4fetch.mjs';

const PRESIGN_SECONDS = 7 * 24 * 3600; // máximo que permite S3
const PRESIGN_CACHE_KEY = 'mt_presign_v1';

export class Cloud {
  constructor(cfg) {
    this.cfg = cfg;
    this.aws = new AwsClient({
      accessKeyId: cfg.keyId,
      secretAccessKey: cfg.appKey,
      service: 's3',
      region: cfg.region,
    });
    this.base = `${cfg.endpoint.replace(/\/$/, '')}/${cfg.bucket}/`;
    try { this.presigned = JSON.parse(localStorage.getItem(PRESIGN_CACHE_KEY) || '{}'); } catch { this.presigned = {}; }
    this._saveTimer = null;
  }

  url(key) {
    return this.base + key.split('/').map(encodeURIComponent).join('/');
  }

  async getJSON(key) {
    const res = await this.aws.fetch(this.url(key), { method: 'GET', cache: 'no-store' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`No se pudo leer ${key} (${res.status})`);
    return res.json();
  }

  async putJSON(key, data) {
    const res = await this.aws.fetch(this.url(key), {
      method: 'PUT',
      body: JSON.stringify(data),
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) throw new Error(`No se pudo guardar ${key} (${res.status})`);
  }

  async remove(key) {
    const res = await this.aws.fetch(this.url(key), { method: 'DELETE' });
    if (!res.ok && res.status !== 404) throw new Error(`No se pudo borrar ${key} (${res.status})`);
  }

  // Sube un archivo grande con barra de progreso (XHR, firmado con UNSIGNED-PAYLOAD).
  async putFile(key, blob, contentType, onProgress) {
    const signed = await this.aws.sign(this.url(key), {
      method: 'PUT',
      headers: { 'Content-Type': contentType || 'application/octet-stream' },
    });
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', signed.url);
      signed.headers.forEach((value, name) => {
        if (name !== 'host' && name !== 'content-length') xhr.setRequestHeader(name, value);
      });
      xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
      xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Error al subir (${xhr.status})`)));
      xhr.onerror = () => reject(new Error('Sin conexión al subir'));
      xhr.send(blob);
    });
  }

  // URL temporal (7 días) para reproducir o descargar sin cabeceras.
  async presign(key) {
    const now = Date.now();
    const hit = this.presigned[key];
    if (hit && hit.exp - now > 24 * 3600 * 1000) return hit.url;
    const u = new URL(this.url(key));
    u.searchParams.set('X-Amz-Expires', String(PRESIGN_SECONDS));
    const req = await this.aws.sign(u.toString(), { method: 'GET', aws: { signQuery: true } });
    this.presigned[key] = { url: req.url, exp: now + PRESIGN_SECONDS * 1000 };
    this._persistSoon();
    return req.url;
  }

  _persistSoon() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      try { localStorage.setItem(PRESIGN_CACHE_KEY, JSON.stringify(this.presigned)); } catch { /* lleno: da igual */ }
    }, 800);
  }
}

// Lee library.json, aplica el cambio y lo vuelve a guardar. Releer justo antes de escribir
// evita pisar canciones que otra persona haya subido mientras tanto.
export async function mutateLibrary(cloud, change) {
  const lib = (await cloud.getJSON('data/library.json')) || { version: 1, songs: [] };
  if (!Array.isArray(lib.songs)) lib.songs = [];
  change(lib);
  lib.updatedAt = Date.now();
  await cloud.putJSON('data/library.json', lib);
  return lib;
}
