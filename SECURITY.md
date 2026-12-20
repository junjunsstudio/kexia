# 安全政策 Security Policy

## 支援版本

只支援最新發布版本。請先更新到 [最新 Release](https://github.com/junjunsstudio/class-photo-organizer/releases/latest)
再確認問題是否仍存在；舊版本不另外修補。

| 版本 | 支援 |
| --- | --- |
| 最新 Release（v1.5.x） | ✅ |
| 更舊版本 | ❌ |

## 回報漏洞

- 一般問題與功能建議：開 [GitHub Issue](https://github.com/junjunsstudio/class-photo-organizer/issues)。
- 安全漏洞（例如資料可能被其他網站讀取、備份加密可被繞過）：
  請優先使用 GitHub 的私密回報功能
  （repo 頁面 **Security → Report a vulnerability**，若已啟用）；
  若該功能未啟用，請開 Issue 只寫「有安全問題想私下回報」，
  不要在公開 Issue 貼出可利用的細節，等維護者回覆後再私下提供。

## 回報時請注意

- **不要**在 Issue 或回報中貼出個人資料：真實課表照片、課堂照片、
  老師／同學姓名、學校與班級、備份檔、密碼或簽章金鑰。
  重現步驟請用示範資料或去識別化的描述。
- 請附上：App 版本（設定頁可見）、裝置與 Android／瀏覽器版本、
  重現步驟、預期與實際結果。截圖請先遮蔽個人資訊。
- 本 App 資料只存在裝置本機、沒有伺服器與帳號；
  若你懷疑照片被上傳，請一併說明判斷依據（例如網路流量紀錄），
  我們會優先查證。

## 下載完整性

APK 只從本 repo 的 GitHub Releases 下載。每個 Release 說明附 APK 的
SHA-256，安裝前可比對雜湊值確認檔案未被竄改。安裝時系統可能要求允許
「安裝未知應用程式」，Google Play 安全防護（Play Protect）也可能跳出掃描
或警示畫面（不同裝置畫面可能不同）；請確認下載來源與 SHA-256 後，
再決定是否繼續安裝。本 App 未經 Google 官方認證或背書。
