# 听见英语

为“盲听 → 手动切段 → 循环跟读 → 揭晓原文”设计的单用户英语口语练习程序。

## 当前功能

- 导入 MP3、M4A、WAV 等音频，长波形可以左右拖动和缩放
- 左上角资料库保存全部音频，可在手机和电脑之间切换
- 播放中点击两次“标记”生成片段，片段可循环、暂停和微调
- 跟读片段可收藏，也可只查看收藏
- Whisper 英语语音转文字，文字默认隐藏
- 音频保存在服务器文件目录，项目、片段、收藏和文字保存在 SQLite
- 每次编辑保留项目修订，使用版本号避免多设备静默覆盖
- 单用户密码登录；浏览器不再持久保存新业务数据
- 旧版浏览器数据可从左上角资料库一次性迁移到服务器

## Ubuntu 安装

需要 Python 3.10 或更高版本，以及 `python3-venv`。

第一次运行：

```bash
./setup-ubuntu.sh
cp .env.example .env
nano .env
./start-ubuntu.sh
```

至少要修改 `.env` 中的 `TINGJIAN_PASSWORD`。默认只监听
`127.0.0.1:8765`，适合在前面使用 Caddy 或 Nginx 提供 HTTPS。

第一次使用“语音转文字”时会下载 `base.en` 模型。下载完成后，转写在服务器本地
运行。需要更高准确率时可在 `.env` 增加：

```dotenv
WHISPER_MODEL=small.en
```

## 数据和备份

默认业务数据目录是 `.data/`：

```text
.data/
├── audio/                 # 原始音频
├── tingjian.sqlite3       # 当前项目、片段和收藏
├── tingjian.sqlite3-wal   # SQLite 运行中的写前日志（可能存在）
└── .session-secret        # 登录会话密钥
```

`.data/` 和 `.env` 都已排除在 Git 之外。备份时先停止服务，再整体复制 `.data/`；
恢复时也应整体恢复该目录。删除资料库中的音频采用软删除，重新导入同一文件可以
恢复原项目。

## 公网部署

不要长期直接使用 `http://公网 IP:8765`：HTTP 不会加密登录密码或音频。建议让
应用保持监听 `127.0.0.1:8765`，再用 Caddy/Nginx 和域名反向代理，并在 HTTPS
启用后把 `.env` 中的 `TINGJIAN_COOKIE_SECURE` 改为 `1`。

仅做临时公网测试时，可设置：

```dotenv
TINGJIAN_HOST=0.0.0.0
TINGJIAN_COOKIE_SECURE=0
```

同时只在云安全组/防火墙中开放确实需要的端口。

## 快捷键

- `Space`：播放或暂停（在文字输入框内只会输入空格）
- `M`：记录片段起点或终点

## 回归测试

```bash
.venv/bin/python -m unittest discover -s tests -p 'test_*.py' -v
node --test tests/core.test.js
```
