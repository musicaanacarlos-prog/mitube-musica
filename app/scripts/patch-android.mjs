// Ajusta el proyecto Android que genera Capacitor (se ejecuta en GitHub Actions tras `npx cap add android`).
// Añade el reproductor nativo, permisos, Android Auto, iconos, versión y firma.
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const android = path.join(root, 'android');
const appDir = path.join(android, 'app');
const mainDir = path.join(appDir, 'src', 'main');
const pkgDir = path.join(mainDir, 'java', 'com', 'mitube', 'musica');
const versionName = process.env.VERSION_NAME || '1.0.0';
const versionCode = parseInt(process.env.VERSION_CODE || '1', 10);

const read = (p) => fs.readFileSync(p, 'utf8');
const write = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };

// 1) Código Java del reproductor
fs.mkdirSync(pkgDir, { recursive: true });
for (const f of fs.readdirSync(path.join(root, 'native'))) {
  fs.copyFileSync(path.join(root, 'native', f), path.join(pkgDir, f));
}

// 2) MainActivity registra el plugin
write(path.join(pkgDir, 'MainActivity.java'), `package com.mitube.musica;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(MusicPlayerPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
`);

// 3) Manifest: permisos, servicio de reproducción y Android Auto
const manifestPath = path.join(mainDir, 'AndroidManifest.xml');
let manifest = read(manifestPath);
const perms = [
  'android.permission.INTERNET',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
  'android.permission.WAKE_LOCK',
  'android.permission.ACCESS_NETWORK_STATE',
];
const permXml = perms.filter((p) => !manifest.includes(`"${p}"`)).map((p) => `    <uses-permission android:name="${p}" />`).join('\n');
manifest = manifest.replace(/<application/, `${permXml}\n\n    <application`);
const service = `
        <service
            android:name=".PlaybackService"
            android:foregroundServiceType="mediaPlayback"
            android:exported="true">
            <intent-filter>
                <action android:name="androidx.media3.session.MediaLibraryService" />
                <action android:name="android.media.browse.MediaBrowserService" />
            </intent-filter>
        </service>
        <receiver
            android:name="androidx.media3.session.MediaButtonReceiver"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MEDIA_BUTTON" />
            </intent-filter>
        </receiver>
        <meta-data
            android:name="com.google.android.gms.car.application"
            android:resource="@xml/automotive_app_desc" />
`;
if (!manifest.includes('.PlaybackService')) manifest = manifest.replace(/<\/application>/, `${service}    </application>`);
write(manifestPath, manifest);
write(path.join(mainDir, 'res', 'xml', 'automotive_app_desc.xml'), `<?xml version="1.0" encoding="utf-8"?>
<automotiveApp>
    <uses name="media" />
</automotiveApp>
`);

// 4) Iconos
const resSrc = path.join(root, 'android-res');
for (const dir of fs.readdirSync(resSrc)) {
  for (const f of fs.readdirSync(path.join(resSrc, dir))) {
    write(path.join(mainDir, 'res', dir, f), fs.readFileSync(path.join(resSrc, dir, f)));
  }
}

// 4b) Pantalla de carga: fondo oscuro con nuestro icono (en vez del logo de Capacitor)
const resDir = path.join(mainDir, 'res');
for (const d of fs.readdirSync(resDir)) {
  if (!d.startsWith('drawable')) continue;
  for (const f of fs.readdirSync(path.join(resDir, d))) if (/^splash\.(png|jpg|9\.png|xml)$/.test(f)) fs.unlinkSync(path.join(resDir, d, f));
}
write(path.join(resDir, 'drawable', 'splash.xml'), `<?xml version="1.0" encoding="utf-8"?>
<layer-list xmlns:android="http://schemas.android.com/apk/res/android">
    <item android:drawable="@color/ic_launcher_background" />
    <item android:width="120dp" android:height="120dp" android:gravity="center" android:drawable="@mipmap/ic_launcher_foreground" />
</layer-list>
`);

// 5) Gradle: dependencias, versión, firma
const media3 = '1.10.0';
const signing = !!process.env.KEYSTORE_PATH || process.env.SIGN === '1';
const groovyPath = path.join(appDir, 'build.gradle');
const ktsPath = path.join(appDir, 'build.gradle.kts');
if (fs.existsSync(groovyPath)) {
  let g = read(groovyPath);
  g += `

// ---- MiTube Música ----
android {
    defaultConfig {
        versionCode ${versionCode}
        versionName "${versionName}"
    }
${signing ? `    signingConfigs {
        mitube {
            storeFile file(System.getenv("KEYSTORE_PATH"))
            storePassword System.getenv("KEYSTORE_PASSWORD")
            keyAlias System.getenv("KEY_ALIAS")
            keyPassword System.getenv("KEY_PASSWORD")
        }
    }
` : ''}    buildTypes {
        release {
${signing ? '            signingConfig signingConfigs.mitube\n' : ''}            minifyEnabled false
        }
    }
    lint {
        abortOnError false
        checkReleaseBuilds false
    }
}
dependencies {
    implementation "androidx.media3:media3-exoplayer:${media3}"
    implementation "androidx.media3:media3-session:${media3}"
    implementation "com.google.guava:guava:33.3.1-android"
}
`;
  write(groovyPath, g);
} else if (fs.existsSync(ktsPath)) {
  let g = read(ktsPath);
  g += `

// ---- MiTube Música ----
android {
    defaultConfig {
        versionCode = ${versionCode}
        versionName = "${versionName}"
    }
${signing ? `    signingConfigs {
        create("mitube") {
            storeFile = file(System.getenv("KEYSTORE_PATH"))
            storePassword = System.getenv("KEYSTORE_PASSWORD")
            keyAlias = System.getenv("KEY_ALIAS")
            keyPassword = System.getenv("KEY_PASSWORD")
        }
    }
` : ''}    buildTypes {
        getByName("release") {
${signing ? '            signingConfig = signingConfigs.getByName("mitube")\n' : ''}            isMinifyEnabled = false
        }
    }
    lint {
        abortOnError = false
        checkReleaseBuilds = false
    }
}
dependencies {
    implementation("androidx.media3:media3-exoplayer:${media3}")
    implementation("androidx.media3:media3-session:${media3}")
    implementation("com.google.guava:guava:33.3.1-android")
}
`;
  write(ktsPath, g);
} else {
  throw new Error('No se encontró app/build.gradle');
}
console.log(`Android parcheado: versión ${versionName} (${versionCode}), firma: ${signing}`);
