# 課照整理

上課拍的黑板和 PPT 照片跟日常照片混在一起，考前找照片很痛苦。這個 App 先設定好每週課表，匯入照片時看拍攝時間落在哪一節課，就自動丟進那個科目的資料夾。

照片只存在自己手機裡，不上傳、不用註冊帳號。原本是做給自己用的，順便公開給有同樣困擾的人。

[![Test](https://github.com/junjunsstudio/class-photo-organizer/actions/workflows/test.yml/badge.svg)](https://github.com/junjunsstudio/class-photo-organizer/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

| 首頁 | 課表 | 一鍵匯入 | 備份 |
| --- | --- | --- | --- |
| ![首頁](docs/screenshots/home.png) | ![課表](docs/screenshots/timetable.png) | ![一鍵匯入確認](docs/screenshots/oneclick.png) | ![備份與還原](docs/screenshots/backup.png) |

截圖是示範資料，不是真的課表。

## 下載

- Android APK：https://github.com/junjunsstudio/class-photo-organizer/releases/latest/download/class-photo-organizer-latest.apk （永遠是最新版）
- 網頁版：https://junjunsstudio.github.io/class-photo-organizer/

裝 APK 時系統會問要不要允許「安裝未知應用程式」，要允許才能裝。Play Protect 可能跳掃描或警示，每台手機畫面不太一樣；不放心的話先核對 Release 頁的 SHA-256 再決定。這個 App 沒有經過 Google 認證，就是 GitHub 上自己發的。

<img src="docs/screenshots/play-protect.png" alt="Play Protect 掃描畫面" width="360">

安裝時 Play Protect 掃描的畫面（每台手機可能不太一樣）。這不代表 Google 認證，只是掃描沒發現問題。

注意：網頁版和 APK 的資料是分開的，不會互通。先在網頁版試用、整理到一半才裝 APK，打開會是空的——這不是 bug，要用設定裡的「完整備份」匯出再到另一邊還原。

## 怎麼用

1. 匯入課表。可以拍課表圖片自動辨識（辨識完會跳整週表格讓你核對，錯的格子點下去改），也可以匯入 CSV/JSON 或自己手填。
2. 匯入照片。Android 版有一鍵匯入：掃相機相簿，只抓上課時間拍的，匯入前先給你看張數。也可以自己多選照片匯入。
3. 之後開科目資料夾看就好。重要的加星號，考前看星號那頁。

課外時間拍的照片會進「未分類」，可以自己搬。手動搬過的照片之後重新分類不會被蓋掉。

## 有哪些功能

- 課表 OCR 匯入：自動找表格、拉正、逐格辨識。辨識在本機跑，圖片不上傳；第一次用要連網下載辨識引擎，之後離線。老實說辨識不是百分之百，像「專業課輔A」這種後綴常辨錯或漏掉，確認畫面會把不確定的格子標黃，要自己核對。
- 一鍵匯入只掃本學期（可以改範圍），不會把幾年前的照片全抓進來。重複的照片用內容雜湊跳過，已經重複的也有清理功能。
- 同一節有兩科（分組實習那種）照片會同時出現在兩個科目，不複製檔案。課表寫的科目名跟實際上的課不一樣，可以設別名對應過去。
- 原圖不壓縮，放大看黑板字才清楚。空間不夠的話設定裡有壓縮選項。
- PDF 講義也能匯入，跟照片混排，可以在上面寫字畫公式，有全螢幕模式專心寫，筆畫另外存、不改原檔。Android 版用系統內建渲染；網頁版第一次開 PDF 要下載約 1.7 MB 的閱讀模組。Word/PPT 不支援，先轉 PDF。
- 學期資料夾：換學期開新的，舊的留著。
- 完整備份：全部打包成一個 ZIP，可以設密碼加密（AES-256）。還原可以合併或覆蓋。
- 每日簽到複習，Android 版可以設每天定時通知。網頁版通知只有頁面開著才有效，這點沒辦法。

## 隱私

照片、課表、設定都存在裝置本機（IndexedDB），沒有伺服器、沒有追蹤。代價是：清除資料或解除安裝，資料就沒了，所以 App 會提醒定期備份，備份檔自己保管好（裡面是全部照片，建議加密）。

權限只用到：相簿讀取（一鍵匯入時才問）、網路（第一次下載 OCR 引擎和網頁版 PDF 模組）、通知（開每日提醒才用）。不要求相機、麥克風、位置。

細節看 [privacy.html](privacy.html)。

## 開發

純 HTML/CSS/JS，ES modules，沒有建置步驟，丟 GitHub Pages 就能跑。

```bash
npm run serve   # http://localhost:8000
npm test
```

```
index.html      頁面
css/            樣式
js/app.js       介面邏輯（很大一支，之後有空再拆）
js/core.js      分類、課表解析、去重
js/db.js        IndexedDB
js/ocr.js       課表偵測、拉正、逐格 OCR
js/backup.js    備份 ZIP 與加密
sw.js           離線快取
tests/          node --test
android/        Android WebView 外殼，見 android/README.md
```

Android 版就是 WebView 包同一套網頁資產，再接相簿掃描、通知這些原生功能。自己打包要自備簽名金鑰，repo 裡沒有 keystore。

## 其他

- [更新紀錄](CHANGELOG.md)
- [貢獻指南](CONTRIBUTING.md)
- [隱私政策](privacy.html)

MIT License © 2026 junjunsstudio
