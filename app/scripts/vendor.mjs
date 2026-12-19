// Copia librerías y recursos a www/vendor (no usamos bundler).
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const out = path.join(root, 'www', 'vendor');
fs.mkdirSync(out, { recursive: true });
const nm = (p) => path.join(root, 'node_modules', p);

fs.copyFileSync(nm('@capacitor/core/dist/capacitor.js'), path.join(out, 'capacitor.js'));
fs.copyFileSync(nm('aws4fetch/dist/aws4fetch.esm.mjs'), path.join(out, 'aws4fetch.mjs'));
for (const f of ['geist-latin-wght-normal.woff2', 'geist-latin-ext-wght-normal.woff2']) {
  fs.copyFileSync(nm('@fontsource-variable/geist/files/' + f), path.join(out, f));
}

// Sprite de iconos Tabler (MIT)
const outline = ['home','search','books','plus','upload','player-play','player-pause','player-skip-forward',
  'player-skip-back','arrows-shuffle','repeat','repeat-once','heart','dots-vertical','chevron-down','chevron-left',
  'chevron-right','music','microphone-2','playlist','trash','pencil','download','cloud-check','settings','logout',
  'refresh','x','check','folder','user','alert-triangle','disc','playlist-add','list','cloud-download','device-mobile', 'moon', 'grip-vertical', 'chart-bar', 'sparkles', 'clock', 'corner-down-right'];
const filled = ['heart','player-play','player-pause','player-skip-forward','player-skip-back','circle-check'];
const inner = (file) => {
  const svg = fs.readFileSync(file, 'utf8');
  return svg.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '').replace(/<path stroke="none" d="M0 0h24v24H0z" fill="none"\s*\/>/, '').trim();
};
let sprite = '<svg xmlns="http://www.w3.org/2000/svg" style="display:none">\n';
for (const n of outline) {
  sprite += `<symbol id="i-${n}" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${inner(nm(`@tabler/icons/icons/outline/${n}.svg`))}</g></symbol>\n`;
}
for (const n of filled) {
  sprite += `<symbol id="f-${n}" viewBox="0 0 24 24"><g fill="currentColor" stroke="none">${inner(nm(`@tabler/icons/icons/filled/${n}.svg`))}</g></symbol>\n`;
}
sprite += '</svg>\n';
fs.writeFileSync(path.join(out, 'icons.svg'), sprite);
console.log('vendor ok');
