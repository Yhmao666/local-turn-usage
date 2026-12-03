# local-turn-usage · 每轮用量

dsh-go 手机 App 的本地原生插件：显示每一轮对话的 token 消耗、折算花费，以及用的是峰时价还是谷时价。

<img src="docs/panel-usage.png" width="300" alt="每轮用量面板：当前时段、计费标准表（峰时价 / 谷时价）、近 12 轮花费柱状图">

<details>
<summary>工具审计面板</summary>
<img src="docs/panel-audit.png" width="300" alt="工具审计面板：每轮工具调用数、失败数、主要工具和自动标记">
</details>

- 输入框上方状态条：`本轮¥0.033 143.9k 峰`（点它开面板）
- 每轮回复脚下脚注：`¥0.055 出1.3k 峰`
- 面板「每轮用量」：本轮花费 / 本轮 tokens / 当前时段 / 每轮平均 / 累计花费，下面是**计费标准表**（峰时价、谷时价两列）、柱状图和逐轮明细
- 逐轮明细列：轮 / 入 / 合计 / **时段**（峰 / 谷 / 峰谷）/ 花费 —— 列数压到手机窄屏能整行放下
- 面板「工具审计」：每轮工具调用数、失败数、主要工具 + 自动标记（纯探索、重复读写、技能重复载入、系统提示重写、调用过多）

数据取自会话日志里模型上报的 `usage`（token 精确），金额按 `prices.json` 折算，**不是账单**。

## 峰时 / 谷时

每条上报的 usage 都带生成时间，插件按它自己判断这条用量落在哪个时段，分别用两套价：

- 时段和折扣在 `prices.json` 里配：`offPeakWindows`（本地时间，可跨零点）、`offPeakFactor`
- 默认：`Asia/Shanghai` 时区，`00:30–08:30` 为谷时，谷时按峰时价的 50% 计
- 一轮里如果跨了时段，就按每条 usage 各自计时段，明细里标「峰谷」
- 想给某个模型单独写谷时价，在它的条目里加 `offPeak: { … }` 覆盖系数

## 安装

插件目录要放在 `$DSH_HOME/dsh-go/plugins/`（默认 `~/.dsh/dsh-go/plugins/`）。

```sh
mkdir -p ~/.dsh/dsh-go/plugins
tar xzf local-turn-usage-0.2.0.tar.gz -C ~/.dsh/dsh-go/plugins
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-turn-usage
```

然后在 App 的「引擎」页点一次**重启引擎**（新增插件是新的 bundle 层，跑着的引擎不会热加载）。

之后只有在改 `lib/index.js` 时才需要再重启；改 `prices.json` 和 `package.json` 即时生效。

## 价目表

`prices.json`，单位是「货币 / 百万 token」，四个桶分开算：

```json
{
  "v": 2,
  "currency": "CNY",
  "unit": 1000000,
  "timezone": "Asia/Shanghai",
  "offPeakWindows": [["00:30", "08:30"]],
  "offPeakFactor": 0.5,
  "default": { "input": 2, "cacheRead": 0.2, "cacheWrite": 2, "output": 3 },
  "models": {
    "deepseek-account/deepseek-flash": { "input": 2, "cacheRead": 0.2, "cacheWrite": 2, "output": 3 }
  }
}
```

- 键是 `provider/model`（会话日志里的 `message.source`），匹配不到用 `default`
- 上面的价都是**峰时标准价**；谷时价默认按 `offPeakFactor` 折算，也可以在每个条目里写 `offPeak` 单独给
- `cacheWrite` 省略时按 0 算，建议显式写上
- `currency` 只影响符号显示：`CNY` → ¥，`USD` → $，其他不显示符号
- 老格式（没有峰谷字段）照样能用：全部按峰时价算

## 卸载

```sh
dsh plugin --profile web remove local-turn-usage
rm -rf ~/.dsh/dsh-go/plugins/local-turn-usage
```

## 依赖

零 npm 依赖，只用 node 内置模块（`node:fs` / `node:os` / `node:path` / `node:url` / `node:zlib`）。
`node:zlib` 的 zstd 解压用于 `sessionQuery` 不可用时的兜底读盘，需要 node ≥ 22.15。
