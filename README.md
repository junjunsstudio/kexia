# 課照整理 Class Photo Organizer

[![Test](https://github.com/junjunsstudio/class-photo-organizer/actions/workflows/test.yml/badge.svg)](https://github.com/junjunsstudio/class-photo-organizer/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

依每週課表自動把課堂照片分類到科目資料夾。照片只存在裝置本機、不上傳任何伺服器。

上課拍的黑板、PPT 照片常和日常照片混在一起，考前要大海撈針。課照整理先設定好每週課表，之後匯入照片時比對「拍攝星期＋時間」，自動歸入對應科目，複習時直接開科目資料夾就好。

## 畫面

| 首頁與一鍵匯入 | 課表總覽置頂 | 一鍵匯入確認 | 完整備份／還原 |
| --- | --- | --- | --- |
| ![首頁](docs/screenshots/home.png) | ![課表總覽](docs/screenshots/timetable.png) | ![一鍵匯入確認](docs/screenshots/oneclick.png) | ![備份與還原](docs/screenshots/backup.png) |

（截圖為示範資料）

## 下載與使用

- **Android APK（最新版）**：https://github.com/junjunsstudio/class-photo-organizer/releases/latest
- **APK 固定直鏈（永遠指向最新版）**：https://github.com/junjunsstudio/class-photo-organizer/releases/latest/download/class-photo-organizer-latest.apk
- **網頁版（不用安裝）**：https://junjunsstudio.github.io/class-photo-organizer/

### 安裝說明（Android）

1. 從上方連結下載 APK，點開安裝；系統詢問時允許「安裝未知應用程式」。
2. 安裝時 Google Play 安全防護（Play Protect）可能會掃描這個應用程式；不同 Android 版本與品牌顯示的畫面可能不同。若跳出掃描或警示，請確認 APK 是從上方官方連結下載、並核對 Release 頁公布的 SHA-256 後，再決定是否繼續安裝。本 App 未經 Google 官方認證或背書。
3. 打開 App，先匯入課表，再匯入照片。

網頁版與 APK 版資料各自獨立（存在各自的本機儲存），換裝置或換版本前建議先用「完整備份」匯出再還原。

## 功能

- **全自動 OCR 課表匯入**：拍下或選擇課表圖片，自動偵測課表範圍、拉正、逐格辨識；匯入前顯示整週表格確認畫面，可逐格修正。辨識在本機進行，圖片不上傳；首次使用需連網下載辨識引擎，之後可離線使用。也支援 CSV／JSON 匯入與手動填課表。
- **一鍵匯入上課時間照片**（Android 版）：掃描相機相簿，只匯入拍攝時間落在課表時段（含可調緩衝）內的照片；可設定日期範圍，預設只掃本學期，不會把多年前的舊照片一起匯入。匯入前顯示張數，確認才匯入；重複按只補新的。
- **重複照片處理**：匯入時以內容雜湊比對，重複照片自動跳過；另有「整理重複照片」清理已重複的副本，保留有星號／備註的那張。
- **學期資料夾**：每學期各自的課表、科目與照片，可新增、切換、改名、刪除學期；新學期匯入新課表，舊學期照片保留隨時可切回查看。
- **批次刪除／移動**：多選、全選、批次移動到其他科目或批次刪除（只刪 App 內副本，不動相簿原圖）。
- **科目別名／合併**：課表名稱與實際上課內容不同時（例如課輔課其實是某主科），可自訂對應，照片自動歸入目標科目。
- **雙科目雙標籤**：同一時段有兩科時，照片同時出現在兩個科目資料夾，不複製檔案。
- **原圖不壓縮**：預設保留原始照片，燈箱支援雙指捏合放大（最高 600%）、拖曳與雙擊縮放，放大看黑板字依然清晰；也提供省空間的壓縮選項。
- **每日簽到複習**：本機簽到與連勝紀錄，顯示今天的課、星號重點與待複習照片。Android 版支援原生每日定時通知（App 關閉、重開機後照常提醒，通知列出當天科目），設定頁可開關、改時間、發送測試通知；網頁版通知僅在頁面開啟時有效。
- **完整備份／還原**：單一 ZIP 備份全部學期、課表、設定與照片原圖，可選密碼加密（AES-256）；還原可選合併（重複自動跳過）或覆蓋。設定頁顯示上次備份時間；超過 14 天未備份、備份後新增 50 項，或從未備份且已有 20 項時，首頁會提醒備份（可稍後提醒或關閉）。
- **PDF 學習筆記＋手寫註記**：匯入 PDF 講義／筆記（逐份選科目、日期、標題，或依檔案時間自動分類），與照片混排；App 內閱讀翻頁縮放，可用畫筆／螢光筆／橡皮擦在頁面上寫字畫公式，逐頁自動儲存、不改原始 PDF。Android 版用系統內建渲染免下載；網頁版閱讀模組選填下載（約 1.7 MB，之後離線）。目前只支援 PDF，Word／PowerPoint 請先轉 PDF。
- **處理進度通知**：匯入／備份／還原顯示進度橫幅與百分比，可取消；Android 版另有系統進度通知，切背景也看得到。
- **深色介面**：手機底部導覽、桌面頂部導覽，課表總覽置頂，一打開就看到整週課表。

## 使用步驟

1. **匯入課表**：拍照／選圖 OCR 辨識後在整週表格確認，或匯入 CSV／JSON，或手動填寫。
2. **匯入照片**：Android 版按「一鍵匯入上課照片」，或手動多選照片；照片依拍攝時間自動分類，課外時間的照片進「未分類」，可手動修正（修正後不會被重新分類覆蓋）。
3. **複習**：開科目資料夾依日期瀏覽，重要照片加星號、寫備註；考前用星號重點與每日簽到複習。

## 隱私與安全

- **本機儲存、零上傳**：照片、課表與設定只存在裝置本機（IndexedDB），沒有帳號、沒有追蹤、不經第三方伺服器。App 啟動時會請求持久儲存保護，避免系統在空間壓力下自動回收資料，保護狀態顯示在設定頁；清除資料／解除安裝仍會刪除，請定期完整備份。
- **網頁版與 APK 資料不互通**：兩者存在各自的本機儲存，換裝置或換版本請用「完整備份」匯出再還原轉移（設定頁有步驟說明）。
- **權限用途**：
  - 相簿讀取：只用於一鍵匯入時掃描相機照片並比對課表時間，按下按鈕才請求。
  - 網路：只用於首次下載 OCR 辨識引擎與網頁版 PDF 閱讀模組；照片、PDF、註記與課表內容不會上傳。
  - 不要求相機、麥克風、位置、聯絡人等權限。
- **程式碼公開**：本 Repo 即完整原始碼，可自行檢視與建置。
- **APK 校驗**：每個 Release 說明附 APK 的 SHA-256，可下載後自行核對檔案未被竄改。
- **備份檔保管**：完整備份 ZIP 含全部照片，請妥善保管；可使用密碼加密備份，忘記密碼將無法還原。

## 開發

無建置步驟，純 HTML／CSS／JavaScript（ES modules），可直接部署到 GitHub Pages。

```bash
# 本機啟動（http://localhost:8000）
npm run serve

# 執行測試
npm test
```

專案結構：

```
index.html            進入頁面
css/styles.css        深色專業風樣式
js/app.js             介面與互動邏輯
js/core.js            分類、課表解析、去重等核心邏輯
js/db.js              IndexedDB 本機儲存
js/ocr.js             課表圖片偵測、拉正與逐格 OCR
js/backup.js          完整備份／還原（ZIP、AES-256 加密）
sw.js                 Service Worker（離線快取 App 外殼）
manifest.webmanifest  PWA 設定
tests/                自動測試（node --test）
```

Android 版為原生 WebView 外殼內嵌同一套網頁資產，另接相簿掃描、檔案選取與儲存橋接，原始碼在 [`android/`](android/)，自行打包方式見 [`android/README.md`](android/README.md)（需自備簽名金鑰，Repo 不含 keystore）。

其他文件：[更新紀錄](CHANGELOG.md)・[隱私政策](privacy.html)・[貢獻指南](CONTRIBUTING.md)

## 版本

目前版本 **v1.5.2**：資料安全強化（持久儲存請求與狀態顯示、備份提醒、網頁／APK 資料隔離與轉移提示）；v1.5.1 修復 PDF 匯入確認視窗手機版面；v1.5 PDF 筆記匯入＋手寫註記＋處理進度通知；v1.4 Android 原生每日定時通知（開關／時間／測試通知／權限狀態）；v1.3 完整備份／還原（ZIP＋可選 AES-256 加密、合併／覆蓋還原）、一鍵匯入日期範圍、批次刪除、學期資料夾、課表總覽置頂、安全與隱私說明。歷史版本見 [Releases](https://github.com/junjunsstudio/class-photo-organizer/releases)。

## 授權

[MIT License](LICENSE) © 2026 junjunsstudio
