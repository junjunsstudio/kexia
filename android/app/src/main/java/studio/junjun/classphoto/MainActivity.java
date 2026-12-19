package studio.junjun.classphoto;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentUris;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.os.Build;
import android.provider.MediaStore;
import android.graphics.Color;
import android.net.Uri;
import android.provider.Settings;
import android.os.Bundle;
import android.util.Base64;
import android.view.View;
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
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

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
                "(function(){var m=document.querySelector('#modalRoot .modal-back');"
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
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
