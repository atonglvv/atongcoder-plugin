# JetBrains 回滚点隔离 IDEA 验证记录

状态：一次性验证记录 / 最后更新：2026-12-31 / 适用范围：macOS arm64、IDEA 2026.1.4（IU-261.26222.65）

## 验证目标

证明 JetBrains 壳不是"只编译通过"：在当前 `buildPlugin` 产物里，真实的
`EditorGateway` + `IdeCheckpointHost` + `CheckpointStore` 能在真实 IDEA 中完成
从未保存缓冲区建快照、回滚、冲突保护、删除新建文件，并能与真实 Core 握手。

## 方法

- 使用独立 `IDEA_PROPERTIES`（`idea.config.path` / `idea.system.path` / `idea.log.path` 全部指向
  仓库 `.cache/idea-verify/`），**不复用用户正在运行的 IDEA 配置**。
- 把 `./gradlew --offline buildPlugin` 生成的 `vibecoding-jetbrains-0.1.0-darwin-arm64.zip`
  解压到隔离配置的插件目录；另放一个**临时** StartupActivity 验证插件（不随产品发布）。
- 验证插件仅在项目路径精确等于隔离测试工程时运行；逐项执行生产代码并写入 `result.txt`，
  最后通过 `ApplicationManager.exit` 退出隔离实例。
- 该临时插件依赖生产插件 id `dev.vibecoding`，使用真实 Core 二进制
  `dist/core/vibecoding-core-darwin-arm64` 启动生产 `CoreConnection`。

## 结果

`result.txt` 最终输出：

```text
PASS fs/write applied
PASS write landed in unsaved buffer
PASS settle records stats
PASS merge restore of agent buffer
PASS document is back to before
PASS restore is undoable via IDE undo stack
PASS merge reports conflict for user edit
PASS merge does not overwrite user edit
PASS hard restore overwrites
PASS new file exists in buffer
PASS rollback deletes agent-created file
PASS deleted file is gone from editor view
PASS real Core starts with production shell
PASS real Core forwards checkpoint/list (capability accepted)
ALL PASS
```

## 明确了什么 / 没证明什么

证明：

- `fs/write` 通过 `WriteCommandAction` + `Document.setText` 进入未保存缓冲区；
- 快照覆盖未保存缓冲区内容，`settle` 记录改动统计；
- merge 回滚能恢复 `before`，用户手改时报告冲突且不覆盖，`hard` 才覆盖；
- Agent 新建的文件随回滚删除；
- 回滚已打开文件后，IDEA 的 `UndoManager` 能撤销回滚（恢复 `after` 内容）；
- 生产壳以 `checkpoint: true` 握手，真实 Core 接受并转发 `checkpoint/list`。

没有证明：

- **没有人工点击审批弹窗、回滚菜单/快速选择**；验证插件直接调用生产底层，不覆盖 UI 交互；
- 只覆盖 macOS arm64 与这一个 IDEA 版本；
- 临时验证插件不在仓库内，不能替代 CI 回归或人工手测；
- 二进制文件按设计不直接恢复，只报告冲突。
