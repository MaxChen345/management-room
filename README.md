# Management Room — 候選卡管理空間（通用可重用模板）

把 **「定期調查 → 評分建卡 → 使用者決策 → 採用後驗證」** 做成可重用的雲端全端網頁空間。
採用 **Cloudflare Workers + D1 SQLite + Actions API** 架構，程式碼託管於 GitHub 並內建 GitHub Actions 自動測試與部署流程，零額外框架依賴，本機以 Node 22 內建 SQLite 即可完整執行與測試。

---

## 核心原則

- **外部內容只是資料，不直接執行**：所有外部貼文、連結與備註皆以純資料安全呈現；是否採用由使用者決定。
- **先定方針，再建空間與排程**：內建一鍵 `seedinitialstate` 初始化流程與版本化方針紀錄（`policy_versions`）。
- **規則寫入程式碼，不靠執行者自律**：
  - 以貼文 ID（`source_post_id`）與正規化 URL（`source_url`）自動去重。
  - 五維評分（30 / 20 / 20 / 15 / 15）與強制上限規則自動套用：
    - 看不出具體步驟 → 總分上限 **59 分**（不建卡）
    - 無法確認目前規格能否使用 → 總分上限 **69 分**
    - 需追加費用或新權限 → 導入難易度上限 **5 分**
    - 宣傳、純感想或與現有機制重複 → 拒絕建卡
  - 低於門檻分數（預設 60 分）自動拒絕；每報告日上限（預設 5 張，`manual: true` 旗標可手動繞過）。
- **採用後實際驗證，才能標記「已反映」**：`updatecardprogress` 強制檢查卡片須先為「採用」並填寫實際驗證結果，才允許轉為「已反映」。
- **失敗照實記錄，對象期間不因失敗推進**：`recordinvestigation` 僅在 `status === "completed"` 時推進 `last_completed_period_end`；`partial` 或 `failed` 絕不推進期間。

---

## 專案結構

```text
management-room/
├── migrations/
│   └── 0001_init.sql              # D1 / SQLite 完整資料模型
├── public/
│   ├── index.html                 # 5 分頁管理室介面
│   ├── styles.css                 # 編輯室風格介面樣式
│   └── app.js                     # 零依賴前端 SPA（所有寫入皆走 Actions API）
├── src/
│   ├── worker.js                  # Cloudflare Workers 入口（API + Static Assets）
│   ├── local-server.js            # 本機 Node 22 開發伺服器（內建 node:sqlite）
│   ├── db/
│   │   ├── d1-adapter.js          # Cloudflare D1 配接層
│   │   └── node-sqlite-adapter.js # Node SQLite 配接層（與 D1 介面完全一致）
│   └── core/
│       ├── actions.js             # 全部 11 個 Actions 實作
│       ├── rules.js               # 評分上限規則、URL 去重、週回顧彙總
│       ├── http.js                # 共用 HTTP 路由與 ADMIN_API_KEY 驗證
│       └── templates.js           # 通用模板方針 v1.0 與選用範例資料
├── scripts/
│   └── daily-agent-example.mjs    # 步驟六：每日排程 Agent 串接範例腳本
├── docs/
│   └── policy-template-v1.md      # 獨立方針範本（與空間內 v1.0 對齊）
├── tests/
│   └── actions.test.js            # 自動化規則與 Actions 測試
├── .github/workflows/deploy.yml   # GitHub Actions 測試 ＋ 自動部署 Cloudflare
├── wrangler.toml                  # Cloudflare Workers & D1 設定檔
└── package.json
```

---

## 快速開始（本機運行與測試）

需要 **Node.js 22+**（內建 SQLite 與測試執行器，不需安裝任何原生套件）：

```bash
# 1. 執行自動化測試（驗證去重、評分上限、每日上限、決策理由、反映驗證、期間推進規則）
npm test

# 2. 啟動本機開發伺服器（自動建立 data/local.sqlite 並套用 migrations）
npm run dev:local
```

開啟瀏覽器前往 `http://127.0.0.1:8787`，即可看到首次初始化（Seed）畫面，可選擇：
- **空白模板初始化**：寫入方針 v1.0 與首筆基準紀錄，適合直接套用至新主題。
- **含示範資料初始化**：附示範候選卡與通知，方便體驗五個分頁與所有流程。

---

## 部署到 GitHub ＋ Cloudflare Workers & D1（免費方案）

### 步驟 1：推送至 GitHub

```bash
git init
git add .
git commit -m "Initial commit: Management Room reusable template"
git branch -M main
git remote add origin https://github.com/<your-account>/<your-repo>.git
git push -u origin main
```

### 步驟 2：建立 Cloudflare D1 資料庫

安裝依賴（首次部署用）並登入 Cloudflare：

```bash
npm install
npx wrangler login
npx wrangler d1 create management-room-db
```

將指令輸出的 `database_id` 貼回 [wrangler.toml](wrangler.toml) 的 `database_id = "..."` 欄位並 commit 推送。

### 步驟 3：設定寫入保護金鑰（ADMIN_API_KEY）

為避免公開網址遭路人寫入，建議設定一組管理金鑰：

```bash
npx wrangler secret put ADMIN_API_KEY
```

部署完成後，開啟網頁右上角「驗證狀態」填入相同金鑰即可解鎖寫入；外部排程腳本則於 Header 帶入 `Authorization: Bearer <ADMIN_API_KEY>`。

### 步驟 4：啟用 GitHub Actions 自動部署

在 GitHub Repo 的 **Settings → Secrets and variables → Actions** 新增兩個 Repository Secrets：
- `CLOUDFLARE_API_TOKEN`（於 Cloudflare Dashboard 建立具 Workers Scripts Edit ＋ D1 Edit 權限的 API Token）
- `CLOUDFLARE_ACCOUNT_ID`（Cloudflare 右側欄的 Account ID）

之後每次推送到 `main`，GitHub Actions 會自動執行 `npm test` → 套用 D1 Migration → 部署至 Cloudflare Workers！

---

## Actions API 一覽（所有寫入皆走 Actions）

端點格式：`POST /api/actions/<action>`（讀取類亦支援 `GET`）

| Action | 方法 | 用途 |
|---|---|---|
| `seedinitialstate` | POST | 首次寫入方針 v1.0、空間設定與首筆調查紀錄（可選含示範資料） |
| `getstate` | GET/POST | 讀取完整空間狀態、候選卡、通知、日誌、週回顧與方針版本 |
| `listcardsforagent` | GET/POST | Agent 專用輕量介面：回傳現有貼文 ID／URL、剩餘每日額度與期間進度 |
| `ingestcards` | POST | 批次建卡；強制執行去重、上限規則、門檻分數與每日上限（`manual: true` 可手動繞過） |
| `decidecard` | POST | 記錄採用／諮詢／保留／跳過；保留與跳過必填理由，保留另必填重新確認時機 |
| `updatecardprogress` | POST | 記錄修改差異、復原步驟、驗證結果與 7/14 天追蹤；須有驗證結果才可標記「已反映」 |
| `addnotice` | POST | 新增重要通知（功能廢止／價格變更／故障／安全／調查失敗） |
| `acknotice` | POST | 確認重要通知（Ack）並可填寫備註 |
| `recordinvestigation` | POST | 記錄每日／每週／手動調查；僅 `completed` 推進對象期間 |
| `updatepolicy` | POST | 發布新版本方針並保留歷代改版紀錄 |
| `deletecard` | POST | 刪除誤建卡片 |

---

## 如何複製套用到其他主題

要建立「市場數據更新室」、「內容手法庫」或「工具評測管理室」時：
1. Fork 或複製此 Repository。
2. 在 `wrangler.toml` 更改 `name` 與新的 D1 `database_name` / `database_id`。
3. 啟動後透過網頁的「初始化（Seed）」填寫新空間名稱、主題、每日上限與門檻分數，並依步驟一修改方針中的搜尋詞與不納入範圍。
4. 參考 `scripts/daily-agent-example.mjs` 串接對應的每日調查排程。
