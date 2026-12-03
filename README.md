# local-turn-usage · 每轮用量

dsh-go 手机 App 的本地原生插件：显示每一轮对话的 token 消耗和折算花费。

- 输入框上方状态条：`本轮¥0.033 143.9k`（点它开面板）
- 每轮回复脚下脚注：`¥0.055 出1.3k`
- 面板「每轮用量」：本轮花费 / 本轮 tokens / 每轮平均 / 累计花费 + 柱状图 + 逐轮明细
- 面板「工具审计」：每轮工具调用数、失败数、主要工具 + 自动标记（纯探索、重复读写、技能重复载入、系统提示重写、调用过多）

数据取自会话日志里模型上报的 `usage`（token 精确），金额按 `prices.json` 折算，**不是账单**。

## 安装

插件目录要放在 `$DSH_HOME/dsh-go/plugins/`（默认 `~/.dsh/dsh-go/plugins/`）。

```sh
mkdir -p ~/.dsh/dsh-go/plugins
tar xzf local-turn-usage-0.1.0.tar.gz -C ~/.dsh/dsh-go/plugins
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-turn-usage
```

然后在 App 的「引擎」页点一次**重启引擎**（新增插件是新的 bundle 层，跑着的引擎不会热加载）。

之后只有在改 `lib/index.js` 时才需要再重启；改 `prices.json` 和 `package.json` 即时生效。

## 价目表

`prices.json`，单位是「货币 / 百万 token」，四个桶分开算：

```json
{
  "v": 1,
  "currency": "CNY",
  "unit": 1000000,
  "default": { "input": 2, "cacheRead": 0.2, "cacheWrite": 2, "output": 3 },
  "models": {
    "deepseek-account/deepseek-flash": { "input": 2, "cacheRead": 0.2, "cacheWrite": 2, "output": 3 }
  }
}
```

- 键是 `provider/model`（会话日志里的 `message.source`），匹配不到用 `default`
- `cacheWrite` 省略时按 0 算，建议显式写上
- `currency` 只影响符号显示：`CNY` → ¥，`USD` → $，其他不显示符号

## 卸载

```sh
dsh plugin --profile web remove local-turn-usage
rm -rf ~/.dsh/dsh-go/plugins/local-turn-usage
```

## 依赖

零 npm 依赖，只用 node 内置模块（`node:fs` / `node:os` / `node:path` / `node:url` / `node:zlib`）。
`node:zlib` 的 zstd 解压用于 `sessionQuery` 不可用时的兜底读盘，需要 node ≥ 22.15。
