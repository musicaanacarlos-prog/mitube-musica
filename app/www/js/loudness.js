// Mide lo "alta" que suena una canción para igualar el volumen entre canciones (como Spotify).
// Devuelve la ganancia en dB a aplicar (solo baja las que suenan más fuerte de la cuenta).
const TARGET_DB = -16;

export async function measureGain(arrayBuffer) {
  try {
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ctx = new Ctx(1, 1, 16000);
    const buf = await ctx.decodeAudioData(arrayBuffer);
    const block = Math.floor(buf.sampleRate * 0.4);
    const ch = [];
    for (let c = 0; c < buf.numberOfChannels; c++) ch.push(buf.getChannelData(c));
    let sumPow = 0; let blocks = 0;
    for (let start = 0; start + block <= buf.length; start += block) {
      let p = 0;
      for (const d of ch) for (let i = start; i < start + block; i += 2) p += d[i] * d[i];
      p /= (block / 2) * ch.length;
      if (p > 1e-5) { sumPow += p; blocks++; } // ignora silencios
    }
    if (!blocks) return 0;
    const loud = 10 * Math.log10(sumPow / blocks);
    const gain = Math.max(-15, Math.min(0, TARGET_DB - loud));
    return Math.round(gain * 10) / 10;
  } catch { return null; }
}
