# 課照整理 Android 版

原生 WebView 外殼，內嵌 repo 根目錄的網頁版資產，另接 Android 原生橋接：
相簿掃描（一鍵匯入）、檔案選取、儲存位置選擇（完整備份分段寫入）、
虛擬來源 `https://appassets.androidplatform.net/` 讓 ES modules 與 IndexedDB 離線運作。

- Package：`studio.junjun.classphoto`，minSdk 26，targetSdk 34。
- 權限：網路（首次 OCR 引擎下載）、相簿讀取（一鍵匯入掃描，按下才請求）。

## 自行打包

需求：JDK 17、Android SDK（platform 34、build-tools 34.0.0）、python3、zip。
不需要 Gradle。

```bash
cd android
export JAVA_HOME=/path/to/jdk17
export ANDROID_SDK_ROOT=/path/to/android-sdk
./build.sh
```

`build.sh` 會把 repo 根目錄的網頁資產同步進 `app/src/main/assets/www/`
（並把內嵌副本的下載函式改接 Android 儲存橋接，網頁版原始碼不動），
再以 aapt2／d8／zipalign／apksigner 打包簽名，輸出
`class-photo-organizer-<版本>.apk`。

可覆寫的環境變數：`WEB_DIR`（網頁資產來源，預設 repo 根目錄）、
`KEYSTORE`、`KEYSTORE_PASSWORD`、`KEY_PASSWORD`。

## 簽名金鑰（重要）

Repo **不含**任何 keystore。`build.sh` 在找不到 keystore 時會自動產生
debug keystore（`debug.keystore`，已列入 .gitignore，請勿提交）。
自己發布時請自備 keystore 並妥善保管：之後的更新必須用同一把金鑰簽名，
否則 Android 會拒絕覆蓋安裝，使用者資料可能因移除重裝而遺失。
