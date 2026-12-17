# 独立部署与接入（dsh-reader standalone）

本文说明把阅读板块脱离 dsh 运行的方式。宿主可以只用一个，也可以同时用：

| 宿主 | 入口 | 说明 |
|---|---|---|
| 独立 Web UI | `http://127.0.0.1:3847/` | 浏览器直接打开，功能与 dsh 内一致 |
| HTTP API | `http://127.0.0.1:3847/dsh-reader/*` | 53 条路由，其他程序可直接调用 |
| MCP | `node lib/mcp.js` | 12 个语义工具，任何 agent harness 可挂载 |
| dsh 插件 | `/dsh-reader/*`（反代到独立服务） | 见文末「与 dsh 的关系」 |

三种独立宿主共用**同一个服务进程**与**同一份状态**，因此从任一入口做的改动（批注、进度、术语表、对话）在其它入口立刻可见。

---

## 1. 构建

```sh
cd <安装目录>
pnpm install
pnpm build          # tsc -b + 三个 bundle（lib/index.js / lib/server.js / lib/mcp.js）
pnpm build:web      # vite → web/（独立 UI 静态产物）
```

产物：

| 文件 | 用途 |
|---|---|
| `lib/index.js` | dsh 插件（host 半区），由 dsh 加载 |
| `lib/client.js` | dsh 插件（浏览器半区），由 dsh 加载 |
| `lib/server.js` | **独立服务**入口 |
| `lib/mcp.js` | **MCP 服务端**入口 |
| `web/` | 独立 UI 静态文件，由独立服务在 `/` 托管 |

---

## 2. 配置

默认读 `~/.dsh-reader/config.json`（可用 `DSH_READER_CONFIG` 指向别的文件）。文件不存在时按内置默认运行。

```jsonc
{
  "host": "127.0.0.1",          // 只监听回环；阅读器能改写你的 PDF，别默认对外
  "port": 3847,
  "roots": ["/path/to/workspace"],   // 库位于 <root>/library
  "storageDir": "~/.dsh/storages/dsh-reader",
  "models": [ /* 见下 */ ]
}
```

要点：

- **`roots` 空 = 什么都读不到**。这是有意的安全默认：gate 对每个请求校验路径是否落在某个 root 内，没有 root 就全部拒绝，而不是放开整个文件系统。
- **`storageDir` 默认沿用 `~/.dsh/storages/dsh-reader`**，所以独立服务与 dsh 插件读的是同一份状态（进度、术语表、对话、检索索引）——**不迁移、不分叉**。想换地方就改这一项并把文件搬过去。
- **`models` 是固定列表**，不做运行期模型发现。省略则用内置默认（USTC 网关 + DeepSeek 官方，见 `src/server/default-models.ts`）。需要更新时改这里即可。

每个模型项：

```jsonc
{
  "provider": "ustc",                    // 分组 id，UI 里按它归组
  "providerLabel": "USTC",
  "id": "deepseek-flash",                // 上线时发的模型名
  "label": "deepseek-flash",
  "baseURL": "http://localhost:4000",    // OpenAI 兼容端点，请求 {baseURL}/chat/completions
  "apiKeyEnv": "DEEPSEEK_API_KEY",       // 从环境变量取 key（推荐）
  "contextWindow": 1000000,              // 用于全文预算；省略则该篇按兜底预算
  "reasoning": {
    "efforts": [{ "id": "high", "name": "高" }],
    "defaultEffort": "medium"
  }
}
```

`apiKey` 也支持直接写字面值，但不推荐——密钥应该待在环境变量里。

---

## 3. 启动

### 手动

```sh
cd <安装目录>
set -a; . $HOME/.config/dsh-web.env; set +a   # 提供 DEEPSEEK_API_KEY
pnpm server
```

启动后会自述配置（配置路径、roots、状态目录、模型数量）：

```
dsh-reader listening on http://127.0.0.1:3847 (API base http://127.0.0.1:3847/dsh-reader)
config:   $HOME/.dsh-reader/config.json
roots:    /path/to/workspace
storage:  $HOME/.dsh/storages/dsh-reader
models:   13 route(s) across 2 provider(s)
```

### systemd user service（推荐）

`~/.config/systemd/user/dsh-reader.service`：

```ini
[Unit]
Description=DSH Reader standalone server
After=network-online.target

[Service]
Type=simple
WorkingDirectory=<安装目录>
EnvironmentFile=$HOME/.config/dsh-web.env
ExecStart=/usr/bin/node lib/server.js
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now dsh-reader.service
systemctl --user status dsh-reader.service
```

> `EnvironmentFile` 复用了 dsh-web 的密钥文件——密钥只有一份，不进任何仓库。

---

## 4. HTTP API

基址 `http://127.0.0.1:3847/dsh-reader`。除个别 SSE 与静态资源外，一律返回信封：

```json
{ "ok": true, "value": ... }
{ "ok": false, "error": { "code": "...", "message": "..." } }
```

常用端点（完整 53 条见 `src/host/routes.ts`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/roots` | 已配置的库根（独立服务额外提供） |
| GET | `/list?cwd=&path=` | 列目录 |
| GET | `/file?cwd=&path=` | 原始文件字节（PDF 用） |
| GET | `/text?cwd=&pdf=&from=&to=` | PDF 指定页范围纯文本 |
| GET | `/annotations?cwd=&pdf=` | 列出 PDF 批注 |
| POST | `/annotate` | 写入一条批注（直接改 PDF） |
| POST | `/unannotate` | 撤销一条批注 |
| POST | `/update` | 改批注内容 |
| GET/POST | `/progress` | 阅读状态 / 收藏 / 待读 / 页码 |
| POST | `/search` | 全库内容检索（SSE：progress → result） |
| POST | `/ask` | AI 问答（SSE：delta → done） |
| GET | `/models` | 可用模型列表 |
| GET | `/references?cwd=&pdf=` | 参考文献解析 |
| GET/POST | `/glossary` | 术语表 |
| POST | `/recommend/start` | 启动「找文章」后台任务 |

**每个带文件访问的请求都必须带 `cwd`（库根），且该路径必须落在配置的 roots 内**，否则返回 `workspace-unknown`。

---

## 5. MCP 接入

MCP 服务端是独立服务的客户端（默认连 `http://127.0.0.1:3847`，可用 `DSH_READER_URL` 改），通过 stdio 说话。

以 dsh 自身的 MCP client 为例（`~/.dsh/profiles/web/cordis.patch.yml`）：

```yaml
- insert:
    - id: mcp-reader
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: reader
        transport: stdio
        command: node
        args:
          - <安装目录>/lib/mcp.js
        cwd: <安装目录>
```

暴露的 12 个工具：

| 工具 | 作用 |
|---|---|
| `reader_roots` | 列出配置的库根 |
| `reader_list` | 浏览库目录 |
| `reader_read_text` | 读 PDF 指定页范围文本 |
| `reader_search` | 按内容检索全库（可选 AI 语义层） |
| `reader_list_annotations` | 列出某 PDF 的批注 |
| `reader_annotate` | 加高亮/划线/批注（写回 PDF） |
| `reader_remove_annotation` | 撤销一条批注 |
| `reader_progress` | 读阅读进度/收藏/待读 |
| `reader_set_progress` | 改阅读状态 |
| `reader_ask` | 就一篇文献提问（自动取全文） |
| `reader_references` | 解析参考文献 |
| `reader_glossary` | 读/写术语表 |

---

## 6. 安全边界

- 服务默认只绑 `127.0.0.1`；阅读器能改写 PDF，不要默认对外监听。
- 所有文件访问都过 root gate：路径 realpath 后必须落在配置的 roots 内；gate 取不到 root 列表时**拒绝**而不是放行。
- 静态文件托管只服务 `web/` 下的文件，拒绝 `..` 逃逸。
- 标注**就地写回原 PDF**（原子写、不备份、可按 id 撤销）——这是既有语义，未改动。
- 密钥只从环境变量读取，不写进配置模板、日志或任何仓库。

---

## 7. 与 dsh 的关系（反代接入）

dsh 侧加载本仓库的插件包，但**不再在 dsh 进程内运行 reader 服务**：它把
`/dsh-reader/*` 反向代理给常驻的独立服务（默认 `http://127.0.0.1:3847`）。

```
浏览器 ──/dsh-reader/*──▶ dsh webserver ──反代──▶ 独立服务（唯一数据所有者）
                                                       │
                                              ~/.dsh/storages/dsh-reader
```

**为什么要反代**：reader 的状态（PDF、进度、术语表、对话、任务注册表）只能有**一个写者**。
在 dsh 里再跑一套服务意味着两个进程可能写同一批文件，而且「找文章」这类后台任务会随
dsh 重启一起丢。反代让独立服务成为唯一所有者，dsh 退化为纯视图。

**降级**：独立服务不可达（连接被拒）时，dsh 立刻改用进程内 handler 兜底——那一刻它
就是唯一写者，所以两种模式都不会双写。降级只发生在连接层失败，语义不变。

**开关**：`DSH_READER_URL` 指定上游 URL；设为 `off` / `none` / `false` / 空串则禁用
反代，退回纯进程内模式。

**Host 头必须原样透传**：reader 的 loopback 门禁要求请求的 Origin 与 Host 同源，而浏览器
发的是 dsh 的 origin。把 Host 改写成 `127.0.0.1:3847` 会让每个请求被判成跨站而 403
（实现见 `src/adapter-dsh/upstream.ts`，回归断言见 `tests/upstream.spec.ts`）。

生效需要重启 dsh web（生产模式下 host 代码在进程启动时读入内存）：

```sh
systemctl --user restart dsh-web.service
```

回滚到旧包：还原 `~/.dsh/profiles/web/package.json.bak-*`、在 `~/.dsh/profiles/web`
执行 `pnpm install`、再重启即可。

### 反代模式的已知差异

**「找文章完成」的桌面通知不会触发。** 该通知由 dsh 的 `dsh-notify` 插件在任务结算时
经进程内事件发出（`announceSettledRun`），而反代后任务跑在独立服务里，独立服务够不着
dsh 的插件体系。任务本身照常完成并落盘——重新打开面板就能看到结果——只是少了那条通知。

两条恢复路径：把 `DSH_READER_URL` 设为 `off` 退回进程内模式；或给独立服务加一个结算
webhook、由 dsh 侧接收后转成 `notify/publish` 事件（**尚未实现**）。

---

## 8. 远程访问（vlab SSH 反向隧道）

**场景**：本机（WSL）在校园网 **CGNAT 之后**（实测 `100.64.x`），校园网内其他机器**路由不到它**
（已用 vlab 做外部视角验证：从 vlab 访问本机校园网 IP 超时）。所以「校园网内直连」不可行，
必须在外部做一层中转。

**方案**：借 USTC 的 vlab 虚拟机（公网可达 `202.38.75.226` / IPv6 `2001:da8:d800:75::226`，仅开放 22）
做 SSH 反向隧道。

```
[客户机] --ssh -L--> [vlab:22] <--ssh -R-- [本机:3847 阅读器]
   浏览器 localhost:3847  →  vlab:127.0.0.1:3847  →  本机:3847
```

**本机侧**（已配为 systemd 常驻，`dsh-reader-vlab-tunnel.service`）：

```ini
ExecStart=/usr/bin/autossh -M 0 -N \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=accept-new \
  -R 3847:localhost:3847 vlab
```

> vlab 的 sshd 是 `GatewayPorts=no`，所以该端口**只绑 vlab 的回环**——公网扫不到它，
> 唯一进入方式是先 SSH 进 vlab。链路是加密的且不对外暴露。

**客户机侧**（Windows 自带 OpenSSH 即可）：

```powershell
ssh -N -L 3847:localhost:3847 ubuntu@vlab.ustc.edu.cn
# 然后浏览器打开 http://localhost:3847
```

**实测**（校园网下）：

| 指标 | 值 |
|---|---|
| vlab → 本机 往返 | **13.9 ms** |
| 隧道吞吐 | **5.3 MB/s（42 Mbps）** |
| 打开 30MB 论文 | **5.6 秒** |

**已知故障：切网络后隧道掉且端口残留**

症状（`journalctl --user -u dsh-reader-vlab-tunnel`）：

```
Error: remote port forwarding failed for listen port 3847
```

原因：网络切换时旧 SSH 连接没有干净断开，vlab 上的 3847 仍被残留的 sshd 会话占用，新转发绑不上。
解法：

```bash
# 1) 在 vlab 上找出并杀掉残留会话（占用端口的 sshd 子进程，ss -ltnp 看不到进程名是权限所限）
ssh vlab "ss -ltn | grep 3847; ps -eo pid,etime,cmd | grep 'sshd: ubuntu' | grep -v grep"
ssh vlab "kill <pid> <childpid>"          # 杀掉旧会话，端口即释放
# 2) 重启本机隧道服务
systemctl --user restart dsh-reader-vlab-tunnel.service
# 3) 验证
ssh vlab "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3847/dsh-reader/roots"
```

**为什么不用 Tailscale / iWAN**（2026-10-11 实测结论）：

| 方案 | 结论 |
|---|---|
| Tailscale | 全部 peer 走 DERP 中继（本机对称 NAT + 无 UPnP，打洞不可能），最近中继在纽伦堡 173–190ms |
| Cloudflare Tunnel | 边缘固定选洛杉矶（清了代理也一样），TTFB 1.2–1.8s |
| iWAN（学校 VPN） | 登录成功但数据面不通，详见 `ustc-iwan` skill |
| IPv6 直连 | 本机虽有公网 IPv6，但入站被拦（实测从 vlab 访问超时） |
