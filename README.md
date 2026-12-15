# QQ 2 for Coopanion / Cortico

通过 OneBot 11 正向 WebSocket 收发 QQ 消息。支持群聊的攒批、压缩和睡眠三档（旧配置里的专注档自动兼容为攒批；被 @、引用回复或戳一戳都会立刻唤醒），按监听名单收取私聊和群聊，查找历史、读取合并转发、挂载图片和读取文件。发送工具会区分已入队、桥确认和结果未知。

## 安装与连接

1. 在 Cortico 或 Coopanion 的 World 扩展页按 npm 包名安装 `cortico-world-qq2`，然后重启。也可解压 Release 的 tarball，在包含 `package.json` 的目录运行 `pnpm install --prod` 后从本地导入。本地导入使用链接，请保留导入目录及其运行依赖。
2. 在 NapCat 或 SnowLuma 开启 OneBot 11 WebSocket **服务器**，设置访问令牌。同机使用 3001 端口时，可填 `ws://127.0.0.1:3001`。地址以协议端配置为准。
3. 在「QQ 2」配置连接地址和令牌，添加允许接收的群号与私聊 QQ 号，再启用。现有官方 QQ World 使用相同的事件来源，切换时先停用旧 World。原有 QQ 2 配置仍在 `worlds.qq2`，工具仍用 `qq2_` 前缀。

如果此前安装过 World ID 同为 `qq2` 的本地旧版，安装正式包时移除旧版的安装条目即可沿用原设置和本地历史。

本包面向 World API 6，已在 Coopanion 0.2.16 和 Cortico 0.2.14 验证装载。语音合成和辅助看图需要配置相应服务。

QQ 语音条默认通过 OneBot 的 `fetch_ptt_text` 调用 QQ 原生转写，NapCat 和 SnowLuma 都提供该动作。QQ2 只传消息号并读取文字结果，无需本机转写服务。动作缺失或转写失败时会显示原因。一条消息含多段语音时，各段保留占位，转写结果随整条消息补发。补发正文会标明原消息号、会话和发言人。升级沿用已有的转写开关和超时设置，旧的转写地址、端口、语言和大小上限设置可以删除。

在「QQ 2 → 语音」保存 MiniMax API Key 后，下一次语音合成即可使用。该面板只显示配置状态，Key 由宿主保存在部署的 .env 中，默认变量名为 `MINIMAX_API_KEY`。

收到 GIF 时会从首帧到末帧均匀取九帧，按行拼成一张 PNG 九宫图，同时原 GIF 与预览都保存在本地。自动看图和 `qq2_get_image` 默认会同时挂出九宫图预览（给模型看画面）和原 GIF 的二进制句柄（不进视觉上下文，供 `save_blob` 保存真动图或 `qq2_draft` 转发），旧缓存中的 GIF 也能按需生成预览。若要把原 GIF 直接作为图片附件挂给视觉模型，可给 `qq2_get_image` 传 `original: true`。字节完全相同的 GIF 沿用原图 SHA-256 查重。

重复来件按原件字节判定。重复图片显示已有编号和标签或可用的文件名，重复文件显示本次文件名和旧编号。需要把原件交给 DevShop 或其他扩展时，用 `qq2_get_attachment` 传完整的 `IMG-N` 或 `FILE-N`。工具回执将原件存入 Cortico 附件库，并提供文件名和 `log:` 句柄。图片原件用二进制附件交接，文件名和扩展名以回执为准。GIF 保留原动画，预览请用 `qq2_get_image`。初次取址或下载失败的文件可按原编号重试。

原名不符合 DevShop 的命名要求时，可在 `attachments` 的 `filename` 使用一个可用的文件名，继续传同一个句柄。例如将 `.gitignore` 导入为 `gitignore.txt`。

### 文字分条发送

在「QQ · 发送」开启自动拆句后，可以选择拆句方式。「按句子」是默认设置，在换行和句末标点处拆分。「按分隔符」只在选定字符串处拆分，留空使用 `/n`，也可以填 `|||` 等字符串。填 `\n` 会按真正的换行拆分。

例如，使用 `/n` 时，`收到！我去看看。/n晚点回你。` 会发成两条 QQ 消息。分隔符不会发出去，空段会跳过。网址和 QQ 表情标记内的分隔符原样保留。超出条数上限的段会合并进最后一条。

裸链接到第一个空白结束。留一个空格再写正文或分隔符，例如 `https://example.com/docs 先看说明/n再聊` 或 `https://example.com/docs /n再聊`。如果链接需要紧贴正文或分隔符，用尖括号包住网址，例如 `<https://example.com/docs>先看说明/n再聊`。裸链接紧贴正文时，标点和分隔符也可能是路径的一部分。

### 发文件到 QQ

在监听名单内的私聊或群聊，Coo 可以把 `log:` 或 `mem:` 附件作为普通 QQ 文件发送，也可以用 `FILE-N` 转发 QQ 来件。先用 `qq2_draft` 指定 `to` 和 `file`，核对后用 `qq2_confirm(decision="send")` 发送。使用附件句柄时，还需提供 `filename`，例如 `报告.pdf`。转发来件时默认沿用原名，原名无效时可以用 `filename` 改名。每份草稿可带一个非空文件，最大 10 MiB。附言需要单独发。

QQ2 通过已配置的 NapCat 或 SnowLuma 上传文件。「桥确认」表示桥返回了文件 ID，本地历史会记录文件名。文件是否可见，以 QQ 聊天记录或群文件为准。引用回复需要另有 QQ 消息号。回执显示「已入队」或「未知」时，先核对 QQ 聊天记录或群文件再补发。

消息通过已配置的 OneBot 协议端收发，已确认的消息可由宿主写入本地历史。发送结果未知时，请先去 QQ 核对。启用辅助视觉或语音合成后，相应媒体或文本会交给所配置的服务处理。

## 构建与发布

源码开发时，用 `pnpm install` 安装依赖，再运行 `pnpm typecheck`、`pnpm test`、`pnpm pack`。类型检查和测试使用同一源码工作区中的 Cortico checkout。安装包包含已构建的面板，运行只依赖宿主的扩展 API 和清单所列的 npm 依赖。

修改工具描述或环境提示词后，从 Cortico 源码目录运行 `pnpm describe:extension <扩展目录>` 重新生成 `describe.json`。打包后，在干净目录解包、安装生产依赖，并用 Cortico 的 `check:extension` 检查解包产物和自描述是否一致。公开发行时，把验证通过的同一份 tarball 发到 npm。扩展市场通过清单里的 `cortico-world` 关键字收录。

## 许可

`src/onebot/` 中的 OneBot、消息解析、历史和视觉模块基于 [Cortico v0.2.17 的 QQ 源码](https://github.com/Pal-AI-Lab/Cortico/tree/v0.2.17/src/worlds/qq)，使用随包的 [MIT 许可](LICENSE)。QQ 2 扩展也采用 MIT 许可。
