#!/usr/bin/env bash
# zelto — AI Programming Cockpit
# https://github.com/NimRTC/zelto

set -e

# dist/ 与 bin/ 平级（dist/cli/index.js），所以要从 bin/ 往上退一级。
#
# 路径要解析成绝对路径：$0 可能是相对路径，而 zelto 以 cwd 当项目根，
# 换目录会改变它看到的东西。
#
# 路径形态要跟着**将要运行的 node** 走，而不是跟着 shell 走：
#   - POSIX node（WSL / Linux / macOS）只认 /mnt/d/... 这类 POSIX 路径；
#   - Windows node（Git Bash / MSYS 下的 node.exe）要 Windows 路径，
#     而 Git Bash 会把 POSIX 参数自动转成 Windows 路径。
# 所以只在 node 是 win32 时才做 Windows 化，否则保持 POSIX 绝对路径。
script_dir() {
  cd "$(dirname "$1")" || return 1
  if node -e 'process.exit(process.platform === "win32" ? 0 : 1)' >/dev/null 2>&1; then
    if pwd -W >/dev/null 2>&1; then
      pwd -W            # Git Bash / MSYS
    elif command -v wslpath >/dev/null 2>&1; then
      wslpath -w "$(pwd)"   # WSL 里跑 Windows node
    else
      pwd
    fi
  else
    pwd -P              # 原生 POSIX node
  fi
}

here="$(script_dir "$0")"
exec node "$here/../dist/cli/index.js" "$@"
