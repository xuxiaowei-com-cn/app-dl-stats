# 下载簿 · app-dl-stats

应用商店官方下载报表看板，部署在 **Aliyun ESA 函数和 Pages**，数据保存在 **ESA Edge KV**。

当前已实现：

- 华为安卓、华为鸿蒙的官方「下载安装」按日报表；
- 多 APP、多渠道配置，渠道可以多选作为数据来源；
- ECharts 折线图：下载 / 安装、新下载 / 安装、更新，缺失日期断线；
- 页面顶部和渠道卡片显示**最后成功同步日期**（北京时间），另有失败状态；
- 鼠标悬停顶部渠道筛选按钮时，显示当前视图中该渠道的最后成功同步时间（北京时间）；
- 机型 / 设备：华为鸿蒙、Google Play 和 iOS App Store，使用与其它视图相同的快捷周期和自选日期范围；
- 应用商店评论：华为安卓、华为鸿蒙、Google Play、iOS App Store 的评分分布、评论内容、开发者回复与日期筛选；
- Google Play 安装、设备、评分和评论：Google Play Console 月度报表、评分和评论；
- iOS App Store 安装、设备、评分和评论：App Store Connect Sales 日报、App Analytics 和 Customer Reviews；
- GitHub Releases 产物下载：按仓库、Release、产物展示累计下载次数，可按平台筛选；
- GitCode 仓库下载：按日展示官方仓库下载使用量、累计量与历史趋势；
- 数据更新日志：每次同步（含失败和重试）的结果、范围、摘要与错误，单独页面查看；
- 访问统计：Microsoft Clarity 与百度统计，仅生产域名加载；
- 受 HMAC 保护的同步入口、历史回填和定时任务调用脚本；
- 公开的只读统计 API，密钥不会下发到浏览器。

> 已接入华为安卓、华为鸿蒙、Google Play、iOS App Store、GitHub Releases、GitCode 仓库和应用商店评论。

## 页面 URL

前端使用 `vue-router`，统计维度对应独立路径；应用、周期、渠道使用 query 参数：

| 维度 | 路径 |
| --- | --- |
| 按日趋势 | `/` |
| 机型 / 设备 | `/models` |
| 评论 | `/comments` |
| Google Play | `/google-play` |
| iOS App Store | `/ios`（别名 `/ios-app-store`、`/app-store`） |
| GitHub 产物 | `/github` |
| GitCode | `/gitcode` |
| 数据更新日志 | `/updates`（别名 `/update-log`） |

- `app=<应用 ID>`，例如 `forum-dock`。
- `period=7d|30d|90d|365d|all`，用于按日趋势、机型 / 设备、评论、Google Play 和 iOS App Store。
- `channels=<渠道 ID>,<渠道 ID>`，例如 `forum-dock-huawei-android,forum-dock-huawei-harmony,forum-dock-google-play`；全不选可用空值 `channels=` 表示。
- 自定义日期区间使用 `from` / `to`，与 `period` 互斥；按日趋势、机型 / 设备、评论、Google Play 和 iOS App Store 支持自定义区间。

默认状态不写进 URL：默认应用、近 30 天、当前视图全选渠道都不带参数。例如：

```text
按日趋势（默认）：https://app.xuxiaowei.com.cn/
机型 / 设备、近 90 天、仅华为鸿蒙：
https://app.xuxiaowei.com.cn/models?period=90d&channels=forum-dock-huawei-harmony
应用商店评论：https://app.xuxiaowei.com.cn/comments
Google Play：https://app.xuxiaowei.com.cn/google-play
iOS App Store：https://app.xuxiaowei.com.cn/ios
GitHub 产物：https://app.xuxiaowei.com.cn/github
GitCode：https://app.xuxiaowei.com.cn/gitcode
数据更新日志：https://app.xuxiaowei.com.cn/updates
```

页面刷新、复制链接和浏览器前进后退都会恢复对应状态；`/daily` 是 `/` 的别名，`/googleplay` 是 `/google-play` 的别名，`/ios-app-store`、`/app-store` 是 `/ios` 的别名，未知路径回到默认按日趋势。GitHub / GitCode 视图不带 `period`。
首页按日趋势的渠道包含华为安卓、华为鸿蒙、Google Play 和 iOS App Store；机型 / 设备和评论也把 Google Play、iOS App Store 作为可选渠道。Google Play 与 iOS App Store 的 Sales 日报按 PT 日期解释，华为按 UTC；评论页统一使用 UTC。
首页趋势图可选自动、按日、按周、按月。按周使用 UTC 自然周（周一到周日）聚合，首尾不足一周时只汇总范围内实际日期；缺失日期不补 0，仍会提示缺少天数。

![按日下载趋势和最后同步日期](docs/dashboard.png)

![机型 / 设备分布](docs/models.png)

![应用商店评论](docs/comments.png)

![Google Play 安装、设备、评分和评论](docs/google-play.png)

![iOS App Store 下载、设备和评论](docs/ios.png)

![GitHub Releases 产物下载](docs/github.png)

![GitCode 仓库下载](docs/gitcode.png)

![数据更新日志](docs/updates.png)

## 数据口径

| 项目 | 说明 |
| --- | --- |
| 来源 | AppGallery Connect Reports API。华为安卓 `.../v1/appDownloadExport/{appId}`；华为鸿蒙 `.../v1/harmony/appDownloadAnalysisExport/{appId}` |
| GitHub 来源 | `GET /repos/{owner}/{repo}/releases` 返回的 `assets[].download_count`；包含正常与预发布版本，排除草稿 |
| GitCode 来源 | `GET /api/v5/repos/{owner}/{repo}/download_statistics` 返回的 `today_dl_cnt` / `total_dl_cnt` |
| 评论来源 | 华为 AppGallery Comments API；安卓 `/api/reviews/v1/manage/dev/reviews`，鸿蒙 `/api/marketing-api/v2/reviews/manage/dev/reviews` |
| Google Play 来源 | Google Play Console 私有 Cloud Storage 月度报表：`stats/installs/*`、`stats/ratings/*`、`reviews/*` |
| iOS App Store 来源 | App Store Connect API：Sales 日报 `/v1/salesReports`；App Analytics `/v1/analyticsReportRequests` → `App Downloads Standard` 日报；客户评论 `/v1/apps/{id}/customerReviews` |
| 主指标 | 华为：下载成功次数 = 新下载 + 更新下载；Google Play 在首页按 install / update events 归入“新增/安装”和“更新”；iOS 按 Sales 日报的 App 单位归入“新下载”（首次下载 + 重新下载）和“更新”（手动更新 + 自动更新）。口径不完全相同，需按来源解读 |
| 不是 | 去重用户数、设备数、安装量、DAU |
| 日期 | 华为按 UTC 自然日；Google Play 按太平洋时间（PT）；iOS 的 Sales 日报按 PT，App Analytics 设备日报按 UTC；页面中的“最后成功同步”时间按北京时间显示 |
| 缺失 | 未返回的日期是未知，不当作 0。只有报表明确返回的 0 才显示 0 |
| 重复下载 | 华为口径下，卸载后重新下载会再计一次；iOS 的“重新下载”单独作为新下载的一部分计入 |
| 历史 | 鸿蒙 2024-08-30 之前的数据会返回全 0 行，这类历史无效，代码拒绝该区间。当前配置中，华为安卓、华为鸿蒙和 Google Play 的统计起点为 2026-11-01，iOS App Store 为 2026-12-21，GitHub Releases 和 GitCode 为 2026-10-08 |
| 更新 | 同步使用按日期覆盖。重复同步同一日期不会累加；历史数据会随每次查询被最新报表修订 |

### 机型 / 设备

华为鸿蒙 5+ 的下载安装报表支持 `groupBy=deviceName`。该接口返回的是**查询区间内的机型汇总**，不是“每天 × 每机型”，所以无法从按日数据推算。

Google Play 的 `stats/installs/..._device.csv` 是“每天 × 设备代号”的月报数据，可以按请求的日期区间汇总。页面顶部使用与其它视图相同的日期范围：快捷 `7 / 30 / 90 / 365 / all` 与自选 `from/to`，不再在机型页内单独选择窗口。

iOS App Store 的 `App Downloads Standard`（App Analytics）日报包含每日 `Device` 维度，可以按同一天日期范围汇总；该报表需要先在 App Store Connect 请求 Analytics Reports。首份报告通常需要在请求后约 1–2 天生成。Analytics 报告尚未生成时，页面先使用 Sales 日报自带的 `Device` 字段作为回退（当前是 `iPhone`、`Desktop` 等设备类别，不是完整机型名，日期为 PT）；Analytics 就绪后会自动切换到它的设备明细（日期为 UTC）。

本项目的处理方式：

- 标准窗口快照仍为近 7 天、近 30 天、近 90 天、近 365 天、全部已同步，按每日数据的最新日期滚动生成；
- 收到自选 `from/to` 时，华为鸿蒙优先复用完全匹配的已有快照；没有匹配快照时，`/api/models` 会按需向华为请求该区间并缓存，最多保留最近 4 个自选窗口；
- Google Play 按同一 `from/to` 从每日设备数据现算，不再使用独立的最新报告日锚点；跨来源共用同一日期边界，但各自仍保留 UTC / PT 口径；
- iOS App Store 的 App Analytics 设备数据与 Google Play 一样按同一 `from/to` 从每日数据现算；App Analytics 尚未生成时先用 Sales 日报的设备类别，日期为 PT；
- 超过 180 天的区间按 180 天拆分后，只对下载计数求和；曝光、转化率等比率不相加；
- 空机型名归入“（未命名机型）”，保留官方机型名里的未转义引号；
- 官方会返回下载为 0 的机型行。KV 中保留原始行，页面只展示有下载的机型；
- 机型合计与同一区间按日合计在真实数据上做过交叉核对；
- **华为安卓 / HarmonyOS 3.1/4.0 及以下的下载安装报表只支持 `date`，没有机型维度**，页面会明确提示，而不是用其他指标替代；
- Google Play 的设备代号（如 `houji`、`pudding`、`unknown`）不是市场商品名；`unknown` 显示为“未知设备”。华为与 Google Play 的设备不会按同名合并且来源标签会保留在列表中；iOS 的 Analytics `Device` 值或 Sales 设备类别（iPhone、Desktop 等）也不会自动映射为市场机型名；
- 对 Google Play，设备页的“新下载 / 安装”取 `Install events`，“更新”取 `Update events`，合计为两者之和；它不等同于华为的下载成功次数。

### “数据来源”选择

筛选区的“渠道”按钮可以组合选择华为安卓 / 华为鸿蒙 / Google Play / iOS App Store，影响总览、折线图和每日明细。首页的下载 / 安装趋势会按每个来源的原始日期把它们放在同一日期轴上；华为 UTC 与 Google Play / iOS Sales PT 并不互相转换，页面会在日期标签和口径中明确提示。机型 / 设备、评论视图只汇总支持对应能力的已选渠道（不支持华为安卓的机型维度），并在同时选择安卓时显示提示。

### GitHub Releases 产物

当前配置的仓库是 `xuxiaowei-io/discourse-app-release`，渠道 ID 是 `forum-dock-github-releases`。页面新增了「GitHub 产物」统计维度，展示：

- 仓库当前累计产物下载次数、Release 数、产物数和平台构成；
- 每个 Release 的累计下载排行；
- 每个产物的文件名、所属版本、大小、类型和累计下载次数，可按平台筛选或搜索产物名；
- 每个产物的文件名和“下载”列都指向该产物的 GitHub 原始下载地址；
- 从接入后每次同步保存的累计快照记录。

平台分类固定为：`.apk`、`.aab` 属于**安卓**；`.hap`、`.app`（含 `.app.zip`）属于**鸿蒙**；其他文件（例如 `hap_installer` 工具包）归为**其他**。

**GitHub 口径与华为不同：**

- GitHub 的 `download_count` 是单个产物自上传以来的**累计下载次数**，不区分新下载/更新，可能包含重复下载、脚本下载和不同文件类型；不是安装量或去重用户数。
- GitHub 不提供官方按日历史。本系统首次同步只能保存当前累计快照；之后每次同步会记录累计值，后续可用于观察变化。
- 因此 GitHub 数据单独放在「GitHub 产物」视图，不并入华为的“新下载 + 更新下载”口径，也不与华为数字直接相加。
- `statsFrom` 只能过滤系统保存的累计快照日期，不能把产物上传以来的累计值按起始日切开。

公开仓库可以匿名读取（每 IP 每小时约 60 次）；建议配置一个细粒度的 GitHub Token 以提高额度：

- ESA 加密函数变量名：`GITHUB_TOKEN`
- 权限最小化：仅对 `xuxiaowei-io/discourse-app-release` 有 `Contents: Read`（只读）即可，不需要写权限
- 本机 `local:seed -- --github` 也读取同名环境变量

Token 仅在服务端请求头 `Authorization: Bearer` 里使用，不进入 KV、浏览器或日志。

### GitCode 仓库下载

当前配置的仓库是 `xuxiaowei-io/discourse-app-release`，渠道 ID 是 `forum-dock-gitcode-repository`。页面新增「GitCode」统计维度，展示：

- GitCode 仓库历史累计下载使用量、最近 30 个统计日合计、单日最高值和有数据的日期数；
- 每日新增下载和截至当天的累计下载；
- 同步时间和完整口径说明。

GitCode 官方口径是**仓库级下载使用量**：包含 Clone、Pull、zip 源码包和 Release 下载，每日凌晨更新。它不区分 APK/AAB/HAP/APP，也不能拆分到具体 Release 或产物，因此单独成视图，不与华为或 GitHub 的数字相加甚至不做跨来源合计。

官方 API 返回的 GitCode 日期直接作为统计日期展示，不转换时区。接口一次查询最多 365 天，代码会自动拆分并保存每日数据。`statsFrom` 控制保存和展示的起始日期。GitCode 页面展示的“下载使用量”可能比按日接口更新更快，因此瞬时页面值和 API 的最新完整统计日可能不完全相同；看板以 `/download_statistics` 为准。

该接口当前可匿名调用，不需要凭证；如后续受限再配置访问 Token。

### 应用商店评论（华为 + Google Play + iOS App Store）

「评论」统计维度读取华为 Comments API 的安卓、鸿蒙版本、Google Play 的月度 `reviews` CSV，以及 App Store Connect 的 Customer Reviews API，展示：

- 当前 UTC 日期范围内的评论数、平均评分和评分分布；
- 评论内容、评分、版本、机型 / 设备代号、国家/地区、语言、点赞数（按来源可用字段展示）；
- 开发者回复内容与回复时间；
- 可按评分筛选，也可搜索评论内容、标题、版本、机型或设备；支持切换日期范围和渠道。

评论使用**独立的 API 客户端凭据**，不与下载报表的华为服务账号共用：

- 配置引用写在华为渠道的 `listings[].commentCredential`，例如 `huawei-comment-main`；
- 对应环境变量是 `HUAWEI_COMMENT_CREDENTIAL_HUAWEI_COMMENT_MAIN`，值为 API 客户端 JSON：`{"client_id":"…","client_secret":"…"}`；
- Comments API 只支持 API 客户端方式；`comments` 相关接口还依赖 Marketing API 白名单权限。如果返回错误码 `20770002`，需要先申请开通 Marketing API；
- 评论同步从该渠道的 `statsFrom` 开始到当前时间，按 150 天拆分（低于华为 6 个月的限制），每次拉取 100 条并自动翻页；有开发者回复的评论会再读取回复详情；
- 华为评论只同步中国区（`CN`）；Google Play 的月度评论没有国家/地区字段，按全部已同步评论展示；
- 评论时间统一按 UTC 展示和筛选：华为 `dateline` 本身是 UTC，Google Play 的提交时间戳从 UTC 转换；Google Play 详情页的安装数据仍按 PT；
- Google Play 评论沿用其服务账号 `credential` 从月度 `reviews` CSV 读取，不使用华为的 `commentCredential`。Google Play 评论没有点赞数、国家/地区等字段，缺失字段不显示、不按 0 处理；题名和语言字段则仅在 Google Play 评论显示。
- iOS 评论由 `dimension=appstore` 同步 App Store Connect Customer Reviews API（使用同一渠道的 `credential`），读取评分、标题、正文、地区、提交时间与开发者回复。该接口没有机型、App 版本、语言、点赞数等字段；界面不显示这些缺失字段，不按 0 处理；
- iOS 评论的 `createdDate` 转换为 UTC 后参与评论页日期筛选；App Store 详情页的评论范围按 PT 日期展示。评论接口按 `-createdDate` 排序并翻页读取，当前 App 没有文字评论时保存空列表，不代表同步失败。

华为评论快照单独保存在 KV 的 `dlstats_v1_<listingId>_comments`；Google Play 和 iOS 的评论随各自商店快照保存。评论都不并入下载次数，也不参与按日统计。

页面上的平均评分和评分分布按当前日期范围内的评论样本计算，不是应用市场官方总评分；评论数也不等同于安装量。

### Google Play 安装、设备、评分和评论

页面保留独立的「Google Play」统计维度，同时把 Google Play 作为渠道接入了首页、机型 / 设备和评论。Google Play 详情页读取 Google Play Console 的私有 Cloud Storage 报表桶，当前配置：

- 包名 `io.xuxiaowei.android`；
- 报表桶 `pubsite_prod_5347494684247700783`（开发者 ID `5347494684247700783`）；
- 统计起点 `2026-11-01`；
- 使用服务账号 `io-xuxiaowei-android-dl@xuxiaowei-io.iam.gserviceaccount.com`，通过 RS256 JWT 换取只读 Cloud Storage 的 OAuth access token。

读取的报表文件：

| 文件 | 用途 |
| --- | --- |
| `stats/installs/installs_<包名>_yyyyMM_overview.csv` | 每日安装、更新、卸载和活跃设备 |
| `stats/installs/installs_<包名>_yyyyMM_device.csv` | 按设备代号的安装、更新、卸载和活跃设备 |
| `stats/ratings/ratings_<包名>_yyyyMM_overview.csv` | 每日平均评分、平均总评分 |
| `reviews/reviews_<包名>_yyyyMM.csv` | 月度评论、星级、设备、语言和开发者回复 |

Google Play 详情页展示当前日期范围（PT）内的安装事件、更新事件、卸载事件、最新活跃设备数、官方平均评分、设备分布、评论和评论样本均分。设备按最新报告日的 `Active Device Installs` 排序；`Device` 是 Google Play 返回的设备代号，可能为 `unknown`，不是完整的市场机型名。

首页按日趋势复用 Google Play 快照：`Install events` 作为“新下载 / 安装”序列，`Update events` 作为“更新下载 / 更新”序列，合计为两者之和；日期保留为 Google Play 的 PT 原始日。首页会显示 `UTC / PT` 日期提示，并注明与华为“下载成功次数”口径不同；缺失日期保持空白，不按 0 处理。机型 / 设备页按顶部选择的同一日期范围汇总 Google Play 设备数据；评论页把 Google Play 评论的提交时间转换为 UTC 后与华为评论合并。

口径和边界：

- Google Play 报表用“安装（installs）”，不是去重用户数或下载次数。安装事件包含重复安装；页面不把安装量、更新量、卸载量相加成“用户数”；
- 安装报表原始日期是太平洋时间（PT）：Google Play 详情页的日期范围和设备窗口按 PT；首页同时展示华为 UTC 和 Google Play PT 日期，不把它们当成同一个日界；评论页统一按 UTC 展示和筛选 Google 评论；
- 月报每日采集，通常 **3–7 天**后发布到当月 CSV；当月文件会持续更新。当前实测最新安装数据日比页面日期范围的最新日更早，页面会单独显示“最新报告日”；
- 设备 CSV 是 Google Play 的设备代号；`unknown` 原样归为“未知设备”；
- 评论目前使用月度 `reviews_*.csv`（含 `Review Title`、`Review Text`、星级、设备、语言、提交时间、开发者回复、Review Link）。Google Play 的 Reply to Reviews API 只能取最近一周创建或修改的评论，不作为历史来源；评论 CSV 不包含 `reviews.list` 的 `deviceMetadata` 等扩展信息；
- 评分报表只给每日/总平均分，不提供星级分布；
- 报表桶还存在 `store_performance` 文件，暂未接入页面；
- 独立的 Google Play 详情页保留；首页、机型 / 设备和评论中的 Google Play 渠道分别标注来源，首页汇总不能当成同一去重指标或跨商店统一口径。

同步快照单独保存在 KV 的 `dlstats_v1_<listingId>_googleplay`，不改变华为按日数据。

Google Play 的网络重试与告警：

- Google OAuth、报表存储列表和报表下载遇到 fetch 抛出的网络错误或超时时，同一次同步最多自动重试 2 次，间隔约 1 秒、3 秒；OAuth/权限拒绝、HTTP 403 和报表结构错误不会重试；
- 仍失败时错误消息会注明本次同步已自动重试的次数。连续失败次数记录在 `lastError.consecutiveFailures`，每失败一次递增，成功同步后随 `lastError` 清空；
- 连续失败达到 2 次时，`/google-play` 显示红色“Google Play 连续同步失败”告警，其他视图的同步警告会附带“连续失败 N 次”，函数日志会输出 `[alert]` 记录；
- 当前告警出口是页面和服务端日志；如果要发到钉钉、飞书或短信，需要额外接入监控通知。

### iOS App Store 下载、设备和评论

独立的「iOS App Store」页面（`/ios`）使用渠道 `forum-dock-ios-app-store`。当前配置：

- Apple ID：`6824755407`
- Bundle ID / SKU：`io.xuxiaowei.www`
- Vendor Number：`93373460`
- 统计起点：`2026-12-21`
- 商店链接：`https://apps.apple.com/cn/app/id6824755407`

数据源：

| 数据 | App Store Connect API | 口径 |
| --- | --- | --- |
| 按日下载 / 更新 | `GET /v1/salesReports`（Sales and Trends，`DAILY` / `SUMMARY`） | Product Type Identifier 以 `1` 开头为首次下载、以 `3` 开头为重新下载，二者相加为“新下载”；以 `7` 开头为更新；`Units` 为负数的退款冲销按净额累加。按 `SKU` 过滤，排除内购、订阅和恢复下载 |
| 设备分布 | App Analytics `App Downloads Standard` 日报 | `Download Type` 的 First-time Download、Redownload 归入新下载，Manual update、Auto-update 归入更新；`Device` 为设备维度；Restore 不计入 |
| 评论 | `GET /v1/apps/{id}/customerReviews`（含 response） | 评分、标题、正文、地区、createdDate、开发者回复；按 UTC 时间筛选 |

Sales 日报的日期边界是太平洋时间（PT）；App Analytics 的设备日期为 UTC。Sales 日报通常次日可用。App Analytics 需要先在 App Store Connect 用 **管理** API Key 创建 Analytics Reports 请求（`ONGOING` 持续更新，`ONE_TIME_SNAPSHOT` 回填历史）；首份报告可能需要 1–2 天，数据完整会再晚约 2 天。Analytics 报告没有生成时，设备页先用 Sales 日报的 `Device` 字段回退（`iPhone`、`Desktop` 等设备类别，不是完整机型名，日期 PT）；生成后会自动切换为 App Analytics 的设备明细。

iOS 快照保存于 `dlstats_v1_<listingId>_appstore`，包含 `days`、`deviceDays`、`reviews`、`analyticsProcessedThrough` 和同步状态。Sales 与评论随 `dimension=appstore` 一起同步；App Analytics 已处理的实例通过 `processingDate` 判断增量，同一天在较新实例中会覆盖旧值，不重复累加。API Key 为「管理」权限时同时可读取 Sales Reports、Analytics Reports 与 Customer Reviews。

页面上的“评论样本均分”按当前范围评论计算，不是 App Store 官方总评分；Sales 日报是下载单位，不是去重用户数，也不等同公开商店展示的安装量。App Store 官方评分 / 评论与 App Analytics 的完整交付时间受 Apple 控制，页面会在缺数据时明确标注等待状态。

## 数据更新日志

每次实际执行同步时，成功或失败都会写入一条数据更新日志，保存在 ESA KV 的 `dlstats_v1_<listingId>_updates` 中，每个渠道保留最近 200 条：

- 记录同步时间（页面按北京时间显示）、渠道、维度（按日数据、机型 / 设备、评论、Google Play、iOS App Store、GitHub、GitCode）、日期范围或窗口、结果、摘要和公开错误；
- 定时任务、手动触发和失败后的重试都是一次独立同步，因此会分别留下记录；不记录任何凭证或密钥；
- 日志只从功能上线后开始积累，之前只有各快照的 `lastSuccessAt` / `lastError`，不会伪造历史日志；
- 独立页面是 `/updates`（别名 `/update-log`），支持按成功 / 失败和渠道筛选；成功、失败和总记录数都可直接点击，入口在首页顶部“数据更新日志”和页脚；
- 筛选状态写入 URL：`/updates?app=forum-dock&status=failed&channel=forum-dock-ios-app-store`。`status` 为 `ok` 或 `failed`，不写表示全部；`channel` 为渠道 listing id；`app` 指定应用。刷新、分享链接和浏览器前进 / 后退都会保持筛选；
- 接口：`GET /api/update-log?app=forum-dock&limit=100`，`limit` 为 1–200。

## 访问统计

- `index.html` 在生产域名 `app.xuxiaowei.com.cn` 加载 Microsoft Clarity（ID `zxk7ggkofu`）和百度统计（ID `9fa94bdf2b257a7e612d90e8de833ba2`）；本机开发和其他域名不加载，避免污染统计；
- 首屏由脚本自动统计；SPA 路由切换时通过 `router.afterEach` 给百度统计发送 `_trackPageview`，同时给 Clarity 设置 `page_path` 标签；
- Clarity 包含会话回放、点击和滚动等行为采集，百度统计记录访问来源等站点统计；页面页脚已从“不采集访问者信息”改为明确标注访问统计来源；
- 当前没有额外的 Cookie 同意弹窗。若未来增加 CSP，需要把 Clarity 和百度统计的脚本、上报域名加入白名单。

## 结构

```text
ESA Pages（dist/）
   └─ /api/*、/internal/* 交给 Edge Function
        ├─ GET  /api/meta
        ├─ GET  /api/stats
        ├─ GET  /api/models
        ├─ GET  /api/update-log
        ├─ GET  /api/comments
        ├─ GET  /api/googleplay
        ├─ GET  /api/appstore
        ├─ GET  /api/github
        ├─ GET  /api/gitcode
        ├─ GET  /api/health
        └─ POST /internal/sync  ← HMAC
                 │
   华为官方 Reports API / Google Play Cloud Storage / App Store Connect API / GitHub Releases API / GitCode API → 校验 / 规范化
                 │
          ESA Edge KV
```

函数入口是 `edge/index.ts`，HTTP 路由在 `server/app.ts`。

### KV 数据

默认 namespace 是 `app-dl-stats`，可用纯文本变量 `KV_NAMESPACE` 覆盖。按渠道类型保存：

| Key | 内容 |
| --- | --- |
| `dlstats_v1_<listingId>` | 全部按日数据、最后尝试/成功时间、最后错误 |
| `dlstats_v1_<listingId>_devices` | 鸿蒙机型快照（按窗口 key 保存） |
| `dlstats_v1_<listingId>_comments` | 华为评论、开发者回复和同步状态 |
| `dlstats_v1_<listingId>_googleplay` | Google Play 安装、设备、评分、评论和同步状态 |
| `dlstats_v1_<listingId>_appstore` | iOS App Store Sales 日报、App Analytics 设备、评论和同步状态 |
| `dlstats_v1_<listingId>_github` | GitHub Release / 产物累计下载、每日累计快照和同步状态 |
| `dlstats_v1_<listingId>_gitcode` | GitCode 每日新增、累计下载和同步状态 |
| `dlstats_v1_<listingId>_updates` | 数据更新日志（按渠道最多 200 条） |

所有日期数据都放在一个渠道快照中（不是每年一个 KV key）。当前真实数据约 18 万字节，远低于 ESA 单个 value 的 1.8 MB 上限；代码在 `1,650,000` 字节时会明确失败，不截断历史。这样每次看板查询只需要每渠道一次 KV 读取。

ESA KV 是最终一致性，文档说明最迟约 300 秒同步到全球节点。刚完成同步后，页面可能短时间仍读到旧快照；“最后成功同步日期”来自 KV 中保存的快照，不会虚报成本机时间。不要并行触发同一渠道的回填任务，脚本默认会等待后台完成后再继续下一段。

## 本地运行

要求 Node.js ≥ 20，使用 pnpm。

```bash
pnpm install
pnpm test
```

### 用真实接口填充本机数据

密钥通过环境变量或文件路径传入，不会写进 KV：

```bash
export HUAWEI_SERVICE_ACCOUNT_FILE=/path/to/private.json
pnpm local:seed -- --from 2026-11-01 --to 2026-12-21
pnpm local:seed -- --models
```

第一次会按 ≤180 天拆段，拉取两个渠道的全部历史；以后再执行不带参数的命令，只拉最近 7 天。`--models` 会依次同步 5 个鸿蒙机型窗口（仅鸿蒙）。本机数据保存在被 `.gitignore` 忽略的 `.local/kv.json`，同时生成供 ESA CLI 本地运行时使用的 `kv.json`。

GitHub 和 GitCode 数据可以分别用 `pnpm local:seed -- --github`（可选 `GITHUB_TOKEN`）和 `pnpm local:seed -- --gitcode` 同步；这两个开关也可以同时传。它们默认仍会顺带拉取华为的日常增量，需要本机提供华为凭证；加 `--no-huawei` 可只同步指定来源。

Google Play 数据用 `pnpm local:seed -- --googleplay` 同步。可使用 `GOOGLE_PLAY_SERVICE_ACCOUNT_FILE` 指向服务账号 JSON 文件，或把 `GOOGLE_PLAY_CREDENTIAL_<名称>` 设为同一份 JSON；它默认还会顺带拉取华为日常增量，加 `--no-huawei` 可只同步 Google Play。真实的 Google Play 数据同步需要能访问 Google OAuth 与 `storage.googleapis.com`（本机通过代理时设置 `HTTPS_PROXY` 和 `NODE_OPTIONS=--use-env-proxy`）。

iOS App Store 数据用 `pnpm local:seed -- --appstore` 同步。可把 `APP_STORE_CONNECT_CREDENTIAL_FILE` 指向 App Store Connect API 密钥 JSON（包含 `issuerId`、`keyId`、`privateKey`），或设置 `APP_STORE_CONNECT_CREDENTIAL_IOS_MAIN` 为同一份 JSON；它默认还会顺带拉取华为日常增量，加 `--no-huawei` 可只同步 iOS。App Analytics 需要先通过 `POST /v1/analyticsReportRequests` 创建 `ONGOING` / `ONE_TIME_SNAPSHOT` 请求，首份报告可能需要 1–2 天。

### 本地看板

```bash
pnpm build
APP_STORE_CONNECT_CREDENTIAL_FILE=/path/to/app-store-connect-credential.json pnpm dev:local
# http://127.0.0.1:8787
```

`dev:local` 是仅用于开发的 Node 适配层，复用与线上完全相同的 `handleRequest` 和 KV 数据格式；**线上不依赖这个 Node 服务**。也可以用 `pnpm exec esa-cli dev` 在 ESA 的本地运行时验证函数和 KV；它只加载 `kv.json`，不会读取生产密钥。

## 配置多个 APP / 渠道

编辑 [config/apps.json](config/apps.json)：

- `apps[].id`：应用内部 ID，小写字母、数字、`-`、`_`；
- `apps[].name`：页面标题；
- `listings[].id`：渠道全局唯一 ID，决定 KV key；
- `listings[].provider`：`huawei-android` 或 `huawei-harmony`；
- `listings[].provider` 也可以为 `google-play`；此时填写 `packageName`、`reportBucket` 和 `credential`，不填 `appId`；
- `listings[].provider` 也可以为 `ios-app-store`；此时填写数字 Apple ID 的 `appId`、`credential`、`vendorNumber`、`sku`，不使用 `packageName` / `reportBucket`；
- `listings[].provider` 也可以为 `github-releases`；此时填写 `repository`（`owner/repo`），不填 `appId` / `credential`；
- `listings[].provider` 也可以为 `gitcode-repository`；同样填写 `repository`（`owner/repo`），不填 `appId` / `credential`；
- `listings[].appId`：华为渠道是 AppGallery Connect 的 appId（纯数字或控制台展示的 `C` 前缀数字）；iOS App Store 渠道是数字 Apple ID（本配置为 `6824755407`）；不是 Android 包名；
- `listings[].credential`：服务账号 / API 密钥凭证引用，例如 `huawei-main`、`google-play-reports-reader` 或 `ios-main`；华为映射到 `HUAWEI_CREDENTIAL_<名称>`，Google Play 映射到 `GOOGLE_PLAY_CREDENTIAL_<名称>`，iOS 映射到 `APP_STORE_CONNECT_CREDENTIAL_<名称>`；
- `listings[].packageName`：Google Play 的 Android 包名，例如 `io.xuxiaowei.android`；
- `listings[].reportBucket`：Google Play Console 报表所在的 Cloud Storage 桶，例如 `pubsite_prod_5347494684247700783`；
- `listings[].vendorNumber`：iOS App Store 的 App Store Connect Vendor Number（`93373460`），用于 `salesReports`；
- `listings[].sku`：iOS App Store 的 SKU（`io.xuxiaowei.www`），用来从同一 Vendor 的销售报告中筛选当前 App；
- `listings[].commentCredential`：可选的评论 API 客户端凭据引用，例如 `huawei-comment-main`；只能配置在华为渠道，且与下载报表的 `credential` 相互独立；
- `listings[].statsFrom`：**必填**，该 APP 在该商店渠道的起始统计日期（UTC，含当日），例如 `2026-11-01`。早于它不回填、不展示；请求、日期选择和机型窗口都会受它约束。华为鸿蒙不允许早于报表实际可用的 `2024-08-30`；
- `listings[].storeUrl`：可选；
- `apps[].englishName` / `description` / `website` / `statisticsNote`：可选展示字段；`statisticsNote` 是显示在标题下方的应用级统计说明。

一个 APP 可以有多个渠道。一个开发者账号下的多个 APP 可以引用同一个凭证。

渠道级详细数据与机型统计的刷新方式不同：改完配置后运行 `pnpm build` 并重新部署。

当前配置中，应用内部 ID 为 `forum-dock`，华为安卓、华为鸿蒙和 Google Play 的 `statsFrom` 均为 `2026-11-01`，iOS App Store 为 `2026-12-21`，GitHub Releases 和 GitCode 为 `2026-10-08`。如需把某商店从某天开始纳入统计，修改对应 listing 的 `statsFrom` 后重新部署并重新同步；KV 里更早的旧行会被 API 过滤，不会出现在看板和统计里。历史回填脚本首次也会从该日期开始。同步成功时也会清理华为渠道早于 `statsFrom` 的旧按日行；GitHub 的累计值不能按起始日切割，`statsFrom` 只用于过滤观测日期；GitCode、Google Play 和 iOS App Store 则按日期过滤每日统计。

## 密钥和函数变量

**线上（ESA 加密函数变量）**

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `HUAWEI_CREDENTIAL_HUAWEI_MAIN` | 是 | 华为服务账号 `private.json` 的完整 JSON 内容。`huawei-main` 映射到这个名称；换成别的引用时把结尾改成大写下划线 |
| `HUAWEI_COMMENT_CREDENTIAL_HUAWEI_COMMENT_MAIN` | 启用评论时必填 | 华为 Comments API 客户端凭据 JSON：`{"client_id":"…","client_secret":"…"}`。`huawei-comment-main` 映射到这个名称；这是 API 客户端，不是下载报表的服务账号 |
| `GOOGLE_PLAY_CREDENTIAL_GOOGLE_PLAY_REPORTS_READER` | 启用 Google Play 时必填 | Google Play 服务账号 JSON（`type: service_account`，含 `client_email`、`private_key`、`private_key_id`、`token_uri`）。`google-play-reports-reader` 映射到这个名称；权限只需能读指定报表桶 |
| `APP_STORE_CONNECT_CREDENTIAL_IOS_MAIN` | 启用 iOS App Store 时必填 | App Store Connect Team API Key JSON：`{"issuerId":"…","keyId":"…","privateKey":"-----BEGIN PRIVATE KEY-----…"}`。`ios-main` 映射到这个名称；建议使用「管理」权限以创建 App Analytics 请求。 |
| `SYNC_HMAC_SECRET` | 是 | 调用 `/internal/sync` 的独立 HMAC 密钥，不要与华为私钥相同 |
| `GITHUB_TOKEN` | 否，建议 | GitHub Token，仅用于提高 GitHub API 限流额度；细粒度只读 `Contents` 即可 |
| `KV_NAMESPACE` | 否 | 默认 `app-dl-stats`；ESA 控制台里实际创建的 KV 命名空间名称 |

`private.json` 至少提供 `key_id`、`sub_account`、`private_key`。这里用服务账号 PS256 JWT；具体报表权限在 AGC 中按最小权限给，参考项目建议的报表权限角色是「运营」。

评论凭据在 AppGallery Connect 的 API 客户端中创建（注意不是服务账号凭证）；角色「运营」即可读取评论。Comments API 另需开通 Marketing API 权限，否则会返回 `20770002`。

Google Play 使用服务账号的 JSON 密钥，通过 Google OAuth 的 JWT bearer 流程换取只读 Cloud Storage 的 access token；不需要启用 Play Developer Reporting API（该 API 只包含 vitals 数据，不含安装量）。

App Store Connect API 通过 Team API Key 的 ES256 JWT 访问；`POST /v1/analyticsReportRequests` 首次创建报告类型需要「管理」权限，Sales Reports 和 Customer Reviews 也使用同一密钥。Analytics Reports 请求创建后，后续可下载的报表可通过响应里的请求 ID / 报表目录读取；当前线上需要保留已有的请求，不要重复创建。

**本机脚本**也识别 `HUAWEI_SERVICE_ACCOUNT_FILE`（华为 `private.json` 路径）、`GOOGLE_PLAY_SERVICE_ACCOUNT_FILE`（Google Play 服务账号 JSON 路径）、`APP_STORE_CONNECT_CREDENTIAL_FILE`（App Store Connect API 密钥 JSON 路径），或与线上同名的变量。密钥只在函数/脚本进程内使用；不会进入公开 API、KV、日志或错误消息。同步失败的公开状态只保留通用错误说明，不保存 token、签名 fileURL。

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
- 页面自选日期通过 `GET /api/models?from=...&to=...` 读取；没有精确匹配的快照时只有华为鸿蒙会按需拉取并缓存（最多 4 个自选窗口），Google Play 从每日设备数据计算，iOS App Store 从 App Analytics 每日设备数据计算（未生成时先用 Sales 设备类别回退）。

GitHub 产物累计快照请求体：

```json
{ "listingId": "forum-dock-github-releases", "dimension": "github" }
```

- 不接受 `from`、`to`、`window`；
- 一次拉取全部 Release 和产物并保存累计快照，同时记录本次累计总数；
- 请求时如有 `GITHUB_TOKEN` 会以 Bearer Token 发送，否则匿名读取公开仓库。

GitCode 仓库下载同步请求体：

```json
{ "listingId": "forum-dock-gitcode-repository", "dimension": "gitcode" }
```

- 不接受 `from`、`to`、`window`；服务器从该渠道 `statsFrom` 到当前日期查询官方每日统计；
- 超过 365 天的范围自动拆分，保存 `today_dl_cnt`（每日新增）和 `total_dl_cnt`（截至当天累计）；
- 官方接口当前可匿名访问；GitCode 页面上的实时“下载使用量”和 API 的完整统计日可能有时间差。

华为评论同步请求体：

```json
{ "listingId": "forum-dock-huawei-android", "dimension": "comments" }
```

- 不接受 `from`、`to`、`window`；服务器从该渠道 `statsFrom` 到当前时间同步，按 150 天拆分；
- 安卓、鸿蒙渠道分别调用各自 Comments API；读取评论列表并分页，包含开发者回复的评论会读取详情；
- 需要该渠道配置 `commentCredential`，并存在对应的 `HUAWEI_COMMENT_CREDENTIAL_<名称>` JSON 变量；
- 评论快照独立存储，不会改变华为下载报表数据。

Google Play 数据同步请求体：

```json
{ "listingId": "forum-dock-google-play", "dimension": "googleplay" }
```

- 不接受 `from`、`to`、`window`；服务器从该渠道 `statsFrom` 开始列出报表桶里的月度 CSV，重新读取 `installs`（overview、device）、`ratings`（overview）和 `reviews`；
- 需要该渠道配置 `credential`，并存在对应的 `GOOGLE_PLAY_CREDENTIAL_<名称>`（或本机 `GOOGLE_PLAY_SERVICE_ACCOUNT_FILE`）；
- 读取的是 Google Play Console 私有 Cloud Storage 中的报表桶，不走 Google Play 公开网页，也不使用只返回最近一周的 Reply to Reviews API；
- 同步成功保存独立快照，不改变华为、GitHub 或 GitCode 数据。

iOS App Store 数据同步请求体：

```json
{ "listingId": "forum-dock-ios-app-store", "dimension": "appstore", "from": "2026-12-21", "to": "2026-12-22" }
```

- `from` / `to` 可省略；省略时拉取最近 7 天（截至 UTC 昨天），显式传入时最多 180 天，超过由 `sync:trigger` 自动拆分；
- 同一次请求读取 Sales 日报（按报告日逐日请求）、Customer Reviews（按 `-createdDate` 分页）和 App Analytics（读取已创建的 Analytics Reports 请求、`App Downloads Standard` 报表的每日实例与片段）；Sales 日报 404 视为该日没有可下载报告，不记 0；
- App Store Connect 的 JSON 请求、Sales 日报下载和 App Analytics 片段下载遇到网络错误或超时时，同一次同步最多自动重试 2 次，间隔约 1 秒、3 秒；HTTP 错误和结构错误不会重试。仍失败时错误消息会注明本次同步已自动重试的次数，成功后若发生过重试，更新日志摘要会显示“网络重试 N 次”；
- 需要该渠道配置 `credential` 和 `APP_STORE_CONNECT_CREDENTIAL_<名称>`。App Analytics 请求使用「管理」权限的 Team API Key 创建，`ONGOING` 用于后续日报、`ONE_TIME_SNAPSHOT` 用于回填历史；首份报告约需 1–2 天。未生成前使用 Sales 日报的 `Device` 设备类别回退；
- 快照保存于 `dlstats_v1_<listingId>_appstore`；Analytics 实例按 `processingDate` 增量处理，同一天在较新实例中覆盖旧值；
- 同步成功不改写华为、Google Play、GitHub 或 GitCode 的快照。

### 本机/CI 触发脚本

需要 Node.js 和本项目代码；只把 `SYNC_HMAC_SECRET` 放进环境变量，不放进命令行。

```bash
export STATS_BASE_URL=https://你的域名
export SYNC_HMAC_SECRET='...'

# 日常增量（最近 7 天）
pnpm sync:trigger -- --listing forum-dock-huawei-android
pnpm sync:trigger -- --listing forum-dock-huawei-harmony

# 日期回填：自动拆 ≤180 天，逐段等待完成
pnpm sync:trigger -- --listing forum-dock-huawei-android --from 2026-11-01 --to 2026-12-21

# 鸿蒙机型快照：先有按日数据，再逐个窗口执行
pnpm sync:trigger -- --listing forum-dock-huawei-harmony --dimension model --window 30d
pnpm sync:trigger -- --listing forum-dock-huawei-harmony --dimension model --window all

# GitHub Releases 产物累计快照
pnpm sync:trigger -- --listing forum-dock-github-releases --dimension github

# GitCode 仓库下载按日统计
pnpm sync:trigger -- --listing forum-dock-gitcode-repository --dimension gitcode

# 应用商店评论：华为安卓和鸿蒙各同步一次（Google Play 评论随月报、iOS 评论随 appstore 同步）
pnpm sync:trigger -- --listing forum-dock-huawei-android --dimension comments
pnpm sync:trigger -- --listing forum-dock-huawei-harmony --dimension comments

# Google Play 安装、设备、评分和评论
pnpm sync:trigger -- --listing forum-dock-google-play --dimension googleplay

# iOS App Store Sales 日报、App Analytics 设备数据与评论
pnpm sync:trigger -- --listing forum-dock-ios-app-store --dimension appstore
pnpm sync:trigger -- --listing forum-dock-ios-app-store --dimension appstore --from 2026-12-21 --to 2026-12-22
```

脚本收到 `202` 后会轮询 `/api/stats`、`/api/models`、`/api/comments`、`/api/googleplay`、`/api/appstore`、`/api/github` 或 `/api/gitcode` 的 `lastAttemptAt` 直到确认任务写入 KV（或看到错误）。`--no-wait` 只接收 `202` 就返回，此时不会自动拆大区间。

### 本地同步后增量上传

云端访问 Apple / Google 网络失败时，可以先在本机用 `local:seed` 同步，再只上传新增或变化的数据：

```bash
export STATS_BASE_URL=https://你的域名
export SYNC_HMAC_SECRET='...'

# 本地先同步（Google Play 可能需要配置 HTTP(S)_PROXY；Node fetch 需 NODE_OPTIONS=--use-env-proxy）
pnpm local:seed -- --googleplay --appstore

# 查看本地快照与云端当前快照的差异，不发请求
pnpm local:push -- --dry-run

# 通过 POST /internal/import 上传差异；也可加 --listing forum-dock-ios-app-store
pnpm local:push
```

- `local:push` 不会整包覆盖：它读取云端当前快照，只发送新增或变化的日期、设备、评分、评论和 Analytics 进度；
- 请求带 `baseLastSuccessAt`，如果云端在比较之后又更新过，会返回 `409 import_conflict`，不会用旧本地数据覆盖；
- 本地成功后云端 KV 最迟约 300 秒同步到边缘节点，期间页面可能仍显示旧值；
- 本地 `local:seed` 默认还会顺带同步华为，缺华为本地凭证时整体可能退出 1；加 `--no-huawei` 可只同步 iOS / Google Play，避免这种失败；
- 不要同时给同一个渠道运行云端 `sync:trigger` 和本地 `local:push`；
- `/internal/import` 目前只支持 iOS App Store 与 Google Play，复用 `SYNC_HMAC_SECRET` HMAC 鉴权，请求体上限 256 KiB。

### 定时任务

定时器只负责以 HMAC 调同步入口，不需要也不应该拿到华为服务账号或 GitHub Token。可用阿里云函数计算（FC）定时触发器或任意可信的定时执行环境运行上面的 `pnpm sync:trigger`。建议顺序：

1. 每天 UTC 数据刷新后，依次同步两个渠道的最近 7 天（无 `from/to` 时即为该窗口）；
2. 每周额外回看近 30 天以吸收延迟修订（需要支持 30 天范围的单次日期同步；当前 `/internal/sync` 接受 ≤180 天，所以直接传 `from/to` 即可）；
3. 鸿蒙机型快照逐个调用 `7d`、`30d`、`90d`、`365d`、`all`，不要并行调用同一渠道的多个窗口。
4. 每天额外调用一次 GitHub 产物同步（`--dimension github --listing forum-dock-github-releases`），以保存新的累计快照；该调用会消耗 1 次 GitHub API 请求（仓库超过 100 个 Release 时每页 1 次）。
5. 每天额外调用一次 GitCode 仓库下载同步（`--dimension gitcode --listing forum-dock-gitcode-repository`），保存当日新增和累计；官方日期更新后执行即可。
6. 每天额外调用一次评论同步（`--dimension comments --app forum-dock`），同时更新两个华为渠道的评论快照。
7. 每天额外调用一次 Google Play 数据同步（`--dimension googleplay --listing forum-dock-google-play`），重新读取安装、设备、评分和评论月报。
8. 每天额外调用一次 iOS App Store 数据同步（`--dimension appstore --listing forum-dock-ios-app-store`），更新 Sales 日报、App Analytics 设备数据和 Customer Reviews。

如果云端到 Apple / Google 的网络不稳定，可以把这两个来源改成在 Linux 本机每天 12:00 下载后导入：`pnpm local:seed -- --appstore --no-huawei && pnpm local:push -- --listing forum-dock-ios-app-store`，Google Play 同理；每个来源单独 cron、单独日志和锁，并且不要再保留同一 listing 的 08:00 云端同步任务。

页面接口是只读的，不能从页面触发需要凭证的同步。同步接口的 HMAC 密钥必须只放在调度器的秘密变量里。

站点浏览器图标来自 `discourse-app-7/docs/assets/app-icon-512-small.png`，由 `public/` 下的 16 / 32 / 180 / 192 / 512 图标、ICO 和 `site.webmanifest` 提供。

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
   # 评论 API 客户端凭据（JSON 需包含 client_id、client_secret）
   pnpm exec esa-cli secret put HUAWEI_COMMENT_CREDENTIAL_HUAWEI_COMMENT_MAIN -e production --stdin < /path/to/huawei-comment-client.json
   # Google Play 服务账号 JSON
   pnpm exec esa-cli secret put GOOGLE_PLAY_CREDENTIAL_GOOGLE_PLAY_REPORTS_READER -e production --stdin < /path/to/google-play-reports-reader.json
   # App Store Connect Team API Key JSON（issuerId、keyId、privateKey；建议「管理」权限）
   pnpm exec esa-cli secret put APP_STORE_CONNECT_CREDENTIAL_IOS_MAIN -e production --stdin < /path/to/app-store-connect-credential.json
   # 可选但建议：细粒度只读 Contents 的 GitHub Token
   printf '%s' "$GITHUB_TOKEN" | pnpm exec esa-cli secret put GITHUB_TOKEN -e production --stdin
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
   pnpm sync:trigger -- --listing forum-dock-huawei-android --from 2026-11-01 --to 2026-12-21
   pnpm sync:trigger -- --listing forum-dock-huawei-harmony --from 2026-11-01 --to 2026-12-21
   for w in 7d 30d 90d 365d all; do
     pnpm sync:trigger -- --listing forum-dock-huawei-harmony --dimension model --window "$w"
   done
   pnpm sync:trigger -- --listing forum-dock-github-releases --dimension github
   pnpm sync:trigger -- --listing forum-dock-gitcode-repository --dimension gitcode
   pnpm sync:trigger -- --app forum-dock --dimension comments
   pnpm sync:trigger -- --listing forum-dock-google-play --dimension googleplay
   pnpm sync:trigger -- --listing forum-dock-ios-app-store --dimension appstore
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
| GET | `/api/stats?app=forum-dock&from=YYYY-MM-DD&to=YYYY-MM-DD` | 按日明细和渠道合计（华为 + Google Play + iOS App Store）；无 `from/to` 时默认最近 30 天，以有数据的最新日期为终点 |
| GET | `/api/models?app=forum-dock&from=YYYY-MM-DD&to=YYYY-MM-DD` | 机型 / 设备快照；支持华为鸿蒙、Google Play 和 iOS App Store，不支持机型维度的渠道为 `supported:false`；自选华为区间会按需补快照并缓存；iOS 在 Analytics 未生成时回退 Sales 设备类别 |
| GET | `/api/update-log?app=forum-dock&limit=100` | 数据更新日志；`limit` 取 1–200，按时间倒序 |
| GET | `/api/comments?app=forum-dock` | 华为安卓、华为鸿蒙、Google Play 与 iOS App Store 评论、评分和同步状态；不含凭据引用 |
| GET | `/api/googleplay?app=forum-dock` | Google Play 安装、设备、评分、评论和同步状态；不含服务账号信息 |
| GET | `/api/appstore?app=forum-dock` | iOS App Store Sales 日报、App Analytics 设备、评论和同步状态；不含 API 密钥 |
| GET | `/api/github?app=forum-dock` | GitHub Release、产物累计下载和累计快照记录 |
| GET | `/api/gitcode?app=forum-dock` | GitCode 仓库每日下载使用量、累计量和同步状态 |
| GET | `/api/health` | 运行状态和服务器时间，不访问 KV |
| POST | `/internal/sync` | HMAC 保护的同步入口；见上 |
| POST | `/internal/import` | 本地 iOS / Google Play 增量导入；必须带与 `/internal/sync` 相同的 HMAC 请求头 |

`StatsResponse` 中每个渠道带 `lastAttemptAt`、`lastSuccessAt`、`lastError`；页面顶部的“最后成功同步”按当前视图取对应渠道的 `lastSuccessAt` 最大值，以北京时间显示。华为渠道卡片显示各自的最后成功同步时间，评论、Google Play、iOS App Store、GitHub 和 GitCode 视图也分别显示最后同步时间。

## 测试

```bash
pnpm test        # 日期、JWT、CSV、同步合并、API、页面聚合
pnpm typecheck
pnpm build
```

测试不调用外部服务（评论、Google Play、iOS App Store、GitHub、GitCode 都通过模拟响应覆盖，包括分页、日期范围拆分、失败保留和 API 路由）。真实接口的只读联调用上面 `local:seed` / 独立脚本完成，密钥只来自环境变量。已验证 2024-08-30 至 2026-12-21 的华为安卓/鸿蒙接口、鸿蒙机型 5 个窗口、华为评论两套接口、Google Play 的安装/设备/评分/评论报表、App Store Connect Sales 日报、Customer Reviews 及 App Analytics（TSV，已收到 2026-12-23、12-24、12-25 三个实例并本地验证设备明细）。

### 验证边界

本机已用华为真实接口和 ESA CLI 本地运行时验证接口与 KV；线上部署还需要一个已登录的阿里云 ESA 账号、KV 命名空间和绑定域名。仓库不包含任何真实密钥、同步密钥或云端部署状态。

## 参考

- 参考项目：[publish-apk](https://github.com/xuxiaowei-io/publish-apk)（MIT）的 `huawei downloads` 已实现并验证华为服务账号鉴权、180 天拆分、CSV 解析和字段口径；本项目复用其思路和测试场景，详见 [NOTICE.md](NOTICE.md)。
- 华为：[HarmonyOS 应用下载安装报表 API](https://developer.huawei.com/consumer/cn/doc/App/agc-help-report-api-app-download-export-0000002271000737)、[HarmonyOS 3.1/4.0 及以下 / Android 下载安装报表 API](https://developer.huawei.com/consumer/cn/doc/appgallery-connect-references/agcapi-appdownloadexport-0000001158365059)。
- Apple：[Sales Reports API](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-salesreports)、[Analytics Reports API](https://developer.apple.com/help/app-store-connect-analytics/overview/analytics-reports-api)、[App Store Downloads 报表](https://developer.apple.com/documentation/analytics-reports/app-download)、[Customer Reviews API](https://developer.apple.com/documentation/appstoreconnectapi/customer-reviews)、[Product Type Identifiers](https://developer.apple.com/help/app-store-connect/reference/reporting/product-type-identifiers)。
- ESA：[函数和 Pages](https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/what-is-functions-and-pages/)、[KV 存储及限制](https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/get-started-with-edge-kv)、[函数变量](https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/function-variable)。
