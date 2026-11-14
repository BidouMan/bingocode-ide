# 工具函数

工具类 API 提供各种辅助功能，如显示文字、显示帧率、画面震动等。

## 显示文字

### Text — 创建独立文字对象

```python
title = Text(320, 240, "游戏结束")
```

每次创建都会得到一条独立的文字，可以单独修改内容、移动、隐藏或删除。坐标与角色一致：画面左下角为原点，y 越大越靠上。

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `x` | 数字 | 必填 | 水平位置，代表哪个点由 `align` 决定 |
| `y` | 数字 | 必填 | 垂直位置 |
| `text` | 任意 | 必填 | 要显示的内容，会自动转为字符串 |
| `align` | 字符串 | `"center"` | 水平对齐方式：`"left"` / `"center"` / `"right"` |

默认不写 `align` 就是水平居中，`x` 表示文字的中心线，不需要自己计算文字宽度：

```python
title = Text(320, 240, "游戏结束")                 # 居中
score_text = Text(10, 450, "得分：0", align="left") # 左对齐
level_text = Text(630, 450, "关卡：1", align="right") # 右对齐
```

### 修改文字内容和位置

动态内容推荐使用 Python 的 f 字符串。变量变化后重新给 `.text` 赋值，文字宽度变化时也会按照当前对齐方式自动重新定位：

```python
score = 0
score_text = Text(10, 450, f"得分：{score}", align="left")

score += 10
score_text.text = f"得分：{score}"
score_text.x = 20
score_text.y = 440
```

### 文字属性和方法

| 属性或方法 | 说明 |
|------|------|
| `.text` | 读取或修改文字内容 |
| `.x` / `.y` | 读取或修改位置 |
| `.align` | 读取或修改水平对齐方式 |
| `.visible` | 是否显示，可直接赋 `True` / `False` |
| `.show()` | 显示文字 |
| `.hide()` | 隐藏文字，之后还能重新显示 |
| `.delete()` | 彻底删除文字 |

```python
title.hide()          # 暂时隐藏
title.show()          # 重新显示
title.visible = False # 与 hide() 相同
title.delete()        # 不再需要时彻底删除
```

## 屏幕效果

### shake — 画面震动

```python
shake(8, 0.5)
```

让画面抖动，适合用在角色被撞到、爆炸等场景。

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `intensity` | 数字 | 5 | 震动强度，越大越厉害 |
| `duration` | 数字 | 0.3 | 震动时间（秒） |

```python
# 轻微震动
shake(3, 0.2)

# 强烈震动
shake(10, 0.5)

# 被敌人撞到时震动
if hero.is_touch(enemy):
    shake(8, 0.3)
    hero.delete()
```

### show_fps — 显示帧率

```python
show_fps()        # 显示帧率
show_fps(True)    # 显示帧率
show_fps(False)   # 隐藏帧率
```

在画面角落显示游戏运行速度（每秒刷新多少次）。用于调试性能。

### show_collision — 显示碰撞范围

```python
show_collision(hero)  # 显示角色的碰撞范围
```

把角色的碰撞范围画出来（一个彩色框），方便检查碰撞检测是否正确。

## 随机数

### random_int — 随机整数

```python
n = random_int(1, 6)  # 1 到 6 之间的随机整数
```

就像掷骰子，可能返回 1~6 中的任意一个。

| 参数 | 类型 | 说明 |
|------|------|------|
| `min` | 数字 | 最小值（包含） |
| `max` | 数字 | 最大值（包含） |

### random_float — 随机小数

```python
f = random_float(0, 1)      # 0 到 1 之间的随机小数，默认保留 2 位，例如 0.73
f = random_float(0, 1, 4)   # 保留 4 位小数，例如 0.7316
f = random_float(0, 1, None)  # 完整精度
```

| 参数 | 类型 | 说明 |
|------|------|------|
| `min` | 数字 | 最小值 |
| `max` | 数字 | 最大值 |
| `decimals` | 整数/None | 保留几位小数，默认 2；传 `None` 表示不限制 |

注意：范围太小时（比如 `random_float(0, 0.01)`），2 位小数会把结果压成很少几个值，这种情况下请传更大的位数，例如 `random_float(0, 0.01, 4)`。

## 完整示例

```python
hero = Sprite("玩家")
score = 0
score_text = Text(10, 10, f"得分：{score}", align="left")

while True:
    # 玩家移动
    if key_down("left"):
        hero.add_x(-5)
    if key_down("right"):
        hero.add_x(5)
    if key_pressed("space") and hero.is_on_ground():
        hero.jump(10)
    if key_up("space"):
        hero.stop_jump()

    # 显示得分
    score_text.text = f"得分：{score}"

    # 碰到敌人就震动并扣分
    if hero.is_touch_group("enemies"):
        hit = hero.is_touch_group("enemies")
        hit.delete()
        shake(8, 0.3)
        score -= 5
```
