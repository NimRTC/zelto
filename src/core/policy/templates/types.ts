import type { PolicyRule } from '../types.js';

/**
 * 流程包模板规则 —— 结构同 PolicyRule，可直接被 policy 引擎判定。
 */
export type TemplateRule = PolicyRule;

/**
 * 流程包里的门禁命令 —— 与 gate 段可配命令同形状（core/gate/types.ts）。
 *
 * **只允许门禁命令，不允许任意 shell 钩子**（R4）：
 * 门禁命令有名字、有固定运行期、可选超时与阶段，可被记录与审计；
 * 任意 shell 钩子没有这些约束，模板禁止携带。
 */
export interface TemplateGateCommand {
  name: string;
  run: string;
  timeoutSec?: number;
  phase?: 'configure' | 'default' | 'build' | 'test';
}

/**
 * 内置流程包 —— 一组可复用的策略规则 + 门禁命令。
 *
 * 模板不携带状态、不落盘；应用与否由人决定（R1/R3）。
 */
export interface PolicyPackTemplate {
  name: string;
  description: string;
  rules: TemplateRule[];
  gateCommands: TemplateGateCommand[];
}
