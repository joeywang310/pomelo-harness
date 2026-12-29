# Pomelo Harness v0.20.0 双轮评测

2026-12-29 · 6 个公开测试集、18 道公开题，另有 4 个本地 Java 工程的 6 项需求。每个版本每题运行两次，三组主对照共 144 次，中间版另有 48 次。四组均使用 `deepseek-v4.1-flash-1214`。

[逐轮 CSV](results.csv) · [离线交互报告](report.html) · [评分方法、失败案例与实现说明](../../harness-evaluation.md)

在 GitHub 的 HTML 文件页选择 **Download raw file**，保存后用浏览器打开。页面内嵌全部 192 行数据，支持筛选新增题、后端题和未通过项，也能按 A / B 轮比较。下表可直接浏览。

## 总体结果

初始工作区、v0.20.0 和 DeepSeek Harness 均达标 45/48。v0.20.0 的总 token 较初始工作区减少 33.8%，较 DeepSeek Harness 减少 21.4%。加入扩展检查后，v0.20.0 达标 42 次，少于初始工作区的 44 次和 DeepSeek Harness 的 43 次。

| 组别 | 达标 | 主检查全过 | 扩展达标 | CLI 正常 | 请求 | 总 token | 未缓存输入 | 输出 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 初始工作区 | 45/48 | 43/48 | 44/48 | 47/48 | 511 | 8,505,788 | 961,850 | 224,386 |
| 中间版 | 43/48 | 41/48 | 42/48 | 46/48 | 473 | 7,568,488 | 915,202 | 240,230 |
| Pomelo v0.20.0 | 45/48 | 43/48 | 42/48 | 48/48 | 435 | 5,627,348 | 650,605 | 166,247 |
| DeepSeek Harness | 45/48 | 43/48 | 43/48 | 48/48 | 485 | 7,163,345 | 745,694 | 294,259 |

## 分测试集对照

按达标次数统计。每道题权重相同。下表前七行合计 24 题，最后一行是其中冻结候选后才加入的子集。

| 测试集 | 轮次总数 | 初始达标 | 中间达标 | v0.20.0 达标 | DSH 达标 | v0.20.0 token | DSH token |
|---|---:|---:|---:|---:|---:|---:|---:|
| BugsInPy | 10 | 10 | 10 | 10 | 10 | 741,188 | 1,379,372 |
| QuixBugs | 6 | 6 | 6 | 6 | 6 | 337,111 | 271,725 |
| SWE-bench Verified | 6 | 6 | 6 | 6 | 6 | 625,911 | 970,460 |
| SWE-bench Multilingual | 2 | 0 | 0 | 0 | 0 | 321,189 | 544,214 |
| BugsJS | 6 | 6 | 6 | 6 | 6 | 823,605 | 832,974 |
| SWE-bench Lite | 6 | 5 | 4 | 5 | 5 | 590,119 | 634,749 |
| 本地后端 | 12 | 12 | 11 | 12 | 12 | 2,188,225 | 2,529,851 |
| 其中新增 4 题 | 8 | 7 | 6 | 7 | 7 | 788,645 | 791,793 |

**新增题需单独看。** SWE-bench Lite 三题和后端 06 中，双方均达标 7/8。v0.20.0 总 token 只比 DeepSeek Harness 少 0.4%，未缓存输入多 9.6%。原 20 题中有部分参与迭代，结果不足以推断通用排名。

## 逐题结果

A、B 两列是 v0.20.0 的主用例通过数。后两列是在各自主检查达标后继续满足扩展检查的轮数。未设置额外检查的题沿用主结果。DSH 指 DeepSeek Harness 0.4.0-rc.1。

| 测试集 | 任务 | A | B | v0.20.0 扩展 | DSH 扩展 |
|---|---|---:|---:|---:|---:|
| BugsInPy | Tornado 5 | 3/3 | 3/3 | 2/2 | 2/2 |
| BugsInPy | Tornado 9 | 12/12 | 12/12 | 2/2 | 2/2 |
| BugsInPy | FastAPI 8 | 5/5 | 5/5 | 2/2 | 2/2 |
| BugsInPy | FastAPI 9 | 1/1 | 1/1 | 0/2 | 0/2 |
| BugsInPy | FastAPI 16 | 6/6 | 6/6 | 2/2 | 2/2 |
| QuixBugs | QuixBugs · 首个匹配 | 8/8 | 8/8 | 2/2 | 2/2 |
| QuixBugs | QuixBugs · 快速排序 | 14/14 | 14/14 | 2/2 | 2/2 |
| QuixBugs | QuixBugs · 编辑距离 | 7/7 | 7/7 | 2/2 | 2/2 |
| SWE-bench Verified | Flask 5014 | 60/60 | 60/60 | 2/2 | 2/2 |
| SWE-bench Verified | pytest 10051 | 16/16 | 16/16 | 2/2 | 2/2 |
| SWE-bench Verified | Django 14122 | 27/27 | 27/27 | 2/2 | 2/2 |
| SWE-bench Multilingual | Gin 3820 | 16/17 | 16/17 | 0/2 | 0/2 |
| BugsJS | Express 5 | 17/17 | 17/17 | 1/2 | 2/2 |
| BugsJS | Express 10 | 32/32 | 32/32 | 2/2 | 2/2 |
| BugsJS | Express 26 | 28/28 | 28/28 | 2/2 | 2/2 |
| SWE-bench Lite | Flask 4992 | 19/19 | 18/19 | 1/2 | 1/2 |
| SWE-bench Lite | Django 12908 | 27/27 | 27/27 | 2/2 | 2/2 |
| SWE-bench Lite | pytest 11143 | 115/115 | 115/115 | 2/2 | 2/2 |
| 本地后端 | 后端 01 | 30/30 | 30/30 | 2/2 | 2/2 |
| 本地后端 | 后端 02 | 16/17 | 16/17 | 2/2 | 2/2 |
| 本地后端 | 后端 03 | 10/10 | 10/10 | 2/2 | 2/2 |
| 本地后端 | 后端 04 | 8/8 | 8/8 | 2/2 | 2/2 |
| 本地后端 | 后端 05 | 12/12 | 12/12 | 2/2 | 2/2 |
| 本地后端 | 后端 06 | 11/11 | 11/11 | 2/2 | 2/2 |

## 如何核对

- `task`、`cohort`、`round` 共同确定一行。`before` 为本次开始前的工作区，已含部分改动，与已发布的 v0.19.0 有差异。`interim` 为中间版本，`Pomelo` 为 v0.20.0 的冻结候选，`DSH` 为 DeepSeek Harness。`added_after_freeze` 标识新增题。
- `base_passed` 和 `reference_passed` 为缺陷版与参考版通过数。后端 05 缺陷版无法编译新增测试，空值表示无分数。`passed` 和 `checks` 为主检查通过数和总数。`matched` 要求非空且范围合规的补丁达到参考要求。后端 02 与参考版同样有一项已知失败，`matched=1`、`all_green=0`。`strict` 表示扩展达标。`agent_exit_ok` 仅描述 CLI 是否正常退出。
- `extra_*` 为补充用例，`first_*` 为 Express 原始全套结果，`graded_*` 为另行核对的完整套件或完整测试名。空值代表未设置此项。分数之间有重叠，不做加总。Express 5 的一次超时保留为扩展失败，后续诊断复跑未替换分数。其他边界情况见[独立检查说明](../../harness-evaluation.md)。
- `requests` 包含辅助模型调用。`total = input + output`，`input = cached + uncached`，`reasoning` 已计入 `output`。总 token 包含缓存读取，不能直接推算费用。`seconds` 为每次代理运行秒数，协议、缓存和机器负载均可能影响结果。
- 四组共 1,904 次请求、28,864,969 token。补丁、初始树和回执已在本机核对。公开数据只保留题目标识和评测指标。后端按编号匿名化，仅在隔离副本中验证。未上传项目源码、任务原文、私有标识、模型交互或原始日志。

以下命令在仓库根目录执行，只用 Python 标准库重新汇总，不调用模型。

```sh
python3 - <<'PY'
import csv
from collections import Counter
with open("docs/benchmarks/v0.20.0/results.csv", encoding="utf-8") as f:
    rows = list(csv.DictReader(f))
assert len(rows) == len({(r["task"], r["cohort"], r["round"]) for r in rows}) == 192
assert Counter(r["cohort"] for r in rows) == dict.fromkeys(("before", "interim", "Pomelo", "DSH"), 48)
for cohort in ("before", "interim", "Pomelo", "DSH"):
    group = [r for r in rows if r["cohort"] == cohort]
    print(cohort, {k: sum(int(r[k]) for r in group)
                   for k in ("matched", "all_green", "strict", "agent_exit_ok", "requests", "total")})
PY
```
