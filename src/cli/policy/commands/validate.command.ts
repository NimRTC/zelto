/**
 * validate.command.ts — `zelto policy validate` subcommand
 *
 * Validates the policy.yaml configuration for correctness.
 * Uses the deterministic core validator (src/core/policy/validator.ts).
 *
 * C6: cli/policy/ may depend on adapters/ and core/, but not vice versa.
 */

import { existsSync, readFileSync } from 'node:fs';
import {
  checkPolicyAnchor,
  computePolicyHash,
  writePolicyLock,
} from '../../../core/policy/lock.js';
import { validatePolicyConfig, validatePolicyYaml } from '../../../core/policy/validator.js';
import { colors } from '../../color.js';
import type { LoadedPolicy } from '../../commands/shared.js';
import { loadPolicyConfig } from '../../commands/shared.js';
import { writeOutput } from '../../output.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ValidateOptions {
  json?: boolean;
  /**
   * 一体化重锚（ADR-068 D2）
   *
   * 策略文件本身合法、但锚点失配时，当场重锚。
   * 策略文件本身**不合法**时不重锚 —— 给坏策略改锚等于让
   * 「锚点一致」盖住「策略是坏的」。
   */
  update?: boolean;
}

// ---------------------------------------------------------------------------
// Validate command
// ---------------------------------------------------------------------------

export async function validatePolicy(options: ValidateOptions): Promise<number> {
  const policyPath = 'policy/policy.yaml';

  // Check if policy file exists
  if (!existsSync(policyPath)) {
    if (options.json) {
      writeOutput(
        {
          valid: false,
          errors: [{ path: policyPath, message: 'Policy file not found', code: 'E_NOT_FOUND' }],
        },
        undefined,
        { json: true },
      );
    } else {
      console.log(`${colors.red('✗')} ${colors.bold('Validation: FAILED')}`);
      console.log(`  ${colors.dim(`Policy file not found: ${policyPath}`)}`);
    }
    return 1;
  }

  // Read raw YAML content
  let yamlContent: string;
  try {
    yamlContent = readFileSync(policyPath, 'utf-8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (options.json) {
      writeOutput(
        {
          valid: false,
          errors: [{ path: policyPath, message: `Failed to read: ${msg}`, code: 'E_READ' }],
        },
        undefined,
        { json: true },
      );
    } else {
      console.log(`${colors.red('✗')} ${colors.bold('Validation: FAILED')}`);
      console.log(`  ${colors.dim(`Failed to read: ${policyPath}`)}`);
    }
    return 1;
  }

  // Validate raw YAML structure
  const yamlResult = validatePolicyYaml(yamlContent);

  if (!yamlResult.valid) {
    if (options.json) {
      writeOutput(
        {
          valid: false,
          errors: yamlResult.errors.map((e) => ({
            path: e.path,
            message: e.message,
            code: e.code,
          })),
        },
        undefined,
        { json: true },
      );
    } else {
      console.log(`${colors.red('✗')} ${colors.bold('Validation: FAILED')}`);
      for (const err of yamlResult.errors) {
        const code = err.code ? ` [${colors.yellow(err.code)}]` : '';
        console.log(
          `  ${colors.red('✗')} ${err.path ? `${colors.dim(err.path)}: ` : ''}${err.message}${code}`,
        );
      }
    }
    return 1;
  }

  // Load and validate parsed config
  let config: LoadedPolicy;
  try {
    config = loadPolicyConfig();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (options.json) {
      writeOutput(
        {
          valid: false,
          errors: [{ path: 'policy', message: `Failed to load: ${msg}`, code: 'E_LOAD' }],
        },
        undefined,
        { json: true },
      );
    } else {
      console.log(`${colors.red('✗')} ${colors.bold('Validation: FAILED')}`);
      console.log(`  ${colors.dim(`Failed to load policy: ${msg}`)}`);
    }
    return 1;
  }

  // Validate parsed config
  const configResult = validatePolicyConfig(config);

  if (!configResult.valid) {
    if (options.json) {
      writeOutput(
        {
          valid: false,
          errors: configResult.errors.map((e) => ({
            path: e.path,
            message: e.message,
            code: e.code,
          })),
        },
        undefined,
        { json: true },
      );
    } else {
      console.log(`${colors.red('✗')} ${colors.bold('Validation: FAILED')}`);
      for (const err of configResult.errors) {
        const code = err.code ? ` [${colors.yellow(err.code)}]` : '';
        console.log(
          `  ${colors.red('✗')} ${err.path ? `${colors.dim(err.path)}: ` : ''}${err.message}${code}`,
        );
      }
    }
    return 1;
  }

  // 策略锚点（C5）
  //
  // 锚点独立存放在 policy/lock.json。策略文件自己声明自己的哈希是自证 ——
  // 改策略的人顺手把哈希也改掉，事后就看不出「当时按什么标准拦的」被换过。
  // 锚点独立之后，「策略被改过而没人改锚」就是一件可检出的事。
  //
  // **这里只警告，不失败。** 职责边界：`validate` 判的是「策略文件本身是否合法」，
  // 退出码只反映这一件事；锚点失配由 `zelto policy lock` 判（退出码 1，可当门禁）。
  //
  // 为什么要分开：接管既有项目时，人换掉自己的策略是常态（zelto 生成的策略
  // 未必是这个人想要的）。若 validate 因失配就红，人每次换策略都得先改锚 ——
  // 「失配 = 可检出的改动」就退化成「每次改策略先走一遍仪式」，人只会绕过它。
  // 判与报分开：validate 照样把失配说出来（不藏），lock 才是那个当门禁用的判据。
  //
  // ADR-068 D2：`--update` 提供**一体化入口** ——
  // 「改完策略不知道还要跑什么」是每次都遇到的真实问题，
  // 而「CI 看不见失配」是偶尔遇到的。所以做一体化入口，不做 error。
  const anchor = checkPolicyAnchor(process.cwd());

  // ── 一体化重锚（ADR-068 D2）──────────────────────────────────────────
  //
  // 时序很关键：**策略文件本身合法**（上面的校验已经过了）才允许重锚。
  // 给一个语法都过不了的策略改锚，等于让「锚点一致」盖住「策略是坏的」——
  // 锚点的意义是「记录当时按什么标准拦的」，坏策略没有「标准」可言。
  let anchorReanchored = false;
  if (options.update && anchor.mismatch && anchor.current) {
    writePolicyLock(process.cwd(), {
      version: 1,
      policy: computePolicyHash(readFileSync(policyPath, 'utf-8')),
      lockedAt: new Date().toISOString(),
      source: 'manual',
    });
    anchorReanchored = true;
  }

  const anchorWarning = anchor.mismatch
    ? `策略锚点失配：锚点记的是 ${anchor.locked}，当前 policy.yaml 是 ${anchor.current}。` +
      `策略被改过而锚点没动 —— 确认改动是有意的，跑 zelto policy validate --update 改锚。`
    : null;

  // All valid
  const warnings = [
    ...(yamlResult.warnings ?? []).map((w) => ({ path: w.path, message: w.message, code: w.code })),
    ...(anchorWarning && !anchorReanchored
      ? [{ path: '', message: anchorWarning, code: 'W_ANCHOR_MISMATCH' }]
      : []),
  ];
  if (options.json) {
    writeOutput(
      {
        valid: true,
        errors: [],
        summary: {
          rules: config.rules.length,
          protected: config.protected.length,
        },
        // 锚点状态随输出一起给：不藏，但也不改变 valid（valid 只说策略本身）
        anchor: {
          status: anchorReanchored
            ? 'reanchored'
            : anchor.mismatch
              ? 'mismatch'
              : anchor.hasLock
                ? 'matched'
                : 'unanchored',
          locked: anchor.locked,
          current: anchor.current,
          mismatch: anchor.mismatch,
          source: anchor.source,
          reanchored: anchorReanchored,
        },
        ...(warnings.length > 0 ? { warnings } : {}),
      },
      undefined,
      { json: true },
    );
  } else {
    console.log(`${colors.green('✓')} ${colors.bold('Validation: PASSED')}`);
    console.log(
      `  ${colors.dim(`Rules: ${config.rules.length}, Protected paths: ${config.protected.length}`)}`,
    );
    console.log(`  ${colors.dim(`Source: ${policyPath}`)}`);
    // 废弃段：不致命，但人该知道（ADR-040 §3.3）
    for (const w of yamlResult.warnings ?? []) {
      console.log(
        `${colors.yellow('⚠')} ${colors.bold('弃用段')} ${w.path ? `${colors.dim(w.path)}: ` : ''}${w.message}`,
      );
    }
    if (anchorReanchored) {
      console.log('');
      console.log(`${colors.green('✓')} ${colors.bold('锚点已重锚')}`);
      console.log(`  ${colors.dim('策略文件变了、锚点没跟上 —— 已按当前 policy.yaml 重锚。')}`);
    } else if (anchorWarning) {
      console.log('');
      console.log(
        `${colors.yellow('⚠')} ${colors.bold('锚点失配')} ${colors.dim('（不影响 validate 的退出码 —— 判锚点用 zelto policy lock）')}`,
      );
      console.log(`  ${colors.dim(anchorWarning)}`);
    }
  }

  return 0;
}
