# cpa-check

轻量、只读的 CPA / CPAMP 凭证额度看板。适合已经部署 **CLIProxyAPI（CPA）和 cpa-manager-plus（CPAMP）** 的 Linux 服务器。

- 默认每 **5 秒**同步 CPAMP，展示账号可用状态、5h / 7d 额度、重置时间和请求成功率。
- 每个窗口展示**已用美元、预计剩余美元、预估总额**，沿用 CPAMP 的周期用量和估算方式。
- 顶部仅统计可用账号；只有全部可用账号都有 5h 窗口时，才显示 5h 汇总。
- Codex 账号卡片按 CPAMP 规则选择主账号的 5h / 周 / 月窗口，最多两项。
- 自动脱敏账号，管理员密钥仅保留在服务端；不修改 CPA、CPAMP 或凭证。
- 手机与桌面布局、条形 / 环形概览，无 npm 运行时依赖。

## 一键部署

要求：**Linux、Docker Engine、Docker Compose v2、Python 3、curl**。支持 Docker 官方 Node.js 镜像提供的 `amd64` / `arm64` 平台。使用 root 或有 Docker 权限且能写入安装目录的账号执行。

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/xinxinxiaochenchen/cpa-check/main/install.sh)
```

安装器会下载项目、识别常见 CPAMP Docker 容器的映射端口及 `admin.key` 挂载位置、构建镜像、检查 CPAMP 接口并启动看板。默认安装在 `/opt/cpa-check`，访问 `http://服务器IP:18318`。

找不到密钥文件时，会提示隐藏输入 CPAMP 管理员密钥并写入权限为 `0600` 的本地文件。不会将密钥写入前端或镜像。

**自定义端口、接口地址与密钥位置：**

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/xinxinxiaochenchen/cpa-check/main/install.sh) \
  --cpamp-url http://127.0.0.1:18317 \
  --key-file /你的CPAMP数据目录/admin.key \
  --port 18328
```

`18318` 已被其他服务占用时，指定其他端口。多个 CPAMP 容器并存时，明确指定 `--cpamp-url` 与 `--key-file`。已有服务使用自定义 Docker volume、bind mount、端口或远程 CPAMP 地址时，同样使用这些选项。地址只填 HTTP(S) origin，不包含账号、密码或路径前缀。

其余选项：

```text
--bind 127.0.0.1             仅监听本机，适合前置反向代理
--install-dir /opt/cpa-check 指定安装目录
--source /path/to/cpa-check  从本地源码安装，无需下载 GitHub
--ref v1.0.0                使用指定 GitHub tag / 分支
--help                      查看帮助
```

## 部署后必须完成的配置与验证

一键安装成功后通常已经写好配置，无需在网页中填写密钥。下面以安装目录 `/opt/cpa-check` 为例；自定义安装路径或端口时替换对应值。所有命令都在部署 cpa-check 的服务器执行。

### 1. 确认连接的是正确的 CPAMP

先在 CPAMP 后台确认能看到 CPA 凭证，并能刷新账号额度。cpa-check 使用 **CPAMP 管理服务地址和管理员密钥**，不是 CPA 推理接口地址，也不是给模型调用使用的 API Key。无需在 CPA 中新增模型调用 Key。

| 部署情况 | `CPAMP_BASE_URL` 填写示例 |
| --- | --- |
| 同机，CPAMP 映射宿主机 18317 | `http://127.0.0.1:18317` |
| 同机，CPAMP 映射了其他端口 | `http://127.0.0.1:实际端口` |
| CPAMP 在另一台服务器 | `https://cpamp.example.com` 或可达的服务 IP 与端口 |

不要填写 cpa-check 自己的地址、`/v0/management`、`/accounts` 或 `/#/...`。`127.0.0.1` 指部署 cpa-check 的机器；跨机器连接时，CPAMP 的管理服务须允许该机器访问，其反向代理也须转发 `/v0/management/`。默认 Compose 使用 host 网络，不能直接使用另一个 Docker bridge 网络中的容器名。

查看容器映射端口及挂载路径（将容器名换成你的 CPAMP 容器名）：

```bash
docker ps --format 'table {{.Names}}\t{{.Ports}}'
docker inspect cpa-manager-plus --format '{{range .Mounts}}{{println .Source "->" .Destination}}{{end}}'
```

### 2. 设置管理员密钥文件

同机部署优先使用 CPAMP 现有的 `admin.key`。`CPAMP_ADMIN_KEY_FILE` 必须填写 **cpa-check 宿主机上的真实文件路径**，不是 CPAMP 容器内路径，也不是密钥文本。Docker 会自动将它挂载到看板容器的 `/run/secrets/cpamp_admin_key`。

跨机器部署或只有管理员密钥文本时，可以在本机创建专用文件。下面命令交互输入，不会把密钥直接写入命令历史：

```bash
cd /opt/cpa-check
install -d -m 700 secrets
(umask 077; read -rsp 'CPAMP 管理员密钥: ' cpamp_key; printf '\n'; printf '%s\n' "$cpamp_key" > secrets/cpamp-admin.key)
chmod 600 secrets/cpamp-admin.key
```

随后将 `.env` 中的 `CPAMP_ADMIN_KEY_FILE` 设置为 `/opt/cpa-check/secrets/cpamp-admin.key`。不要覆盖 CPAMP 自己的密钥文件。CPAMP 更换密钥后，同步更新这份本地副本并重建看板容器；直接挂载原文件时，若 CPAMP 通过替换文件轮换密钥，也应重建容器刷新挂载。

### 3. 检查并应用 `.env`

编辑 `/opt/cpa-check/.env`，例如：

```dotenv
CPAMP_BASE_URL='http://127.0.0.1:18317'
CPAMP_ADMIN_KEY_FILE='/opt/cpa-check/secrets/cpamp-admin.key'
HOST='0.0.0.0'
PORT='18318'
CACHE_TTL_MS='1500'
CPAMP_TIMEOUT_MS='8000'
```

示例中的密钥文件必须先创建；如果安装器已发现 CPAMP 原文件，保留自动生成的路径即可。`HOST=0.0.0.0` 允许从服务器 IP 访问；只有同机反向代理需要访问时可改为 `127.0.0.1`。上游较慢可将 `CPAMP_TIMEOUT_MS` 调至 `15000`；这不会改变前端每 5 秒的刷新选项。

修改后执行：

```bash
cd /opt/cpa-check
chmod 600 .env
docker compose --project-name cpa-check config --quiet
docker compose --project-name cpa-check run --rm --no-deps --entrypoint node cpa-check scripts/check.mjs
docker compose --project-name cpa-check up -d --force-recreate --wait
```

仅执行 `docker compose restart` 不会应用新的环境变量。这里的命令用于已有镜像的配置变更；源码升级使用下文的更新命令。

### 4. 配置访问地址或域名

直接访问：在云安全组和服务器防火墙中允许所选 TCP 端口（默认 18318），然后打开 `http://服务器IP:18318`。不要为访问看板额外开放 CPAMP 管理端口。

使用域名：将域名 DNS 指向服务器，在 Nginx、1Panel 或其他反向代理中新增站点，代理目标填 `http://127.0.0.1:18318`，关闭页面和 `/api/` 缓存，并配置 HTTPS 证书。下面是同机 Nginx 的代理段，放入已有域名站点的 `server` 中；证书和监听端口按你的站点配置：

```nginx
location / {
    proxy_pass http://127.0.0.1:18318;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_cache off;
    proxy_read_timeout 60s;
}
```

如果反向代理运行在 Docker bridge 网络内，它自己的 `127.0.0.1` 不是宿主机；使用代理能访问的宿主机地址，并保证 cpa-check 监听该地址。建议使用独立域名根路径，当前前端资源和 API 使用绝对路径，不支持直接挂在 `/cpa-check/` 子路径下。

看板默认没有登录页，只展示脱敏数据。需要访问密码时，在反向代理中设置访问认证即可；CPAMP 管理员密钥只配置在服务端。

### 5. 验证额度与费用

```bash
cd /opt/cpa-check
docker compose --project-name cpa-check ps
curl -fsS http://127.0.0.1:18318/api/health
curl -fsS 'http://127.0.0.1:18318/api/quotas?fresh=1'
```

健康接口应有 `ok: true`、`upstream_ok: true`；额度接口应有账号列表和 `warnings: []`。Docker 的 `healthy` 只表示看板 HTTP 服务正常，仍需检查 `upstream_ok` 是否为真。如果将 HOST 绑定为特定 IP，请用该 IP 检查。

打开网页后，选同一个账号，与 CPAMP 刚刷新后的 5h / 周百分比对比。禁用账号仍会读取当前额度，但不计入顶部汇总。CPAMP 的历史总费用不是周期已用费用；账号卡片中的预估总额也不是预计剩余，看板预计剩余 = 预估总额 − 当前周期已用。

美元费用依赖 CPAMP 的请求监控和模型价格数据：确认 CPAMP 的账号历史和周期用量查询已有记录。没有请求、监控记录不完整或不能可靠估算时显示 `—`，不是固定美元额度，也不需要在 cpa-check 中手工填写账号预算。

### 常见问题

| 现象 | 检查与处理 |
| --- | --- |
| 网页打不开，但本机 curl 正常 | 检查 HOST、云安全组、防火墙、域名解析及代理目标；确认访问的是 PORT 指定端口 |
| 端口被占用 | 在 `.env` 修改 PORT 后重新创建容器，或安装时传 `--port 18328` |
| 找不到密钥文件 / 挂载失败 | 检查宿主机绝对路径、文件存在且非空；不要把容器内路径填到 `.env` |
| `upstream_unavailable` | 检查 CPAMP 地址、管理员密钥、网络及超时；先运行 `scripts/check.mjs` 预检查 |
| `quota_live_unavailable` | 在 CPAMP 对同一账号手动刷新额度；排查凭证失效、供应商 401/403/429 或 CPA 的外网代理。看板退避至少 30 秒，历史记录不代表最新额度 |
| `quota_snapshots_unavailable` / `quota_headers_unavailable` | 检查 CPAMP 是否提供对应接口、反向代理是否转发管理路径，必要时升级 CPAMP |
| `account_history_unavailable` / `window_usage_unavailable` | 检查 CPAMP 的请求监控、存储服务和对应查询接口；缺失记录无法从看板恢复 |
| 顶部没有 5h | 至少一个可用账号只有周额度，或没有可用账号；只有全部可用账号都有 5h 时才显示汇总 |
| 百分比更新但金额为 `—` | 该周期尚无可查询用量，或额度观测与费用时间不匹配；在 CPAMP 检查相同周期，勿与历史总费用对比 |
| 改了配置仍未生效 | 执行 `up -d --force-recreate`，确认命令在正确的安装目录，项目名为 `cpa-check` |

查看最近日志：

```bash
cd /opt/cpa-check
docker compose --project-name cpa-check logs --tail=100 cpa-check
```

## 与 CPA / CPAMP 的连接关系

```text
浏览器 → cpa-check → CPAMP 管理接口 → 凭证、额度观测、周期用量
                                  → CPA 代理 GET 查询 Codex 当前额度
```

cpa-check 不需要读取 CPA 的配置、凭证目录或数据库。**仅部署 CPA、没有 CPAMP 时不能使用这个看板。** CPAMP 必须提供以下接口：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/v0/management/auth-files` | 凭证与状态 |
| GET | `/v0/management/monitoring/header-snapshots` | CPAMP 账号面板使用的额度观测 |
| POST | `/v0/management/api-call` | 固定代理 GET Codex 当前额度（包含禁用账号） |
| POST | `/v0/management/quota-snapshots/query` | 已保存的额度窗口 |
| POST | `/v0/management/monitoring/account-history` | 历史统计 |
| POST | `/v0/management/monitoring/account-window-usage` | 周期用量与费用 |

所有 POST 都用于只读查询。`api-call` 的目标固定为 `GET https://chatgpt.com/backend-api/wham/usage`，与 CPAMP 账号额度刷新一致；不会发送模型推理、启用账号或消耗重置次数。禁用账号也查询额度，但不计入顶部可用额度汇总。

当前额度查询按凭证缓存 5 秒，最多并发 4 个；失败后退避 30 秒并标记历史数据，避免把旧记录当成最新额度。多个访问者共享查询缓存。页面关闭后前端停止轮询，但 Docker 默认每 30 秒访问健康接口，也会触发到期数据刷新。百分比按额度字段的观测时间合并，美元统计使用对应当前周期的用量；同周期存在可靠历史边界时沿用 CPAMP 保存的实际周期起点。没有当前额度时才回退到历史记录。

安装器检查 CPAMP 存储查询接口；个别账号额度查询失败不会阻止部署，页面会提示部分额度不可用。旧版 CPAMP 缺少存储查询接口时，请先升级 CPAMP。

## 手动 Docker Compose 部署

```bash
git clone https://github.com/xinxinxiaochenchen/cpa-check.git
cd cpa-check
cp .env.example .env
# 修改 .env 中的 CPAMP_BASE_URL、CPAMP_ADMIN_KEY_FILE 和 PORT
docker compose --project-name cpa-check up -d --build
```

`CPAMP_ADMIN_KEY_FILE` 必须是**宿主机上已存在的绝对文件路径**。容器会将它只读挂载到 `/run/secrets/cpamp_admin_key`，支持 CPAMP 管理密钥轮换。

Compose 默认使用 Linux `host` 网络，因此 `127.0.0.1` 可以直接访问宿主机上的 CPAMP 服务，面板端口由 `PORT` 决定，不需要额外 `ports:`。如果自行改用 bridge 网络，请使用 CPAMP 在共享网络内的服务名，并增加面板端口映射。

| 配置 | 默认值 | 含义 |
| --- | --- | --- |
| `CPAMP_BASE_URL` | `http://127.0.0.1:18317` | CPAMP 管理接口 origin |
| `CPAMP_ADMIN_KEY_FILE` | 安装时自动识别或指定 | 宿主机密钥文件路径 |
| `PORT` | `18318` | 看板监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `CACHE_TTL_MS` | `1500` | 上游只读查询缓存时间 |
| `CPAMP_TIMEOUT_MS` | `8000` | 单次上游请求超时，100–120000 ms |

前端默认同步间隔为 5 秒，可在页面选择 30 秒、60 秒或关闭。后台标签页暂停轮询，返回前台时立即同步。

看板展示脱敏用量，默认不包含登录认证。需要限制访问时可监听 `127.0.0.1`，再接入已有 HTTPS 反向代理或访问控制。安装器不改动现有 Nginx、防火墙或 CPA / CPAMP 服务。

## 不使用 Docker

安装 Node.js **22 或更新版本**，从项目目录运行：

```bash
export CPAMP_BASE_URL=http://127.0.0.1:18317
export CPAMP_ADMIN_KEY_FILE=/你的CPAMP数据目录/admin.key
export PORT=18318
npm run check
npm start
```

也可以使用服务端环境变量 `CPAMP_ADMIN_KEY` 代替文件。显式设置 `CPAMP_ADMIN_KEY_FILE` 时优先读取文件；两者均未设置时，兼容标准 Docker volume 路径 `/var/lib/docker/volumes/cpa-manager-data/_data/admin.key`。不要把真实密钥提交到仓库。

## 更新、查看日志、停止

一键安装后的更新：

```bash
bash /opt/cpa-check/install.sh
```

更新保留 `.env`，显式选项覆盖已有配置，并在安装目录的 `backups/` 中保存上一版备份。构建与接口预检查完成后才重建看板容器。自定义目录时运行该目录下的 `install.sh`。

手动 Git / Compose 部署则在仓库目录更新（本地有源码修改时先处理修改）：

```bash
git pull --ff-only
docker compose --project-name cpa-check build
docker compose --project-name cpa-check run --rm --no-deps --entrypoint node cpa-check scripts/check.mjs
docker compose --project-name cpa-check up -d --wait
```

更新后再次检查 `/api/health` 并刷新浏览器。`--ref v1.0.0` 指向早期版本，不包含后续额度同步修复；需要当前修复请使用默认 `main`。

```bash
cd /opt/cpa-check
docker compose --project-name cpa-check logs -f
docker compose --project-name cpa-check ps
docker compose --project-name cpa-check down
```

卸载只需停止容器后删除专用安装目录。外部挂载的 CPAMP 密钥文件及 CPA / CPAMP 数据不会被删除。不要将备份文件提交到 GitHub。

## 检查与开发

```bash
node --test
bash -n install.sh
python3 -m py_compile scripts/*.py
```

`GET /api/health` 的 `ok` 表示看板可以响应，`upstream_ok` 表示当前 CPAMP 查询全部成功；`GET /api/quotas?fresh=1` 发起受并发合并与短暂冷却保护的即时同步。页面与 API 只接受 GET / HEAD，其他方法返回 405。首次读取失败返回 503，有历史缓存时继续显示并标记过期。

GitHub Actions 在 Node.js 22 / 24 上运行测试并构建 Docker 镜像。项目内的测试账号与密钥均为虚构数据。

## License

代码使用 MIT License。供应商名称及标识用于识别对应服务，其商标权归各自所有者。
