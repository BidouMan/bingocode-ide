"""屏幕表现类 API：Text、shake、random_int、random_float、show_collision。

什么时候来这里改：文字对象、屏幕震动、随机数、显示碰撞盒。"""
import json
import random
from models.coords import to_user_x, to_user_y, to_world_x, to_world_y
from sprite import Sprite


def random_int(min_val, max_val):
    """在 min_val 和 max_val 之间取随机整数（包含两端）"""
    return random.randint(int(min_val), int(max_val))


def random_float(min_val=0.0, max_val=1.0, decimals=2):
    """在 min_val 和 max_val 之间取随机浮点数

    Args:
        decimals: 保留小数位数，默认 2 位（对中小学生更友好）；传 None 返回完整精度
    """
    value = random.uniform(float(min_val), float(max_val))
    return value if decimals is None else round(value, decimals)


def shake(intensity=5, duration=0.3):
    """屏幕震动效果"""
    packet = {
        "type": "SCREEN_SHAKE",
        "data": {"intensity": intensity, "duration": duration},
    }
    print(json.dumps(packet))


class Text:
    """游戏画面中的一条独立文字，默认以 x 为中心水平显示。"""

    def __init__(self, x, y, text, align="center"):
        self.id = f"text_{id(self)}"
        self._x = to_world_x(x)
        self._y = to_world_y(y)
        self._text = str(text)
        self._align = self._check_align(align)
        self._visible = True
        self._is_deleted = False
        self._sync()

    @staticmethod
    def _check_align(value):
        if value not in ("left", "center", "right"):
            raise ValueError('align 只能是 "left"、"center" 或 "right"')
        return value

    def _sync(self):
        """把完整状态发给前端，属性修改都走同一个入口"""
        packet = {
            "type": "DRAW_TEXT",
            "data": {
                "id": self.id,
                "text": self._text,
                "x": self._x,
                "y": self._y,
                "align": self._align,
                "visible": self._visible,
            },
        }
        print(json.dumps(packet))

    @property
    def text(self):
        return self._text

    @text.setter
    def text(self, value):
        if self._is_deleted:
            return
        self._text = str(value)
        self._sync()

    @property
    def x(self):
        return to_user_x(self._x)

    @x.setter
    def x(self, value):
        if self._is_deleted:
            return
        self._x = to_world_x(value)
        self._sync()

    @property
    def y(self):
        return to_user_y(self._y)

    @y.setter
    def y(self, value):
        if self._is_deleted:
            return
        self._y = to_world_y(value)
        self._sync()

    @property
    def align(self):
        return self._align

    @align.setter
    def align(self, value):
        if self._is_deleted:
            return
        self._align = self._check_align(value)
        self._sync()

    @property
    def visible(self):
        return self._visible

    @visible.setter
    def visible(self, value):
        if self._is_deleted:
            return
        self._visible = bool(value)
        self._sync()

    def show(self):
        """显示文字"""
        self.visible = True

    def hide(self):
        """隐藏文字，之后还可以重新显示"""
        self.visible = False

    def delete(self):
        """彻底删除文字"""
        if self._is_deleted:
            return
        self._is_deleted = True
        print(json.dumps({"type": "DELETE_TEXT", "data": {"id": self.id}}))


def show_collision(sprite):
    if isinstance(sprite, Sprite):
        sprite._show_hitbox = True
        # 重置脏缓存，强制下一帧发送包含 hitbox 的 UPDATE
        sprite._last_update_key = None
        # 通知前端开启碰撞盒渲染开关
        print(json.dumps({"type": "SHOW_COLLISION", "data": {"visible": True}}))
