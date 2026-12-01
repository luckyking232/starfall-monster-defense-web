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

这条两步姿态路径的第一场完整硬件诊断提交了 13,833 张战场画面，平均 23.055 次/秒，35/600 个整秒达到 30 次提交。帧间隔 P99 为 125.0 ms，最长停顿 283.4 ms，规则推进 27,848/36,000 步（77.36%）。全程 2×，窗口内无输入。实体屏幕采样有缺口。后续版本另加 `--linear-catapult 1 --damage-flatten 1` 对比菲尼斯原目标选择与伤害文字的显示开销。

增加这两项、专用拖尾编码及 uniform 缓存后，两场相同配置的十分钟诊断分别提交 15,953 和 16,587 张，达到 30 次提交的整秒数为 146 和 190，规则推进分别为 88.21% 和 91.38%。第二场由操作者手动置前。DXGI 在第 72 秒后失去输出，不能报告全场物理 P99。即使把预热、收尾和全部未见的提交都计入，17,629 个唯一画面仍不足以填满所需的 594×30 张。采集器现会在输出丢失时记录缺口，并为同一测试窗口重建采集。

真实前台复测可在第一条候选命令同时使用 `--desktop-window --manual-start`，切到专用 Edge 点「开始桌面压测」。日常配对可用 `--submission-window` 替换 `--desktop-window`，记录无界面 Edge 的规则和应用提交，该模式不申请桌面呈现。当前 Buff 试点通过 `--buff-dispatch original|indexed` 单独比较，报告会检查原弹体命中与定时更新确实执行。

两场同机无界面复测都从 300 档开始，全程 2×，窗口内没有输入。旧版使用 `test@ae257a9` 的运行时并补记规则步和画布提交序号。优化版使用上述 WebGL2 候选参数，同时开启 `--damage-flatten 1 --linear-catapult 1 --buff-dispatch indexed`。在优化构建中切换 Canvas 可检查兼容性，复测原版基线应使用原运行时代码。

| 十分钟结果 | 旧版 Canvas | 两步发布候选 |
| --- | ---: | ---: |
| 应用有效战场提交 | 3,806 张（6.34 张/秒） | 16,608 张（27.68 张/秒） |
| 达到 30 次提交的整秒 | 0/600 | 189/600 |
| 提交间隔 P99 | 296.8 ms | 115.6 ms |
| 超过一秒的停顿 | 0 | 0 |
| 规则实际完成／36,000 步 | 15,224（42.29%） | 32,708（90.86%） |

### 每步发布真实姿态与拖尾变化

在同一台 UHD 630 的第三场无界面 600 秒测试中，每次原规则步都可生成新的战场姿态。原显示更新仍在原生边界执行，完整帧读取更新后的模型变换和动画时间。拖尾按每个原规则步恢复各实例的位置、年龄和缩放采样条件。原窗口、短特效和声音继续按原来的顺序处理。

本场应用提交 **24,488 张（40.81 张/秒）**，**568/600** 个整秒达到 30 次，间隔 P99 **81.0 ms**，最长间隔 229.4 ms，逾一秒停顿为零。规则完成 **34,805/36,000 步（96.68%）**。第一分钟为 3,599 步，最后一分钟为 3,144 步。整场原速率是 2×，没有中途输入。此构建距离 594 个达标秒还差 26 秒，规则欠账 P99 约 19.33 秒。

```sh
node scripts/benchmark-stress.cjs --submission-window --backend webgl --world-api webgl2 --world-batch instanced --battle-clock worker --clock-wake message --publish-steps 4 --publish-mode step-pose --world-packet compact --world-packet-pool 1 --source-pose-packets 1 --source-full-packets 1 --trail-history delta --damage-batch 1 --damage-commands 1 --damage-flatten 1 --linear-catapult 1 --buff-dispatch indexed --duration 600 --output test-results/desktop-source-trail
```

同种子 780 步对照逐项检查了 780 个发布状态和 8,005 条有序宿主消息，含 99,806 个按规则步还原的拖尾样本、12,750 条伤害及 5,864 条音效。该段世界传输由 18.02 降至 6.34 MB，视觉传输由 17.65 降至 1.29 MB。实测 17 个发布帧上共 5,644 次绘制的参数与全画幅像素一致。另在实际浏览器主动丢失战场与 HUD 的 WebGL 上下文，检查了原局重建、退出重进和存档。

## 已核实的改动

- Worker 有独立的战斗时钟，并为设置、暂停、选卡及退出保留原生效边界。四步批次与两步发布可在同一构建对照。中间姿态包允许维持原来的完整界面更新节奏。
- 合并战场使用原素材、原透明层次及粒子参数批量提交。在相同的 31 个持续怪海画面中，WebGL1 逐实例与 WebGL2 合批的像素完全一致。该段绘制调用中位数从 2,516 降到 332。
- 紧凑快照从 Lua 源头采集，使用可复用的缓冲，保留视觉事件顺序和轨迹。按原版表示规范化表现时钟后，同一 31 帧在旧格式与紧凑格式间的 RGBA 像素完全一致。规则仍由单一权威状态推进。
- 原伤害数字可按批次发送锚点，由界面播放原动画。同一段 300 档回放的两条路径均产生 6,298 条飘字，UI 消息由 6,487 条降到 80 条，序列化字节数减少 85.4%。普通、暴击、回血和堆叠画面在 Canvas 和 WebGL 各六组采样中逐像素相同。
- 工作线程持有战场画布和主线程持有同一渲染器均可单独选择。渲染器切换、图形恢复、半小时资源回收和三场完整成绩用于决定最终默认路径。现阶段保持实验选项供配对验证。
- 逐次绘制只更新同一程序中发生变化的 WebGL uniform。相同 31 帧的上传次数从 326,399 降至 20,631，WebGL1 与 WebGL2 均核对了每次绘制使用的参数以及全画幅像素。菲尼斯反弹的完整 CPU 回放保留原命中和随机序列，300 档配对平均每个固定步省下 0.80 ms。
- 原弹体命中 Buff 表在 300 档随局长增长。对第 481–780 步和第 9701–10000 步取样，112 型监听数的中位从 27 升至 337.5。按弹体 UID 索引保留原登记顺序和失效条件，周期更新只遍历有定时扣减逻辑的 Buff。相同输入的 1 万步回放核对了世界包、音效、伤害和四个原规则检查点。
