package com.mitube.musica;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;

import androidx.core.content.ContextCompat;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.Player;
import androidx.media3.session.MediaController;
import androidx.media3.session.SessionToken;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.common.util.concurrent.ListenableFuture;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Puente entre la interfaz (JavaScript) y el reproductor nativo + descargas. */
@androidx.annotation.OptIn(markerClass = androidx.media3.common.util.UnstableApi.class)
@CapacitorPlugin(name = "MusicPlayer")
public class MusicPlayerPlugin extends Plugin {

    private MediaController controller;
    private ListenableFuture<MediaController> controllerFuture;
    private boolean listening = false;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newFixedThreadPool(2);

    interface Action { void run(MediaController c) throws Exception; }

    @Override
    public void load() {
        main.post(this::connect);
    }

    private void connect() {
        Context ctx = getContext();
        SessionToken token = new SessionToken(ctx, new ComponentName(ctx, PlaybackService.class));
        controllerFuture = new MediaController.Builder(ctx, token).buildAsync();
        controllerFuture.addListener(() -> {
            try {
                controller = controllerFuture.get();
                if (!listening) { controller.addListener(listener); listening = true; }
                emitState();
            } catch (Exception ignored) { }
        }, ContextCompat.getMainExecutor(ctx));
    }

    private void withController(PluginCall call, Action action) {
        main.post(() -> {
            if (controller != null && controller.isConnected()) {
                try { action.run(controller); } catch (Exception e) { call.reject(String.valueOf(e.getMessage())); }
                return;
            }
            if (controllerFuture == null || controllerFuture.isDone()) connect();
            controllerFuture.addListener(() -> {
                try {
                    controller = controllerFuture.get();
                    if (!listening) { controller.addListener(listener); listening = true; }
                    action.run(controller);
                } catch (Exception e) { call.reject("El reproductor no está disponible"); }
            }, ContextCompat.getMainExecutor(getContext()));
        });
    }

    private final Player.Listener listener = new Player.Listener() {
        @Override
        public void onEvents(Player player, Player.Events events) { emitState(); }
    };

    private JSObject stateObject() {
        JSObject s = new JSObject();
        if (controller == null) return s;
        MediaItem cur = controller.getCurrentMediaItem();
        if (cur != null) s.put("mediaId", cur.mediaId);
        s.put("index", controller.getCurrentMediaItemIndex());
        s.put("isPlaying", controller.isPlaying() || (controller.getPlayWhenReady() && controller.getPlaybackState() == Player.STATE_BUFFERING));
        s.put("position", controller.getCurrentPosition() / 1000.0);
        long d = controller.getDuration();
        s.put("duration", d == C.TIME_UNSET ? 0 : d / 1000.0);
        s.put("shuffle", controller.getShuffleModeEnabled());
        s.put("repeat", controller.getRepeatMode());
        s.put("count", controller.getMediaItemCount());
        s.put("error", controller.getPlayerError() != null && controller.getPlaybackState() == Player.STATE_IDLE);
        return s;
    }

    private void emitState() {
        if (controller == null) return;
        notifyListeners("stateChange", stateObject());
    }

    static MediaItem buildItem(JSONObject o) {
        String uri = o.optString("uri", "");
        MediaMetadata.Builder md = new MediaMetadata.Builder()
                .setTitle(o.optString("title", ""))
                .setArtist(o.optString("artist", ""))
                .setAlbumTitle(o.optString("album", ""))
                .setIsPlayable(true)
                .setIsBrowsable(false)
                .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC);
        String art = o.optString("artwork", "");
        if (!art.isEmpty()) md.setArtworkUri(Uri.parse(art));
        if (o.has("gain")) {
            Bundle ex = new Bundle();
            ex.putDouble("gain", o.optDouble("gain", 0.0));
            md.setExtras(ex);
        }
        MediaItem.Builder b = new MediaItem.Builder()
                .setMediaId(o.optString("id", uri))
                .setMediaMetadata(md.build());
        if (!uri.isEmpty()) {
            b.setUri(uri);
            b.setRequestMetadata(new MediaItem.RequestMetadata.Builder().setMediaUri(Uri.parse(uri)).build());
        }
        return b.build();
    }

    /* ---------- reproducción ---------- */

    @PluginMethod
    public void setQueue(PluginCall call) {
        JSArray arr = call.getArray("items");
        int start = call.getInt("startIndex", 0);
        double posSec = call.getDouble("startPosition", 0.0);
        boolean play = call.getBoolean("play", true);
        List<MediaItem> items = new ArrayList<>();
        try {
            for (int i = 0; i < arr.length(); i++) items.add(buildItem(arr.getJSONObject(i)));
        } catch (Exception e) { call.reject("Cola no válida"); return; }
        final int startIndex = Math.max(0, Math.min(start, Math.max(0, items.size() - 1)));
        withController(call, c -> {
            c.setMediaItems(items, startIndex, (long) (posSec * 1000));
            c.prepare();
            if (play) c.play(); else c.pause();
            call.resolve();
        });
    }

    @PluginMethod public void play(PluginCall call) { withController(call, c -> { if (c.getPlaybackState() == Player.STATE_IDLE) c.prepare(); c.play(); call.resolve(); }); }
    @PluginMethod public void pause(PluginCall call) { withController(call, c -> { c.pause(); call.resolve(); }); }
    // Si el reproductor se quedó parado por un error, cambiar de canción lo vuelve a poner en marcha.
    private static void wake(MediaController c) { if (c.getPlaybackState() == Player.STATE_IDLE && c.getMediaItemCount() > 0) { c.prepare(); c.play(); } }
    @PluginMethod public void next(PluginCall call) { withController(call, c -> { c.seekToNextMediaItem(); wake(c); call.resolve(); }); }
    @PluginMethod public void previous(PluginCall call) { withController(call, c -> { c.seekToPrevious(); wake(c); call.resolve(); }); }

    @PluginMethod
    public void seekTo(PluginCall call) {
        double pos = call.getDouble("position", 0.0);
        withController(call, c -> { c.seekTo((long) (pos * 1000)); if (c.getPlaybackState() == Player.STATE_IDLE && c.getMediaItemCount() > 0) c.prepare(); call.resolve(); });
    }

    @PluginMethod
    public void setShuffle(PluginCall call) {
        boolean on = call.getBoolean("enabled", false);
        withController(call, c -> { c.setShuffleModeEnabled(on); call.resolve(); });
    }

    @PluginMethod
    public void setRepeat(PluginCall call) {
        int mode = call.getInt("mode", Player.REPEAT_MODE_OFF);
        withController(call, c -> { c.setRepeatMode(mode); call.resolve(); });
    }

    @PluginMethod
    public void getState(PluginCall call) { withController(call, c -> call.resolve(stateObject())); }

    /* ---------- cola ---------- */

    @PluginMethod
    public void getQueue(PluginCall call) {
        withController(call, c -> {
            JSArray ids = new JSArray();
            for (int i = 0; i < c.getMediaItemCount(); i++) ids.put(c.getMediaItemAt(i).mediaId);
            JSObject r = new JSObject();
            r.put("ids", ids);
            r.put("index", c.getCurrentMediaItemIndex());
            r.put("shuffle", c.getShuffleModeEnabled());
            call.resolve(r);
        });
    }

    @PluginMethod
    public void insertItems(PluginCall call) {
        JSArray arr = call.getArray("items");
        int index = call.getInt("index", -1);
        List<MediaItem> items = new ArrayList<>();
        try { for (int i = 0; i < arr.length(); i++) items.add(buildItem(arr.getJSONObject(i))); }
        catch (Exception e) { call.reject("Canciones no válidas"); return; }
        withController(call, c -> {
            int at = index < 0 || index > c.getMediaItemCount() ? c.getMediaItemCount() : index;
            c.addMediaItems(at, items);
            if (c.getPlaybackState() == Player.STATE_IDLE) c.prepare();
            call.resolve();
        });
    }

    @PluginMethod
    public void moveItem(PluginCall call) {
        int from = call.getInt("from", -1);
        int to = call.getInt("to", -1);
        withController(call, c -> {
            int n = c.getMediaItemCount();
            if (from >= 0 && to >= 0 && from < n && to < n && from != to) c.moveMediaItem(from, to);
            call.resolve();
        });
    }

    @PluginMethod
    public void removeItems(PluginCall call) {
        int from = call.getInt("from", -1);
        int to = call.getInt("to", -1);
        withController(call, c -> {
            int n = c.getMediaItemCount();
            int a = Math.max(0, from), b = Math.min(n, to);
            if (a < b) c.removeMediaItems(a, b);
            call.resolve();
        });
    }

    /* ---------- escuchas registradas por el servicio ---------- */

    @PluginMethod
    public void takePlays(PluginCall call) {
        io.execute(() -> {
            JSArray out = new JSArray();
            synchronized (PlaybackService.PLAYS_LOCK) {
                File f = new File(getContext().getFilesDir(), PlaybackService.PLAYS_FILE);
                if (f.exists()) {
                    try (java.io.BufferedReader br = new java.io.BufferedReader(new java.io.InputStreamReader(new java.io.FileInputStream(f), StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = br.readLine()) != null) {
                            line = line.trim();
                            if (line.isEmpty()) continue;
                            try { out.put(new JSONObject(line)); } catch (Exception ignored) { }
                        }
                    } catch (Exception ignored) { }
                    f.delete();
                }
            }
            JSObject r = new JSObject();
            r.put("plays", out);
            call.resolve(r);
        });
    }

    /* ---------- biblioteca para Android Auto ---------- */

    @PluginMethod
    public void setLibrary(PluginCall call) {
        JSObject data = call.getObject("data");
        JSArray arr = call.getArray("items");
        final String json = data != null ? data.toString() : (arr != null ? arr.toString() : "[]");
        io.execute(() -> {
            try (OutputStream os = new FileOutputStream(new File(getContext().getFilesDir(), PlaybackService.LIBRARY_FILE))) {
                os.write(json.getBytes(StandardCharsets.UTF_8));
                call.resolve();
            } catch (Exception e) { call.reject("No se pudo guardar la biblioteca"); }
        });
    }

    /* ---------- descargas para escuchar sin conexión ---------- */

    private File musicDir() {
        File d = new File(getContext().getFilesDir(), "music");
        if (!d.exists()) d.mkdirs();
        return d;
    }

    private static boolean safeName(String n) {
        return n != null && !n.isEmpty() && !n.contains("/") && !n.contains("..");
    }

    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url");
        String name = call.getString("name");
        if (url == null || !safeName(name)) { call.reject("Parámetros no válidos"); return; }
        io.execute(() -> {
            File out = new File(musicDir(), name);
            File tmp = new File(musicDir(), name + ".part");
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setConnectTimeout(20000);
                conn.setReadTimeout(60000);
                int code = conn.getResponseCode();
                if (code / 100 != 2) throw new IOException("HTTP " + code);
                try (InputStream in = new BufferedInputStream(conn.getInputStream());
                     OutputStream os = new FileOutputStream(tmp)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
                }
                if (out.exists()) out.delete();
                if (!tmp.renameTo(out)) throw new IOException("No se pudo guardar");
                JSObject r = new JSObject();
                r.put("path", out.getAbsolutePath());
                r.put("size", out.length());
                call.resolve(r);
            } catch (Exception e) {
                tmp.delete();
                call.reject("Descarga fallida: " + e.getMessage());
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    @PluginMethod
    public void listDownloads(PluginCall call) {
        io.execute(() -> {
            JSArray files = new JSArray();
            File[] list = musicDir().listFiles();
            if (list != null) {
                for (File f : list) {
                    if (f.getName().endsWith(".part")) { f.delete(); continue; }
                    JSObject o = new JSObject();
                    o.put("name", f.getName());
                    o.put("path", f.getAbsolutePath());
                    o.put("size", f.length());
                    files.put(o);
                }
            }
            JSObject r = new JSObject();
            r.put("files", files);
            call.resolve(r);
        });
    }

    @PluginMethod
    public void deleteDownload(PluginCall call) {
        String name = call.getString("name");
        if (!safeName(name)) { call.reject("Nombre no válido"); return; }
        io.execute(() -> {
            new File(musicDir(), name).delete();
            call.resolve();
        });
    }

    /* ---------- preferencias y utilidades ---------- */

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences("mitube", Context.MODE_PRIVATE);
    }

    @PluginMethod
    public void setPref(PluginCall call) {
        prefs().edit().putString(call.getString("key", ""), call.getString("value", "")).apply();
        call.resolve();
    }

    @PluginMethod
    public void getPref(PluginCall call) {
        JSObject r = new JSObject();
        r.put("value", prefs().getString(call.getString("key", ""), ""));
        call.resolve(r);
    }

    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !url.startsWith("https://")) { call.reject("URL no válida"); return; }
        Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        if (controller != null) { controller.removeListener(listener); }
        if (controllerFuture != null) MediaController.releaseFuture(controllerFuture);
        controller = null;
        listening = false;
        io.shutdown();
    }
}
