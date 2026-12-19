# NTUST 課程查詢 GPA 分佈

在台科大課程查詢網站（`querycourse.ntust.edu.tw`）直接顯示 [myNTUST](https://myntust.com) 的歷年成績分佈與平均 GPA。

## 功能特色

- **課程資訊視窗顯示歷年成績分佈**：打開「課程資訊」對話框時，自動顯示加權平均 GPA、各等第（`A+`～`X`）長條圖，以及多學期 GPA 趨勢折線圖。
- **統計摘要與圖表切換**：顯示 **A+**、**A 以上（A+/A/A-）**、**不及格（D/E/X）** 比例，並可一鍵切換長條圖的「人數 / 百分比」顯示（會記住偏好）。
- **可切換學期與同教師篩選**：點擊學期標籤即可檢視該學期的成績分佈與授課教師；若歷年有不同教師開課，會自動出現「僅看此教師」篩選標籤。
- **課程列表 GPA 欄、批次查詢與排序**：表格最左側新增「GPA」欄，支援單科點擊查詢、上方「整頁GPA」批次查詢（含進度顯示與停止按鈕），以及點擊表頭依平均 GPA 排序。
- **對話框與表格狀態同步**：在課程資訊視窗查完 GPA 後，表格對應列會同步更新；支援單科手動「重新整理」略過快取。
- **外語課程英文分級篩選**：在「外語課程」頁籤的「整頁GPA」右側新增 **全部 / 基礎 / 中階 / 進階** 篩選按鈕（依備註中的 `基礎模組`、`中階模組`、`進階模組` 精準篩選，不誤抓華語或日文課）；選取後會自動切換為顯示「全部」筆數並只對篩選後的課程執行「整頁GPA」。
- **班級課表常用條件記憶與一鍵帶入**：在班級課表「確定」右側新增「記住」按鈕，可儲存多組 **學院、系別、學制、年級**（不含學期），並與「整頁GPA」合併在同一排顯示；點擊標籤即可透過元件直接帶入並查詢，點標籤內的 `×` 可移除該組。
- **班級課表補上「大綱」按鈕**：僅在班級課表最右側加上「`⋯`」按鈕開啟課程資訊 / 課程大綱（登入後會自動補位對齊「大綱」欄，一般查詢頁面維持原本的原生「大綱」欄）。
- **雙資料來源模式**：
  - **免 API 跨分頁模式（預設）**：透過已登入的 `myntust.com` 分頁代抓資料（若尚未開啟會嘗試在背景自動開啟分頁），免申請 Token。
  - **官方 API Token 模式**：可於油猴選單設定 myNTUST API Token，未開分頁或未登入時自動改用官方 API，並支援 `429` 限流冷卻提示。
- **本地快取**：有資料的課程預設快取 7 天、無資料快取 1 天；可從擴充功能選單手動清除。

## 安裝方式

### 1. 先安裝瀏覽器腳本管理器（油猴）

請先依你使用的瀏覽器安裝 **Tampermonkey（篡改猴 / 油猴）**（或 Violentmonkey）：

- **Chrome / Edge / Brave**：至 Chrome 線上應用程式商店搜尋安裝 [Tampermonkey](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo)
- **Firefox**：至 Firefox Add-ons 搜尋安裝 [Tampermonkey](https://addons.mozilla.org/zh-TW/firefox/addon/tampermonkey/)
- **Safari**：至 App Store 安裝 Userscripts 或 Tampermonkey

> **Chrome / Edge 使用者提醒**：安裝 Tampermonkey 後，請到瀏覽器的「擴充功能管理」→ Tampermonkey 的「詳細資料」中，開啟 **允許存取檔案網址** 或瀏覽器要求的 **開發人員模式**（依瀏覽器版本而定，否則油猴可能無法執行腳本）。

### 2. 安裝本腳本

推薦從 **Greasy Fork** 安裝（支援自動同步更新）：

👉 **[從 Greasy Fork 安裝](https://greasyfork.org/zh-TW/scripts/611621-ntust-%E8%AA%B2%E7%A8%8B%E6%9F%A5%E8%A9%A2-gpa-%E5%88%86%E4%BD%88)**

或者直接從 GitHub Raw 連結安裝：

- [從 GitHub 安裝 ntust-gpa.user.js](https://raw.githubusercontent.com/Kaih1825/ntust-gpa-userscript/main/ntust-gpa.user.js)

Tampermonkey 會自動跳出安裝畫面，按下 **安裝** 即可，之後也會自動檢查更新。

## 使用說明

### 方式一：免 API 模式（推薦，最簡單）

1. 在瀏覽器開啟 [myNTUST](https://myntust.com) 並完成登入。
2. 前往 [台科大課程查詢系統](https://querycourse.ntust.edu.tw/)。
3. 在課程表格點擊左側 **GPA** 按鈕，或直接點開任意課程的 **課程資訊** 對話框，即可看到歷年成績分佈。

### 方式二：官方 API Token 模式

若不想開著 myNTUST 分頁，可以設定 API Token：

1. 從 myNTUST 首頁進入 API 頁面申請 Token（需先完成信箱與學號驗證；注意直接開 API 網址或重新整理可能會出現 404）。
2. 在台科大課程查詢頁面點開瀏覽器右上角的 **Tampermonkey 圖示**。
3. 點選 **設定 myNTUST API Token**，貼上你的 Token 後按下確定。

### 擴充功能選單選項

在 `querycourse.ntust.edu.tw` 點擊 Tampermonkey 圖示可以看到：

- **設定 myNTUST API Token**：新增、更新或清空（留空）API Token，並自動清除快取。
- **清除 GPA 快取**：手動清除所有已快取的歷年成績資料。

## 常見問題

- **顯示「myNTUST 尚未登入」怎麼辦？**  
  請開啟 [myNTUST](https://myntust.com) 登入後，回到課程查詢頁面點「重試」。
- **第一次查詢等比較久？**  
  若目前沒有開啟 myNTUST 分頁，腳本會嘗試在背景自動開啟一個分頁來取得資料，第一次載入會需要幾秒鐘；之後已有分頁或快取後就會快很多。
- **API 回傳 `429` 限流？**  
  myNTUST 官方 API 有限制請求頻率（每分鐘 120 次、每小時 600 次），請稍後再試或改用免 API 模式。

## 授權與免責聲明

- 本專案採用 [MIT License](LICENSE) 授權。
- 本腳本僅為便利查詢課程成績分佈之非官方工具，成績資料來源皆為 [myNTUST](https://myntust.com)，請遵守相關網站之使用規範與請求頻率限制。
