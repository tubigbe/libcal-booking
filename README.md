# LibCal Booking

一个面向纽卡斯尔大学图书馆的订房命令行工具：输入想用的时间段，脚本帮你筛出能订的房间、收藏优先的房间，选定后自动完成预订；也支持多日连订和定时自动预订。

## 安装

### 需要什么

- Windows 10 / 11
- Microsoft Edge
- [Node.js 24](https://nodejs.org/)
- 可访问本仓库的 GitHub 账号（仓库目前为私有）

### 安装步骤

```powershell
git clone https://github.com/tubigbe/libcal-booking.git
cd libcal-booking
node --version
```

看到 `v24.x.x` 即可使用。项目**零 npm 依赖**，不需要运行 `npm install` 或构建；`git clone` 下载后就能直接用。

下面的命令都在仓库目录里运行。也可以把该目录加入 PATH，之后在任何位置直接输入 `libcal.cmd`。

## 用法

### 1. 第一次使用：登录

```powershell
.\libcal.cmd login
```

脚本会打开一个受控 Edge 窗口并停在纽大官方登录页。在**官网页面**完成登录，看到账号已登录后关闭窗口即可。脚本不会读取或保存你的密码；会话由 Edge 保存在本机专用配置目录中，之后的查询、下单和定时任务都会复用它。

已经登录时会提示 `ALREADY SIGNED IN`。如果之后会话过期，重新运行 `login` 即可。

### 2. 订一次房：只输入时间段

直接运行入口，进入主菜单：

```powershell
.\libcal.cmd
```

选 **Book**，按提示输入日期（直接回车表示今天）和起止时间，例如 `10:00` 到 `12:00`。终端会列出房间，然后：

- 输入一个 `FULL` 行的编号（如 `1`）：立即预订该房间；
- 输入 `f 3`：把第 3 行收藏；
- 输入 `q`：退出。

也可以从命令行一步完成：

```powershell
# 查看明天 10:00–12:00 能订的房间
.\libcal.cmd book --date tomorrow --from 10:00 --to 12:00

# 只查 Philip Robinson，容量 6 人档，并展开显示排名分项
.\libcal.cmd book --date 2026-12-18 --from 14:00 --to 16:00 --location pr --capacity 6 --explain

# 已经确定选第一个 FULL 结果，直接预订
.\libcal.cmd book --date tomorrow --from 10:00 --to 12:00 --select 1

# 只演练建占位再撤掉，不真正提交
.\libcal.cmd book --date tomorrow --from 10:00 --to 12:00 --select 1 --dry-run
```

只有完整覆盖整个时间段的 `FULL` 房间可以选；其他行只供参考，脚本不会擅自缩短你的使用时间。

默认查询三个馆的小组研讨间。用下面的命令改成自己常用的范围：

```powershell
.\libcal.cmd setup --locations pr,marjorie,walton --kind room --capacity any
```

想订单人座位时，在 `book` 加上 `--kind seat`。

### 3. 收藏房间

在查询结果里用 `f 行号` 收藏，最省事。也可以单独管理：

```powershell
.\libcal.cmd favorites             # 查看收藏（前面的优先级更高）
.\libcal.cmd favorites move 2 1    # 把第 2 个收藏移到最前
.\libcal.cmd favorites remove 2    # 删除第 2 个收藏
```

收藏按“馆 + 类型 + 房间号”识别，房名变化不会影响收藏。

### 4. 连续多日预订

`series` 会在你选的多天里，每天按顺序尝试同一个（或同一组）房间：

```powershell
# 12 月 15 日至 19 日的工作日，每天 10:00–12:00，按列表第 1、3 个 FULL 房的顺序尝试
.\libcal.cmd series --dates 2026-12-15..2026-12-19 --weekdays mon-fri --from 10:00 --to 12:00 --rooms 1,3

# 从今天起连续 5 天，只试满足时段的收藏房
.\libcal.cmd series --days 5 --from 14:00 --to 16:00 --favorites

# 先演练，不真正提交
.\libcal.cmd series --dates 2026-12-15..2026-12-19 --from 10:00 --to 12:00 --favorites --dry-run
```

`--rooms` 的编号取自**第一个可订日期**列出的房间顺序。某天首选房不可用时会试你选过的下一间；都不行就跳过该天并继续后面的日期。不加参数运行 `series` 会进入引导式输入。

### 5. 定时自动预订

自动规则会在指定时刻查询并预订你收藏列表里的房间，例如“每天 07:00 自动订 14 天后的工作日上午 10:00–12:00”：

```powershell
# 先看规则预览（不会保存或注册任务）
.\libcal.cmd auto add --time 07:00 --days mon-fri --offsets 14-14 --from 10:00 --to 12:00 --rooms-favorites

# 确认预览无误后加上 --yes 才会真正创建
.\libcal.cmd auto add --time 07:00 --days mon-fri --offsets 14-14 --from 10:00 --to 12:00 --rooms-favorites --yes

# 管理规则
.\libcal.cmd auto list
.\libcal.cmd auto disable <规则ID>
.\libcal.cmd auto enable <规则ID>
.\libcal.cmd auto remove <规则ID>
```

参数说明：

- `--time 07:00 --days mon-fri`：每周一至周五 07:00 触发；也可以改用 `--at 2026-12-20T07:00` 只运行一次。
- `--offsets 14-14`：预订触发日之后第 14 天；`--offsets 7-14` 则会检查之后第 7 到 14 天。也可以写固定日期 `--dates 2026-12-20..2026-12-24`。
- `--rooms-favorites`：使用已保存的收藏房间，按收藏顺序尝试；自动规则不会临时改订非收藏房间。
- 不加参数运行 `auto add` 会有逐步引导。所有时间按伦敦当地时间（Europe/London）解释。

启用中的规则由 Windows 任务计划在后台运行，无需保持终端窗口或常驻脚本。错过触发时刻（电脑休眠、关机或未登录）不会补跑；后台不会弹窗，会话过期时请重新执行 `login`。

### 6. 查看结果与处理异常

```powershell
.\libcal.cmd status
```

显示最近的预订尝试、自动运行结果以及需要处理的事项。

- 如果某笔预订已经点了最终提交，却没拿到确认页，状态会是 `needs_review`，自动提交会暂停。先查大学邮箱，再明确处理：

  ```powershell
  .\libcal.cmd resolve <attemptId> confirmed
  .\libcal.cmd resolve <attemptId> not_booked
  ```

- 自己在官网手工订了房、占用了每日额度，可以告诉脚本：

  ```powershell
  .\libcal.cmd account hold --date 2026-12-18 --from 10:00 --to 12:00 --note "官网手工预订"
  .\libcal.cmd account release <id>
  ```

官方规则：单笔 15 分钟至 4 小时；每天最多 2 笔、合计最多 8 小时；最多提前 14 天。官网限制更严时以官网为准。

其他帮助：`libcal.cmd help`、`libcal.cmd help auto`、`libcal.cmd book --help`。

## 最终效果

输入时间段后，终端把**能直接订的房间放在最前面**：满足时段的收藏按你的收藏顺序优先，然后是其他满足时段的房间；不满足的房间排在后面并明确标为仅供参考。

```text
Newcastle University Library | 2026-12-15 | 10:00-12:00
FULL MATCHES - bookable for the whole interval (3)
    1 [FAV][FULL] Philip Robinson Library | Level 3 SR332 (#15833) | free 10:00-12:00
    2 [FULL] Philip Robinson Library | Level 3 SR333 (#10998) | free 10:00-12:00
    3 [FULL] Philip Robinson Library | Level 4 SR425 (#11020) | free 10:00-12:00

NOT A FULL MATCH - information only; cannot book here (2)
    4 [PARTIAL] Philip Robinson Library | Level 3 SR334 (#10980) | usable 60/120m continuous, 60m total inside request | score 0.5500
    5 [OUTSIDE] Philip Robinson Library | Level 3 SR331 (#10999) | no overlap; nearest free block gap 30m | score 0.0750
```

选中一个 `FULL` 行号后，脚本自动复核空位并完成预订。真正成功时看到：

```text
BOOKING CONFIRMED
  Location : Philip Robinson Library
  Floor    : Level 3
  Space    : Level 3 SR332
  Date     : Tuesday, December 15th, 2026
  Time     : 10:00 - 12:00
  Reference: b-xxxxxxxx-xxxxxxxx

Scan the QR code on arrival; cancel from the link in the confirmation email.
```

同时大学会发送确认邮件。到达后记得扫码签到；需要取消时使用确认邮件里的链接。

多日连订最后会逐日列出 `confirmed`（已订）、`no_match`（没有合适房）、`unavailable`（都被占）或 `skipped_quota`（当天额度已用完）等结果，订成几天就保留几天，不会为了凑数改订你没选的房间。定时规则每次运行的结果可以在 `libcal.cmd status` 里查看。
