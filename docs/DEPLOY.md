# 部署与设计说明

本文记录决策依据与落地步骤。上游 KR 的现状作为参照基线（2026-12-01 核查）。

## 1. 为什么是 NAS，不是 MagicBook

| 候选 | 常驻性 | 数据主权 | 脚本改造 | 结论 |
|---|---|---|---|---|
| MagicBook + WSL | 差（合盖休眠、Windows 更新重启） | 中 | 零改 | 备选 |
| MagicBook + Windows 原生 | 差 | 中 | 需重写 bash 包装，双言维护 | 否决 |
| **NAS（本方案）** | **好（7×24）** | **好（数据就在家）** | 零改（同 aarch64 + 容器内 Linux） | **采用** |

NAS 的短板是性能（RK3568，4×A55 @2.0GHz，3.8G 内存），因此把重活留在云端：
编译、ASR、视频流、GitHub 操作全部经 Komari 面板远程执行。

## 2. 依赖审计结论（为什么要这些、不要那些）

审计方法：对 `scripts/` 全量扫描命令调用点，而非凭印象。

| 工具 | 上游用法 | 本镜像 | 依据 |
|---|---|---|---|
| python3 | 42 个脚本 | ✅ 装 | 知识库 `kb_*.py` 全家 |
| **jieba** | 3 个（检索/索引/归档） | ✅ apt `python3-jieba` | 分词与倒排索引核心 |
| **python-docx** | 4 个公文/文档生成脚本 | ✅ apt `python3-docx` | 本地出交付物时用 |
| **cryptography** | 仅 `ctyun_auth.py` | ✅ apt `python3-cryptography` | 与 CTYun 认证相关，体积小即装 |
| **playwright** | 仅 2 个 CDP 抽取脚本 | ❌ 不装 | 跑在云电脑侧，NAS 不涉及 |
| node24 | dsh 本体 + 5 个脚本 | ✅ 基座自带 | dsh 要求 node ≥24.9 |
| git | 3 个（备份/密钥校验） | ✅ 装 | 推送私有仓库 |
| build-essential | 原生模块（ssh2 / cpu-features） | ✅ 装 | 保证 `pnpm install` 可编译 |
| supervisor | — | ✅ 装 | 容器内三进程守护 |
| **gh** | **脚本零调用**（仅 agent 交互用） | ❌ 不装 | GitHub 操作走远端 |
| **rclone** | 仅 `kb_backup_nas.sh` | ❌ 不装 | NAS 即主本，该脚本语义自我指涉，退役 |
| **yt-dlp / ffmpeg** | 3 个（视频/ASR） | ❌ 不装 | 视频与 ASR 全部远端执行 |
| **jq** | 仅 `weekly-update.sh` | ❌ 不装 | 该脚本是云端主机维护脚本，留在云端 |

> **为什么 Python 依赖走 apt 而非 pip**：基础镜像的系统 pip 对 jieba 的旧式
> `setup.py` 会报 `metadata-generation-failed`（实测构建失败）；改为 Debian 官方包后
> 构建可复现、无需构建期联网。`python3-jieba` 在 trixie 中的版本是 0.42.1-5。

### magpie 为什么用官方镜像

官方 `ghcr.io/yetone/magpie`（`linux/amd64` + `linux/arm64`）已内置
`npx`、`node`、`npm`（Node 24）与 `uvx`、`uv`、`python`、`python3`，
正好覆盖我们实测到的依赖：上游 `library.json` 里 MCP server 的启动命令是
`npx -y @amap/amap-maps-mcp-server`、`npx -y firecrawl-mcp` 以及
`magpie mcp artifacts|search`（自带）。因此无需自建 magpie 层。

镜像特性：Debian 13 slim + bash + curl，nonroot（uid 65532），自带 `HEALTHCHECK`，
数据全部落在 `/config`（配置、登录、插件、Bun 缓存都在里面）。

## 3. dsh-proxy 为什么必须打包

`dsh-proxy` 不是 `@deepseek-ai/dsh` npm 包的一部分（该包 bin 只有 `dsh`），
而是独立的小型反代（3 个零依赖 JS 文件）。它解决三个真实问题：

1. **launch-token 换手**：dsh-web 启动时打印 `?token=...`，浏览器每次重启都要换新 token。
   代理在收到 401 时调用 `ensureToken({forceRefresh:true})` 重扫日志、补上 token 重试，
   用户无需手工粘贴。
2. **回环头清洗**：剥离 `X-Forwarded-For`、`CF-Connecting-IP` 等，让 dsh-web 认为是
   本机回环请求，绕过 loopback-only 限制。
3. **JS/HTML 垫片**：向页面注入 `crypto.randomUUID` polyfill——该 API 只在安全上下文
   （https）存在，通过 http 访问时会缺失。

**自愈能力**：因为第 1 点是请求时按需重扫，supervisor 里不需要 systemd 那套
`PartOf` 联动，独立守护即可。

## 4. 部署步骤

### 4.1 准备目录

```bash
# 目录由使用者指定；以下为示例
mkdir -p /data_s001/dsh/{dsh-home,workspace}
mkdir -p /data_s001/magpie/config

# magpie 容器以 uid 65532 运行，必须放权
chown -R 65532:65532 /data_s001/magpie/config
```

### 4.2 配置 .env

```bash
cp .env.example .env
MAGPIE_WEB_KEY=$(openssl rand -hex 16)   # 16 位以上
```

### 4.3 起 magpie 并生成网关密钥

```bash
docker compose up -d magpie
docker exec magpie magpie gateway-key add "NAS-DSH"   # 输出 sk-magpie-key-…
# 把该密钥写入 .env 的 MAGPIE_API_KEY
```

网关密钥是必需的：容器外（含宿主）任何不带启用密钥的请求一律 401。

### 4.4 迁移数据

```bash
# 在云端节点上打包，传到 NAS（同 aarch64，原生模块可直接复用）
tar -C /root -czf /tmp/dsh-home.tgz .dsh
# NAS 侧
tar -C /data_s001/dsh/dsh-home -xzf dsh-home.tgz
```

工作区同理（`/root/Local/Chats`，排除 `node_modules`、`.pnpm-store`、`.venv`、`.tmp`）。

### 4.5 起 dsh

```bash
docker compose up -d dsh
docker compose logs -f dsh
# 浏览器访问 http://<NAS-IP>:3080/
```

### 4.6 暴露到公网（可选）

cloudflared 在 NAS 宿主机（或 host 网络容器）上运行，把指向 `127.0.0.1:3080`，
并把 DNS 从云端节点切过来。切换前先在云端停掉旧 tunnel，避免双端争用同一 hostname。

## 5. 遗留事项

| 项 | 状态 | 说明 |
|---|---|---|
| 数据目录路径 | 待定 | 使用者稍后提供，`.env` 中配置 |
| cloudflared 隧道切换 | 待执行 | 需要 DNS + tunnel 双改，建议先并行验证再切 |
| NAS 内存 | **风险** | 实测可用仅约 1.0G（已用 1.8G / 3.8G，swap 已吃 1.4G）。magpie+dsh 预计 1.2–1.8G，需先清理 NAS 上不必要的常驻服务，或接受 swap 换页 |
| 异地备份 | 待补 | 迁移后 GitHub 成为唯一异地副本；建议后续加 NAS → 云端的 rclone 定时同步 |
| 定时任务 | 待复刻 | 上游 `kb-backup.timer` 等需在容器内用 cron/supervisor 重建 |
| dsh latest 兼容性 | 持续 | 上游若抬高 node engines 要求，需同步升基座 |

## 6. 排错

| 现象 | 排查 |
|---|---|
| 浏览器 401 | magpie 网关密钥未设置/未启用 → `docker exec magpie magpie gateway-key list` |
| 页面能开但功能异常 | 看 `/var/log/dsh-web.log` 是否有 token 打印；`dsh-proxy` 靠它换手 |
| MCP 工具不可用 | magpie 资源库里 `npx` 型 server 首次需联网下载；`docker logs magpie` 看拉取错误 |
| 容器 OOM | `dmesg` 查 oom-killer；给 compose 加 `mem_limit` 并减少并发 |
| 权限错误（/config） | `chown -R 65532:65532 <MAGPIE_CONFIG_DIR>` |

## 7. 回滚

镜像同时打 `<version>` 与 `latest` 标签，回滚只需：

```bash
DSH_TAG=<旧版本> docker compose up -d dsh
```