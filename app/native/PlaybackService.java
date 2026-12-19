package com.mitube.musica;

import android.app.PendingIntent;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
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
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * Servicio de reproducción en primer plano (como el de Spotify): la cola vive aquí, en Android,
 * así que la música sigue y pasa de canción aunque la pantalla esté apagada o la app cerrada.
 * Además publica la sesión multimedia: pantalla de bloqueo, notificación, auriculares,
 * Bluetooth del coche y Android Auto.
 */
@androidx.annotation.OptIn(markerClass = androidx.media3.common.util.UnstableApi.class)
public class PlaybackService extends MediaLibraryService {

    static final String ROOT_ID = "root";
    static final String ALL_ID = "all";
    static final String LIBRARY_FILE = "auto_library.json";

    private ExoPlayer player;
    private MediaLibrarySession session;

    @Override
    public void onCreate() {
        super.onCreate();
        AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build();
        player = new ExoPlayer.Builder(this)
                .setAudioAttributes(attrs, true)          // gestiona el foco de audio (llamadas, GPS...)
                .setHandleAudioBecomingNoisy(true)        // pausa si se desconectan los auriculares
                .setWakeMode(C.WAKE_MODE_NETWORK)         // mantiene CPU y wifi despiertos mientras suena
                .build();

        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (open == null) open = new Intent(this, MainActivity.class);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        session = new MediaLibrarySession.Builder(this, player, new Callback())
                .setSessionActivity(pi)
                .build();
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
        if (session != null) { session.release(); session = null; }
        if (player != null) { player.release(); player = null; }
        super.onDestroy();
    }

    /* ---------- biblioteca para Android Auto ---------- */

    private List<MediaItem> loadLibrary() {
        List<MediaItem> out = new ArrayList<>();
        try {
            File f = new File(getFilesDir(), LIBRARY_FILE);
            if (!f.exists()) return out;
            byte[] data = new byte[(int) f.length()];
            try (FileInputStream in = new FileInputStream(f)) {
                int off = 0;
                while (off < data.length) {
                    int n = in.read(data, off, data.length - off);
                    if (n < 0) break;
                    off += n;
                }
            }
            JSONArray arr = new JSONArray(new String(data, StandardCharsets.UTF_8));
            for (int i = 0; i < arr.length(); i++) out.add(MusicPlayerPlugin.buildItem(arr.getJSONObject(i)));
        } catch (Exception ignored) { }
        return out;
    }

    private static MediaItem folder(String id, String title) {
        return new MediaItem.Builder()
                .setMediaId(id)
                .setMediaMetadata(new MediaMetadata.Builder()
                        .setTitle(title)
                        .setIsBrowsable(true)
                        .setIsPlayable(false)
                        .setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
                        .build())
                .build();
    }

    /** Recupera la URI que el controlador manda en requestMetadata (Media3 la quita de localConfiguration). */
    private static MediaItem resolve(MediaItem item, List<MediaItem> library) {
        if (item.localConfiguration != null) return item;
        Uri uri = item.requestMetadata.mediaUri;
        if (uri != null) return item.buildUpon().setUri(uri).build();
        for (MediaItem m : library) if (m.mediaId.equals(item.mediaId)) return m;
        return item;
    }

    private class Callback implements MediaLibrarySession.Callback {

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<MediaItem>> onGetLibraryRoot(
                @NonNull MediaLibrarySession session, @NonNull MediaSession.ControllerInfo browser,
                @Nullable LibraryParams params) {
            return Futures.immediateFuture(LibraryResult.ofItem(folder(ROOT_ID, "MiTube Música"), params));
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> onGetChildren(
                @NonNull MediaLibrarySession session, @NonNull MediaSession.ControllerInfo browser,
                @NonNull String parentId, int page, int pageSize, @Nullable LibraryParams params) {
            if (ROOT_ID.equals(parentId)) {
                return Futures.immediateFuture(LibraryResult.ofItemList(
                        ImmutableList.of(folder(ALL_ID, "Todas las canciones")), params));
            }
            if (ALL_ID.equals(parentId)) {
                return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(loadLibrary()), params));
            }
            return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.of(), params));
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<MediaItem>> onGetItem(
                @NonNull MediaLibrarySession session, @NonNull MediaSession.ControllerInfo browser,
                @NonNull String mediaId) {
            for (MediaItem m : loadLibrary()) {
                if (m.mediaId.equals(mediaId)) return Futures.immediateFuture(LibraryResult.ofItem(m, null));
            }
            return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_BAD_VALUE));
        }

        @NonNull
        @Override
        public ListenableFuture<List<MediaItem>> onAddMediaItems(
                @NonNull MediaSession mediaSession, @NonNull MediaSession.ControllerInfo controller,
                @NonNull List<MediaItem> mediaItems) {
            List<MediaItem> library = loadLibrary();
            List<MediaItem> out = new ArrayList<>();
            for (MediaItem m : mediaItems) out.add(resolve(m, library));
            return Futures.immediateFuture(out);
        }

        @NonNull
        @Override
        public ListenableFuture<MediaSession.MediaItemsWithStartPosition> onSetMediaItems(
                @NonNull MediaSession mediaSession, @NonNull MediaSession.ControllerInfo controller,
                @NonNull List<MediaItem> mediaItems, int startIndex, long startPositionMs) {
            List<MediaItem> library = loadLibrary();
            // Desde Android Auto se elige una sola canción: reproducimos toda la biblioteca empezando por ella.
            if (mediaItems.size() == 1 && mediaItems.get(0).localConfiguration == null
                    && mediaItems.get(0).requestMetadata.mediaUri == null) {
                String id = mediaItems.get(0).mediaId;
                for (int i = 0; i < library.size(); i++) {
                    if (library.get(i).mediaId.equals(id)) {
                        return Futures.immediateFuture(new MediaSession.MediaItemsWithStartPosition(library, i, 0));
                    }
                }
            }
            List<MediaItem> out = new ArrayList<>();
            for (MediaItem m : mediaItems) out.add(resolve(m, library));
            return Futures.immediateFuture(new MediaSession.MediaItemsWithStartPosition(out, startIndex, startPositionMs));
        }
    }
}
