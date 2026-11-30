# dsh-nas

在 NAS（aarch64 / Docker）上运行 **DSH agent** 与 **magpie 模型网关** 的部署物料。

目标：让 agent 与知识库数据落在家里的 NAS 上（数据主权），把重活（编译、ASR、CDN 抓取、GitHub 操作）继续通过 Komari 面板远程调度到云端节点。

## 架构

```
┌─ NAS (RK3568 aarch64, Docker 26.1.4, host 网络) ─────────┐
│  magpie:latest        官方镜像，网关 127.0.0.1:3425      │
│                       Web 界面 127.0.0.1:3430            │
│  dsh（本仓库构建）    dsh-web 127.0.0.1:3079             │
│                       dsh-proxy 127.0.0.1:3080（对外）    │
│                       /root/.dsh（配置/会话/凭据）        │
│                       /root/Local/Chats（知识库工作区）    │
└──────────────────────────────────────────────────────────┘
        │ 出站 cloudflared 隧道（可选，暴露 dsh.xxx 域名）
        ▼
┌─ 云端节点（保留，不迁）────────────────────────────────┐
│  Komari 面板（全设备锚点） / 编译执行器 / ASR 算力        │
│  CTYun 云电脑 / 代理出口 / typetype 栈                    │
└──────────────────────────────────────────────────────────┘
```

两个容器都用 `network_mode: host`，所以 dsh 的 `cordis.patch.yml` 里
`baseURL: http://127.0.0.1:3425` **不需要改**。

## 目录

| 路径 | 说明 |
|---|---|
| `dsh/Dockerfile` | dsh 工具链镜像（node24-trixie + python3/jieba + dsh + dsh-proxy） |
| `dsh/supervisord.conf` | 容器内三进程编排 |
| `dsh/entrypoint.sh` | 入口：准备目录后交给 supervisord |
| `dsh/dsh-boot-url.sh` | 从 dsh-web 日志提取 launch token |
| `dsh-proxy/` | 反向代理源码（零依赖，launch-token 换手 + 回环头清洗 + JS 垫片） |
| `compose.yaml` | 两个服务的编排（host 网络） |
| `.github/workflows/build.yml` | 跟随上游版本的按需构建 |

## 快速开始

```bash
cp .env.example .env      # 填 MAGPIE_WEB_KEY 等
vi .env
docker compose up -d
docker compose logs -f dsh
```

首次部署细节、依赖取舍理由、遗留事项与排错，见 [docs/DEPLOY.md](docs/DEPLOY.md)。

## 版本策略

镜像不在固定周期重建：CI 每天只检查上游 `@deepseek-ai/dsh` 版本，
**发现新版本才构建**，并同时打 `<version>` 与 `latest` 标签，出问题可回滚到具体版本。