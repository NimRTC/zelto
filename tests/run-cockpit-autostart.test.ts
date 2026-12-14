/**
 * `zelto run` 期间自动启动驾驶舱 —— 启动条件。
 *
 * 这里只钉**纯判定**（`shouldStartCockpit`）：起不起驾驶舱是几条明确的规则，
 * 每一条背后都有一个「起了会坏事」的理由（见 run-cockpit.ts 文件头）。
 * 真正起服务的路径由 run 命令的 finally 关停兜住，不在这里起进程。
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { shouldStartCockpit } from '../src/cli/commands/run-cockpit.js';

/** 模拟「交互终端」：这是默认启动的唯一环境前提。 */
function withTty<T>(tty: boolean, fn: () => T): T {
  const stdin = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const stdout = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: tty, configurable: true });
  try {
    return fn();
  } finally {
    if (stdin) Object.defineProperty(process.stdin, 'isTTY', stdin);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
    if (stdout) Object.defineProperty(process.stdout, 'isTTY', stdout);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
}

describe('run 自动启动驾驶舱：启动条件', () => {
  test('交互终端下默认启动', () => {
    withTty(true, () => assert.equal(shouldStartCockpit(['some-slice']), true));
  });

  test('--no-web 显式关闭', () => {
    withTty(true, () => assert.equal(shouldStartCockpit(['some-slice', '--no-web']), false));
  });

  test('--json 不启动（stdout 必须是纯 JSON）', () => {
    withTty(true, () => assert.equal(shouldStartCockpit(['some-slice', '--json']), false));
  });

  test('--dry-run 不启动（不起跑，没有进度可看）', () => {
    withTty(true, () => assert.equal(shouldStartCockpit(['some-slice', '--dry-run']), false));
  });

  test('--detach 不启动（后台跑，终端里没人看）', () => {
    withTty(true, () => assert.equal(shouldStartCockpit(['some-slice', '--detach']), false));
  });

  test('非交互终端不启动（CI / 管道 / 后台）', () => {
    withTty(false, () => assert.equal(shouldStartCockpit(['some-slice']), false));
  });

  test('--no-web 优先于一切（非 TTY 下也无所谓）', () => {
    withTty(false, () => assert.equal(shouldStartCockpit(['some-slice', '--no-web']), false));
  });
});
