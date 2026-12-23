# Show HN 草稿

## 标题（选一）

1. `Show HN: Zelto – a cockpit that keeps AI agents inside the spec you approved`
2. `Show HN: I built guardrails for running many coding agents at once`
3. `Show HN: Every line an AI agent writes, traced to a spec a human approved`

推荐 1：先说清是什么，再说价值。

## 正文

I run a lot of coding agents on the same project, and the thing that kept biting me wasn't
bad code generation - it was that I couldn't answer three questions afterwards: which spec
allowed this change, which gate it passed, and whether the agent went outside what I
approved. Reviewing diffs is a bad place to answer any of those.

Zelto is a local-first cockpit around that. You write a slice spec (scope, write-set,
acceptance criteria), freeze it, and an agent runs unattended in its own git worktree.
Two things are enforced while it runs:

- The write-set is enforced at runtime by a hook. The first write outside it is refused
  at that moment, not in review.
- Acceptance tests are frozen with the spec, so the agent can't make the gate pass by
  editing the test.

Afterwards a human signs (which only changes state) and merging is always a separate,
explicit command. Everything - slices, events, locks - is files: no daemon, no database,
`grep` and `git log` are the audit tools.

It's TypeScript, Node 22, pre-1.0, published on npm as `zelto`. It's agent-agnostic:
claude-agent (default), the Claude Agent SDK, cursor-agent, and ACP.

What I'd like feedback on: is the "write-set enforced at runtime" framing the right one,
or do people mostly want post-hoc review tooling? And for anyone running parallel agents -
what's the first thing that breaks for you?

https://github.com/NimRTC/zelto

## 发布注意

- 美西时间早上发布（北京时间约 22:00–次日 2:00）
- 发布后 1–2 小时内要持续回复评论，这才是 Show HN 的关键
- 评论里被问到「和 X 有什么区别」时，照 README 的对比表答，不要贬低别人
- 被问到负向清单里的东西（一键批准、自动合并）时，直说不做，并说明理由
