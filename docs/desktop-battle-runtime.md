# 桌面战斗运行时性能候选

本轮以 `test@ae257a9` 为参照。验收设备为 i5-10400、UHD 630，Edge 硬件加速，1334×750 完整画质。压测仍从设置进入，固定种子 70441022、五人 15 技能及 135 次合法强化，选择 2×。战斗就绪后预热 30 秒且进入 300 活怪目标档，从同时满足两项起连续计时 600 秒。

**目标仍待验收。** 三场独立单局均需 ≥594/600 个整秒达到 30 个有效战场帧，帧间隔 P99 ≤1000/30 ms，超过一秒的停顿为零，规则推进达到原参考时钟的 99%。规则欠账、显示滞后、重载输入与原版观感分别核对。

## 怎样复测

在 `apps/game` 执行命令。基线和候选使用不同证据目录。脚本会记录所选参数、实际后端、玩家包指纹及每秒原始结果。

```sh
npm ci
npm run check:inputs
npm run test:benchmark
npm run build
node scripts/benchmark-stress.cjs --desktop-window --backend canvas --duration 600 --output test-results/desktop-reference
node scripts/benchmark-stress.cjs --desktop-window --backend webgl --world-api webgl2 --world-batch instanced --battle-clock worker --clock-wake message --publish-steps 2 --publish-mode pose --world-packet compact --world-packet-pool 1 --damage-batch 1 --damage-commands 1 --duration 600 --output test-results/desktop-candidate
```

Windows 的实体屏幕计时使用 Desktop Duplication，读取专用测试窗口内战场画布的小标记。通过 `CXX` 或 PATH 提供带 Windows SDK 兼容头文件及 D3D11/DXGI 库的 C++17 编译器。规则步由 Worker 独立记录。画布提交、可归属的桌面呈现、后台切换、图形上下文丢失都保留各自记录。系统拒绝窗口前台请求或采样有缺口时，屏幕呈现结论列为待核验。

## 已核实的改动

- Worker 有独立的战斗时钟，并为设置、暂停、选卡及退出保留原生效边界。四步批次与两步发布可在同一构建对照。中间姿态包允许维持原来的完整界面更新节奏。
- 合并战场使用原素材、原透明层次及粒子参数批量提交。在相同的 31 个持续怪海画面中，WebGL1 逐实例与 WebGL2 合批的像素完全一致。该段绘制调用中位数从 2,516 降到 332。
- 紧凑快照从 Lua 源头采集，使用可复用的缓冲，保留视觉事件顺序和轨迹。按原版表示规范化表现时钟后，同一 31 帧在旧格式与紧凑格式间的 RGBA 像素完全一致。规则仍由单一权威状态推进。
- 原伤害数字可按批次发送锚点，由界面播放原动画。同一段 300 档回放的两条路径均产生 6,298 条飘字，UI 消息由 6,487 条降到 80 条，序列化字节数减少 85.4%。普通、暴击、回血和堆叠画面在 Canvas 和 WebGL 各六组采样中逐像素相同。
- 工作线程持有战场画布和主线程持有同一渲染器均可单独选择。渲染器切换、图形恢复、半小时资源回收和三场完整成绩用于决定最终默认路径。现阶段保持实验选项供配对验证。
