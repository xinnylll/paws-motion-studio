# PAWS Motion Studio

Signature Work 的本地工作台。支持单图和带正面照的多视图。流程分成三步：

1. 用 Tripo 生成带贴图的网格，或导入贴图内嵌、未绑骨、无动画的 GLB（最大 150 MB）。预览并确认模型。
2. 用本机 Blender 和 Quadruped Auto Rig 绑骨。选择「AI 自动校正蒙皮与骨架」或「手动微调关节」，对比初稿与校正版，确认希望用于动画的版本。
3. 点击套用动作，将 Beagle 动作库迁移到已确认的骨架，预览并下载。

## 运行

在 Windows 上运行 `Start-Studio.ps1`，或在这个目录执行 `npm ci` 和 `npm start`。然后打开 [PAWS Motion Studio](http://127.0.0.1:4317)。需要 Node.js 22 或更新版本、本机 Blender 和既有插件与动作库。

在「API 设置」的「Tripo · 建模」中连接 Tripo API Key。在 Windows 上，验证通过后，工作台用 Windows 数据保护功能加密密钥，将密文保存在 `.data/tripo-key.dpapi`。同一台电脑上的同一 Windows 用户启动工作台时会自动读取。也可以在启动前设置 `TRIPO_API_KEY`，工作台在没有读到已保存密钥时会使用它。照片在生成时发送给 Tripo，模型结果保存在 `.data`。服务只监听本机地址。生成请求会使用 Tripo 账户额度。[Tripo 上传接口](https://developers.tripo3d.com/en/docs/files) · [Tripo 图片生成接口](https://developers.tripo3d.com/en/docs/generation-image-to-model/standard) · [Tripo 多视图接口](https://developers.tripo3d.com/en/docs/generation-multiview-to-model/standard)

在「API 设置」的「168hours · 校正」中保存 168hours API Key。Windows 加密文件为 `.data/168hours-key.dpapi`，也可使用环境变量 `PAWS_168HOURS_KEY`。点击「AI 自动校正蒙皮与骨架」时，工作台通过 `https://www.168hours.top:20004/v1/chat/completions` 调用 `codex-auto-review`，提交四视图骨架叠图、关节坐标、动作采样图、局部顶点权重及变形统计，按服务商规则计费。本机生成叠图需要 Python 和 Pillow。

## 蒙皮优化与动作检查

首次绑骨会根据腹部离地高度、耳骨及尾骨长度调整蒙皮。系统会在导入副本的肩、髋、肘、膝等关节附近细分过长的边，保留 UV 和材质。超过 8 万顶点、带形态键或未通过检查的网格跳过细分。原始 GLB 保持不变。此步骤做局部细分，不会生成完整的四边面布线。

Blender 自动检查动作库中的每个动作，每个动作均匀采样最多七帧，包含首尾帧。当前动作库共 43 个动作、301 帧。程序先在变形较大的姿势上优化局部权重，再用全部采样复测，最多三轮本地计算，无需 API。误差为边长变化除以原边长（下限为身高的 0.8%）后的均方值。还会统计面积缩小至原来四分之一以下的三角面。平均误差必须下降，单动作和整体峰值、塌陷数量也受限制。低误差不能保证没有穿模或脚掌滑动。

在第二步可另外选择 1–3 轮 AI 校正，默认 1 轮。每轮调用一次 168hours，提交骨架图、六个高变形姿势的投影和诊断数据。API 提议关节位移及局部骨骼之间的权重转移。每轮重新生成检测数据，并保存通过复测的结果。没有新建议、复测不通过或单轮相对改善小于 0.1% 时提前停止。后续请求失败时保留上一轮成功结果。

在第三步「动作检查」中选择动作，会跳到采样误差最大的一帧。排名前六的动作还检查该帧非相邻三角面相交情况，毛发接触等也可能被计入。旧任务可以从「历史模型」打开，点击「从原模型重新绑骨」会创建副本，无需重新使用 Tripo。运行 `node --test` 检查校正结果的取舍规则。

Blender 在本机应用关节位移，重新计算并检查蒙皮。单次位移上限为模型高度的 6%。手动微调以当前校正版为起点，输入 0.5 表示移动身高的 0.5%。每次校正生成独立的 `adjusted-*.blend` 和 `adjusted-*.glb`。校正失败时可以继续使用上次结果。确认骨架后，动作使用确认时选中的版本。

可以点「载入示例模型」，从未绑骨的贵宾犬开始体验三步。首页的贵宾犬预览为已校准的示例。当前四足插件适合站立且四条腿可分辨的犬类模型。上传多视图时至少提供正面及另一个角度。

## 定格并导出 3D 打印文件

在预览中选动作，拖动时间轴会暂停，播放键两侧的按钮可切到相邻关键帧。点「3D 打印」也会立即暂停，固定这一瞬间的实际蒙皮形状。静态模型同样可用。

本机 Blender 会按模型最长边的 0.3% 进行体素重建，检查是否为单个封闭网格。支持最多 25 万个输入三角面。默认合并椭圆底座，取消勾选会重新生成。可旋转预览打印实体，设置整体最长边（20–500 mm，默认 100 mm，含底座）。两个下载按钮使用同一份网格。3MF 标记毫米单位，导入 STL 时请选择毫米。打印文件不含贴图、动画或骨架。

这一步不调用外部 API。体素重建可能平滑细节或合并靠近的部位。封闭性检查无法保证模型稳固，打印前仍需在切片软件中检查接触面、薄处和悬空部位，并按需加支撑。

## 本机路径

| 环境变量 | 默认值 |
| --- | --- |
| `BLENDER_BIN` | `C:/Program Files/Blender Foundation/Blender 5.2/blender.exe` |
| `QAR_ROOT` | `D:/sw/quadruped_auto_rig` |
| `QAR_LIBRARY` | `D:/sw/beagle_retarget_work/animation_library/贵宾犬_Beagle_动作库.blend` |
| `PAWS_DEMO_SOURCE` | `D:/sw/poodle+dog+3d+model1019/tripo_convert_553ec948-5811-462c-a6e6-6f971a856d76.fbx` |
| `TRIPO_MODEL` | `v3.1-20260211` |

要更新首页校准示例，将校准后的 GLB 复制到 `.data/demo.glb`。每个任务的原始模型、绑骨预览 `rigged.glb`、可继续编辑的 `rigged.blend` 和各步日志都保存在各自的 `.data` 子目录中。第三步从该 Blender 工程读取已确认的骨架。

人工校准后，从本地发布到对应任务：`node scripts/publish-reviewed.mjs <任务 ID> <校准版 GLB 路径>`。工作台会自动显示校准版，初稿仍保留在任务目录里。
