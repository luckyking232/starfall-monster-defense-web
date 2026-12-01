# 魔物抵御战 Web

《星落》活动小游戏「魔物抵御战」的独立网页版。浏览器在本地运行原版 Lua 战斗与 FairyGUI 窗口，保留出怪、角色技能、升级选择和结算规则。支持鼠标和触屏。

**[正式游玩](https://fallstar.online/)** · [测试版](https://luckyking232.github.io/starfall-monster-defense-web/play/) · [桌面优化测试版](https://luckyking232.github.io/starfall-monster-defense-web/play/?world=webgl&worldApi=webgl2&worldBatch=1&battleClock=worker&clockWake=message&worldPacket=compact&worldPacketPool=1&publishSteps=4&publishMode=step-pose&sourcePosePackets=1&sourceFullPackets=1&trailHistory=delta&damageBatch=1&damageCommands=1&damageFlatten=1&linearCatapult=1&buffDispatch=indexed&unitMaintenance=lean&summonStorage=weak&annisiCenterSnapshot=1&audioImpactRepeats=1&particleAgeCache=1&rangeGeometry=scalar&emptyTargetClear=1&buffLedger=linked&damageTimeline=sampled&worldLink=direct&renderOwner=worker&effectInverse=linked&buffTargetUidSnapshot=1) · [下载正式版](https://github.com/luckyking232/starfall-monster-defense-web/releases/latest)

![首关中的蒂娜滚石与防御工事](docs/images/battle.webp)

## 怎么玩

在活动主页按「前往」，拖动地图并点击关卡牌面。守住防御工事，积累经验后从原技能卡中选择强化。共有 20 个普通关和 1 个循环关。首次启动会加载引擎、游戏脚本和界面图集，进度条显示当前阶段。

右上齿轮可调整音乐与音效、显示帧率，以及创建、改名、切换或删除本地存档。音效滑杆 100% 对应原始音量的十分之一，音乐可独立调整。进度保存在当前浏览器与网站地址下。调试页可输入 `ALLSTAGES` 开放当前档的关卡和随关角色，或在战斗中输入 `LEVELUP` 进入原版升级流程。主页有三个可以互动的彩蛋。

测试版支持自然横屏和手动竖持横屏。浏览器支持时，可在网页设置中点「进入全屏」，再用「退出全屏」恢复。支持横屏锁定的手机会在进入全屏后尝试锁定横屏，退出时释放。浏览器不提供全屏或横屏锁定时，仍可直接横放手机，或使用「竖持横屏」。战斗较卡时可在设置里开启省电画质，观察实际战场 FPS、慢帧耗时与最近 120 帧中超过 100 毫秒的次数。无尽关卡和结算页显示当前档的最佳击退数及波次，实际使用升一级调试码的对局计入练习纪录。

测试版和正式版各自存档。在旧 GitHub Pages 玩过的玩家可以到测试版设置的「存档」页「导出旧版 Pages 存档」，保留好备份。支持迁移的版本可选择「导入到新存档」，保留当前设备已经存在的槽位。

## 全技能怪海压测

从活动主页或选关打开齿轮，进入「压测」，选定 Canvas 或合并 WebGL 后点「开始怪海压测」。开场即有五名角色、15 项技能和 135 次按原版规则应用的强化。关内免选卡，以固定种子和 2 倍速起步，在场活怪目标每 8 个游戏秒从 100 升至 200、300，击退后持续补充。设置中的「实际配置」可展开核对每一项强化。

战场角落显示当前和最差一秒 FPS。设置中的报告还记录整局 P95/P99、最长出图间隔、超过 100 ms 的次数，以及最差一秒的敌人、弹体、特效和新增飘字。点「结束压测」后可在本页复制报告，再用另一种渲染方式重测。压测使用独立战局，不写普通通关进度和无尽纪录。

## 在自己的电脑运行

下载 Release 附件 `MonsterDefense-v1.0.1.zip`，解压后在含有 `index.html` 的目录启动一个静态服务器。

```sh
python -m http.server 8080 --bind 127.0.0.1
```

用浏览器访问 `http://127.0.0.1:8080/`。WebAssembly、Worker 和资源校验需要 HTTP 的 localhost 或 HTTPS。再次使用同一浏览器与地址即可继续存档。

## 开发

使用 Node.js 22.12 或更新版本。仓库含正式版运行所需的已准备资源。从仓库根目录执行以下命令。

```sh
cd apps/game
npm ci
npm run build
npm run preview
```

默认预览地址为 `http://127.0.0.1:4173/`。[工程结构与测试](docs/development.md) · [运行素材与授权](docs/assets.md) · [版本记录](CHANGELOG.md)。
