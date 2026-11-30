#!/bin/sh
# 容器入口：准备 supervisor 与 dsh 需要的可写目录后交给 supervisord。
# /run 是 tmpfs，容器重启后 /run/dsh 会消失；dsh-proxy 会重新从日志抓 token。
set -e

mkdir -p /run/dsh /var/log/supervisor /root/.dsh /root/Local/Chats
chmod 700 /run/dsh

exec /usr/bin/supervisord -c /etc/supervisor/supervisord.conf