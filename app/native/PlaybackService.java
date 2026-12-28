package com.mitube.musica;

import android.app.PendingIntent;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy;
import androidx.media3.session.LibraryResult;
import androidx.media3.session.MediaLibraryService;
import androidx.media3.session.MediaSession;

import com.google.common.collect.ImmutableList;
import com.google.common.util.concurrent.Futures;
import com.google.common.util.concurrent.ListenableFuture;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Servicio de reproducción en primer plano (como el de Spotify): la cola vive aquí, en Android,
 * así que la música sigue y pasa de canción aunque la pantalla esté apagada o la app cerrada.
 * Además publica la sesión multimedia (pantalla de bloqueo, notificación, auriculares, Bluetooth
 * del coche y Android Auto) y se encarga de: fundido entre canciones, igualar volumen,
 * temporizador para dormir y apuntar lo que se escucha (para "más escuchadas" y el Wrapped).
 */
@androidx.annotation.OptIn(markerClass = androidx.media3.common.util.UnstableApi.class)
public class PlaybackService extends MediaLibraryService {

    static final String LIBRARY_FILE = "auto_library.json";
    static final String PLAYS_FILE = "plays.jsonl";
    static final Object PLAYS_LOCK = new Object();

    private ExoPlayer player;
    private ExoPlayer fader;            // segundo reproductor, solo para solapar canciones en el fundido
    private MediaLibrarySession session;
    private SharedPreferences prefs;
    private final Handler handler = new Handler(Looper.getMainLooper());

    // estado del fundido
    private boolean fading = false;
    private long fadeStart = 0, fadeLen = 0, faderStopAt = 0;
    private int fadeFrom = -1, fadeTo = -1;

    // registro de escuchas
    private String trackedId = null;
    private long trackedMs = 0, trackedDur = 0, lastTick = 0;
    private float lastVolume = -1f;

    // recuperación de errores (cortes de red, enlaces caducados...)
    private int errorStreak = 0;
    private long lastErrorAt = 0;
    private String lastErrorId = null;

    @Override
    public void onCreate() {
        super.onCreate();
        prefs = getSharedPreferences("mitube", MODE_PRIVATE);
        AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build();
        player = new ExoPlayer.Builder(this)
                .setMediaSourceFactory(mediaSourceFactory())
                .setAudioAttributes(attrs, true)          // gestiona el foco de audio (llamadas, GPS...)
                .setHandleAudioBecomingNoisy(true)        // pausa si se desconectan los auriculares
                .setWakeMode(C.WAKE_MODE_NETWORK)         // mantiene CPU y wifi despiertos mientras suena
                .build();
        player.addListener(new Player.Listener() {
            @Override
            public void onMediaItemTransition(@Nullable MediaItem mediaItem, int reason) {
                saveQueue();
                // si el usuario cambia de canción a mano durante un fundido, el fundido se cancela
                if (fading && (reason != Player.MEDIA_ITEM_TRANSITION_REASON_AUTO || player.getCurrentMediaItemIndex() != fadeTo)) cancelFade();
                lastVolume = -1f;
            }
            @Override
            public void onPlayerError(@NonNull PlaybackException error) {
                recoverFromError();
            }
            @Override
            public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_READY) { errorStreak = 0; lastErrorId = null; }
            }
            @Override
            public void onIsPlayingChanged(boolean isPlaying) {
                if (!isPlaying) saveQueue();
                if (!isPlaying && fading && !player.getPlayWhenReady()) cancelFade();
                if (!isPlaying) flushListening(false);
            }
        });

        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (open == null) open = new Intent(this, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        session = new MediaLibrarySession.Builder(this, player, new Callback())
                .setSessionActivity(pi)
                .build();
        // Que el coche y Android Auto reserven siempre el hueco de "siguiente" y "anterior"
        Bundle extras = new Bundle();
        extras.putBoolean("android.media.playback.ALWAYS_RESERVE_SPACE_FOR.ACTION_SKIP_TO_NEXT", true);
        extras.putBoolean("android.media.playback.ALWAYS_RESERVE_SPACE_FOR.ACTION_SKIP_TO_PREVIOUS", true);
        session.setSessionExtras(extras);
        handler.post(tick);
    }

    /** Descargas por internet con más paciencia: reintenta los cortes de red en vez de rendirse a la primera. */
    private DefaultMediaSourceFactory mediaSourceFactory() {
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setConnectTimeoutMs(15000)
                .setReadTimeoutMs(20000)
                .setAllowCrossProtocolRedirects(true);
        return new DefaultMediaSourceFactory(new DefaultDataSource.Factory(this, http))
                .setLoadErrorHandlingPolicy(new DefaultLoadErrorHandlingPolicy(6));
    }

    /**
     * Si una canción falla (red, enlace caducado...), el reproductor se queda parado y antes había que
     * cerrar la app. Ahora: reintenta la misma una vez y, si vuelve a fallar, pasa a la siguiente.
     * Si fallan varias seguidas, se para (para no saltar sin fin) y la app renueva los enlaces.
     */
    private void recoverFromError() {
        if (player == null) return;
        cancelFade();
        long now = System.currentTimeMillis();
        if (now - lastErrorAt > 60000) errorStreak = 0;
        lastErrorAt = now;
        errorStreak++;
        if (errorStreak > 4) return; // demasiados fallos seguidos: se queda en pausa
        MediaItem cur = player.getCurrentMediaItem();
        String id = cur != null ? cur.mediaId : null;
        final boolean retrySame = id != null && !id.equals(lastErrorId);
        lastErrorId = id;
        handler.postDelayed(() -> {
            if (player == null || player.getPlaybackState() != Player.STATE_IDLE) return;
            if (!retrySame && player.hasNextMediaItem()) player.seekToNextMediaItem();
            player.prepare();
            player.play();
        }, retrySame ? 800 : 400);
    }

    @Nullable
    @Override
    public MediaLibrarySession onGetSession(@NonNull MediaSession.ControllerInfo controllerInfo) {
        return session;
    }

    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        // Si se cierra la app desde "recientes" mientras suena, seguimos sonando (como Spotify).
        if (player == null || !player.getPlayWhenReady() || player.getMediaItemCount() == 0) {
            stopSelf();
        }
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        flushListening(true);
        if (session != null) { session.release(); session = null; }
        if (fader != null) { fader.release(); fader = null; }
        if (player != null) { player.release(); player = null; }
        super.onDestroy();
    }

    /* =================== bucle de control (4 veces por segundo) =================== */

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            try { onTick(); } catch (Exception ignored) { }
            handler.postDelayed(this, 250);
        }
    };

    private int prefInt(String key, int def) {
        try { String v = prefs.getString(key, ""); return v == null || v.isEmpty() ? def : (int) Double.parseDouble(v); }
        catch (Exception e) { return def; }
    }
    private long prefLong(String key) {
        try { String v = prefs.getString(key, ""); return v == null || v.isEmpty() ? 0 : (long) Double.parseDouble(v); }
        catch (Exception e) { return 0; }
    }
    private boolean prefBool(String key, boolean def) {
        String v = prefs.getString(key, "");
        if (v == null || v.isEmpty()) return def;
        return v.equals("1") || v.equals("true");
    }

    private float gainOf(@Nullable MediaItem item) {
        if (item == null || !prefBool("normalize", true)) return 1f;
        Bundle ex = item.mediaMetadata.extras;
        if (ex == null) return 1f;
        float db = (float) ex.getDouble("gain", 0.0);
        float lin = (float) Math.pow(10, db / 20.0);
        return Math.max(0.05f, Math.min(1f, lin));
    }

    private void setMainVolume(float v) {
        if (Math.abs(v - lastVolume) > 0.003f) { player.setVolume(v); lastVolume = v; }
    }

    private void onTick() {
        if (player == null) return;
        long now = System.currentTimeMillis();

        // --- registro de lo escuchado ---
        MediaItem cur = player.getCurrentMediaItem();
        String curId = cur != null ? cur.mediaId : null;
        if (curId != null && !curId.equals(trackedId)) {
            flushListening(false);
            trackedId = curId;
            trackedMs = 0;
        }
        if (player.isPlaying() && lastTick > 0) trackedMs += Math.min(1000, now - lastTick);
        long d = player.getDuration();
        if (d != C.TIME_UNSET && d > 0) trackedDur = d;
        lastTick = now;

        // --- que siempre haya "siguiente" (como la reproducción automática de Spotify) ---
        ensureNext();
        if (player.isPlaying() && now - lastQueueSave > 10000) saveQueue();

        // --- temporizador para dormir ---
        long sleepAt = prefLong("sleepAt");
        boolean sleepEnd = prefBool("sleepEnd", false);
        if (sleepAt > 0 && now >= sleepAt) {
            prefs.edit().putString("sleepAt", "").apply();
            cancelFade();
            player.pause();
        }
        if (sleepEnd && player.isPlaying() && d != C.TIME_UNSET && d > 0 && d - player.getCurrentPosition() <= 350) {
            prefs.edit().putString("sleepEnd", "").apply();
            cancelFade();
            player.pause();
            if (player.hasNextMediaItem()) player.seekToNextMediaItem();
        }

        if (faderStopAt > 0 && now >= faderStopAt) {
            faderStopAt = 0;
            if (fader != null) { fader.stop(); fader.clearMediaItems(); }
        }

        // --- fundido entre canciones ---
        int cf = prefInt("crossfade", 0);
        if (fading) {
            stepFade(now);
            return;
        }
        setMainVolume(gainOf(cur));
        if (cf <= 0 || sleepEnd || !player.isPlaying() || player.getRepeatMode() == Player.REPEAT_MODE_ONE) return;
        if (d == C.TIME_UNSET || d <= 0) return;
        long remaining = d - player.getCurrentPosition();
        long cfMs = cf * 1000L;
        if (d > cfMs * 3 && remaining <= cfMs && remaining > 400) {
            int next = player.getNextMediaItemIndex();
            if (next != C.INDEX_UNSET) startFade(next, remaining, now);
        }
    }

    private void startFade(int next, long remaining, long now) {
        if (fader == null) {
            // sin gestión de foco de audio: solo suena unos segundos solapado con el principal
            fader = new ExoPlayer.Builder(this).setMediaSourceFactory(mediaSourceFactory()).build();
        }
        MediaItem item = player.getMediaItemAt(next);
        fader.setMediaItem(item);
        fader.setVolume(0f);
        fader.prepare();
        fader.play();
        fading = true;
        fadeStart = now;
        fadeLen = Math.max(1000, remaining - 150);
        fadeFrom = player.getCurrentMediaItemIndex();
        fadeTo = next;
        faderStopAt = 0;
    }

    private void stepFade(long now) {
        if (fader == null) { fading = false; return; }
        int idx = player.getCurrentMediaItemIndex();
        float t = Math.min(1f, (now - fadeStart) / (float) fadeLen);
        float gMain = gainOf(player.getMediaItemAt(fadeFrom < player.getMediaItemCount() ? fadeFrom : idx));
        float gNext = gainOf(fadeTo < player.getMediaItemCount() ? player.getMediaItemAt(fadeTo) : null);
        if (idx == fadeTo) {
            // el principal ya pasó solo a la siguiente: lo colocamos donde va el solapado
            completeFade(gNext, true);
            return;
        }
        if (idx != fadeFrom) { cancelFade(); return; }
        setMainVolume(gMain * (1f - t));
        fader.setVolume(gNext * t);
        if (t >= 1f) completeFade(gNext, false);
    }

    private void completeFade(float gNext, boolean alreadyThere) {
        long pos = fader.getCurrentPosition();
        fading = false; // antes de saltar, para que el salto no se tome como un cambio manual
        if (alreadyThere) player.seekTo(pos);
        else player.seekTo(fadeTo, pos);
        setMainVolume(gNext);
        // el solapado sigue un instante para tapar el pequeño hueco del salto
        faderStopAt = System.currentTimeMillis() + 450;
    }

    private void cancelFade() {
        if (!fading) return;
        fading = false;
        faderStopAt = 0;
        if (fader != null) { fader.stop(); fader.clearMediaItems(); }
        lastVolume = -1f;
        if (player != null) setMainVolume(gainOf(player.getCurrentMediaItem()));
    }

    /* =================== cola: siempre con siguiente y recordada para el coche =================== */

    private long lastQueueSave = 0;
    private long lastExtend = 0;

    /**
     * Si suena la última canción de la cola (o la cola es de una sola canción), el coche no muestra
     * el botón de "siguiente" y los botones del volante no hacen nada. Como Spotify, al llegar al
     * final añadimos más canciones de la biblioteca, mezcladas, para que siempre haya siguiente.
     */
    private void ensureNext() {
        if (player.getMediaItemCount() == 0 || player.hasNextMediaItem()) return;
        if (player.getRepeatMode() != Player.REPEAT_MODE_OFF || prefBool("sleepEnd", false)) return;
        long now = System.currentTimeMillis();
        if (now - lastExtend < 5000) return;
        lastExtend = now;
        Lib lib = loadLib();
        if (lib.songs.isEmpty()) return;
        java.util.Set<String> inQueue = new java.util.HashSet<>();
        for (int i = 0; i < player.getMediaItemCount(); i++) inQueue.add(player.getMediaItemAt(i).mediaId);
        List<JSONObject> pool = new ArrayList<>();
        for (JSONObject s : lib.songs) if (!inQueue.contains(s.optString("id"))) pool.add(s);
        if (pool.isEmpty()) {
            // ya estaba toda la biblioteca: otra vuelta mezclada (sin repetir la que suena)
            MediaItem cur = player.getCurrentMediaItem();
            String curId = cur != null ? cur.mediaId : "";
            for (JSONObject s : lib.songs) if (!s.optString("id").equals(curId)) pool.add(s);
        }
        if (pool.isEmpty()) return;
        Collections.shuffle(pool);
        if (pool.size() > 50) pool = pool.subList(0, 50);
        player.addMediaItems(plainItems(pool));
    }

    private void saveQueue() {
        if (player == null || prefs == null) return;
        lastQueueSave = System.currentTimeMillis();
        try {
            JSONArray ids = new JSONArray();
            for (int i = 0; i < player.getMediaItemCount(); i++) ids.put(player.getMediaItemAt(i).mediaId);
            JSONObject o = new JSONObject();
            o.put("ids", ids);
            o.put("index", player.getCurrentMediaItemIndex());
            o.put("position", Math.max(0, player.getCurrentPosition()));
            prefs.edit().putString("lastQueue", o.toString()).apply();
        } catch (Exception ignored) { }
    }

    /** Cola para reanudar desde el coche o los auriculares cuando la app no estaba abierta. */
    private MediaSession.MediaItemsWithStartPosition resumeQueue() {
        Lib lib = loadLib();
        List<JSONObject> songs = new ArrayList<>();
        int index = 0; long pos = 0;
        try {
            String raw = prefs.getString("lastQueue", "");
            if (raw != null && !raw.isEmpty()) {
                JSONObject o = new JSONObject(raw);
                JSONArray ids = o.optJSONArray("ids");
                int savedIdx = o.optInt("index", 0);
                if (ids != null) for (int i = 0; i < ids.length(); i++) {
                    JSONObject s = lib.byId.get(ids.optString(i));
                    if (s == null) { if (i < savedIdx) savedIdx--; continue; }
                    songs.add(s);
                }
                index = Math.max(0, Math.min(savedIdx, songs.size() - 1));
                pos = o.optLong("position", 0);
            }
        } catch (Exception ignored) { }
        if (songs.isEmpty()) {
            songs.addAll(lib.songs);
            Collections.shuffle(songs);
            index = 0; pos = 0;
        }
        return new MediaSession.MediaItemsWithStartPosition(plainItems(songs), index, pos);
    }

    /* =================== registro de escuchas =================== */

    private void flushListening(boolean force) {
        if (trackedId == null || trackedMs < 5000) { if (force) trackedId = null; return; }
        boolean counted = trackedMs >= 30000 || (trackedDur > 0 && trackedMs >= trackedDur / 2);
        try {
            JSONObject o = new JSONObject();
            o.put("id", trackedId);
            o.put("ts", System.currentTimeMillis());
            o.put("ms", trackedMs);
            o.put("count", counted);
            synchronized (PLAYS_LOCK) {
                try (FileOutputStream os = new FileOutputStream(new File(getFilesDir(), PLAYS_FILE), true)) {
                    os.write((o.toString() + "\n").getBytes(StandardCharsets.UTF_8));
                }
            }
        } catch (Exception ignored) { }
        trackedMs = 0;
        if (force) trackedId = null;
    }

    /* =================== biblioteca para Android Auto =================== */

    private static class Lib {
        List<JSONObject> songs = new ArrayList<>();
        Map<String, JSONObject> byId = new LinkedHashMap<>();
        List<String> favorites = new ArrayList<>();
        List<String> recent = new ArrayList<>();
        List<JSONObject> playlists = new ArrayList<>();
    }

    private Lib loadLib() {
        Lib lib = new Lib();
        try {
            File f = new File(getFilesDir(), LIBRARY_FILE);
            if (!f.exists()) return lib;
            byte[] data = new byte[(int) f.length()];
            try (FileInputStream in = new FileInputStream(f)) {
                int off = 0;
                while (off < data.length) { int n = in.read(data, off, data.length - off); if (n < 0) break; off += n; }
            }
            String txt = new String(data, StandardCharsets.UTF_8).trim();
            JSONArray songs;
            if (txt.startsWith("[")) songs = new JSONArray(txt);
            else {
                JSONObject root = new JSONObject(txt);
                songs = root.optJSONArray("songs");
                JSONArray fav = root.optJSONArray("favorites");
                if (fav != null) for (int i = 0; i < fav.length(); i++) lib.favorites.add(fav.optString(i));
                JSONArray rec = root.optJSONArray("recent");
                if (rec != null) for (int i = 0; i < rec.length(); i++) lib.recent.add(rec.optString(i));
                JSONArray pls = root.optJSONArray("playlists");
                if (pls != null) for (int i = 0; i < pls.length(); i++) lib.playlists.add(pls.getJSONObject(i));
            }
            if (songs != null) for (int i = 0; i < songs.length(); i++) {
                JSONObject s = songs.getJSONObject(i);
                lib.songs.add(s);
                lib.byId.put(s.optString("id"), s);
            }
        } catch (Exception ignored) { }
        return lib;
    }

    private static String norm(String s) {
        String n = Normalizer.normalize(s == null ? "" : s, Normalizer.Form.NFD).replaceAll("\\p{M}", "");
        return n.toLowerCase(Locale.ROOT).trim();
    }

    private static MediaItem folder(String id, String title, int mediaType) {
        return new MediaItem.Builder()
                .setMediaId(id)
                .setMediaMetadata(new MediaMetadata.Builder()
                        .setTitle(title)
                        .setIsBrowsable(true)
                        .setIsPlayable(false)
                        .setMediaType(mediaType)
                        .build())
                .build();
    }

    /** Canción navegable desde el coche: el id lleva el contexto (lista de la que viene). */
    private static MediaItem browseSong(String ctx, JSONObject s) {
        MediaItem base = MusicPlayerPlugin.buildItem(s);
        return base.buildUpon().setMediaId(ctx + "|" + s.optString("id")).build();
    }

    private List<JSONObject> contextSongs(Lib lib, String ctx) {
        List<JSONObject> out = new ArrayList<>();
        if (ctx.equals("all") || ctx.equals("shuffle")) out.addAll(lib.songs);
        else if (ctx.equals("fav")) { for (String id : lib.favorites) if (lib.byId.containsKey(id)) out.add(lib.byId.get(id)); }
        else if (ctx.equals("recent")) { for (String id : lib.recent) if (lib.byId.containsKey(id)) out.add(lib.byId.get(id)); }
        else if (ctx.startsWith("pl:")) {
            String pid = ctx.substring(3);
            for (JSONObject p : lib.playlists) if (p.optString("id").equals(pid)) {
                JSONArray ids = p.optJSONArray("songs");
                if (ids != null) for (int i = 0; i < ids.length(); i++) { String id = ids.optString(i); if (lib.byId.containsKey(id)) out.add(lib.byId.get(id)); }
            }
        } else if (ctx.startsWith("ar:")) {
            String key = ctx.substring(3);
            for (JSONObject s : lib.songs) if (norm(s.optString("artist", "Desconocido")).equals(key)) out.add(s);
        }
        return out;
    }

    private List<MediaItem> children(String parentId) {
        Lib lib = loadLib();
        List<MediaItem> out = new ArrayList<>();
        switch (parentId) {
            case "root":
                out.add(new MediaItem.Builder().setMediaId("shuffle|*").setMediaMetadata(new MediaMetadata.Builder()
                        .setTitle("Mezclar todo").setIsPlayable(true).setIsBrowsable(false)
                        .setMediaType(MediaMetadata.MEDIA_TYPE_PLAYLIST).build()).build());
                out.add(folder("fav", "Favoritas", MediaMetadata.MEDIA_TYPE_PLAYLIST));
                out.add(folder("recent", "Escuchado recientemente", MediaMetadata.MEDIA_TYPE_PLAYLIST));
                out.add(folder("pls", "Tus listas", MediaMetadata.MEDIA_TYPE_FOLDER_PLAYLISTS));
                out.add(folder("art", "Artistas", MediaMetadata.MEDIA_TYPE_FOLDER_ARTISTS));
                out.add(folder("all", "Todas las canciones", MediaMetadata.MEDIA_TYPE_PLAYLIST));
                return out;
            case "pls":
                for (JSONObject p : lib.playlists) out.add(folder("pl:" + p.optString("id"), p.optString("name"), MediaMetadata.MEDIA_TYPE_PLAYLIST));
                return out;
            case "art": {
                Map<String, String> names = new LinkedHashMap<>();
                List<JSONObject> sorted = new ArrayList<>(lib.songs);
                Collections.sort(sorted, (a, b) -> norm(a.optString("artist")).compareTo(norm(b.optString("artist"))));
                for (JSONObject s : sorted) {
                    String name = s.optString("artist", "Desconocido");
                    if (name.isEmpty()) name = "Desconocido";
                    String key = norm(name);
                    if (!names.containsKey(key)) names.put(key, name);
                }
                for (Map.Entry<String, String> e : names.entrySet()) out.add(folder("ar:" + e.getKey(), e.getValue(), MediaMetadata.MEDIA_TYPE_ARTIST));
                return out;
            }
            default:
                for (JSONObject s : contextSongs(lib, parentId)) out.add(browseSong(parentId, s));
                return out;
        }
    }

    private List<MediaItem> plainItems(List<JSONObject> songs) {
        List<MediaItem> out = new ArrayList<>();
        for (JSONObject s : songs) out.add(MusicPlayerPlugin.buildItem(s));
        return out;
    }

    private List<JSONObject> search(String query) {
        Lib lib = loadLib();
        String q = norm(query);
        List<JSONObject> out = new ArrayList<>();
        if (q.isEmpty()) return out;
        for (JSONObject s : lib.songs) {
            String hay = norm(s.optString("title") + " " + s.optString("artist") + " " + s.optString("album"));
            if (hay.contains(q)) out.add(s);
        }
        if (out.isEmpty()) {
            // búsqueda por palabras sueltas ("pon aitana cuarto azul")
            String[] words = q.split("\\s+");
            for (JSONObject s : lib.songs) {
                String hay = norm(s.optString("title") + " " + s.optString("artist"));
                int hits = 0;
                for (String w : words) if (w.length() > 2 && hay.contains(w)) hits++;
                if (hits >= Math.max(1, words.length / 2)) out.add(s);
            }
        }
        return out;
    }

    /** Recupera la URI que el controlador manda en requestMetadata (Media3 la quita de localConfiguration). */
    private static MediaItem resolve(MediaItem item, Lib lib) {
        if (item.localConfiguration != null) return item;
        Uri uri = item.requestMetadata.mediaUri;
        if (uri != null) return item.buildUpon().setUri(uri).build();
        String id = item.mediaId;
        int bar = id.indexOf('|');
        if (bar >= 0) id = id.substring(bar + 1);
        JSONObject s = lib.byId.get(id);
        return s != null ? MusicPlayerPlugin.buildItem(s) : item;
    }

    private class Callback implements MediaLibrarySession.Callback {

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<MediaItem>> onGetLibraryRoot(
                @NonNull MediaLibrarySession session, @NonNull MediaSession.ControllerInfo browser,
                @Nullable LibraryParams params) {
            return Futures.immediateFuture(LibraryResult.ofItem(folder("root", "MiTube Música", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED), params));
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> onGetChildren(
                @NonNull MediaLibrarySession session, @NonNull MediaSession.ControllerInfo browser,
                @NonNull String parentId, int page, int pageSize, @Nullable LibraryParams params) {
            List<MediaItem> all = children(parentId);
            int from = Math.max(0, page * pageSize);
            int to = Math.min(all.size(), from + pageSize);
            List<MediaItem> slice = from < to ? all.subList(from, to) : new ArrayList<>();
            return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(slice), params));
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<MediaItem>> onGetItem(
                @NonNull MediaLibrarySession session, @NonNull MediaSession.ControllerInfo browser,
                @NonNull String mediaId) {
            Lib lib = loadLib();
            MediaItem r = resolve(new MediaItem.Builder().setMediaId(mediaId).build(), lib);
            return Futures.immediateFuture(LibraryResult.ofItem(r, null));
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<Void>> onSearch(
                @NonNull MediaLibrarySession session, @NonNull MediaSession.ControllerInfo browser,
                @NonNull String query, @Nullable LibraryParams params) {
            session.notifySearchResultChanged(browser, query, search(query).size(), params);
            return Futures.immediateFuture(LibraryResult.ofVoid());
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> onGetSearchResult(
                @NonNull MediaLibrarySession session, @NonNull MediaSession.ControllerInfo browser,
                @NonNull String query, int page, int pageSize, @Nullable LibraryParams params) {
            List<MediaItem> items = new ArrayList<>();
            for (JSONObject s : search(query)) items.add(browseSong("search:" + query, s));
            int from = Math.max(0, page * pageSize);
            int to = Math.min(items.size(), from + pageSize);
            return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(from < to ? items.subList(from, to) : new ArrayList<>()), params));
        }

        @NonNull
        @Override
        public ListenableFuture<MediaSession.MediaItemsWithStartPosition> onPlaybackResumption(
                @NonNull MediaSession mediaSession, @NonNull MediaSession.ControllerInfo controller, boolean isForPlayback) {
            return Futures.immediateFuture(resumeQueue());
        }

        @NonNull
        @Override
        public ListenableFuture<List<MediaItem>> onAddMediaItems(
                @NonNull MediaSession mediaSession, @NonNull MediaSession.ControllerInfo controller,
                @NonNull List<MediaItem> mediaItems) {
            Lib lib = loadLib();
            List<MediaItem> out = new ArrayList<>();
            for (MediaItem m : mediaItems) out.add(resolve(m, lib));
            return Futures.immediateFuture(out);
        }

        @NonNull
        @Override
        public ListenableFuture<MediaSession.MediaItemsWithStartPosition> onSetMediaItems(
                @NonNull MediaSession mediaSession, @NonNull MediaSession.ControllerInfo controller,
                @NonNull List<MediaItem> mediaItems, int startIndex, long startPositionMs) {
            Lib lib = loadLib();
            if (mediaItems.size() == 1 && mediaItems.get(0).localConfiguration == null
                    && mediaItems.get(0).requestMetadata.mediaUri == null) {
                MediaItem one = mediaItems.get(0);
                // Búsqueda por voz ("Ok Google, pon Aitana en MiTube")
                String q = one.requestMetadata.searchQuery;
                if (q != null) {
                    List<JSONObject> found = search(q);
                    if (found.isEmpty()) { found = new ArrayList<>(lib.songs); Collections.shuffle(found); }
                    return Futures.immediateFuture(new MediaSession.MediaItemsWithStartPosition(plainItems(found), 0, 0));
                }
                String id = one.mediaId;
                int bar = id.indexOf('|');
                if (bar >= 0) {
                    String ctx = id.substring(0, bar);
                    String songId = id.substring(bar + 1);
                    List<JSONObject> list = ctx.startsWith("search:") ? search(ctx.substring(7)) : contextSongs(lib, ctx);
                    if (ctx.equals("shuffle")) {
                        Collections.shuffle(list);
                        return Futures.immediateFuture(new MediaSession.MediaItemsWithStartPosition(plainItems(list), 0, 0));
                    }
                    int idx = 0;
                    for (int i = 0; i < list.size(); i++) if (list.get(i).optString("id").equals(songId)) { idx = i; break; }
                    if (!list.isEmpty()) return Futures.immediateFuture(new MediaSession.MediaItemsWithStartPosition(plainItems(list), idx, 0));
                }
                // una canción suelta conocida: toda la biblioteca empezando por ella
                for (int i = 0; i < lib.songs.size(); i++) {
                    if (lib.songs.get(i).optString("id").equals(id)) {
                        return Futures.immediateFuture(new MediaSession.MediaItemsWithStartPosition(plainItems(lib.songs), i, 0));
                    }
                }
            }
            List<MediaItem> out = new ArrayList<>();
            for (MediaItem m : mediaItems) out.add(resolve(m, lib));
            return Futures.immediateFuture(new MediaSession.MediaItemsWithStartPosition(out, startIndex, startPositionMs));
        }
    }
}
