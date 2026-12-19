// Descifra la configuración de la nube con la contraseña de la app.
// La clave de Backblaze nunca va en claro en el código: solo quien sepa la contraseña puede usarla.
const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export const normalizePassword = (p) => String(p || '').trim().toLowerCase();

async function deriveKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(normalizePassword(password)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']
  );
}

export async function decryptConfig(password, blob) {
  const key = await deriveKey(password, b64(blob.salt), blob.iter);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(blob.iv) }, key, b64(blob.data));
  return JSON.parse(dec.decode(plain));
}
