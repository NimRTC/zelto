# 非 OS 沙箱声明

Zelto 不是操作系统级沙箱（This is not an OS sandbox.）。

Zelto 的隔离来自两件事，均不是 OS 级隔离：当项目是 git 仓库时，agent 在隔离的
git worktree 中运行（否则在当前目录运行）；写集预约由独立的 hook 进程逐写判定
并强制执行。除此之外，agent 进程与你本机的其他进程运行在同一操作系统账户、同一
文件系统与网络命名空间中——Zelto 不提供系统调用过滤、namespace、容器或虚拟机级
隔离，也不声称提供 OS 级沙箱。

这意味着：被攻陷或失控的 agent 进程仍可能访问本机网络、读取当前用户可读
的其他文件（写集守卫只逐写拦截进受管项目的写入，不监控项目外进程行为）。请只在
你信任的机器与网络环境中运行 agent，并把写集守卫理解为「边界判定与留痕」，而不
是「OS 级隔离保证」。

`SECURITY.md` 与 `README.md` 首屏使用同一表述：This is not an OS sandbox.
