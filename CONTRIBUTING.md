# 开发与本地验证

源码是可直接运行的现代 JavaScript。`src/index.js` 是 Host 入口，`src/chat-native.js` 是预设的原生工具入口；`client.js` 是浏览器模块，无需编译或安装构建依赖。Node 测试使用内置的 `node:test` 和 `node:sqlite`；例如使用 Node 24（24.22.3 已测）或 Node 26（26.15.0 已测）。在干净源码副本根目录执行：

```sh
node --test
npm pack --offline --dry-run --ignore-scripts --json
npm pack --offline --ignore-scripts --json --pack-destination <单独的输出目录>
```

测试应只使用合成数据；不要把真实会话、记忆库、模型凭据或配置放进源码或测试。默认 `node --test` 会跳过需要宿主或可选集成的测试。`DSH_CHAT_NPM_HOST` / `DSH_IMAGE_VAULT_INSTALLED_ROOT` 可指向已验证的独立 npm 宿主安装根（需能解析宿主包）；`DSH_DESK_TEST_HOST` 指向 Desktop 的 `app.asar/dsh`，须使用 `DSH_NODE_EXECUTABLE` 且设置 `ELECTRON_RUN_AS_NODE=1`，不能用普通 Node 读取 ASAR。将 `DSH_WORKSPACE_SAVE_HOST` 设为同一个宿主根可启用真实留存分支。Host 测试需要独立 `HOME`、`USERPROFILE`、`DSH_HOME`、状态与临时目录；不要接入日常 profile 或真实模型。需要 `DSH_MNEMON_TEST_PACKAGE` 的可选联动用例只用另行准备的测试依赖运行，不复用日常安装。

打包前逐项核对预览清单，打包后比较归档的成员及字节和 npm integrity。发布的源码含测试，npm 只收录运行文件、双语用户文档及许可证，两者应分开审查。若需安装验证，请从独立归档副本通过 DSH 官方插件管理安装至隔离 profile，不从开发目录安装。
