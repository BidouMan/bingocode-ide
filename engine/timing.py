"""游戏时间与定时器：Timer。

什么时候来这里改：暂停时计时、帧率波动导致计时不准、循环计时器。
游戏时间 _GAME_TIME 只在物理步内累加，见 engine_state。"""
import math

import engine_state as st


def _check_seconds(seconds):
    """校验间隔秒数（构造与 start(seconds) 共用）。

    统一成中文提示：先转浮点数挡掉 None、列表这类非数字；再拒绝 nan / inf
    这类「不会报错、却让计时器永远不触发」的值——这种静默失效最难查。
    """
    try:
        value = float(seconds)
    except (TypeError, ValueError):
        raise ValueError("计时器的秒数要填一个数字（要大于 0）")
    if not math.isfinite(value) or value <= 0:
        raise ValueError("计时器的秒数要大于 0")
    return value


class Timer:
    def __init__(self, seconds, loop=True, *, once=None):
        """
        seconds: 间隔秒数（要大于 0）
        loop: True = 每隔 seconds 秒触发一次，False = 只触发一次
        once: 只触发一次的更直观写法（once=True 等于 loop=False）
        """
        self._interval = _check_seconds(seconds)
        if once is not None:
            loop = not once
        self._loop = loop
        self._running = False
        self._last_time = 0.0
        # 创建即自动开始（与文档、教程写法一致）；需要手动控制就先 stop() 再 start()
        self.start()

    def start(self, seconds=None):
        """开始/重新开始计时（会重置计时起点）。
        传入秒数时顺便把间隔改成新值：clock.start(0.5) = 改成每 0.5 秒并重新计时。"""
        if seconds is not None:
            self._interval = _check_seconds(seconds)
        self._running = True
        self._last_time = st._GAME_TIME

    def stop(self):
        """停止计时（再次 start() 后重新计时）"""
        self._running = False

    def is_timeout(self):
        """到点了吗？到点返回一次 True；循环计时器会自动重新计时"""
        if not self._running:
            return False
        if st._GAME_TIME - self._last_time >= self._interval:
            self._last_time = st._GAME_TIME
            if not self._loop:
                self._running = False
            return True
        return False
