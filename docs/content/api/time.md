# 时间

**每隔几秒做一件事、或者过一会儿只做一次 → 都用 `Timer`。**

## Timer — 计时器

```python
clock = Timer(2)             # 每 2 秒触发一次，一直重复
once = Timer(2, once=True)   # 只触发一次
```

创建后自动开始计时。秒数要大于 0。

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `seconds` | 数字 | — | 间隔几秒（要大于 0） |
| `loop` | 布尔 | True | True 一直重复，False 只触发一次 |
| `once` | 布尔 | None | 写 `once=True` 就是只触发一次，更好记 |

## is_timeout — 到点了吗

```python
if clock.is_timeout():
    print("每 2 秒执行一次")
```

到点返回一次 True，然后重新计时。要写在 `while True` 里用 `if` 判断。

## start / stop — 暂停、重新计时、改间隔

```python
clock.stop()        # 暂停计时
clock.start()       # 重新开始（从 0 算起）
clock.start(0.5)    # 顺便把间隔改成 0.5 秒，再重新开始
```

只触发一次的计时器（`once=True`）触发后会自动停止，想再来一次用 `start()` 重新开始。

游戏里需要「越来越快」时不用重新创建 Timer，直接传新秒数即可：

```python
alive = 1.0
clock = Timer(alive, once=True)

while True:
    if target.is_clicked():
        score += 1
        alive = alive - 0.05      # 可点时间越来越短
        clock.start(alive)        # 改间隔并重新计时
```

## 完整示例

```python
hero = Sprite("玩家")
enemy_timer = Timer(1.5)
score_timer = Timer(5)
greet_timer = Timer(1)
score = 0
score_text = Text(10, 10, f"得分：{score}", align="left")

while True:
    if key_down("left"):
        hero.add_x(-5)
    if key_down("right"):
        hero.add_x(5)

    # 每 1.5 秒生成一个敌人
    if enemy_timer.is_timeout():
        enemy = Sprite("敌人")
        enemy.goto_rand()
        enemy.add_to_group("enemies")

    # 每 5 秒加 10 分
    if score_timer.is_timeout():
        score += 10
        score_text.text = f"得分：{score}"

    # 每隔 1 秒打一次招呼
    if greet_timer.is_timeout():
        print("你好")
```
