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
"""

from machine import Pin, PWM, UART
import time

# ==================== 使用者可調硬體設定區 ====================
# 1. BLE 序列埠設定（Mango X2 BT/BLE 擴充座預設為 UART0: TX=GP0, RX=GP1）
UART_ID = 0
UART_TX_PIN = 0
UART_RX_PIN = 1
UART_BAUDRATE = 9600   # 若手機連上但收不到訊號，請改試 115200 或 38400

# 2. 馬達驅動腳位（Mango X2 板載 DRV8833 固定為 GP8~GP11）
LEFT_IN1_PIN = 8
LEFT_IN2_PIN = 9
RIGHT_IN1_PIN = 10
RIGHT_IN2_PIN = 11
PWM_FREQ = 1000        # Hz

# 3. 方向校正（用網頁「手動測試鍵」測完後，如果左右相反或輪子倒轉就改這裡）
SWAP_LEFT_RIGHT = False  # 若左旋變成右旋，改為 True
INVERT_LEFT = False      # 若前進時左輪倒轉，改為 True
INVERT_RIGHT = False     # 若前進時右輪倒轉，改為 True

# 4. 速度設定（PWM 佔空比 0 ~ 100）
SPEED_SLOW = 48          # 慢速檔（若輪子推不動，可調高到 55~60）
SPEED_FAST = 82          # 快速檔（最高 100）
TURN_SCALE = 0.85        # 原地旋轉速度比例（略低一點比較好控制）

# 5. 安全逾時防暴衝（毫秒）：超過此時間未收到手機心跳指令即自動停車
WATCHDOG_MS = 500

# 6. 除錯回傳：收到新指令時印出到 Thonny 並透過 BLE 回傳確認訊息
ECHO_DEBUG = True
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

    def stop(self):
        self._drive_channel(self.left_in1, self.left_in2, 0)
        self._drive_channel(self.right_in1, self.right_in2, 0)


def parse_command(raw_line):
    """解析單行指令，回傳 (action, speed_level) 或 None。"""
    text = raw_line.strip().upper()
    if not text:
        return None

    action = text[0]
    if action not in ("F", "B", "L", "R", "S"):
        return None

    if action == "S":
        return ("S", 0)

    speed_level = 1
    if len(text) >= 2 and text[1] in ("1", "2"):
        speed_level = int(text[1])

    return (action, speed_level)


def apply_motion(motors, action, speed_level):
    if action == "S":
        motors.stop()
        return

    base = SPEED_FAST if speed_level == 2 else SPEED_SLOW
    turn = base * TURN_SCALE

    if action == "F":
        motors.set_speeds(base, base)
    elif action == "B":
        motors.set_speeds(-base, -base)
    elif action == "L":
        # 原地左旋：左輪後退、右輪前進
        motors.set_speeds(-turn, turn)
    elif action == "R":
        # 原地右旋：左輪前進、右輪後退
        motors.set_speeds(turn, -turn)
    else:
        motors.stop()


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

    print(
        "[BOOT] Mango X2 手勢遙控已啟動 | UART{} (TX=GP{}, RX=GP{}, {}bps) | Watchdog={}ms".format(
            UART_ID, UART_TX_PIN, UART_RX_PIN, UART_BAUDRATE, WATCHDOG_MS
        )
    )

    rx_buf = bytearray()
    current_state = ("S", 0)
    last_cmd_ms = time.ticks_ms()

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
                                    if parsed != current_state:
                                        current_state = parsed
                                        apply_motion(motors, parsed[0], parsed[1])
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

            # 2. Watchdog 防暴衝檢查
            now = time.ticks_ms()
            if current_state[0] != "S" and time.ticks_diff(now, last_cmd_ms) > WATCHDOG_MS:
                motors.stop()
                current_state = ("S", 0)
                if ECHO_DEBUG:
                    print("[WATCHDOG] 超過 {}ms 未收到指令 -> 自動停車".format(WATCHDOG_MS))
                    uart.write("WD STOP\n")

            time.sleep_ms(10)

    except KeyboardInterrupt:
        print("[EXIT] 手動中斷，停止馬達")
    finally:
        motors.stop()


if __name__ == "__main__":
    main()
