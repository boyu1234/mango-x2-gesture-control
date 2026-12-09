# Mango X2 Starter 手勢遙控（iPhone Bluefy + BLE）

使用 **iPhone / iPad 相機** 搭配免費 **Bluefy 瀏覽器**，在不需要 Mac、也不需付費 Apple 開發者帳號的情況下，透過 **MediaPipe 手勢辨識** 與 **Web Bluetooth** 直接無線控制 **Mango X2 Starter** 機器人車體。

## 專案檔案說明

- `index.html` / `style.css` / `app.js`：手機端單頁網頁 App（直接可部署到 GitHub Pages）。
- `firmware/main.py`：Mango X2 Starter 車體端 MicroPython 控制程式（使用板載 DRV8833 `GP8`–`GP11` 與 BT/BLE `UART0` `GP0/GP1`）。

---

## 手勢操作對照表（單手比數字）

| 手勢 | 動作 | 備註 |
| :--- | :--- | :--- |
| ✊ **0 指（握拳）** | 立即停止 (`S0`) | 0ms 零延遲急停 |
| ☝️ **1 指** | 前進 (`F1` / `F2`) | 需穩定維持約 0.18 秒避免換手勢誤衝 |
| ✌️ **2 指** | 後退 (`B1` / `B2`) | 同上 |
| 🤟 **3 指** | 原地左旋 (`L1` / `L2`) | 差速反轉 |
| 🖐️(收拇指) **4 指** | 原地右旋 (`R1` / `R2`) | 差速反轉 |
| 🖐️ **5 指（維持 0.6 秒）** | 切換 慢速(1) ↔ 快速(2) | 維持期間車體停下，切換後冷卻 1.5 秒 |

> **雙重防暴衝安全機制**：手離開畫面或辨識不清會立刻送出 `S0` 停車；若藍牙斷線或超過 **0.5 秒** 沒收到心跳指令，Mango X2 車端會自動觸發 Watchdog 急停。

---

## 步驟一：燒錄 Mango X2 車體端程式

1. 確認 Mango BLE 5.0 模組已插在 Mango X2 的 **BT/BLE 4Pin 擴充座（`GP0`/`GP1`）**。
2. **重要**：將 Mango X2 板子上的 **`SW3`（BT/BLE 電源開關）切到 ON**，確認藍牙模組指示燈亮起。
3. 用 USB 線連接電腦與 Mango X2，打開 **Thonny**（或 MangoBlock 切至 Python 模式）。
4. 開啟 `firmware/main.py`：
   - **建議先按執行（F5）測試**：此時 Thonny 下方 Shell 會印出 `[BOOT]` 與收到的 `[CMD] OK F1` 訊息，方便除錯。
   - **確認都正常後**：將 `firmware/main.py` 另存到 Raspberry Pi Pico 根目錄命名為 **`main.py`**，之後改插電池開機就會自動啟動。

---

## 步驟二：部署網頁到免費 GitHub Pages（取得 HTTPS 網址）

Bluefy 強制要求 **HTTPS** 才能同時開啟相機與 Web Bluetooth：

1. 在 [GitHub](https://github.com/) 建立一個新的 Public Repository（例如 `mango-x2-gesture`）。
2. 將本專案根目錄的 `index.html`、`style.css`、`app.js` 上傳（或用 `git push` 推送）到 `main` 分支根目錄。
3. 進入該 Repo 的 **Settings → Pages**：
   - **Source** 選擇 `Deploy from a branch`
   - **Branch** 選擇 `main`，資料夾選擇 `/ (root)`，按下 **Save**。
4. 等待約 1–2 分鐘，頁面會顯示你的專屬 HTTPS 網址：`https://<你的帳號>.github.io/mango-x2-gesture/`。

---

## 步驟三：在 iPhone 上實機驗證（建議照順序測）

1. 到 iOS App Store 下載免費的 **Bluefy – Web BLE Browser**。
2. 用 **Bluefy** 打開你的 GitHub Pages HTTPS 網址（可加入書籤，之後免開電腦就能用）。
3. **先測藍牙與馬達（免開相機）**：
   - 點右上角 **「連接藍牙」**，選擇你的 Mango BLE 模組。
   - 點右上角 **「偵錯」** 展開面板，確認「已偵測到的 GATT Services」有自動選到寫入通道。
   - 按住 **「手動遙控測試」** 的前進／後退／左旋／右旋鍵：
     - 如果 **BLE 連上了但 Thonny 沒印出 `[CMD]`**：把 `firmware/main.py` 頂部的 `UART_BAUDRATE` 從 `9600` 改成 `115200`（或 `38400`）重試。
     - 如果 **車子前進變後退、或左右輪反轉**：修改 `firmware/main.py` 頂部的 `INVERT_LEFT`、`INVERT_RIGHT` 或 `SWAP_LEFT_RIGHT`。
     - 如果 **慢速檔推不動輪子**：把 `SPEED_SLOW` 從 `48` 調高到 `55`–`60`。
4. **再開相機測試手勢**：
   - 點 **「啟動相機」**，允許相機權限（首次載入 MediaPipe 模型約需 3–8 秒）。
   - 如果 Bluefy 畫面 FPS 偏低（低於 10 FPS），點「偵錯」→ 把解析度改為 **`320 × 240`** 並關閉 **「顯示手部骨架」**。

---

## 常見問題排查

| 現象 | 可能原因與解法 |
| :--- | :--- |
| 找不到 Mango BLE 裝置 | 檢查 Mango X2 板上的 **`SW3` 電源開關**是否已打開，且沒有被其他手機（如 MangoBlock App）搶先連走。 |
| 連上藍牙後提示「找不到可存取的 Service」 | 點「偵錯」→ 在「自訂 Service UUID」填入你模組的 Service UUID（常見如 `0000ffe0-0000-1000-8000-00805f9b34fb` 或 `6e400001-b5a3-f393-e0a9-e50e24dcca9e`）後重連。 |
| 網頁打不開相機或提示不支援藍牙 | 必須使用 **Bluefy**（不可用 Safari）且網址必須是 **`https://`**。 |
| 單手舉 3 指 / 4 指時車子會先頓一下前進 | 網頁已內建 180ms 方向防抖；若動作較慢，可把 `app.js` 內的 `MOTION_DEBOUNCE_MS` 調高到 `250`。 |
