// Uso: node scripts/encrypt-config.mjs <creds.json> <contraseña>
// Escribe www/js/config.js con la configuración de la nube cifrada (AES-GCM + PBKDF2).
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto as crypto } from 'node:crypto';

const [credsFile, password] = process.argv.slice(2);
if (!credsFile || !password) { console.error('uso: encrypt-config.mjs creds.json contraseña'); process.exit(1); }
const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
const iter = 250000;
const salt = crypto.getRandomValues(new Uint8Array(16));
const iv = crypto.getRandomValues(new Uint8Array(12));
const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.trim().toLowerCase()), 'PBKDF2', false, ['deriveKey']);
const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(creds))));
const b64 = (u) => Buffer.from(u).toString('base64');
const blob = { iter, salt: b64(salt), iv: b64(iv), data: b64(data) };
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const out = `// Repositorio donde se publican las versiones del APK (para avisar de actualizaciones).
export const REPO = 'musicaanacarlos-prog/mitube-musica';
// Configuración de la nube cifrada con la contraseña de la app (scripts/encrypt-config.mjs).
export const ENCRYPTED_CONFIG = ${JSON.stringify(blob)};
`;
fs.writeFileSync(path.join(root, 'www/js/config.js'), out);
console.log('config.js cifrado');
