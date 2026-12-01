# Lumi Words 交接（2026-12-01）

> 新会话先读本文件，再读 `AGENTS.md`。所有结论以「实测」为准，没在真机跑过的写「真机待测」。

## 1 项目

英语学习 App，网页版与 iOS / Android 安装版共用同一套前端。

- 前端：纯 HTML + CSS + 原生 JS，**无框架、无构建、无 npm、无 ES module**。
- 后端：Supabase 项目 `ajyvmcqrttcalhliagnr`，用到的 Edge Function：`ai-gateway`（聊天 / 纠错 / 评分 / TTS / ASR）、`a4-webrtc`（实时语音通话）。
- 网页托管：GitHub Pages（`zhaozihao2752405105.github.io`）。
- iOS：GitHub Actions `build-unsigned-ipa`（`macos-15`）出未签名 IPA，App Store 之外用 LiveContainer / AltStore / SideStore 装。
- Android：`build-android-apk` 出 debug 包（`com.lumiwords.app.debug`，可与正式包并存）。

## 2 目录

| 路径 | 说明 |
| --- | --- |
| `site-build-v559/` | 站点源码（**没有 git**）。改动全在这里。 |
| `site-build-v559/assets/` | 常改：`study.js`、`ui-v2.css`、`chat.js`、`lumi.js`、`lumi-chat.css`、`core/voice.js`、`core/config.js`、`core/db.js`、`core/a4/engine.js`、`core/native.js`、`core/motion.js` |
| `upgrade/` | 发布与测试脚本（见第 7 节） |
| `upgrade/ios-src/App/*.swift` | iOS 原生壳：WKWebView、本机 http 服务、`LumiNet` 桥、热更 |
| `upgrade/rc/` | 发布候选产物（网页 zip、IPA） |
| `lumi-ios-clone/` | iOS/Android 源码工作副本，**remote 里带 PAT，禁止打印** |
| `backups/` | 版本快照（站点全量 zip + 热更包 + `BACKUP.json` + `RESTORE.md`） |
| `tests/` | Playwright 脚本（Node，见第 8 节） |
| `docs/goals/lumi-experience-upgrade/` | PROGRESS / CHECKLIST / DECISIONS / BLOCKERS / REPORTS / EVIDENCE |
| `.tmp/design-lab/` | mock 沙盒，不是站点 |

## 3 当前状态（2026-12-01 10:30）

| 项 | 值 |
| --- | --- |
| 线上网页 | **v52.99.73**，`sw.js` CACHE `eng45-v632` / BUILD `20261130perf18`，Pages 提交 `9f1aa750`，热更提交 `108c6c6d` |
| iOS 源码 | **1.3.8 (29)** 已推，提交 `ee3ebe86`（payload 22,714,279B） |
| iOS 已发 Release | **`v1.3.8-ios`**（1.3.8 / build 29，26,103,261B，sha256 `b6b32ad0a7b5…`），源已更新到 1.3.8 |
| Android | 1.1.4 / versionCode 6，Release `v1.1.4-android` |
| 图标 | **冻结**，用户已在 iPhone 主屏验收，禁止再导出替换（D-0008） |

已完成（近期）：四页重排、Lumi 对话页、实时语音过桥、写作自动评分、口语 AI 阅卷、知识点门禁、音效、预览站、学习页一屏锁定、复习页/我的页/专项训练页布局、切页零位移、自动朗读修复（服务端 TTS 优先 + 手势内解锁 speechSynthesis）。

## 4 关键设计决策

- 配色：银雾蓝 + 珍珠白 + 浅金；磨砂玻璃卡、胶囊按钮。
- 液态玻璃 `assets/liquid.css` / `liquid.js` **只用于预览站实验**，生产用旧样式（用户明确要求）。
- AI 对外叫「Lumi」，代码里仍是 `window.AI`；`window.AI` 改名会让全站崩。
- 底栏固定四页（学习 / 复习 / Lumi / 我的）。一屏锁定只对 today / review / chat 生效；`settings`、`words`、`write` 永不锁（`core/native.js` 的 `mustScroll()`）。
- 朗读：默认自动朗读，顶部 🔊/🔇 控制，`■` 随时停；只读英文主体（中文回复整条读中文）；服务端 TTS 有 3.5s 看门狗，但**只要还有在途 TTS 请求就继续等**，不退本机音色。
- 命名：`v2-` 页面、`lg-` 玻璃、`lf-`/`lc-` 形象与输入栏、`dr-` 专项训练。

## 5 待办

1. **真机验收**（用户手动）：学习页一屏不滚、复习页/我的页可滚、朗读音色与延迟、Lumi 内麦克风、专项训练顶栏。
2. iOS 构建配额：macOS arm64 排队约 11 分钟即被容量判定取消，用 `upgrade/ios_chase.py` 多标签轮换抢（1.3.8 由 `macos-15-intel` 跑成，run `46570672357`）。
3. 「我的」页学习难度块 6 个下拉的左边缘仍不统一（全局/单词/… 与「Lumi 口语」不同），用户提过但未改。
4. `tests/mobile.spec.ts`（10 页 × 7 设备的适配矩阵）只写了 `tests/pages.ts` + `tests/checks.ts`，用例还没落地。
5. 口语阅卷只测过 stub，真网关未联调。
6. `preview.html` 加版本参数避免缓存。

## 6 坑（按踩过的顺序）

### 发布与仓库
- **发布必须三件套同时改**：`sw.js` 的 CACHE + BUILD + 所有资源的 `?v=`。统一用 `python upgrade/bump_assets.py <perfBuild> <cache> <version>`，别手改。
- 顺序不能颠倒：`build_ios_payload.py`（打 payload）→ `patch_ios_build.py`（改 project.yml 版本）→ 复制 zip 到 `lumi-ios-clone/` → `push_files_api.py`。反了会带着旧版本号构建。
- `push_files_api.py` 读的是**带 `.git` 的 `lumi-ios-clone/`**，所以必须先把 `.tmp/lumi-ios-clone/ios-src.zip` 复制过去。
- `git push` / `curl` 在本机因 schannel `SEC_E_NO_CREDENTIALS` 不可用，一律走 GitHub REST（`push_files_api.py`、`push_web_live_files.py`、`deploy_pages.py`、`make_release.py`）。
- **GitHub macOS 跑者容量**：`macos-15`/`macos-13` 排队约 15 分钟拿不到机器，job 直接判失败，注解原文 `The job was not acquired by Runner of type hosted even after multiple attempts`。对策：取消所有旧 sha 的排队 run（`POST /actions/runs/{id}/cancel`），停用抢跑者的 `sim-shots` 工作流，然后只留一个最新 run 等。`upgrade/build_ios_retry2.py` 会反复 dispatch，但会同时挂多个排队任务，用前先看清。

### 前端
- 文案替换别碰标识符：曾把 `window.AI =` 改成 `window.Lumi =`，全站崩。
- `P.inLiveCall()` 为真时不要再叠 TTS，否则两路同时响（听着是杂音）。
- iOS Safari 只在**用户手势内**允许首次 `speechSynthesis`：发送按钮里要调 `Voice.primeSpeech()`（播一个音量 0 的空串）解锁；回放走 `Voice.primeAudio()` 复用同一个 `Audio` 元素。
- `Voice.asrSupported` 是**布尔**不是函数（`ttsSupported` 也是），别写成 `typeof === 'function'` 分支依赖。
- 配置在 `window.APP_CONFIG`（`assets/core/config.js`），**不是** `window.CONFIG`；`core/a4/engine.js` 曾因此拿到空 `SUPABASE_URL`，表现出来是「这个环境拿不到麦克风」。
- `body{display:flex}` + `.app{margin:0 auto}` 会把主列缩到 312px。
- 同名函数被提升覆盖，新函数先查重名。
- 一屏锁定的连锁反应：`.v2-home-next` 一旦 `overflow:hidden`，任何展开内容都滚不到；`fitHome()` 量到超高会加 `.v2-tight*`，随之改 padding/gap → 视觉上就是「切页时内容先靠上再下移」。修法是让骨架与真实结构同构、动画只淡入、去掉延迟二次测量。
- 设置页表单：`.v2-set-details` 与内层 `.v2-set-row` 都有自己的左右 padding，会双重缩进；统一用 `--lumi-page-x`（14px）与 `--lumi-set-pad`（19px）。
- 输入框/下拉字号 **≥16px**，否则 iOS Safari 聚焦会整页放大。

### 工具链
- 本机没有 node/npm。用 `export PATH="/c/Users/Aa138/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin:$PATH"`（node v24.21.0）；pnpm 入口是 `node .../pnpm/bin/pnpm.mjs`。
- JS 语法检查：`node --check <file>`；早期没有 node 时用的是 CDP `Runtime.compileScript` 或页面内 `new Function(src)`。
- Playwright：`page.route` **后注册的先匹配**，catch-all 必须最先注册（`**/rest/v1/**` 在 `**/rest/v1/rpc/**` 之前）。`serviceWorkers:'block'` 必须加，否则 SW 喂旧文件。
- 需要登录的页面：`page.route('**/assets/core/auth.js*')` 注入 `window.AppAuth`，且 **`displayName` 必须是函数**（`displayName:function(){return "测试";}`），否则整页报 `AppAuth.displayName is not a function`。
- 聊天页要真正走通还得在 `addInitScript` 里写 `localStorage['sb-ajyvmcqrttcalhliagnr-auth-token']`，否则 `chatStream` 报 `not_authenticated`。
- 无头 WebKit 没有语音引擎（`ttsSupported:false`），测本地朗读链路必须注入假 `speechSynthesis`（`FAKE_TTS=1` 那套）。
- CDP（`upgrade/cdp.py`）必须先 `Network.enable`，否则 `setCacheDisabled` / `setBypassServiceWorker` 静默失效；`send()` 直接返回 result，不是 `{'result':...}`。
- 当前模型看不到图（`read_image` 报 `model ... does not declare image input`），只能靠 DOM 几何断言，截图仅作存档。
- Python 补丁脚本一律 `io.open(..., newline='')` 读、`.replace('\r\n','\n')` 归一、写回时还原 CRLF；`ui-v2.css` 里混用过 LF/CRLF，双重 `crlf()` 会匹配失败。
- 大文件下载用分块 `read(1<<20)` + 重试（GitHub API 会 `IncompleteRead`）。
- 删除沙盒会因 8009 端口占用失败但内容已删；`job_kill` 会连静态服务一起杀。

## 7 运行与发布

```bash
# 本地站点（8006）
python -m http.server 8006 --directory site-build-v559
# 离线演示：任意页面加 ?mock=1；各页导航：preview.html

# 网页发布（三步）
python upgrade/bump_assets.py 20261130perf18 eng45-v632 v52.99.73
python upgrade/deploy_pages.py            # Pages，逐文件比对 LIVE OK
python upgrade/make_web_live.py           # 生成热更 zip
python upgrade/push_web_live_files.py "hot v52.99.73: ..." .tmp/web-live-hot

# iOS
python upgrade/build_ios_payload.py       # 打 web/ 进 ios-src.zip
python upgrade/patch_ios_build.py         # 改 project.yml 版本（幂等）
python -c "import shutil;shutil.copyfile('E:/wrok/.tmp/lumi-ios-clone/ios-src.zip','E:/wrok/lumi-ios-clone/ios-src.zip')"
python upgrade/push_files_api.py "ios: 1.3.8 (29) ..." ios-src.zip
# 等 Actions 成功 → 取包 → 发 Release → 更新 AltStore 源
python upgrade/fetch_ios_artifact.py <run_id>
python upgrade/make_release.py "v1.3.8-ios" "Lumi Words 1.3.8 (iOS, build 29)" "<notes>" upgrade/rc/LumiWords-1.3.8-unsigned.ipa
```

### 7.1 备份与回滚

- 快照：`backups/v52.99.68-20261130/`（站点 zip 的 sha256 与发布包一致，是逐字节可信的还原点）。
- 打新备份：`python upgrade/make_backup.py`（按当前 `APP_VERSION` 建目录）。
- 回滚：`python upgrade/rollback_to.py v52.99.68`（校验 → 覆盖 → 升版本 → 推 Pages → 推热更）；`--local` 只改本地，`--no-bump` 不动版本号，`--list` 列可用版本。回滚前自动存 `backups/_pre-rollback-<时间>.zip`。

## 8 测试脚本（`tests/`，Node + Playwright）

| 脚本 | 作用 |
| --- | --- |
| `verify-jump-all.mjs` | 四页 × 320/360/390/440 切页位移，判据 `delta > 0.5` 失败 |
| `probe-native-scroll.mjs` | 安装版一屏锁定/可滚（注入 `window.LumiNative`） |
| `probe-today-mock.mjs` | 首页建议卡渲染与不滚 |
| `verify-drill.mjs` | 专项训练：带参 / 自动选 / 空状态 / mock，3 宽度 |
| `verify-drill-entry.mjs` | 从今日页点「接下来这样练」→ drill 带 `from`+`kp`+`mock` |
| `verify-lumi-mic.mjs` | Lumi 麦克风：授权、拒绝、无设备、占用、内置浏览器、兜底 |
| `probe-chat-errors.mjs` | 聊天错误文案：abort / 401 / 403 / 500 / 正常 SSE |
| `probe-tts-latency.mjs` | 本机 TTS 通道：首句耗时、日志 |
| `probe-tts-server.mjs` | 服务端 TTS 通道：慢响应不看门狗（`TTS_DELAY=5000`） |
| `probe-v529972-fixes.mjs` | 水平测试按钮整行、无朗读键、无 nav 细线 |
| `probe-settings5.mjs` | 我的页：16px、下拉不截断、底栏对称 |
| `fixtures.mjs` / `pages.ts` / `checks.ts` | 通用桩（AppAuth、RPC、种子）与页面清单 |

跑法：`export PATH="/c/Users/Aa138/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin:$PATH" && node tests/<脚本>.mjs`。

## 9 链接

- 线上：<https://zhaozihao2752405105.github.io/>（`/today.html`、`/review.html`、`/chat.html`、`/settings.html`、`/preview.html`）
- 站点仓库（Pages 部署目标）：<https://github.com/zhaozihao2752405105/zhaozihao2752405105.github.io>
- iOS / 热更仓库：<https://github.com/zhaozihao2752405105/lumi-ios>
- Release 列表：<https://github.com/zhaozihao2752405105/lumi-ios/releases>
- AltStore 源：<https://raw.githubusercontent.com/zhaozihao2752405105/lumi-ios/main/altstore-source.json>
  - LiveContainer 加源深链：`livecontainer://source?url=https%3A%2F%2Fraw.githubusercontent.com%2Fzhaozihao2752405105%2Flumi-ios%2Fmain%2Faltstore-source.json`
  - 直装深链：`livecontainer://install?url=<urlencode(ipa 直链)>`
  - IPA 直链形如：`https://github.com/zhaozihao2752405105/lumi-ios/releases/download/v<VER>-ios/LumiWords-<VER>-unsigned.ipa`
- 本交接文件：<https://zhaozihao2752405105.github.io/HANDOFF-NEW-AGENT.md>

## 10 沟通偏好

中文；只改要求的部分，不擅自改视觉；先做完再汇报，不先问许可；结论给数字（机型、px、是否零滚动、耗时 ms）；没真机验证的一律标「真机待测」；状态只用 NOT_STARTED / IN_PROGRESS / PASS / PARTIAL / BLOCKED / WAIT_DEVICE / WAIT_AUTH / WAIT_ASSET，禁止虚报 PASS。