# 交我顺 · 独立监测后台部署指南

监测后台位于独立的 `monitor/` 目录，与主站 `jiaowoshun.cn` 在**域名、进程、端口、代码目录与前端页面**上完全隔离：

- 主站 `jiaowoshun.cn` 仅部署 `server.mjs`、`package.json`、`public/`，监听 `127.0.0.1:3000`，**不含任何监测路由或前端入口**。
- 监测后台部署在独立的 `/opt/jiaowoshun-monitor`，监听 `127.0.0.1:3001`，通过独立子域名（如 `monitor.jiaowoshun.cn`）提供 HTTPS 访问。
- 监测后台以 **SQLite 只读模式 + systemd `ReadOnlyPaths`** 读取 `/var/lib/jiaowoshun/rides.sqlite`，只聚合统计指标，**不展示任何用户邮箱、微信号、手机号、车牌、精确坐标或私聊内容**。
- 健康探针只请求主站 `/api/state` 与 `/version.txt`，不会污染主站 PV/UV。

## 本地试运行

```sh
# 1. 启动主站（可选，默认监听 3000）
npm start

# 2. 另开终端启动监测后台（默认监听 http://127.0.0.1:3001，默认账号 admin）
MONITOR_USERNAME="admin" MONITOR_PASSWORD="change-me-123" npm run monitor
```

浏览器打开 `http://127.0.0.1:3001`，输入设置的账号和密码登录即可查看面板。

## 生产服务器部署（独立子域名）

### 1. 添加 DNS 解析

在域名控制台为 `jiaowoshun.cn` 新增一条 A 记录：

- 主机记录：`monitor`（即 `monitor.jiaowoshun.cn`，也可换用更隐蔽的子域名如 `ops`）
- 记录值：指向主站同一台服务器的公网 IP

### 2. 复制独立的 `monitor/` 目录

将仓库里的 `monitor/` 目录内容复制到服务器上的 `/opt/jiaowoshun-monitor`（只复制 `monitor/` 即可，无外部依赖）：

```sh
sudo mkdir -p /opt/jiaowoshun-monitor
sudo cp -r monitor/* /opt/jiaowoshun-monitor/
```

### 3. 生成管理员密码并创建环境文件

推荐使用 scrypt 哈希存放密码，不落明文：

```sh
node /opt/jiaowoshun-monitor/server.mjs --hash-password
```

创建仅管理员与运行用户可读的环境文件 `/etc/jiaowoshun-monitor.env`：

```dotenv
MONITOR_HOST=127.0.0.1
MONITOR_PORT=3001
DB_PATH=/var/lib/jiaowoshun/rides.sqlite
MAIN_APP_URL=http://127.0.0.1:3000
MONITOR_USERNAME=admin
MONITOR_PASSWORD_HASH=替换为上一步生成的 scrypt-v1$...
MONITOR_SESSION_HOURS=72
MONITOR_PROBE_SECONDS=60
```

收紧权限（将 `jiaowoshun` 替换为实际运行 `jiaowoshun.service` 的用户名）：

```sh
sudo chown root:jiaowoshun /etc/jiaowoshun-monitor.env
sudo chmod 640 /etc/jiaowoshun-monitor.env
```

### 4. 安装并启动独立 systemd 服务

查看主站服务的运行用户 `systemctl show -p User,Group jiaowoshun.service`，在 `deploy/jiaowoshun-monitor.service` 中取消 `User=` / `Group=` 注释并保持一致，然后安装：

```sh
sudo cp deploy/jiaowoshun-monitor.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now jiaowoshun-monitor.service
sudo systemctl status jiaowoshun-monitor.service
```

### 5. 配置独立子域名 HTTPS 反向代理

- **Nginx**：参考 `deploy/monitor-nginx.conf` 放到 `/etc/nginx/sites-available/monitor.jiaowoshun.cn`，启用后用 `certbot --nginx -d monitor.jiaowoshun.cn` 签发证书。
- **Caddy**：直接将 `deploy/monitor-caddy.caddy` 追加到 `/etc/caddy/Caddyfile` 并 `sudo systemctl reload caddy`。

### 6. 验证隔离与访问

1. 手机或电脑访问 `https://monitor.jiaowoshun.cn`，使用管理员密码登录查看监测数据。
2. 确认访问 `https://jiaowoshun.cn/monitor` 返回 404，主站与监测后台完全隔离。
3. 确认 `https://monitor.jiaowoshun.cn/robots.txt` 返回 `Disallow: /` 且响应头包含 `X-Robots-Tag: noindex, nofollow, noarchive`。
