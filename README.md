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

当前额度查询按凭证缓存 5 秒，最多并发 4 个；失败后退避 30 秒并标记历史数据，避免把旧记录当成最新额度。多个访问者共享查询缓存，关闭页面后不会后台持续查询。百分比按额度字段的观测时间合并，美元统计使用对应当前周期的用量；同周期存在可靠历史边界时沿用 CPAMP 保存的实际周期起点。没有当前额度时才回退到历史记录。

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

更新保留 `.env`，显式选项覆盖已有配置，并在安装目录的 `backups/` 中保存上一版备份。构建与接口预检查完成后才重建看板容器。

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
