package com.saint.hiddenassistant;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "AppUpdater")
public class AppUpdaterPlugin extends Plugin {

    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        try {
            Context ctx = getContext();
            PackageManager pm = ctx.getPackageManager();
            PackageInfo info = pm.getPackageInfo(ctx.getPackageName(), 0);
            JSObject ret = new JSObject();
            ret.put("packageName", ctx.getPackageName());
            ret.put("versionName", info.versionName != null ? info.versionName : "");
            long code = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? info.getLongVersionCode()
                : info.versionCode;
            ret.put("versionCode", code);
            boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                || pm.canRequestPackageInstalls();
            ret.put("canInstallPackages", canInstall);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Failed to read app info: " + e.getMessage());
        }
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String rawUrl = call.getString("url", "");
        if (rawUrl == null || !rawUrl.startsWith("https://")) {
            call.reject("Invalid APK URL");
            return;
        }
        String rawName = call.getString("fileName", "update.apk");
        String safeName = (rawName == null ? "update.apk" : rawName).replaceAll("[^A-Za-z0-9._-]", "_");
        if (!safeName.toLowerCase().endsWith(".apk")) {
            safeName = safeName + ".apk";
        }
        final String targetUrl = rawUrl;
        final String finalName = safeName;

        executor.execute(() -> {
            try {
                Context ctx = getContext();
                File dir = ctx.getExternalCacheDir();
                if (dir == null) {
                    dir = ctx.getCacheDir();
                }
                File apkFile = new File(dir, finalName);

                if (!isValidApkFile(apkFile)) {
                    downloadToFile(targetUrl, apkFile);
                } else {
                    emitProgress(100, apkFile.length(), apkFile.length());
                }

                if (!isValidApkFile(apkFile)) {
                    apkFile.delete();
                    call.reject("Downloaded file is not a valid APK");
                    return;
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    && !ctx.getPackageManager().canRequestPackageInstalls()) {
                    Intent settingsIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + ctx.getPackageName())
                    );
                    settingsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    ctx.startActivity(settingsIntent);
                    JSObject ret = new JSObject();
                    ret.put("started", false);
                    ret.put("needsPermission", true);
                    call.resolve(ret);
                    return;
                }

                Uri apkUri = FileProvider.getUriForFile(
                    ctx,
                    ctx.getPackageName() + ".fileprovider",
                    apkFile
                );
                Intent installIntent = new Intent(Intent.ACTION_VIEW);
                installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
                installIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                ctx.startActivity(installIntent);

                JSObject ret = new JSObject();
                ret.put("started", true);
                ret.put("needsPermission", false);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : "Update failed");
            }
        });
    }

    private boolean isValidApkFile(File file) {
        if (file == null || !file.exists() || file.length() < 1024 * 100) {
            return false;
        }
        try (FileInputStream fis = new FileInputStream(file)) {
            int b0 = fis.read();
            int b1 = fis.read();
            return b0 == 'P' && b1 == 'K';
        } catch (Exception ignored) {
            return false;
        }
    }

    private void downloadToFile(String urlStr, File destFile) throws Exception {
        HttpURLConnection conn = openWithRedirects(urlStr, 5);
        File partFile = new File(destFile.getParentFile(), destFile.getName() + ".part");
        if (partFile.exists()) {
            partFile.delete();
        }
        try {
            long total = conn.getContentLengthLong();
            long downloaded = 0;
            long lastEmit = 0;
            byte[] buf = new byte[16384];
            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(partFile)) {
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                    downloaded += n;
                    long now = System.currentTimeMillis();
                    if (now - lastEmit >= 200) {
                        lastEmit = now;
                        int pct = total > 0 ? (int) Math.min(99, (downloaded * 100L) / total) : 0;
                        emitProgress(pct, downloaded, total);
                    }
                }
                out.flush();
            }
            if (total > 0 && downloaded < total) {
                partFile.delete();
                throw new Exception("Download incomplete (" + downloaded + "/" + total + ")");
            }
            if (destFile.exists()) {
                destFile.delete();
            }
            if (!partFile.renameTo(destFile)) {
                throw new Exception("Failed to finalize APK file");
            }
            emitProgress(100, downloaded, total > 0 ? total : downloaded);
        } finally {
            conn.disconnect();
        }
    }

    private HttpURLConnection openWithRedirects(String urlStr, int maxRedirects) throws Exception {
        String current = urlStr;
        for (int i = 0; i <= maxRedirects; i++) {
            URL url = new URL(current);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            conn.setRequestProperty("User-Agent", "HiddenAssistant-Android-Updater");
            int code = conn.getResponseCode();
            if (code == HttpURLConnection.HTTP_MOVED_PERM
                || code == HttpURLConnection.HTTP_MOVED_TEMP
                || code == HttpURLConnection.HTTP_SEE_OTHER
                || code == 307
                || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) {
                    throw new Exception("Redirect without Location header");
                }
                current = new URL(url, loc).toString();
                if (!current.startsWith("https://")) {
                    throw new Exception("Blocked non-HTTPS redirect");
                }
                continue;
            }
            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new Exception("HTTP " + code);
            }
            return conn;
        }
        throw new Exception("Too many redirects");
    }

    private void emitProgress(int percent, long downloaded, long total) {
        JSObject data = new JSObject();
        data.put("percent", percent);
        data.put("downloaded", downloaded);
        data.put("total", total);
        notifyListeners("downloadProgress", data);
    }
}
