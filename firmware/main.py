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
SPEED_SLOW = 62          # 慢速直行
SPEED_FAST = 98          # 快速直行（近全速）
TURN_SPEED_SLOW = 42     # 慢速原地旋轉（精準微調用）
TURN_SPEED_FAST = 54     # 快速原地旋轉（平順好控、不易轉過頭）
BRAKE_MS = 120           # 停車時 DRV8833 主動電磁煞車時間（消除慣性滑行）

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

    def stop(self, active_brake=False):
        if active_brake and BRAKE_MS > 0:
            # DRV8833 Slow-Decay Active Brake: IN1=HIGH, IN2=HIGH 消除轉向慣性
            self.left_in1.duty_u16(65535)
            self.left_in2.duty_u16(65535)
            self.right_in1.duty_u16(65535)
            self.right_in2.duty_u16(65535)
            time.sleep_ms(BRAKE_MS)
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
        motors.stop(active_brake=True)
        return

    base = SPEED_FAST if speed_level == 2 else SPEED_SLOW
    turn = TURN_SPEED_FAST if speed_level == 2 else TURN_SPEED_SLOW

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
        motors.stop(active_brake=True)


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
