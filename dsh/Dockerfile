# DSH agent + 知识库工具链镜像（linux/arm64，面向 NAS 部署）
#
# 基座选 node:24-trixie-slim 而不是 bookworm，原因：
#   上游 KR 宿主是 Debian 13（glibc 2.41 / Python 3.13），trixie 与之对齐，
#   这样 /root/.dsh/profiles 里预编译的 arm64 原生模块（sshcrypto.node /
#   cpufeatures.node）可以直接复用，不必在 A55 上重编译。
#
# 镜像内不含（有意排除，理由见 docs/DEPLOY.md §2）：
#   gh（GitHub 操作全部在远端执行）、rclone（NAS 即主本，旧备份脚本退役）、
#   yt-dlp / ffmpeg（视频与 ASR 全部远端执行）、jq（仅 KR 的 weekly-update 用）

FROM node:24-trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Asia/Shanghai \
    HOME=/root \
    DSH_HOME=/root/.dsh \
    DSH_PROFILE=web \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# 第三方 Python 依赖全部走 Debian 官方包，而不是 pip：
#   python3-jieba        kb 分词/检索核心（0.42.1-5）
#   python3-docx         gen_*docx.py 文档生成
#   python3-cryptography ctyun_auth.py
# 走 apt 的原因：系统 pip 对 jieba 的旧式 setup.py 会 metadata-generation 失败，
# 且 apt 包可复现、无构建期联网。playwright 有意不装——仅 CDP 脚本用，跑在云电脑侧。
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-venv \
      python3-jieba python3-docx python3-cryptography \
      git curl ca-certificates procps \
      supervisor \
      build-essential \
 && rm -rf /var/lib/apt/lists/*

# dsh 跟随上游 latest；CI 会解析出确切版本号并通过该参数注入，便于复现
ARG DSH_VERSION=latest
RUN npm i -g "@deepseek-ai/dsh@${DSH_VERSION}" && npm cache clean --force

# dsh-proxy：零依赖，仅用 node 内置模块（http/net/crypto/fs）
COPY dsh-proxy/ /opt/dsh-proxy/

# 从 dsh-web 日志中提取 launch token，供其他工具消费
COPY dsh/dsh-boot-url.sh /root/.dsh/bin/dsh-boot-url.sh
RUN chmod +x /root/.dsh/bin/dsh-boot-url.sh

COPY dsh/supervisord.conf /etc/supervisor/conf.d/dsh.conf
COPY dsh/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

# 3079 = dsh-web（仅回环），3080 = dsh-proxy（对外入口）
EXPOSE 3079 3080

# 三个进程都靠 supervisor 守护，探活直接看进程状态
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD supervisorctl status | grep -qE 'dsh-web.*RUNNING' || exit 1

CMD ["/usr/local/bin/entrypoint.sh"]