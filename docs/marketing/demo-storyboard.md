# 90 秒演示分镜（README 顶部 GIF / 视频）

> 目标：让人在 90 秒内看懂「zelto 拦住了什么」。
> 不要演示功能清单，演示**一次越界被当场拦下**。
> 录制建议：终端 120×35、字号够大、先清空历史；用仓库自带的 `examples/from-scratch`
> 起一个临时目录，不要暴露真实项目名或私有路径。

## 0–10s · 问题（字幕，不加旁白）

画面：终端里三个 `zelto run` 同时跑着（或者只是静态列表）。

字幕：**Three agents, one repo. Who decides what lands?**

## 10–25s · 规格先立起来

```bash
zelto create rate-limit-gateway --title "add per-IP rate limiting" --writes "src/rate-limit.ts"
zelto check rate-limit-gateway
zelto freeze rate-limit-gateway
```

字幕：**The spec is frozen first. The acceptance tests freeze with it.**

## 25–45s · agent 跑，守卫盯着

```bash
zelto run rate-limit-gateway
```

画面：agent 开始写文件。

字幕：**The agent runs unattended, in its own worktree.**

## 45–65s · 越界（高潮）

画面：agent 试图改一个不在写集里的文件（比如 `src/gateway.ts` 或 `tests/...`），
hook 当场拒绝，终端出现明确的拒绝信息。

字幕：**First write outside the write-set: stopped. Not after review. Right there.**

## 65–80s · 门禁 + 人签字

```bash
zelto gate rate-limit-gateway
zelto sign rate-limit-gateway --approve
```

字幕：**Gate 2 runs the frozen tests. You sign. But signing never merges.**

## 80–90s · 显式合并

```bash
zelto merge rate-limit-gateway
```

字幕：**Merging is always one more explicit step. Then: `zelto dashboard`.**

结尾画面：`zelto dashboard --tty` 或 Web 驾驶舱一屏。

## 录制清单

- [ ] 用干净临时目录，路径不含真实用户名
- [ ] 不出现 API key、`.env`、私有仓库名
- [ ] 至少保留一处**真实**的拒绝输出（不要后期拼接）
- [ ] 字幕中英双语版本各一份（英文版给 HN，中文版给掘金/B 站）
- [ ] 导出 GIF（< 10 MB，README 用）与 MP4（完整版）
