import {
  FilesetResolver,
  HandLandmarker,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

// ==================== Configuration ====================
const MEDIAPIPE_WASM_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
const HAND_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

// Common BLE UART services (HM-10 / JDY / Nordic NUS / ISSC / FFF0)
const KNOWN_UART_SERVICES = [
  "0000ffe0-0000-1000-8000-00805f9b34fb", // HM-10 / CC254x / JDY-08/10/23
  "6e400001-b5a3-f393-e0a9-e50e24dcca9e", // Nordic UART Service (NUS)
  "0000fff0-0000-1000-8000-00805f9b34fb", // Common BLE transparent serial
  "0000ff00-0000-1000-8000-00805f9b34fb", // Alternate transparent serial
  "49535343-fe7d-4ae5-8fa9-9fafd205e455", // Microchip / ISSC Transparent UART
];

const PREFERRED_WRITE_CHARS = [
  "0000ffe1-0000-1000-8000-00805f9b34fb", // HM-10 TX/RX
  "6e400002-b5a3-f393-e0a9-e50e24dcca9e", // NUS RX (write to device)
  "0000fff2-0000-1000-8000-00805f9b34fb",
  "0000fff1-0000-1000-8000-00805f9b34fb",
  "49535343-8841-43f4-a8d4-ecbe34729bb3",
];

const MOTION_DEBOUNCE_MS = 180;      // Debounce 1-4 finger motion transitions
const SPEED_HOLD_MS = 600;           // Hold 5 fingers for 0.6s to toggle speed
const SPEED_COOLDOWN_MS = 1500;      // Cooldown after speed toggle
const HEARTBEAT_MS = 150;            // Keep car-side 500ms watchdog alive

const CMD_LABELS = {
  S: "停止",
  F: "前進",
  B: "後退",
  L: "原地左旋",
  R: "原地右旋",
};

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

// ==================== DOM References ====================
const el = {
  bleDot: document.getElementById("bleDot"),
  bleStatusText: document.getElementById("bleStatusText"),
  btnBleConnect: document.getElementById("btnBleConnect"),
  btnDebugToggle: document.getElementById("btnDebugToggle"),
  cameraStage: document.getElementById("cameraStage"),
  webcam: document.getElementById("webcam"),
  overlay: document.getElementById("overlay"),
  hudCmd: document.getElementById("hudCmd"),
  hudSpeed: document.getElementById("hudSpeed"),
  hudFingers: document.getElementById("hudFingers"),
  hudFps: document.getElementById("hudFps"),
  holdBarWrap: document.getElementById("holdBarWrap"),
  holdBarFill: document.getElementById("holdBarFill"),
  cameraPlaceholder: document.getElementById("cameraPlaceholder"),
  cameraHint: document.getElementById("cameraHint"),
  estopBanner: document.getElementById("estopBanner"),
  btnCameraToggle: document.getElementById("btnCameraToggle"),
  btnFlipCamera: document.getElementById("btnFlipCamera"),
  btnSpeedToggle: document.getElementById("btnSpeedToggle"),
  btnEstop: document.getElementById("btnEstop"),
  trimBadge: document.getElementById("trimBadge"),
  rngTrim: document.getElementById("rngTrim"),
  btnTrimReset: document.getElementById("btnTrimReset"),
  btnTrimTest: document.getElementById("btnTrimTest"),
  trimDeltaButtons: Array.from(document.querySelectorAll("[data-trim-delta]")),
  debugPanel: document.getElementById("debugPanel"),
  lastTxChip: document.getElementById("lastTxChip"),
  chkSkeleton: document.getElementById("chkSkeleton"),
  selResolution: document.getElementById("selResolution"),
  inpCustomService: document.getElementById("inpCustomService"),
  selCharacteristic: document.getElementById("selCharacteristic"),
  gattList: document.getElementById("gattList"),
  logBox: document.getElementById("logBox"),
  btnClearLog: document.getElementById("btnClearLog"),
  legendItems: Array.from(document.querySelectorAll(".legend-item")),
  dpadButtons: Array.from(document.querySelectorAll(".dpad-btn")),
};

const ctx = el.overlay.getContext("2d");

// ==================== App State ====================
const state = {
  // BLE
  device: null,
  server: null,
  writableChars: [], // { uuid, serviceUuid, char, props }
  activeChar: null,
  bleConnected: false,
  isWriting: false,
  pendingPayload: null,
  pendingTrimPayload: null,
  lastTxText: "-",

  // Camera & MediaPipe
  handLandmarker: null,
  modelLoading: false,
  cameraRunning: false,
  facingMode: "user", // "user" | "environment"
  stream: null,
  rafId: null,
  lastVideoTime: -1,
  fpsFrames: 0,
  fpsLastTs: performance.now(),

  // Control State Machine
  speedLevel: 1, // 1 = Slow, 2 = Fast
  straightTrim: 0, // -60 (left) .. +60 (right; fixes drifting left)
  trimTestTimer: null,
  estopLocked: false,
  manualCmd: null, // Overrides gesture when holding manual dpad button
  activeCmd: "S",  // S | F | B | L | R
  candidateCmd: "S",
  candidateSince: 0,
  speedHoldSince: null,
  speedCooldownUntil: 0,
};

// Restore saved custom service UUID and straight trim if any
try {
  const savedSvc = localStorage.getItem("mango_custom_service_uuid");
  if (savedSvc) el.inpCustomService.value = savedSvc;
  const savedTrim = Number(localStorage.getItem("mango_straight_trim"));
  if (!Number.isNaN(savedTrim)) {
    state.straightTrim = Math.max(-60, Math.min(60, Math.round(savedTrim)));
  }
} catch (_) {
  // Ignore storage restrictions
}

// ==================== Logging Utility ====================
function log(msg) {
  const now = new Date();
  const ts = now.toTimeString().slice(0, 8);
  const line = `[${ts}] ${msg}`;
  console.log(line);
  el.logBox.textContent = (el.logBox.textContent + "\n" + line).trim().slice(-4000);
  el.logBox.scrollTop = el.logBox.scrollHeight;
}

// ==================== Geometry & Finger Counting ====================
function dist2D(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.hypot(dx, dy);
}

function jointAngleDeg(a, b, c) {
  const v1x = a.x - b.x;
  const v1y = a.y - b.y;
  const v2x = c.x - b.x;
  const v2y = c.y - b.y;
  const mag = Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y);
  if (mag < 1e-6) return 0;
  const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / mag));
  return (Math.acos(cos) * 180) / Math.PI;
}

/**
 * Rotation-, handedness-, and mirror-invariant finger counter (0..5).
 * Returns { total, thumb, index, middle, ring, pinky }.
 */
function countExtendedFingers(lm) {
  const wrist = lm[0];
  const palmSize = Math.max(dist2D(wrist, lm[9]), 1e-4);

  const isNonThumbExtended = (mcpIdx, pipIdx, tipIdx) => {
    const dTip = dist2D(wrist, lm[tipIdx]);
    const dPip = dist2D(wrist, lm[pipIdx]);
    const angle = jointAngleDeg(lm[mcpIdx], lm[pipIdx], lm[tipIdx]);
    return dTip > dPip * 1.1 && angle > 125;
  };

  const index = isNonThumbExtended(5, 6, 8);
  const middle = isNonThumbExtended(9, 10, 12);
  const ring = isNonThumbExtended(13, 14, 16);
  const pinky = isNonThumbExtended(17, 18, 20);

  // Thumb check: tip stretches away from pinky base AND away from index base
  const dTipPinky = dist2D(lm[4], lm[17]);
  const dIpPinky = dist2D(lm[3], lm[17]);
  const dTipIndexMcp = dist2D(lm[4], lm[5]);
  const thumbAngle = jointAngleDeg(lm[2], lm[3], lm[4]);
  const thumb =
    dTipPinky > dIpPinky * 1.07 &&
    dTipIndexMcp > palmSize * 0.42 &&
    thumbAngle > 125;

  const total =
    (thumb ? 1 : 0) +
    (index ? 1 : 0) +
    (middle ? 1 : 0) +
    (ring ? 1 : 0) +
    (pinky ? 1 : 0);

  return { total, thumb, index, middle, ring, pinky };
}

/**
 * Maps finger count to raw gesture token:
 * S (0 or thumb-only), F (1), B (2), L (3), R (4), SPEED (5)
 */
function classifyRawGesture(fingers) {
  const { total, thumb } = fingers;
  if (total === 0) return "S";
  // Guard against a loose fist where only the thumb sticks out slightly
  if (total === 1 && thumb) return "S";
  if (total === 1) return "F";
  if (total === 2) return "B";
  if (total === 3) return "L";
  if (total === 4) return "R";
  if (total === 5) return "SPEED";
  return "S";
}

// ==================== Control State Machine ====================
function setActiveCmd(nextCmd, immediate = false) {
  if (state.activeCmd !== nextCmd) {
    state.activeCmd = nextCmd;
    updateControlHUD();
    if (immediate) {
      sendCurrentCommandNow();
    }
  }
}

function toggleSpeedLevel(sourceLabel) {
  state.speedLevel = state.speedLevel === 1 ? 2 : 1;
  if (navigator.vibrate) {
    try {
      navigator.vibrate(state.speedLevel === 2 ? [45, 35, 45] : 40);
    } catch (_) {
      // Ignore if unsupported
    }
  }
  log(`速度切換為：${state.speedLevel === 1 ? "慢速 (1)" : "快速 (2)"}（來源：${sourceLabel}）`);
  updateControlHUD();
  sendCurrentCommandNow();
}

function processGestureToken(token, fingerDisplay, now) {
  el.hudFingers.textContent = `手指: ${fingerDisplay}`;

  if (state.estopLocked || state.manualCmd !== null) {
    el.holdBarWrap.hidden = true;
    state.speedHoldSince = null;
    return;
  }

  // Handle 5-finger speed toggle (car stops immediately while holding)
  if (token === "SPEED") {
    state.candidateCmd = "S";
    setActiveCmd("S", true);
    highlightLegend("SPEED");

    if (now < state.speedCooldownUntil) {
      el.holdBarWrap.hidden = true;
      state.speedHoldSince = null;
      return;
    }

    if (state.speedHoldSince === null) {
      state.speedHoldSince = now;
    }

    const elapsed = now - state.speedHoldSince;
    const pct = Math.min(100, (elapsed / SPEED_HOLD_MS) * 100);
    el.holdBarWrap.hidden = false;
    el.holdBarFill.style.width = `${pct}%`;

    if (elapsed >= SPEED_HOLD_MS) {
      state.speedHoldSince = null;
      state.speedCooldownUntil = now + SPEED_COOLDOWN_MS;
      el.holdBarWrap.hidden = true;
      toggleSpeedLevel("5 指手勢");
    }
    return;
  }

  // Not holding 5 fingers -> hide speed progress bar
  state.speedHoldSince = null;
  el.holdBarWrap.hidden = true;

  // Immediate STOP on fist or lost hand (0ms latency!)
  if (token === "S") {
    state.candidateCmd = "S";
    state.candidateSince = now;
    setActiveCmd("S", true);
    highlightLegend("S");
    return;
  }

  // Debounce motion commands (F / B / L / R) to prevent transitional false triggers
  if (token !== state.candidateCmd) {
    state.candidateCmd = token;
    state.candidateSince = now;
    return;
  }

  if (now - state.candidateSince >= MOTION_DEBOUNCE_MS) {
    setActiveCmd(token, true);
    highlightLegend(token);
  }
}

function highlightLegend(token) {
  for (const item of el.legendItems) {
    item.classList.toggle("active", item.dataset.cmd === token);
  }
}

function getEffectivePayload() {
  if (state.estopLocked) return "S0\n";
  const cmd = state.manualCmd !== null ? state.manualCmd : state.activeCmd;
  if (cmd === "S") return "S0\n";
  return `${cmd}${state.speedLevel}\n`;
}

function updateControlHUD() {
  const effectiveCmd = state.estopLocked
    ? "S"
    : state.manualCmd !== null
    ? state.manualCmd
    : state.activeCmd;

  const modePrefix = state.manualCmd !== null ? "[手動] " : "";
  el.hudCmd.textContent = `${modePrefix}${CMD_LABELS[effectiveCmd] || effectiveCmd}`;
  el.hudCmd.classList.toggle("active-move", effectiveCmd !== "S");
  el.hudCmd.classList.toggle("active-stop", effectiveCmd === "S");

  const isFast = state.speedLevel === 2;
  el.hudSpeed.textContent = isFast ? "快速 (2)" : "慢速 (1)";
  el.hudSpeed.classList.toggle("fast", isFast);
  el.btnSpeedToggle.textContent = isFast ? "速度: 快速" : "速度: 慢速";

  el.estopBanner.hidden = !state.estopLocked;
  el.btnEstop.classList.toggle("locked", state.estopLocked);
  el.btnEstop.textContent = state.estopLocked ? "✅ 解除緊急停止" : "⛔ 緊急停止";
}

// ==================== Web Bluetooth Engine ====================
function updateBleUI(status, text) {
  el.bleDot.classList.remove("connected", "connecting");
  if (status === "connected") {
    el.bleDot.classList.add("connected");
    el.btnBleConnect.textContent = "中斷藍牙";
  } else if (status === "connecting") {
    el.bleDot.classList.add("connecting");
    el.btnBleConnect.textContent = "連線中…";
  } else {
    el.btnBleConnect.textContent = "連接藍牙";
  }
  el.bleStatusText.textContent = text;
}

function formatProps(props) {
  const list = [];
  if (props.read) list.push("R");
  if (props.write) list.push("W");
  if (props.writeWithoutResponse) list.push("WNR");
  if (props.notify) list.push("N");
  if (props.indicate) list.push("I");
  return list.join("/") || "-";
}

async function connectBLE() {
  if (!navigator.bluetooth) {
    const msg =
      "此瀏覽器不支援 Web Bluetooth！請使用 iOS 免費 Bluefy 瀏覽器（並透過 HTTPS 網址開啟）。";
    alert(msg);
    log(msg);
    return;
  }

  // Disconnect if already connected
  if (state.bleConnected && state.device?.gatt?.connected) {
    try {
      await queueBleWrite("S0\n");
    } catch (_) {
      // Ignore write error while disconnecting
    }
    state.device.gatt.disconnect();
    return;
  }

  const optionalServices = [...KNOWN_UART_SERVICES];
  const customUuid = el.inpCustomService.value.trim().toLowerCase();
  if (customUuid) {
    if (!optionalServices.includes(customUuid)) {
      optionalServices.unshift(customUuid);
    }
    try {
      localStorage.setItem("mango_custom_service_uuid", customUuid);
    } catch (_) {
      // Ignore
    }
  }

  try {
    updateBleUI("connecting", "掃描附近 BLE 裝置…");
    log("開始掃描 BLE 裝置（請選擇 Mango BLE 模組）…");

    const device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices,
    });

    state.device = device;
    device.addEventListener("gattserverdisconnected", onBleDisconnected);

    updateBleUI("connecting", `連線至 ${device.name || "未命名裝置"}…`);
    log(`已選擇裝置：${device.name || "(無名稱)"} (${device.id})`);

    const server = await device.gatt.connect();
    state.server = server;

    await discoverGattAndSelectChar(server);

    state.bleConnected = true;
    updateBleUI("connected", device.name || "已連線 Mango BLE");
    log("BLE 連線完成，開始同步直行校正並發送安全心跳（150ms）");
    syncTrimToCar();
    sendCurrentCommandNow();
  } catch (err) {
    log(`BLE 連線取消或失敗：${err.message || err}`);
    updateBleUI("disconnected", "未連線藍牙");
  }
}

async function discoverGattAndSelectChar(server) {
  state.writableChars = [];
  state.activeChar = null;
  const summaryLines = [];

  let services = [];
  try {
    services = await server.getPrimaryServices();
  } catch (err) {
    log(`getPrimaryServices() 受限，改逐一嘗試常見 UART Service… (${err.message})`);
    for (const uuid of KNOWN_UART_SERVICES) {
      try {
        const svc = await server.getPrimaryService(uuid);
        services.push(svc);
      } catch (_) {
        // Service not present on this module
      }
    }
  }

  if (services.length === 0) {
    el.gattList.textContent =
      "找不到可存取的 GATT Service。請在上方「自訂 Service UUID」填入模組的 Service UUID 後重新連線。";
    throw new Error("找不到任何可用的 BLE Service");
  }

  for (const svc of services) {
    summaryLines.push(`Service: ${svc.uuid}`);
    let chars = [];
    try {
      chars = await svc.getCharacteristics();
    } catch (err) {
      summaryLines.push(`  (無法讀取 Characteristics: ${err.message})`);
      continue;
    }

    for (const ch of chars) {
      const propStr = formatProps(ch.properties);
      summaryLines.push(`  └─ Char: ${ch.uuid} [${propStr}]`);

      if (ch.properties.write || ch.properties.writeWithoutResponse) {
        state.writableChars.push({
          uuid: ch.uuid.toLowerCase(),
          serviceUuid: svc.uuid.toLowerCase(),
          char: ch,
          props: propStr,
        });
      }

      // Subscribe to notifications to see echoes from Mango X2
      if (ch.properties.notify || ch.properties.indicate) {
        try {
          await ch.startNotifications();
          ch.addEventListener("characteristicvaluechanged", (e) => {
            const text = new TextDecoder().decode(e.target.value).trim();
            if (text) log(`RX ◀ ${text}`);
          });
        } catch (err) {
          log(`訂閱 Notify (${ch.uuid.slice(0, 8)}) 略過：${err.message}`);
        }
      }
    }
  }

  el.gattList.textContent = summaryLines.join("\n");
  populateCharacteristicDropdown();

  if (!state.activeChar) {
    throw new Error("找到 Service，但沒有任何可寫入 (Write / WNR) 的 Characteristic");
  }
}

function populateCharacteristicDropdown() {
  el.selCharacteristic.innerHTML = "";

  if (state.writableChars.length === 0) {
    el.selCharacteristic.disabled = true;
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "找不到可寫入通道";
    el.selCharacteristic.appendChild(opt);
    return;
  }

  // Pick best match from preferred UUID list, otherwise first writable
  let bestIdx = 0;
  for (const pref of PREFERRED_WRITE_CHARS) {
    const idx = state.writableChars.findIndex((c) => c.uuid === pref);
    if (idx !== -1) {
      bestIdx = idx;
      break;
    }
  }

  state.writableChars.forEach((item, idx) => {
    const opt = document.createElement("option");
    opt.value = String(idx);
    opt.textContent = `${item.uuid} [${item.props}]`;
    if (idx === bestIdx) opt.selected = true;
    el.selCharacteristic.appendChild(opt);
  });

  el.selCharacteristic.disabled = false;
  state.activeChar = state.writableChars[bestIdx].char;
  log(`自動選用寫入通道：${state.writableChars[bestIdx].uuid} [${state.writableChars[bestIdx].props}]`);
}

function onBleDisconnected() {
  stopTrimTest();
  state.bleConnected = false;
  state.activeChar = null;
  state.isWriting = false;
  state.pendingPayload = null;
  state.pendingTrimPayload = null;
  el.selCharacteristic.disabled = true;
  updateBleUI("disconnected", "藍牙已中斷（車端將自動急停）");
  log("BLE 已斷線");
}

const textEncoder = new TextEncoder();

async function queueBleWrite(payload, isTrim = false) {
  if (!state.bleConnected || !state.activeChar) return;

  if (state.isWriting) {
    if (isTrim) {
      state.pendingTrimPayload = payload;
    } else {
      // Keep only the latest motion command to avoid stale backlog
      state.pendingPayload = payload;
    }
    return;
  }

  state.isWriting = true;
  let current = payload;

  try {
    while (current && state.bleConnected && state.activeChar) {
      const bytes = textEncoder.encode(current);
      const ch = state.activeChar;

      if (ch.properties.writeWithoutResponse && ch.writeValueWithoutResponse) {
        await ch.writeValueWithoutResponse(bytes);
      } else if (ch.writeValueWithResponse) {
        await ch.writeValueWithResponse(bytes);
      } else {
        await ch.writeValue(bytes);
      }

      const clean = current.trim();
      if (clean !== state.lastTxText) {
        state.lastTxText = clean;
        el.lastTxChip.textContent = `TX: ${clean}`;
      }

      // Always flush pending trim command before next motion heartbeat
      if (state.pendingTrimPayload) {
        current = state.pendingTrimPayload;
        state.pendingTrimPayload = null;
      } else {
        current = state.pendingPayload;
        state.pendingPayload = null;
      }
    }
  } catch (err) {
    log(`BLE 寫入失敗：${err.message || err}`);
  } finally {
    state.isWriting = false;
  }
}

function sendCurrentCommandNow() {
  const payload = getEffectivePayload();
  queueBleWrite(payload, false);
}

// ==================== Straight-Line Trim Calibration ====================
function updateTrimUI() {
  const v = state.straightTrim;
  el.rngTrim.value = String(v);
  if (v === 0) {
    el.trimBadge.textContent = "置中 0%";
  } else if (v > 0) {
    el.trimBadge.textContent = `往右修 +${v}%`;
  } else {
    el.trimBadge.textContent = `往左修 ${v}%`;
  }
}

function syncTrimToCar() {
  if (!state.bleConnected) return;
  const cmd = `T${state.straightTrim}\n`;
  queueBleWrite(cmd, true);
}

function setStraightTrim(nextVal, logChange = true) {
  const clamped = Math.max(-60, Math.min(60, Math.round(nextVal)));
  if (clamped === state.straightTrim) {
    updateTrimUI();
    return;
  }
  state.straightTrim = clamped;
  try {
    localStorage.setItem("mango_straight_trim", String(clamped));
  } catch (_) {
    // Ignore storage restrictions
  }
  updateTrimUI();
  syncTrimToCar();
  if (logChange) {
    log(`直行校正更新為：${clamped > 0 ? `+${clamped}%（往右修）` : clamped < 0 ? `${clamped}%（往左修）` : "0%（置中）"}`);
  }
}

function stopTrimTest() {
  if (state.trimTestTimer) {
    clearTimeout(state.trimTestTimer);
    state.trimTestTimer = null;
  }
  el.btnTrimTest.textContent = "▶ 測試直行 1.5 秒（驗證是否走直）";
  if (state.manualCmd === "F") {
    state.manualCmd = null;
    setActiveCmd("S", true);
    updateControlHUD();
    sendCurrentCommandNow();
  }
}

function startTrimTest() {
  if (state.estopLocked) {
    alert("目前處於緊急停止鎖定狀態，請先解除急停再測試。");
    return;
  }
  if (!state.bleConnected) {
    alert("請先點右上角「連接藍牙」連上 Mango X2！");
    return;
  }
  if (state.trimTestTimer) {
    stopTrimTest();
    return;
  }
  syncTrimToCar();
  state.manualCmd = "F";
  el.btnTrimTest.textContent = "■ 測試中…（點擊立刻停止）";
  updateControlHUD();
  sendCurrentCommandNow();
  log(`開始直行校正測試 1.5 秒（速度檔 ${state.speedLevel}，校正 ${state.straightTrim}%）`);
  state.trimTestTimer = setTimeout(() => {
    stopTrimTest();
    log("直行校正測試結束，已自動煞停");
  }, 1500);
}

// Heartbeat timer keeps Mango X2's 500ms watchdog alive
setInterval(() => {
  if (state.bleConnected) {
    sendCurrentCommandNow();
  }
}, HEARTBEAT_MS);

// ==================== MediaPipe & Camera Engine ====================
async function ensureHandLandmarker() {
  if (state.handLandmarker) return state.handLandmarker;
  if (state.modelLoading) return null;

  state.modelLoading = true;
  el.cameraHint.textContent = "首次載入手勢辨識模型中（約 3–8 秒）…";
  log("正在載入 MediaPipe Hand Landmarker 模型…");

  try {
    const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);
    try {
      state.handLandmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: HAND_MODEL_URL,
          delegate: "GPU",
        },
        runningMode: "VIDEO",
        numHands: 1,
        minHandDetectionConfidence: 0.6,
        minHandPresenceConfidence: 0.6,
        minTrackingConfidence: 0.5,
      });
      log("手勢模型載入完成（GPU 加速）");
    } catch (gpuErr) {
      log(`GPU delegate 失敗，改用 CPU fallback：${gpuErr.message}`);
      state.handLandmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: HAND_MODEL_URL,
          delegate: "CPU",
        },
        runningMode: "VIDEO",
        numHands: 1,
        minHandDetectionConfidence: 0.6,
        minHandPresenceConfidence: 0.6,
        minTrackingConfidence: 0.5,
      });
      log("手勢模型載入完成（CPU 模式）");
    }
    return state.handLandmarker;
  } finally {
    state.modelLoading = false;
  }
}

function getSelectedResolution() {
  const [w, h] = el.selResolution.value.split("x").map(Number);
  return { width: w || 480, height: h || 360 };
}

async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const msg = "無法存取相機！請確認使用 HTTPS 網址並允許相機權限。";
    alert(msg);
    log(msg);
    return;
  }

  el.btnCameraToggle.disabled = true;
  try {
    await ensureHandLandmarker();
    stopCameraStreamOnly();

    const { width, height } = getSelectedResolution();
    el.cameraHint.textContent = "正在開啟相機…";

    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: state.facingMode },
        width: { ideal: width },
        height: { ideal: height },
      },
      audio: false,
    });

    state.stream = stream;
    el.webcam.srcObject = stream;
    await el.webcam.play();

    el.overlay.width = el.webcam.videoWidth || width;
    el.overlay.height = el.webcam.videoHeight || height;

    el.cameraStage.classList.toggle("mirrored", state.facingMode === "user");
    el.cameraPlaceholder.hidden = true;
    state.cameraRunning = true;
    state.lastVideoTime = -1;
    el.btnCameraToggle.textContent = "關閉相機";
    el.btnFlipCamera.disabled = false;

    log(
      `相機已啟動（${state.facingMode === "user" ? "前鏡頭" : "後鏡頭"} ${el.overlay.width}×${el.overlay.height}）`
    );
    predictLoop();
  } catch (err) {
    log(`啟動相機失敗：${err.message || err}`);
    el.cameraHint.textContent = `啟動相機失敗：${err.message || err}`;
    el.cameraPlaceholder.hidden = false;
  } finally {
    el.btnCameraToggle.disabled = false;
  }
}

function stopCameraStreamOnly() {
  if (state.rafId) {
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
  if (state.stream) {
    state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
  }
  el.webcam.srcObject = null;
}

function stopCamera() {
  stopCameraStreamOnly();
  state.cameraRunning = false;
  el.cameraPlaceholder.hidden = false;
  el.cameraHint.textContent = "相機已關閉（車體已安全停止）";
  el.btnCameraToggle.textContent = "啟動相機";
  el.btnFlipCamera.disabled = true;
  el.hudFps.textContent = "FPS: -";
  el.hudFingers.textContent = "手指: -";
  el.holdBarWrap.hidden = true;
  ctx.clearRect(0, 0, el.overlay.width, el.overlay.height);

  // Failsafe: immediately stop car when camera stops
  setActiveCmd("S", true);
  highlightLegend("S");
}

function drawHandSkeleton(landmarks) {
  const w = el.overlay.width;
  const h = el.overlay.height;

  ctx.strokeStyle = "#38bdf8";
  ctx.lineWidth = 3;
  ctx.beginPath();
  for (const [i, j] of HAND_CONNECTIONS) {
    const a = landmarks[i];
    const b = landmarks[j];
    ctx.moveTo(a.x * w, a.y * h);
    ctx.lineTo(b.x * w, b.y * h);
  }
  ctx.stroke();

  for (let i = 0; i < landmarks.length; i++) {
    const pt = landmarks[i];
    const isTip = i === 4 || i === 8 || i === 12 || i === 16 || i === 20;
    ctx.fillStyle = isTip ? "#fbbf24" : "#f8fafc";
    ctx.beginPath();
    ctx.arc(pt.x * w, pt.y * h, isTip ? 5 : 3, 0, Math.PI * 2);
    ctx.fill();
  }
}

function predictLoop() {
  if (!state.cameraRunning) return;

  const video = el.webcam;
  const now = performance.now();

  if (video.readyState >= 2 && video.currentTime !== state.lastVideoTime) {
    state.lastVideoTime = video.currentTime;

    if (
      video.videoWidth &&
      (el.overlay.width !== video.videoWidth || el.overlay.height !== video.videoHeight)
    ) {
      el.overlay.width = video.videoWidth;
      el.overlay.height = video.videoHeight;
    }

    ctx.clearRect(0, 0, el.overlay.width, el.overlay.height);

    try {
      const result = state.handLandmarker.detectForVideo(video, now);
      if (result.landmarks && result.landmarks.length > 0) {
        const lm = result.landmarks[0];
        if (el.chkSkeleton.checked) {
          drawHandSkeleton(lm);
        }
        const fingers = countExtendedFingers(lm);
        const token = classifyRawGesture(fingers);
        processGestureToken(token, `${fingers.total}`, now);
      } else {
        // Failsafe: hand left frame -> immediate STOP
        processGestureToken("S", "無手", now);
      }
    } catch (err) {
      log(`辨識幀錯誤：${err.message}`);
      processGestureToken("S", "錯誤", now);
    }

    // Update FPS once per second
    state.fpsFrames += 1;
    if (now - state.fpsLastTs >= 1000) {
      const fps = Math.round((state.fpsFrames * 1000) / (now - state.fpsLastTs));
      el.hudFps.textContent = `FPS: ${fps}`;
      state.fpsFrames = 0;
      state.fpsLastTs = now;
    }
  }

  state.rafId = requestAnimationFrame(predictLoop);
}

// ==================== UI Event Bindings ====================
el.btnBleConnect.addEventListener("click", connectBLE);

el.btnDebugToggle.addEventListener("click", () => {
  const willShow = el.debugPanel.hidden;
  el.debugPanel.hidden = !willShow;
  el.btnDebugToggle.setAttribute("aria-expanded", String(willShow));
  el.btnDebugToggle.textContent = willShow ? "收合" : "偵錯";
});

el.btnCameraToggle.addEventListener("click", () => {
  if (state.cameraRunning) {
    stopCamera();
  } else {
    startCamera();
  }
});

el.btnFlipCamera.addEventListener("click", async () => {
  state.facingMode = state.facingMode === "user" ? "environment" : "user";
  if (state.cameraRunning) {
    await startCamera();
  }
});

el.btnSpeedToggle.addEventListener("click", () => {
  toggleSpeedLevel("螢幕按鈕");
});

el.btnEstop.addEventListener("click", () => {
  state.estopLocked = !state.estopLocked;
  if (state.estopLocked) {
    stopTrimTest();
    state.manualCmd = null;
    state.activeCmd = "S";
    log("⛔ 已觸發緊急停止鎖定");
  } else {
    log("✅ 已解除緊急停止");
  }
  updateControlHUD();
  sendCurrentCommandNow();
});

// Straight-line trim calibration controls
el.rngTrim.addEventListener("input", () => {
  setStraightTrim(Number(el.rngTrim.value), false);
});

el.rngTrim.addEventListener("change", () => {
  const v = state.straightTrim;
  log(`直行校正已設為：${v > 0 ? `+${v}%（往右修）` : v < 0 ? `${v}%（往左修）` : "0%（置中）"}`);
});

for (const btn of el.trimDeltaButtons) {
  btn.addEventListener("click", () => {
    const delta = Number(btn.dataset.trimDelta || 0);
    setStraightTrim(state.straightTrim + delta, true);
  });
}

el.btnTrimReset.addEventListener("click", () => {
  setStraightTrim(0, true);
});

el.btnTrimTest.addEventListener("click", startTrimTest);

el.selResolution.addEventListener("change", () => {
  if (state.cameraRunning) {
    startCamera();
  }
});

el.selCharacteristic.addEventListener("change", () => {
  const idx = Number(el.selCharacteristic.value);
  if (!Number.isNaN(idx) && state.writableChars[idx]) {
    state.activeChar = state.writableChars[idx].char;
    log(`已手動切換寫入通道：${state.writableChars[idx].uuid}`);
  }
});

el.btnClearLog.addEventListener("click", () => {
  el.logBox.textContent = "";
});

// Manual D-Pad (press & hold to move, release to stop)
for (const btn of el.dpadButtons) {
  const cmd = btn.dataset.manual;

  const startManual = (e) => {
    e.preventDefault();
    if (state.estopLocked && cmd !== "S") return;
    btn.classList.add("pressed");
    state.manualCmd = cmd;
    updateControlHUD();
    sendCurrentCommandNow();
  };

  const endManual = (e) => {
    e.preventDefault();
    btn.classList.remove("pressed");
    if (state.manualCmd === cmd) {
      state.manualCmd = null;
      setActiveCmd("S", true);
      updateControlHUD();
      sendCurrentCommandNow();
    }
  };

  btn.addEventListener("pointerdown", startManual);
  btn.addEventListener("pointerup", endManual);
  btn.addEventListener("pointercancel", endManual);
  btn.addEventListener("pointerleave", endManual);
}

// Stop car immediately if page goes into background
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopTrimTest();
    state.manualCmd = null;
    setActiveCmd("S", true);
    sendCurrentCommandNow();
  }
});

// Initial UI state
updateTrimUI();
updateControlHUD();
log("網頁已就緒。請先點右上角「連接藍牙」，或點「偵錯」使用手動鍵測試馬達。");
