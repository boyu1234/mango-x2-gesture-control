"""
Mango X2 Starter - BLE 手勢遙控車體端程式 (MicroPython / RP2040)

【硬體提醒】
1. Mango X2 板載 DRV8833 馬達驅動固定使用 GP8 ~ GP11。
2. Mango X2 板載 BT/BLE 4Pin 擴充座使用 UART0：GP0 (TX)、GP1 (RX)。
3. 請務必開啟板上的 SW3（BT/BLE 5V 電源開關），藍牙模組才會通電。
4. 測試階段可直接用 Thonny 執行本程式看 USB REPL 輸出；確認沒問題後，
   再另存為 Pico 根目錄的 main.py，即可插電池開機自動啟動。

【通訊協定 (ASCII 單行，以 \n 結尾)】
  F1 / F2 : 慢速 / 快速 前進
  B1 / B2 : 慢速 / 快速 後退
  L1 / L2 : 慢速 / 快速 原地左旋
  R1 / R2 : 慢速 / 快速 原地右旋
  S0      : 立即停止
  T<數值> : 直行偏移校正 (-30 ~ +30，正值往右修／改善偏左，負值往左修／改善偏右)
"""

from machine import Pin, PWM, UART
import json
import time

# ==================== 使用者可調硬體設定區 ====================
# 1. BLE 序列埠設定（已實測驗證：X2-Lite BT1 為 UART0 TX=GP0, RX=GP1, 115200bps）
UART_ID = 0
UART_TX_PIN = 0
UART_RX_PIN = 1
UART_BAUDRATE = 115200

# 2. 馬達驅動腳位（已從 X2-Lite 原廠 board 模組讀取：M1=GP12/13, M2=GP11/10）
LEFT_IN1_PIN = 12
LEFT_IN2_PIN = 13
RIGHT_IN1_PIN = 11
RIGHT_IN2_PIN = 10
PWM_FREQ = 1000        # Hz

# 3. 方向校正（已依實測調整：3指=左旋、4指=右旋）
SWAP_LEFT_RIGHT = True   # 交換左右輪通道，修正左旋／右旋方向
INVERT_LEFT = False      # 若前進時左輪倒轉，改為 True
INVERT_RIGHT = False     # 若前進時右輪倒轉，改為 True

# 4. 速度設定（PWM 佔空比 0 ~ 100）
SPEED_SLOW = 100         # 直行 100% 滿載全速（已達硬體上限）
SPEED_FAST = 100         # 直行 100% 滿載全速（已達硬體上限）

# 轉彎採用「脈衝驅動 + 主動煞車」循環，低速不卡死且指向極精準
# 格式：(推力 PWM%, 推動毫秒, 煞車停頓毫秒)
TURN_PULSE_SLOW = (48, 42, 22)   # 檔位 1（預設）：順暢且好對準方向
TURN_PULSE_FAST = (58, 48, 16)   # 檔位 2：較快靈活旋轉
BRAKE_MS = 120           # 停車時 DRV8833 主動電磁煞車時間（消除慣性滑行）

# 5. 安全逾時防暴衝（毫秒）：超過此時間未收到手機心跳指令即自動停車
WATCHDOG_MS = 500

# 6. 除錯回傳：收到新指令時印出到 Thonny 並透過 BLE 回傳確認訊息
ECHO_DEBUG = True

# 7. 直行校正記憶檔與範圍（正值直接降低右輪 PWM 以修正偏左；負值直接降低左輪 PWM 以修正偏右）
TRIM_CONFIG_PATH = "/trim_config.json"
TRIM_LIMIT = 60
# ============================================================


class DualMotorDRV8833:
    def __init__(self, l1, l2, r1, r2, freq=1000):
        self.left_in1 = PWM(Pin(l1))
        self.left_in2 = PWM(Pin(l2))
        self.right_in1 = PWM(Pin(r1))
        self.right_in2 = PWM(Pin(r2))

        for pwm in (self.left_in1, self.left_in2, self.right_in1, self.right_in2):
            pwm.freq(freq)
            pwm.duty_u16(0)

    @staticmethod
    def _pct_to_u16(pct):
        pct = max(0.0, min(100.0, abs(pct)))
        return int(pct * 655.35)

    def _drive_channel(self, pwm_a, pwm_b, speed_pct):
        if speed_pct > 0:
            pwm_a.duty_u16(self._pct_to_u16(speed_pct))
            pwm_b.duty_u16(0)
        elif speed_pct < 0:
            pwm_a.duty_u16(0)
            pwm_b.duty_u16(self._pct_to_u16(speed_pct))
        else:
            pwm_a.duty_u16(0)
            pwm_b.duty_u16(0)

    def set_speeds(self, left_pct, right_pct):
        if SWAP_LEFT_RIGHT:
            left_pct, right_pct = right_pct, left_pct
        if INVERT_LEFT:
            left_pct = -left_pct
        if INVERT_RIGHT:
            right_pct = -right_pct

        self._drive_channel(self.left_in1, self.left_in2, left_pct)
        self._drive_channel(self.right_in1, self.right_in2, right_pct)

    def brake_hold(self):
        # DRV8833 Slow-Decay Active Brake（不阻塞，供低速脈衝旋轉使用）
        self.left_in1.duty_u16(65535)
        self.left_in2.duty_u16(65535)
        self.right_in1.duty_u16(65535)
        self.right_in2.duty_u16(65535)

    def stop(self, active_brake=False):
        if active_brake and BRAKE_MS > 0:
            self.brake_hold()
            time.sleep_ms(BRAKE_MS)
        self._drive_channel(self.left_in1, self.left_in2, 0)
        self._drive_channel(self.right_in1, self.right_in2, 0)


def clamp_trim(val):
    return max(-TRIM_LIMIT, min(TRIM_LIMIT, int(val)))


def load_trim():
    try:
        with open(TRIM_CONFIG_PATH, "r") as f:
            data = json.load(f)
            return clamp_trim(data.get("trim", 0))
    except Exception:
        return 0


def save_trim(val):
    try:
        with open(TRIM_CONFIG_PATH, "w") as f:
            json.dump({"trim": clamp_trim(val)}, f)
    except Exception as e:
        if ECHO_DEBUG:
            print("[TRIM] 儲存失敗:", e)


def parse_command(raw_line):
    """解析單行指令，回傳 (action, value) 或 None。"""
    text = raw_line.strip().upper()
    if not text:
        return None

    action = text[0]
    if action == "T":
        try:
            val = clamp_trim(int(text[1:]))
            return ("T", val)
        except Exception:
            return None

    if action not in ("F", "B", "L", "R", "S"):
        return None

    if action == "S":
        return ("S", 0)

    speed_level = 1
    if len(text) >= 2 and text[1] in ("1", "2"):
        speed_level = int(text[1])

    return (action, speed_level)


def apply_motion(motors, action, speed_level, straight_trim=0):
    if action == "S":
        motors.stop(active_brake=True)
        return

    base = SPEED_FAST if speed_level == 2 else SPEED_SLOW

    # 依直行偏移校正計算左右輪 PWM 輸出：
    # straight_trim > 0（改善偏左）-> 直接降低右輪 PWM，把車頭拉向右側
    # straight_trim < 0（改善偏右）-> 直接降低左輪 PWM，把車頭拉向左側
    left_base = base
    right_base = base
    if straight_trim > 0:
        right_base = max(0.0, base - straight_trim)
    elif straight_trim < 0:
        left_base = max(0.0, base + straight_trim)

    if action == "F":
        motors.set_speeds(left_base, right_base)
    elif action == "B":
        motors.set_speeds(-left_base, -right_base)
    elif action == "L":
        power = TURN_PULSE_FAST[0] if speed_level == 2 else TURN_PULSE_SLOW[0]
        motors.set_speeds(-power, power)
    elif action == "R":
        power = TURN_PULSE_FAST[0] if speed_level == 2 else TURN_PULSE_SLOW[0]
        motors.set_speeds(power, -power)
    else:
        motors.stop(active_brake=True)


def update_turn_pulse(motors, action, speed_level, cycle_start_ms, now_ms):
    """非阻塞脈衝＋煞車低速旋轉更新。"""
    power, on_ms, brake_ms = TURN_PULSE_FAST if speed_level == 2 else TURN_PULSE_SLOW
    period = on_ms + brake_ms
    phase = time.ticks_diff(now_ms, cycle_start_ms) % period
    if phase < on_ms:
        if action == "L":
            motors.set_speeds(-power, power)
        else:
            motors.set_speeds(power, -power)
    else:
        motors.brake_hold()


def main():
    motors = DualMotorDRV8833(
        LEFT_IN1_PIN, LEFT_IN2_PIN, RIGHT_IN1_PIN, RIGHT_IN2_PIN, PWM_FREQ
    )
    motors.stop()

    uart = UART(
        UART_ID,
        baudrate=UART_BAUDRATE,
        tx=Pin(UART_TX_PIN),
        rx=Pin(UART_RX_PIN),
    )

    straight_trim = load_trim()
    print(
        "[BOOT] Mango X2 手勢遙控已啟動 | UART{} (TX=GP{}, RX=GP{}, {}bps) | Watchdog={}ms | Trim={}%".format(
            UART_ID, UART_TX_PIN, UART_RX_PIN, UART_BAUDRATE, WATCHDOG_MS, straight_trim
        )
    )

    rx_buf = bytearray()
    current_state = ("S", 0)
    last_cmd_ms = time.ticks_ms()
    turn_cycle_start_ms = last_cmd_ms

    try:
        while True:
            # 1. 非阻塞讀取 BLE UART 資料
            if uart.any():
                chunk = uart.read()
                if chunk:
                    for b in chunk:
                        if b in (10, 13):  # \n or \r
                            if rx_buf:
                                try:
                                    line = rx_buf.decode("ascii")
                                except Exception:
                                    line = ""
                                rx_buf = bytearray()

                                parsed = parse_command(line)
                                if parsed is not None:
                                    last_cmd_ms = time.ticks_ms()
                                    if parsed[0] == "T":
                                        new_trim = parsed[1]
                                        if new_trim != straight_trim:
                                            straight_trim = new_trim
                                            save_trim(straight_trim)
                                            if current_state[0] in ("F", "B"):
                                                apply_motion(
                                                    motors,
                                                    current_state[0],
                                                    current_state[1],
                                                    straight_trim,
                                                )
                                        msg = "OK T{}".format(straight_trim)
                                        if ECHO_DEBUG:
                                            print("[TRIM]", msg)
                                            uart.write(msg + "\n")
                                    elif parsed != current_state:
                                        current_state = parsed
                                        if parsed[0] in ("L", "R"):
                                            turn_cycle_start_ms = time.ticks_ms()
                                        apply_motion(
                                            motors, parsed[0], parsed[1], straight_trim
                                        )
                                        msg = "OK {}{}".format(parsed[0], parsed[1])
                                        if ECHO_DEBUG:
                                            print("[CMD]", msg)
                                            uart.write(msg + "\n")
                        else:
                            if len(rx_buf) < 32:
                                rx_buf.append(b)
                            else:
                                # 避免鮑率錯誤造成亂碼無限累積
                                rx_buf = bytearray()

            # 2. 低速脈衝旋轉控制與 Watchdog 防暴衝檢查
            now = time.ticks_ms()
            if current_state[0] in ("L", "R"):
                update_turn_pulse(
                    motors, current_state[0], current_state[1], turn_cycle_start_ms, now
                )

            if current_state[0] != "S" and time.ticks_diff(now, last_cmd_ms) > WATCHDOG_MS:
                motors.stop(active_brake=True)
                current_state = ("S", 0)
                if ECHO_DEBUG:
                    print("[WATCHDOG] 超過 {}ms 未收到指令 -> 自動停車".format(WATCHDOG_MS))
                    uart.write("WD STOP\n")

            time.sleep_ms(5)

    except KeyboardInterrupt:
        print("[EXIT] 手動中斷，停止馬達")
    finally:
        motors.stop()


if __name__ == "__main__":
    main()
