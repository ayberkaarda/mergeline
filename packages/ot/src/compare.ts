import { crdtEngine } from './crdt-engine.js';
import { otEngine } from './ot-engine.js';
import {
  runWith,
  type Comparison,
  type EngineName,
  type RunOptions,
  type RunResult,
} from './runner.js';
import type { Scenario } from './scenario.js';

const engines = { ot: otEngine, crdt: crdtEngine } as const;

/** Runs `scenario` against OT (this package) or the CRDT (Yjs) on the same virtual network. */
export function runScenario(
  scenario: Scenario,
  engine: EngineName,
  options: RunOptions = {},
): RunResult {
  return runWith(engines[engine], scenario, options);
}

/** Runs `scenario` against both engines. */
export function compareScenario(scenario: Scenario, options: RunOptions = {}): Comparison {
  return {
    scenario,
    ot: runScenario(scenario, 'ot', options),
    crdt: runScenario(scenario, 'crdt', options),
  };
}
