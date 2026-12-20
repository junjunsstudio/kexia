package studio.junjun.classphoto;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.os.Build;
import android.provider.MediaStore;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.pdf.PdfRenderer;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.Settings;
import android.os.Bundle;
import android.util.Base64;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * MVP WebView shell for the class-photo-organizer web app.
 * Bundled assets are served from a virtual https origin so ES modules,
 * IndexedDB and DOM storage behave like on the web. The only network use
 * is the web app's first-time OCR engine/model download.
 */
public class MainActivity extends Activity {

    private static final String APP_HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + APP_HOST + "/index.html";
    private static final int REQ_FILE_CHOOSER = 1001;
    private static final int REQ_CREATE_DOCUMENT = 1002;
    private static final int REQ_MEDIA_PERMISSION = 1003;
    private static final int REQ_NOTIFICATION_PERMISSION = 1004;
    private static final int SCAN_LIMIT = 5000;
    // Processing-progress notification (v1.5): own channel + id, distinct
    // from the daily reminder (ReminderHelper: channel daily_checkin, id 1001)
    // so the two never overwrite each other.
    private static final String PROGRESS_CHANNEL_ID = "processing_progress";
    private static final int PROGRESS_NOTIFICATION_ID = 1002;

    private WebView webView;
    private ValueCallback<Uri[]> fileChooserCallback;
    private byte[] pendingExportBytes;
    private String pendingExportName;
    // Chunked export (large backup ZIP): stream written piece by piece so a
    // whole-file base64 string never has to fit in memory.
    private boolean pendingChunkedExport = false;
    private OutputStream exportStream;
    private long pendingScanStartMs = 0; // one-tap import date-range start (0 = all)
    private String pendingReminderAction = null; // "enable" | "test" awaiting permission
    private String pendingOpenView = null; // deep link from notification tap

    // --- PDF bridge state (v1.5) ---
    // Several PDFs may be open at once (import thumbnail + reader), keyed by
    // an unguessable token. Temp files live in cacheDir/pdf-bridge with
    // random names, are deleted on pdfClose/onDestroy, and leftovers from a
    // crashed run are swept in onCreate so nothing sensitive lingers.
    private static final long PDF_MAX_BYTES = 256L * 1024 * 1024;
    private static final int PDF_MAX_RENDER_WIDTH = 4096;
    private static final int PDF_MAX_RENDER_HEIGHT = 8192;
    private final Map<String, PdfSession> pdfSessions = new ConcurrentHashMap<>();

    private static class PdfSession {
        final File file;
        FileOutputStream out;      // non-null while chunks are being written
        long bytesWritten = 0;
        PdfRenderer renderer;      // non-null after a successful pdfOpenFinish
        PdfSession(File file, FileOutputStream out) {
            this.file = file;
            this.out = out;
        }
    }

    private File pdfTempDir() {
        File dir = new File(getCacheDir(), "pdf-bridge");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    /** Delete temp PDFs left behind by a previous (crashed/killed) run. */
    private void sweepStalePdfTemps() {
        File[] leftovers = pdfTempDir().listFiles();
        if (leftovers == null) return;
        for (File f : leftovers) {
            try { f.delete(); } catch (Exception ignored) { }
        }
    }

    /** Close renderer/streams and delete the temp file. Caller holds the session lock. */
    private void destroyPdfSession(PdfSession session) {
        if (session.renderer != null) {
            try { session.renderer.close(); } catch (Exception ignored) { }
            session.renderer = null; // renderer.close() also closes its ParcelFileDescriptor
        }
        if (session.out != null) {
            try { session.out.close(); } catch (IOException ignored) { }
            session.out = null;
        }
        try { session.file.delete(); } catch (Exception ignored) { }
    }

    private void closeAllPdfSessions() {
        for (Map.Entry<String, PdfSession> e : pdfSessions.entrySet()) {
            if (pdfSessions.remove(e.getKey(), e.getValue())) {
                synchronized (e.getValue()) {
                    destroyPdfSession(e.getValue());
                }
            }
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        getWindow().setStatusBarColor(Color.parseColor("#0f1117"));
        getWindow().setNavigationBarColor(Color.parseColor("#0f1117"));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#0f1117"));
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);          // localStorage / IndexedDB backing
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);           // assets served via intercept below
        settings.setAllowContentAccess(true);         // picked photos via content://
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportZoom(false);               // in-page pinch zoom handles photos
        settings.setBuiltInZoomControls(false);

        webView.addJavascriptInterface(new ExportBridge(), "AndroidBridge");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (APP_HOST.equals(url.getHost()) && url.getPath() != null
                        && url.getPath().startsWith("/__media__/")) {
                    // Stream one MediaStore photo to JS (one-tap import), no base64.
                    String idPart = url.getPath().substring("/__media__/".length());
                    try {
                        long mediaId = Long.parseLong(idPart);
                        Uri mediaUri = ContentUris.withAppendedId(
                                MediaStore.Images.Media.EXTERNAL_CONTENT_URI, mediaId);
                        InputStream in = getContentResolver().openInputStream(mediaUri);
                        if (in == null) throw new IOException("no stream");
                        String mime = getContentResolver().getType(mediaUri);
                        return new WebResourceResponse(
                                mime != null ? mime : "image/jpeg", null, in);
                    } catch (Exception e) {
                        return new WebResourceResponse("text/plain", "utf-8",
                                new ByteArrayInputStream("Not found".getBytes(StandardCharsets.UTF_8)));
                    }
                }
                if (APP_HOST.equals(url.getHost())) {
                    String path = url.getPath();
                    if (path == null || path.equals("/")) path = "/index.html";
                    String assetPath = "www" + path;
                    try {
                        InputStream in = getAssets().open(assetPath);
                        return new WebResourceResponse(mimeFor(path), "utf-8", in);
                    } catch (IOException e) {
                        return new WebResourceResponse("text/plain", "utf-8",
                                new ByteArrayInputStream("Not found".getBytes(StandardCharsets.UTF_8)));
                    }
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (APP_HOST.equals(url.getHost())) return false;
                // External links open in the system browser.
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (ActivityNotFoundException ignored) {
                }
                return true;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileChooserCallback != null) fileChooserCallback.onReceiveValue(null);
                fileChooserCallback = callback;

                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                String[] acceptTypes = params.getAcceptTypes();
                boolean multiple = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
                if (acceptTypes != null && acceptTypes.length > 0 && acceptTypes[0] != null
                        && !acceptTypes[0].isEmpty()) {
                    // Normalise e.g. ".csv,.json,text/csv,application/json" entries.
                    List<String> mimes = new ArrayList<>();
                    for (String raw : acceptTypes) {
                        if (raw == null) continue;
                        for (String part : raw.split(",")) {
                            String t = part.trim();
                            if (t.contains("/")) mimes.add(t);
                            else if (t.startsWith(".")) {
                                String ext = t.substring(1).toLowerCase();
                                String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                                if (mime != null) mimes.add(mime);
                            }
                        }
                    }
                    if (mimes.size() == 1) {
                        intent.setType(mimes.get(0));
                    } else if (mimes.size() > 1) {
                        intent.setType("*/*");
                        intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
                    } else {
                        intent.setType("*/*");
                    }
                } else {
                    intent.setType("*/*");
                }
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple);
                try {
                    startActivityForResult(intent, REQ_FILE_CHOOSER);
                } catch (ActivityNotFoundException e) {
                    fileChooserCallback = null;
                    callback.onReceiveValue(null);
                    Toast.makeText(MainActivity.this, "找不到可用的檔案選擇器", Toast.LENGTH_LONG).show();
                }
                return true;
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage msg) {
                return super.onConsoleMessage(msg);
            }
        });

        // Blob-download fallback (the export bridge below is the primary path).
        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                } catch (ActivityNotFoundException ignored) {
                }
            } else {
                Toast.makeText(this, "此檔案請改用 App 內的匯出功能", Toast.LENGTH_LONG).show();
            }
        });

        sweepStalePdfTemps(); // no PDF temp files survive across app runs
        if (getIntent() != null) pendingOpenView = getIntent().getStringExtra("open_view");
        // Re-arm the daily reminder in case the alarm was lost (force-stop, OEM cleanup).
        ReminderHelper.reschedule(this);

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(START_URL);
        }
    }

    private void closeExportStream() {
        if (exportStream != null) {
            try { exportStream.close(); } catch (IOException ignored) { }
            exportStream = null;
        }
    }

    private String mimeFor(String path) {
        if (path.endsWith(".html")) return "text/html";
        if (path.endsWith(".js") || path.endsWith(".mjs")) return "text/javascript";
        if (path.endsWith(".css")) return "text/css";
        if (path.endsWith(".json") || path.endsWith(".webmanifest")) return "application/json";
        if (path.endsWith(".svg")) return "image/svg+xml";
        if (path.endsWith(".png")) return "image/png";
        String ext = MimeTypeMap.getFileExtensionFromUrl(path);
        String mime = ext == null ? null : MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return mime != null ? mime : "application/octet-stream";
    }

    /** JS bridge: file export + one-tap camera-album scan (on-device only). */
    public class ExportBridge {
        @JavascriptInterface
        public void saveFile(String filename, String base64Content, String mimeType) {
            runOnUiThread(() -> {
                try {
                    pendingExportBytes = Base64.decode(base64Content, Base64.DEFAULT);
                } catch (IllegalArgumentException e) {
                    Toast.makeText(MainActivity.this, "匯出失敗：內容無法讀取", Toast.LENGTH_LONG).show();
                    return;
                }
                pendingExportName = (filename == null || filename.isEmpty()) ? "export" : filename;
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType(mimeType == null || mimeType.isEmpty() ? "application/octet-stream" : mimeType);
                intent.putExtra(Intent.EXTRA_TITLE, pendingExportName);
                try {
                    startActivityForResult(intent, REQ_CREATE_DOCUMENT);
                } catch (ActivityNotFoundException e) {
                    pendingExportBytes = null;
                    Toast.makeText(MainActivity.this, "找不到可用的儲存位置", Toast.LENGTH_LONG).show();
                }
            });
        }

        /**
         * Chunked binary export for large files (full backup ZIP).
         * JS: saveFileBegin -> waits for window.__saveFileReady(ok)
         *     -> saveFileChunk(base64) repeatedly -> saveFileEnd()
         */
        @JavascriptInterface
        public void saveFileBegin(String filename, String mimeType) {
            runOnUiThread(() -> {
                pendingChunkedExport = true;
                pendingExportName = (filename == null || filename.isEmpty()) ? "export" : filename;
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType(mimeType == null || mimeType.isEmpty() ? "application/octet-stream" : mimeType);
                intent.putExtra(Intent.EXTRA_TITLE, pendingExportName);
                try {
                    startActivityForResult(intent, REQ_CREATE_DOCUMENT);
                } catch (ActivityNotFoundException e) {
                    pendingChunkedExport = false;
                    Toast.makeText(MainActivity.this, "找不到可用的儲存位置", Toast.LENGTH_LONG).show();
                    webView.evaluateJavascript(
                            "window.__saveFileReady && window.__saveFileReady(false)", null);
                }
            });
        }

        @JavascriptInterface
        public void saveFileChunk(String base64Chunk) {
            synchronized (MainActivity.this) {
                if (exportStream == null) return;
                try {
                    exportStream.write(Base64.decode(base64Chunk, Base64.DEFAULT));
                } catch (Exception e) {
                    closeExportStream();
                    runOnUiThread(() -> {
                        Toast.makeText(MainActivity.this, "儲存失敗：" + e.getMessage(),
                                Toast.LENGTH_LONG).show();
                        webView.evaluateJavascript(
                                "window.__saveFileDone && window.__saveFileDone(false)", null);
                    });
                }
            }
        }

        @JavascriptInterface
        public void saveFileEnd() {
            synchronized (MainActivity.this) {
                boolean ok = exportStream != null;
                closeExportStream();
                runOnUiThread(() -> {
                    if (ok) {
                        Toast.makeText(MainActivity.this, "已儲存：" + pendingExportName,
                                Toast.LENGTH_LONG).show();
                    }
                    webView.evaluateJavascript(
                            "window.__saveFileDone && window.__saveFileDone(" + ok + ")", null);
                });
            }
        }

        /**
         * Called when the user taps 一鍵匯入上課照片. startMs = import-range
         * start (local midnight, inclusive); 0 means no date limit.
         * Result via __classPhotoScanResult.
         */
        @JavascriptInterface
        public void scanClassPhotos(long startMs) {
            pendingScanStartMs = Math.max(0, startMs);
            runOnUiThread(() -> {
                if (hasFullMediaAccess() || hasPartialMediaAccess()) {
                    scanMediaStoreAsync(pendingScanStartMs);
                } else if (Build.VERSION.SDK_INT >= 34) {
                    requestPermissions(new String[]{
                            Manifest.permission.READ_MEDIA_IMAGES,
                            Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED},
                            REQ_MEDIA_PERMISSION);
                } else if (Build.VERSION.SDK_INT >= 33) {
                    requestPermissions(new String[]{Manifest.permission.READ_MEDIA_IMAGES},
                            REQ_MEDIA_PERMISSION);
                } else {
                    requestPermissions(new String[]{Manifest.permission.READ_EXTERNAL_STORAGE},
                            REQ_MEDIA_PERMISSION);
                }
            });
        }

        /**
         * Daily reminder sync from JS. bodiesJson maps JS weekday (1=Mon..7=Sun)
         * to notification body text. requestPermission=true only on explicit
         * user action (toggle on), never on app-start sync.
         * Returns status JSON string.
         */
        @JavascriptInterface
        public String setDailyReminder(boolean enabled, String time, String bodiesJson,
                                       boolean requestPermission) {
            ReminderHelper.applySettings(MainActivity.this, enabled, time, bodiesJson);
            if (enabled && requestPermission
                    && !ReminderHelper.hasNotificationPermission(MainActivity.this)) {
                runOnUiThread(() -> requestNotificationPermission("enable"));
            }
            return ReminderHelper.statusJson(MainActivity.this).toString();
        }

        @JavascriptInterface
        public String getReminderStatus() {
            return ReminderHelper.statusJson(MainActivity.this).toString();
        }

        /** Immediate test notification; asks permission first when needed. */
        @JavascriptInterface
        public String testNotification() {
            if (ReminderHelper.hasNotificationPermission(MainActivity.this)) {
                ReminderHelper.showNotification(MainActivity.this, true);
                return "sent";
            }
            runOnUiThread(() -> requestNotificationPermission("test"));
            return "permission";
        }

        /** Open system exact-alarm grant page (Android 12+). */
        @JavascriptInterface
        public void openExactAlarmSettings() {
            runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT < 31) return;
                try {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
                            Uri.parse("package:" + getPackageName()));
                    startActivity(intent);
                } catch (ActivityNotFoundException e) {
                    Toast.makeText(MainActivity.this, "請到系統設定開啟「鬧鐘與提醒」權限",
                            Toast.LENGTH_LONG).show();
                }
            });
        }

        /** Open this app's system settings (notification permission recovery). */
        @JavascriptInterface
        public void openAppSettings() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:" + getPackageName()));
                    startActivity(intent);
                } catch (ActivityNotFoundException ignored) { }
            });
        }

        /** View requested by notification tap (consumed once), "" when none. */
        @JavascriptInterface
        public String consumeOpenView() {
            String view = pendingOpenView;
            pendingOpenView = null;
            return view == null ? "" : view;
        }

        // --- Processing-progress notification bridge (v1.5) ---
        // JS reports long-running work (photo import / PDF rendering) so the
        // user can leave the app and still see progress. All three methods
        // are fire-and-forget and never throw into JS: when POST_NOTIFICATIONS
        // is not granted (Android 13+) they silently do nothing and do NOT
        // pop a permission request mid-processing (the reminder toggle owns
        // asking). NotificationManager is thread-safe, so no UI-thread hop.

        /**
         * Show/update the ongoing progress notification, e.g.
         * title「正在處理您的照片」, text「3 / 20 · 檔名」.
         * total <= 0 shows an indeterminate bar; done is clamped to [0, total].
         */
        @JavascriptInterface
        public void showProgressNotification(String title, String text, int done, int total) {
            try {
                NotificationManager nm = progressNotificationManager();
                if (nm == null) return;
                ensureProgressChannel(nm);
                Notification.Builder builder = new Notification.Builder(
                        MainActivity.this, PROGRESS_CHANNEL_ID)
                        .setSmallIcon(android.R.drawable.stat_sys_download)
                        .setContentTitle(title == null || title.isEmpty()
                                ? "正在處理您的照片" : title)
                        .setContentText(text == null ? "" : text)
                        .setStyle(new Notification.BigTextStyle()
                                .bigText(text == null ? "" : text))
                        .setCategory(Notification.CATEGORY_PROGRESS)
                        .setOngoing(true)        // not swipe-dismissible while running
                        .setAutoCancel(false)
                        .setOnlyAlertOnce(true)  // updates must not buzz repeatedly
                        .setShowWhen(false)
                        .setContentIntent(progressContentIntent());
                if (total > 0) {
                    builder.setProgress(total, Math.max(0, Math.min(done, total)), false);
                } else {
                    builder.setProgress(0, 0, true);
                }
                nm.notify(PROGRESS_NOTIFICATION_ID, builder.build());
            } catch (Exception ignored) {
                // Progress display is best-effort; never break the JS work loop.
            }
        }

        /**
         * Replace the progress notification (same id) with a finished one:
         * no progress bar, not ongoing, swipe-dismissible, tap opens the app.
         */
        @JavascriptInterface
        public void finishProgressNotification(String title, String text) {
            try {
                NotificationManager nm = progressNotificationManager();
                if (nm == null) return;
                ensureProgressChannel(nm);
                Notification notification = new Notification.Builder(
                        MainActivity.this, PROGRESS_CHANNEL_ID)
                        .setSmallIcon(android.R.drawable.stat_sys_download_done)
                        .setContentTitle(title == null || title.isEmpty()
                                ? "處理完成" : title)
                        .setContentText(text == null ? "" : text)
                        .setStyle(new Notification.BigTextStyle()
                                .bigText(text == null ? "" : text))
                        .setCategory(Notification.CATEGORY_PROGRESS)
                        .setOngoing(false)
                        .setAutoCancel(true)     // tap opens app and dismisses
                        .setContentIntent(progressContentIntent())
                        .build();
                nm.notify(PROGRESS_NOTIFICATION_ID, notification);
            } catch (Exception ignored) {
            }
        }

        /** Remove the progress/finished notification. Safe when none is shown. */
        @JavascriptInterface
        public void cancelProgressNotification() {
            try {
                NotificationManager nm = (NotificationManager)
                        getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.cancel(PROGRESS_NOTIFICATION_ID);
            } catch (Exception ignored) {
            }
        }

        /**
         * NotificationManager, or null when notifications cannot be posted
         * (POST_NOTIFICATIONS not granted on Android 13+, or notifications
         * turned off for the app) so callers silently skip.
         */
        private NotificationManager progressNotificationManager() {
            if (!ReminderHelper.hasNotificationPermission(MainActivity.this)) return null;
            NotificationManager nm = (NotificationManager)
                    getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null || !nm.areNotificationsEnabled()) return null;
            return nm;
        }

        private void ensureProgressChannel(NotificationManager nm) {
            if (nm.getNotificationChannel(PROGRESS_CHANNEL_ID) != null) return;
            // LOW: progress updates stay in the shade without sound/vibration.
            NotificationChannel channel = new NotificationChannel(
                    PROGRESS_CHANNEL_ID, "處理進度",
                    NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("匯入或處理照片、PDF 時的進度與完成通知");
            nm.createNotificationChannel(channel);
        }

        /** Tap opens the app (existing task brought forward, like the reminder). */
        private PendingIntent progressContentIntent() {
            Intent open = new Intent(MainActivity.this, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                            | Intent.FLAG_ACTIVITY_CLEAR_TOP
                            | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            return PendingIntent.getActivity(MainActivity.this,
                    PROGRESS_NOTIFICATION_ID, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        }

        // --- PDF bridge (v1.5) ---
        // JS streams the picked PDF in base64 chunks (a whole-file base64
        // string must never have to fit in memory), then renders pages to
        // JPEG base64 on demand. All methods are synchronous; WebView calls
        // them off the UI thread. PdfRenderer is not thread-safe and allows
        // only one open page at a time, so every operation on a session is
        // serialised on that session's lock (different PDFs stay parallel).

        /**
         * Start receiving a PDF: creates a randomly-named temp file in
         * cacheDir and returns its token, or "" if the temp file could not
         * be created.
         */
        @JavascriptInterface
        public String pdfOpenBegin() {
            try {
                File file = File.createTempFile("pdf-", ".tmp", pdfTempDir());
                String token = UUID.randomUUID().toString();
                pdfSessions.put(token, new PdfSession(file, new FileOutputStream(file)));
                return token;
            } catch (Exception e) {
                return "";
            }
        }

        /** Append one base64 chunk to the temp file. False on any failure. */
        @JavascriptInterface
        public boolean pdfOpenChunk(String token, String base64) {
            PdfSession session = token == null ? null : pdfSessions.get(token);
            if (session == null || base64 == null) return false;
            if (base64.isEmpty()) return true;
            synchronized (session) {
                if (session.out == null) return false; // already finished/closed
                try {
                    byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                    if (session.bytesWritten + bytes.length > PDF_MAX_BYTES) return false;
                    session.out.write(bytes);
                    session.bytesWritten += bytes.length;
                    return true;
                } catch (Exception e) {
                    return false;
                }
            }
        }

        /**
         * Finish receiving and open the PDF with PdfRenderer.
         * Returns {"pageCount":N}, or {"error":"中文訊息"} — password-
         * protected/unsupported-encryption PDFs (SecurityException) get a
         * different message from damaged/unsupported files (IOException).
         * On failure the session and temp file are cleaned up immediately,
         * so a later pdfClose(token) is a harmless no-op. Calling this
         * again after success just returns the page count again.
         */
        @JavascriptInterface
        public String pdfOpenFinish(String token) {
            PdfSession session = token == null ? null : pdfSessions.get(token);
            if (session == null) return pdfErrorJson("PDF 開啟失敗，請重新選擇檔案");
            synchronized (session) {
                if (session.renderer != null) {
                    return pdfPageCountJson(session.renderer.getPageCount());
                }
                if (session.out != null) {
                    try { session.out.close(); } catch (IOException ignored) { }
                    session.out = null;
                }
                ParcelFileDescriptor fd = null;
                try {
                    if (session.file.length() == 0) {
                        throw new IOException("empty file");
                    }
                    fd = ParcelFileDescriptor.open(session.file,
                            ParcelFileDescriptor.MODE_READ_ONLY);
                    session.renderer = new PdfRenderer(fd);
                    fd = null; // renderer owns the descriptor now
                    int pageCount = session.renderer.getPageCount();
                    if (pageCount <= 0) {
                        throw new IOException("no pages");
                    }
                    return pdfPageCountJson(pageCount);
                } catch (SecurityException e) {
                    // Password required or unsupported security scheme.
                    pdfSessions.remove(token, session);
                    destroyPdfSession(session);
                    return pdfErrorJson("這份 PDF 有密碼保護，目前不支援有密碼的 PDF，請先移除密碼再匯入");
                } catch (Exception e) {
                    if (fd != null) {
                        try { fd.close(); } catch (IOException ignored) { }
                    }
                    pdfSessions.remove(token, session);
                    destroyPdfSession(session);
                    return pdfErrorJson("PDF 檔案已損壞或格式不支援，無法開啟");
                }
            }
        }

        private String pdfPageCountJson(int pageCount) {
            try {
                return new JSONObject().put("pageCount", pageCount).toString();
            } catch (Exception e) {
                return "{\"pageCount\":" + pageCount + "}";
            }
        }

        private String pdfErrorJson(String message) {
            try {
                return new JSONObject().put("error", message).toString();
            } catch (Exception e) {
                return "{\"error\":" + JSONObject.quote(message) + "}";
            }
        }

        /**
         * Render one page (0-based) at targetWidth px wide (proportional
         * height, white background) and return JPEG base64 without a data:
         * prefix. Returns "" on any failure (unknown token, not finished,
         * page out of range, render/encode error, out of memory).
         */
        @JavascriptInterface
        public String pdfRenderPage(String token, int pageIndex, int targetWidth) {
            PdfSession session = token == null ? null : pdfSessions.get(token);
            if (session == null || targetWidth <= 0) return "";
            synchronized (session) {
                if (session.renderer == null) return "";
                if (pageIndex < 0 || pageIndex >= session.renderer.getPageCount()) return "";
                PdfRenderer.Page page = null;
                Bitmap bitmap = null;
                try {
                    page = session.renderer.openPage(pageIndex);
                    int pageWidth = Math.max(1, page.getWidth());
                    int pageHeight = Math.max(1, page.getHeight());
                    int width = Math.min(targetWidth, PDF_MAX_RENDER_WIDTH);
                    int height = Math.max(1,
                            Math.round((float) width * pageHeight / pageWidth));
                    if (height > PDF_MAX_RENDER_HEIGHT) {
                        // Extremely tall page: scale down proportionally so
                        // the bitmap stays a sane size instead of OOMing.
                        width = Math.max(1, Math.round(
                                (float) width * PDF_MAX_RENDER_HEIGHT / height));
                        height = PDF_MAX_RENDER_HEIGHT;
                    }
                    bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
                    bitmap.eraseColor(Color.WHITE);
                    page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
                    ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
                    if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 88, jpeg)) return "";
                    return Base64.encodeToString(jpeg.toByteArray(), Base64.NO_WRAP);
                } catch (Exception | OutOfMemoryError e) {
                    return "";
                } finally {
                    if (page != null) {
                        try { page.close(); } catch (Exception ignored) { }
                    }
                    if (bitmap != null) bitmap.recycle();
                }
            }
        }

        /** Close the renderer (if open) and delete the temp file. */
        @JavascriptInterface
        public void pdfClose(String token) {
            if (token == null) return;
            PdfSession session = pdfSessions.remove(token);
            if (session == null) return;
            synchronized (session) {
                destroyPdfSession(session);
            }
        }

        /** PDF 全螢幕：隱藏/還原系統狀態列與導覽列（immersive，邊緣滑動可暫時叫出）。 */
        @JavascriptInterface
        public void setImmersive(boolean on) {
            runOnUiThread(() -> {
                Window window = getWindow();
                if (Build.VERSION.SDK_INT >= 30) {
                    WindowInsetsController controller = window.getInsetsController();
                    if (controller == null) return;
                    if (on) {
                        controller.setSystemBarsBehavior(
                                WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                        controller.hide(WindowInsets.Type.statusBars()
                                | WindowInsets.Type.navigationBars());
                    } else {
                        controller.show(WindowInsets.Type.statusBars()
                                | WindowInsets.Type.navigationBars());
                    }
                } else {
                    View decor = window.getDecorView();
                    if (on) {
                        decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                                | View.SYSTEM_UI_FLAG_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
                    } else {
                        decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
                    }
                }
            });
        }
    }

    private boolean hasFullMediaAccess() {
        if (Build.VERSION.SDK_INT >= 33) {
            return checkSelfPermission(Manifest.permission.READ_MEDIA_IMAGES)
                    == PackageManager.PERMISSION_GRANTED;
        }
        return checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE)
                == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasPartialMediaAccess() {
        return Build.VERSION.SDK_INT >= 34
                && checkSelfPermission(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
                        == PackageManager.PERMISSION_GRANTED;
    }

    private void requestNotificationPermission(String action) {
        pendingReminderAction = action;
        if (Build.VERSION.SDK_INT >= 33) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS},
                    REQ_NOTIFICATION_PERMISSION);
        }
    }

    private void notifyJsReminderStatus() {
        if (webView == null) return;
        String json = ReminderHelper.statusJson(this).toString();
        webView.evaluateJavascript(
                "window.__reminderStatusChanged && window.__reminderStatusChanged("
                        + JSONObject.quote(json) + ")", null);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String view = intent != null ? intent.getStringExtra("open_view") : null;
        if (view != null && webView != null) {
            webView.evaluateJavascript(
                    "window.__nativeOpenView && window.__nativeOpenView("
                            + JSONObject.quote(view) + ")", null);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions,
                                           int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_NOTIFICATION_PERMISSION) {
            String action = pendingReminderAction;
            pendingReminderAction = null;
            if (ReminderHelper.hasNotificationPermission(this)) {
                ReminderHelper.reschedule(this);
                if ("test".equals(action)) ReminderHelper.showNotification(this, true);
            }
            notifyJsReminderStatus();
            return;
        }
        if (requestCode != REQ_MEDIA_PERMISSION) return;
        if (hasFullMediaAccess() || hasPartialMediaAccess()) {
            scanMediaStoreAsync(pendingScanStartMs);
        } else {
            sendScanResult("{\"status\":\"denied\"}");
        }
    }

    private void sendScanResult(String json) {
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript(
                        "window.__classPhotoScanResult && window.__classPhotoScanResult("
                                + JSONObject.quote(json) + ")", null);
            }
        });
    }

    /**
     * List DCIM/Camera photos (id/name/size/dateTaken/mime) taken on/after
     * startMs (0 = all). Also reports totalCount (whole camera album) so JS
     * can show how many were skipped as out of range. JS filters by timetable.
     */
    private void scanMediaStoreAsync(final long startMs) {
        final boolean partial = !hasFullMediaAccess() && hasPartialMediaAccess();
        new Thread(() -> {
            try {
                boolean hasRelativePath = Build.VERSION.SDK_INT >= 29;
                List<String> cols = new ArrayList<>();
                cols.add(MediaStore.Images.Media._ID);
                cols.add(MediaStore.Images.Media.DISPLAY_NAME);
                cols.add(MediaStore.Images.Media.SIZE);
                cols.add(MediaStore.Images.Media.DATE_TAKEN);
                cols.add(MediaStore.Images.Media.DATE_MODIFIED);
                cols.add(MediaStore.Images.Media.MIME_TYPE);
                String albumSelection;
                String[] albumArgs;
                if (hasRelativePath) {
                    albumSelection = "(" + MediaStore.Images.Media.RELATIVE_PATH + " LIKE ? OR "
                            + MediaStore.Images.Media.RELATIVE_PATH + " = ?)";
                    albumArgs = new String[]{"DCIM/Camera/%", "DCIM/Camera/"};
                } else {
                    albumSelection = MediaStore.Images.Media.DATA + " LIKE ?";
                    albumArgs = new String[]{"%/DCIM/Camera/%"};
                }
                // Whole-album total (for out-of-range count in JS).
                long totalCount = 0;
                try (Cursor c = getContentResolver().query(
                        MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                        new String[]{MediaStore.Images.Media._ID},
                        albumSelection, albumArgs, null)) {
                    if (c != null) totalCount = c.getCount();
                }
                // Push the date-range start into the query: DATE_TAKEN (ms),
                // falling back to DATE_MODIFIED (seconds) when DATE_TAKEN unset.
                String selection = albumSelection;
                String[] args = albumArgs;
                if (startMs > 0) {
                    selection = albumSelection + " AND ("
                            + MediaStore.Images.Media.DATE_TAKEN + " >= ? OR ("
                            + MediaStore.Images.Media.DATE_TAKEN + " <= 0 AND "
                            + MediaStore.Images.Media.DATE_MODIFIED + " >= ?))";
                    args = new String[albumArgs.length + 2];
                    System.arraycopy(albumArgs, 0, args, 0, albumArgs.length);
                    args[albumArgs.length] = String.valueOf(startMs);
                    args[albumArgs.length + 1] = String.valueOf(startMs / 1000L);
                }
                JSONArray items = new JSONArray();
                try (Cursor c = getContentResolver().query(
                        MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                        cols.toArray(new String[0]), selection, args,
                        MediaStore.Images.Media.DATE_TAKEN + " DESC")) {
                    if (c != null) {
                        int iId = c.getColumnIndexOrThrow(MediaStore.Images.Media._ID);
                        int iName = c.getColumnIndexOrThrow(MediaStore.Images.Media.DISPLAY_NAME);
                        int iSize = c.getColumnIndexOrThrow(MediaStore.Images.Media.SIZE);
                        int iTaken = c.getColumnIndexOrThrow(MediaStore.Images.Media.DATE_TAKEN);
                        int iModified = c.getColumnIndexOrThrow(MediaStore.Images.Media.DATE_MODIFIED);
                        int iMime = c.getColumnIndexOrThrow(MediaStore.Images.Media.MIME_TYPE);
                        while (c.moveToNext() && items.length() < SCAN_LIMIT) {
                            long taken = c.getLong(iTaken);
                            if (taken <= 0) taken = c.getLong(iModified) * 1000L;
                            JSONObject item = new JSONObject();
                            item.put("id", String.valueOf(c.getLong(iId)));
                            item.put("name", c.isNull(iName) ? "" : c.getString(iName));
                            item.put("size", c.getLong(iSize));
                            item.put("dateTaken", taken);
                            item.put("mime", c.isNull(iMime) ? "image/jpeg" : c.getString(iMime));
                            items.put(item);
                        }
                    }
                }
                JSONObject result = new JSONObject();
                result.put("status", "ok");
                result.put("partial", partial);
                result.put("totalCount", totalCount);
                result.put("items", items);
                sendScanResult(result.toString());
            } catch (Exception e) {
                sendScanResult("{\"status\":\"error\",\"message\":"
                        + JSONObject.quote(String.valueOf(e.getMessage())) + "}");
            }
        }).start();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE_CHOOSER) {
            if (fileChooserCallback == null) return;
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int count = data.getClipData().getItemCount();
                    results = new Uri[count];
                    for (int i = 0; i < count; i++) {
                        results[i] = data.getClipData().getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            fileChooserCallback.onReceiveValue(results);
            fileChooserCallback = null;
        } else if (requestCode == REQ_CREATE_DOCUMENT && pendingChunkedExport) {
            pendingChunkedExport = false;
            boolean ok = false;
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                try {
                    exportStream = getContentResolver().openOutputStream(data.getData());
                    ok = exportStream != null;
                } catch (IOException e) {
                    Toast.makeText(this, "儲存失敗：" + e.getMessage(), Toast.LENGTH_LONG).show();
                }
            }
            webView.evaluateJavascript(
                    "window.__saveFileReady && window.__saveFileReady(" + ok + ")", null);
        } else if (requestCode == REQ_CREATE_DOCUMENT) {
            if (resultCode == RESULT_OK && data != null && data.getData() != null
                    && pendingExportBytes != null) {
                try (OutputStream out = getContentResolver().openOutputStream(data.getData())) {
                    if (out == null) throw new IOException("no stream");
                    out.write(pendingExportBytes);
                    Toast.makeText(this, "已儲存：" + pendingExportName, Toast.LENGTH_LONG).show();
                } catch (IOException e) {
                    Toast.makeText(this, "儲存失敗：" + e.getMessage(), Toast.LENGTH_LONG).show();
                }
            }
            pendingExportBytes = null;
            pendingExportName = null;
        }
    }

    @Override
    public void onBackPressed() {
        // Close an open modal first if the web app has one; otherwise history; else exit.
        webView.evaluateJavascript(
                "(function(){var fs=document.querySelector('#modalRoot .modal.pdf-fs');"
                        + "if(fs){var x=fs.querySelector('#pdfFsExit');if(x){x.click();return 'modal';}}"
                        + "var m=document.querySelector('#modalRoot .modal-back');"
                        + "if(m){var c=m.querySelector('[data-act=cancel]');"
                        + "if(c){c.click();}else{m.click();} return 'modal';} return 'none';})()",
                value -> {
                    if (value != null && value.contains("modal")) return;
                    if (webView.canGoBack()) webView.goBack();
                    else MainActivity.super.onBackPressed();
                });
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }

    @Override
    protected void onPause() {
        webView.onPause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        webView.onResume();
    }

    @Override
    protected void onDestroy() {
        closeAllPdfSessions(); // delete PDF temp files, leave nothing behind
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
