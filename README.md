# 下载簿 · app-dl-stats

应用商店官方下载报表看板，部署在 **Aliyun ESA 函数和 Pages**，数据保存在 **ESA Edge KV**。

当前已实现：

- 华为安卓、华为鸿蒙的官方「下载安装」按日报表；
- 多 APP、多渠道配置，渠道可以多选作为数据来源；
- ECharts 折线图：总下载、新下载、更新下载，缺失日期断线；
- 页面顶部和渠道卡片显示**最后成功同步日期**（北京时间），另有失败状态；
- 华为鸿蒙按机型统计：近 7 / 30 / 90 / 365 天、全部已同步；
- 受 HMAC 保护的同步入口、历史回填和定时任务调用脚本；
- 公开的只读统计 API，密钥不会下发到浏览器。

> 当前范围仅华为安卓、华为鸿蒙。iOS、Google Play、GitHub 等后续通过适配器增加。

![按日下载趋势和最后同步日期](docs/dashboard.png)

![华为鸿蒙机型分布](docs/models.png)

## 数据口径

| 项目 | 说明 |
| --- | --- |
| 来源 | AppGallery Connect Reports API。华为安卓 `.../v1/appDownloadExport/{appId}`；华为鸿蒙 `.../v1/harmony/appDownloadAnalysisExport/{appId}` |
| 主指标 | 下载成功次数 = 新下载成功次数 + 更新下载成功次数 |
| 不是 | 去重用户数、设备数、安装量、DAU |
| 日期 | 保留华为返回的 UTC 自然日；页面中的“最后成功同步”时间按北京时间显示 |
| 缺失 | 未返回的日期是未知，不当作 0。只有报表明确返回的 0 才显示 0 |
| 重复下载 | 华为口径下，卸载后重新下载会再计一次 |
| 历史 | 鸿蒙 2024-08-30 之前的数据会返回全 0 行，这类历史无效，代码拒绝该区间。当前配置中两个渠道的统计起点均为 2026-10-08 |
| 更新 | 同步使用按日期覆盖。重复同步同一日期不会累加；历史数据会随每次查询被最新报表修订 |

### 机型维度

华为鸿蒙 5+ 的下载安装报表支持 `groupBy=deviceName`。该接口返回的是**查询区间内的机型汇总**，不是“每天 × 每机型”，所以无法从按日数据推算。

本项目的处理方式：

- 单独保存机型快照，周期为：近 7 天、近 30 天、近 90 天、近 365 天、全部已同步；
- 每个快照的终点是当前每日数据的最新日期，并显示快照时间；
- 超过 180 天的区间按 180 天拆分后，只对下载计数求和；曝光、转化率等比率不相加；
- 空机型名归入“（未命名机型）”，保留官方机型名里的未转义引号；
- 官方会返回下载为 0 的机型行。KV 中保留原始行，页面只展示有下载的机型；
- 机型合计与同一区间按日合计在真实数据上做过交叉核对；
- **华为安卓 / HarmonyOS 3.1/4.0 及以下的下载安装报表只支持 `date`，没有机型维度**，页面会明确提示，而不是用其他指标替代。

### “数据来源”选择

筛选区的“渠道”按钮可以组合选择华为安卓 / 华为鸿蒙，影响总览、折线图和每日明细。机型视图只汇总支持机型维度的已选渠道，并在同时选择安卓时显示提示。

## 结构

```text
ESA Pages（dist/）
   └─ /api/*、/internal/* 交给 Edge Function
        ├─ GET  /api/meta
        ├─ GET  /api/stats
        ├─ GET  /api/models
        ├─ GET  /api/health
        └─ POST /internal/sync  ← HMAC
                 │
   华为官方 Reports API → CSV → 校验 / 规范化
                 │
          ESA Edge KV
```

函数入口是 `edge/index.ts`，HTTP 路由在 `server/app.ts`。

### KV 数据

默认 namespace 是 `app-dl-stats`，可用纯文本变量 `KV_NAMESPACE` 覆盖。每个渠道两个字符串值：

| Key | 内容 |
| --- | --- |
| `dlstats_v1_<listingId>` | 全部按日数据、最后尝试/成功时间、最后错误 |
| `dlstats_v1_<listingId>_devices` | 鸿蒙机型快照（按窗口 key 保存） |

所有日期数据都放在一个渠道快照中（不是每年一个 KV key）。当前真实数据约 18 万字节，远低于 ESA 单个 value 的 1.8 MB 上限；代码在 `1,650,000` 字节时会明确失败，不截断历史。这样每次看板查询只需要每渠道一次 KV 读取。

ESA KV 是最终一致性，文档说明最迟约 300 秒同步到全球节点。刚完成同步后，页面可能短时间仍读到旧快照；“最后成功同步日期”来自 KV 中保存的快照，不会虚报成本机时间。不要并行触发同一渠道的回填任务，脚本默认会等待后台完成后再继续下一段。

## 本地运行

要求 Node.js ≥ 20，使用 pnpm。

```bash
pnpm install
pnpm test
```

### 用真实华为接口填充本机数据

密钥通过环境变量或文件路径传入，不会写进 KV：

```bash
export HUAWEI_SERVICE_ACCOUNT_FILE=/path/to/private.json
pnpm local:seed -- --from 2026-10-08 --to 2026-12-21
pnpm local:seed -- --models
```

第一次会按 ≤180 天拆段，拉取两个渠道的全部历史；以后再执行不带参数的命令，只拉最近 7 天。`--models` 会依次同步 5 个鸿蒙机型窗口（仅鸿蒙）。本机数据保存在被 `.gitignore` 忽略的 `.local/kv.json`，同时生成供 ESA CLI 本地运行时使用的 `kv.json`。

### 本地看板

```bash
pnpm build
pnpm dev:local
# http://127.0.0.1:8787
```

`dev:local` 是仅用于开发的 Node 适配层，复用与线上完全相同的 `handleRequest` 和 KV 数据格式；**线上不依赖这个 Node 服务**。也可以用 `pnpm exec esa-cli dev` 在 ESA 的本地运行时验证函数和 KV；它只加载 `kv.json`，不会读取生产密钥。

## 配置多个 APP / 渠道

编辑 [config/apps.json](config/apps.json)：

- `apps[].id`：应用内部 ID，小写字母、数字、`-`、`_`；
- `apps[].name`：页面标题；
- `listings[].id`：渠道全局唯一 ID，决定 KV key；
- `listings[].provider`：`huawei-android` 或 `huawei-harmony`；
- `listings[].appId`：AppGallery Connect 的 appId（纯数字或控制台展示的 `C` 前缀数字）；不是 Android 包名；
- `listings[].credential`：凭证引用，例如 `huawei-main`；
- `listings[].statsFrom`：**必填**，该 APP 在该商店渠道的起始统计日期（UTC，含当日），例如 `2026-10-08`。早于它不回填、不展示；请求、日期选择和机型窗口都会受它约束。华为鸿蒙不允许早于报表实际可用的 `2024-08-30`；
- `listings[].storeUrl`：可选；
- `apps[].englishName` / `description` / `website`：可选展示字段。

一个 APP 可以有多个渠道。一个开发者账号下的多个 APP 可以引用同一个凭证。

渠道级详细数据与机型统计的刷新方式不同：改完配置后运行 `pnpm build` 并重新部署。

当前配置中，应用内部 ID 为 `forum-dock`，两个渠道的 `statsFrom` 均为 `2026-10-08`。如需把某商店从某天开始纳入统计，修改对应 listing 的 `statsFrom` 后重新部署并重新同步；KV 里更早的旧行会被 API 过滤，不会出现在看板和统计里。历史回填脚本首次也会从该日期开始。同步成功时也会清理该渠道早于 `statsFrom` 的旧按日行。

## 密钥和函数变量

**线上（ESA 加密函数变量）**

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `HUAWEI_CREDENTIAL_HUAWEI_MAIN` | 是 | 华为服务账号 `private.json` 的完整 JSON 内容。`huawei-main` 映射到这个名称；换成别的引用时把结尾改成大写下划线 |
| `SYNC_HMAC_SECRET` | 是 | 调用 `/internal/sync` 的独立 HMAC 密钥，不要与华为私钥相同 |
| `KV_NAMESPACE` | 否 | 默认 `app-dl-stats`；ESA 控制台里实际创建的 KV 命名空间名称 |

`private.json` 至少提供 `key_id`、`sub_account`、`private_key`。这里用服务账号 PS256 JWT；具体报表权限在 AGC 中按最小权限给，参考项目建议的报表权限角色是「运营」。

**本机脚本**也识别 `HUAWEI_SERVICE_ACCOUNT_FILE`（`private.json` 路径），或与线上同名的变量。密钥只在函数/脚本进程内使用；不会进入公开 API、KV、日志或错误消息。同步失败的公开状态只保留通用错误说明，不保存 token、签名 fileURL。

## 同步入口

### 协议

`POST /internal/sync`，请求头：

- `x-sync-timestamp`：Unix 秒，服务器允许 ±300 秒偏差；
- `x-sync-nonce`：16–128 位字母、数字、`_`、`-`；
- `x-sync-signature`：`hex(HMAC-SHA256(secret, timestamp + "\\n" + nonce + "\\n" + rawBody))`。

服务端先校验签名再解析业务请求。入口是只读报表同步，重复触发最多重复拉取；同一渠道的并行回填应在调度侧避免。线上由 `context.waitUntil` 在返回 `202` 后继续执行；本地没有等待上下文时同步返回执行结果。

按日请求体：

```json
{ "listingId": "forum-dock-huawei-android", "from": "2026-12-01", "to": "2026-12-21" }
```

- `from` / `to` 都省略：拉取最近 7 天（截至 UTC 昨天）；
- 同时给 `from` / `to`：区间含首尾，最多 180 天；需要更长的回填请分段；
- `appId` 可替代 `listingId` 用来指定应用下的全部渠道；
- 目标列表为空、范围无效、超限都会返回说明性错误。

机型快照请求体：

```json
{ "listingId": "forum-dock-huawei-harmony", "dimension": "model", "window": "30d" }
```

- `window` 支持 `7d`、`30d`、`90d`、`365d`、`all`；
- 需要先有按日数据；服务器按照每日快照的最新/最早日期计算窗口；
- 只接受华为鸿蒙渠道；
- 一次只同步一个窗口，避免覆盖同一渠道的其他窗口。

### 本机/CI 触发脚本

需要 Node.js 和本项目代码；只把 `SYNC_HMAC_SECRET` 放进环境变量，不放进命令行。

```bash
export STATS_BASE_URL=https://你的域名
export SYNC_HMAC_SECRET='...'

# 日常增量（最近 7 天）
pnpm sync:trigger -- --listing forum-dock-huawei-android
pnpm sync:trigger -- --listing forum-dock-huawei-harmony

# 日期回填：自动拆 ≤180 天，逐段等待完成
pnpm sync:trigger -- --listing forum-dock-huawei-android --from 2026-10-08 --to 2026-12-21

# 鸿蒙机型快照：先有按日数据，再逐个窗口执行
pnpm sync:trigger -- --listing forum-dock-huawei-harmony --dimension model --window 30d
pnpm sync:trigger -- --listing forum-dock-huawei-harmony --dimension model --window all
```

脚本收到 `202` 后会轮询 `/api/stats` 或 `/api/models` 的 `lastAttemptAt` 直到确认任务写入 KV（或看到错误）。`--no-wait` 只接收 `202` 就返回，此时不会自动拆大区间。

### 定时任务

定时器只负责以 HMAC 调同步入口，不需要也不应该拿到华为服务账号。可用阿里云函数计算（FC）定时触发器或任意可信的定时执行环境运行上面的 `pnpm sync:trigger`。建议顺序：

1. 每天 UTC 数据刷新后，依次同步两个渠道的最近 7 天（无 `from/to` 时即为该窗口）；
2. 每周额外回看近 30 天以吸收延迟修订（需要支持 30 天范围的单次日期同步；当前 `/internal/sync` 接受 ≤180 天，所以直接传 `from/to` 即可）；
3. 鸿蒙机型快照逐个调用 `7d`、`30d`、`90d`、`365d`、`all`，不要并行调用同一渠道的多个窗口。

页面接口是只读的，不能从页面触发需要凭证的同步。同步接口的 HMAC 密钥必须只放在调度器的秘密变量里。

## 部署到 ESA Functions & Pages

以下命令需要已登录有 ESA Functions & Pages 权限的阿里云账号：

```bash
pnpm install
pnpm exec esa-cli login
pnpm build
```

1. 在 ESA 控制台创建 Edge KV 存储空间。空间名默认 `app-dl-stats`；若不同，用 `esa-cli env set KV_NAMESPACE=你的空间名 -e production` 配置。
2. 首次执行 `pnpm build && pnpm exec esa-cli deploy --environment production --no-preview`。按 ESA CLI 文档，`esa.jsonc` 的 `name` 对应已有项目时部署到该项目，否则创建同名项目；如果项目名冲突，改成你的项目名后再部署。
3. 写入秘密（值只从文件/stdin 传入）：

   ```bash
   pnpm exec esa-cli secret put HUAWEI_CREDENTIAL_HUAWEI_MAIN -e production --stdin < /path/to/private.json
   openssl rand -hex 32 > .local/sync-secret
   pnpm exec esa-cli secret put SYNC_HMAC_SECRET -e production --stdin < .local/sync-secret
   ```

4. 函数变量和秘密绑定到新版本，重新部署一次：

   ```bash
   pnpm build
   pnpm exec esa-cli deploy --environment production --no-preview
   ```

   变更函数变量/秘密后需要重新发版，旧版本不会自动读取新值。请以控制台当前套餐和实际提示为准。
5. 部署后在 ESA 绑定域名或使用本次部署输出的预览地址。查询 `GET /api/health`、`GET /api/meta` 再做首次同步：

   ```bash
   export STATS_BASE_URL=https://你的域名
   export SYNC_HMAC_SECRET="$(cat .local/sync-secret)"
   pnpm sync:trigger -- --listing forum-dock-huawei-android --from 2026-10-08 --to 2026-12-21
   pnpm sync:trigger -- --listing forum-dock-huawei-harmony --from 2026-10-08 --to 2026-12-21
   for w in 7d 30d 90d 365d all; do
     pnpm sync:trigger -- --listing forum-dock-huawei-harmony --dimension model --window "$w"
   done
   ```

首次日期回填是每 180 天一段，等上一段写入后再继续，避免覆盖并发写入。KV 传播最长约 300 秒；完成一段后页面可能短暂不显示新数据，刷新即可看到。

6. 在调度器里设置每日任务。建议 UTC 数据稳定后再运行；页面显示的同步时间会变成调度执行时间。

### 运行时注意

- Pages 托管静态文件，API 和同步路径通过 `edgeFunctionFirst` 优先走 Edge Function；`/api/*`、`/internal/*` 不会被 SPA fallback 吞掉。
- 线上代码只使用 Edge Function 的全局 `EdgeKV`、`fetch`、`node:crypto`/`node:buffer`。APS 页面上的浏览器端没有凭证。
- 大日期范围或 365 天机型窗口会在单次函数里发起多次外部请求，受账号套餐的 fetch、KV、CPU、120 秒执行时间限制。部署后先跑一个小窗口验证额度；若额度不足，改用付费配额或进一步拆分窗口。页面不会因为同步慢而阻塞。
- 不要把 `kv.json`、`.local/`、`private.json`、`.env` 或 `SYNC_HMAC_SECRET` 提交到 Git。仓库已在 `.gitignore` 忽略这些本地文件。

## 主要 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/meta` | 应用、渠道（不含 appId、凭证引用、私钥、storeUrl 以外无敏感信息） |
| GET | `/api/stats?app=forum-dock&from=YYYY-MM-DD&to=YYYY-MM-DD` | 按日明细和渠道合计；无 `from/to` 时默认最近 30 天，以最新有数据日期为终点 |
| GET | `/api/models?app=forum-dock` | 机型快照，包括不支持机型维度的安卓渠道（`supported:false`） |
| GET | `/api/health` | 运行状态和服务器时间，不访问 KV |
| POST | `/internal/sync` | HMAC 保护的同步入口；见上 |

`StatsResponse` 中每个渠道带 `lastAttemptAt`、`lastSuccessAt`、`lastError`；页面顶部的“最后成功同步”取所有渠道 `lastSuccessAt` 的最大值，以北京时间显示。每个渠道卡片显示它自己的最后成功同步时间。

## 测试

```bash
pnpm test        # 日期、JWT、CSV、同步合并、API、页面聚合
pnpm typecheck
pnpm build
```

测试不调用外部服务。真实华为接口的只读联调用上面 `local:seed` 完成，密钥只来自环境变量。已验证 2024-08-30 至 2026-12-21 的华为安卓/鸿蒙接口、鸿蒙机型 5 个窗口，以及机型合计与同区间按日合计一致。

### 验证边界

本机已用华为真实接口和 ESA CLI 本地运行时验证接口与 KV；线上部署还需要一个已登录的阿里云 ESA 账号、KV 命名空间和绑定域名。仓库不包含任何真实密钥、同步密钥或云端部署状态。

## 参考

- 参考项目：[publish-apk](https://github.com/xuxiaowei-io/publish-apk)（MIT）的 `huawei downloads` 已实现并验证华为服务账号鉴权、180 天拆分、CSV 解析和字段口径；本项目复用其思路和测试场景，详见 [NOTICE.md](NOTICE.md)。
- 华为：[HarmonyOS 应用下载安装报表 API](https://developer.huawei.com/consumer/cn/doc/App/agc-help-report-api-app-download-export-0000002271000737)、[HarmonyOS 3.1/4.0 及以下 / Android 下载安装报表 API](https://developer.huawei.com/consumer/cn/doc/appgallery-connect-references/agcapi-appdownloadexport-0000001158365059)。
- ESA：[函数和 Pages](https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/what-is-functions-and-pages/)、[KV 存储及限制](https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/get-started-with-edge-kv)、[函数变量](https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/function-variable)。
