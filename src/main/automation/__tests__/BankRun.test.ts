import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tuning } from '../../app/tuning';
import { BankRun, type BankRunPlanner } from '../BankRun';
import { domainOf, type Block, type BlockType } from '../../../shared/blocks';
import { EMPTY_CHARACTER, type CharacterState } from '../../../shared/character';
import { DEFAULT_CONFIG, type BankingConfig } from '../../../shared/config';
import type { Route } from '../../../shared/world';

/* ewalters' fork, 2026-12-05: Ephyoo on the bugbear caves, banking at 90%. */
const LOOP_ROOM = '1/270';
const BANK = '1/297';
const ROUTE = { steps: [{ from: LOOP_ROOM, to: BANK }], cost: 1, blocked: false } as never as Route;

function carrying(encumbrance: number, over: Partial<CharacterState> = {}): CharacterState {
  const base = structuredClone(EMPTY_CHARACTER);
  return {
    ...base,
    phase: 'in-game',
    inventory: { ...base.inventory, encumbrance, encumbranceMax: 5472 },
    ...over
  };
}

let seq = 0;
function block(type: BlockType, groups: Record<string, string> = {}): Block {
  seq += 1;
  return {
    seq,
    at: Date.now(),
    type,
    domain: domainOf(type),
    groups,
    text: '',
    terminator: 'newline',
    confidence: 0.8
  };
}

let log: string[];
let notices: string[];
let here: string | null;
let looping: boolean;
let busy: boolean;
let banking: BankingConfig;
let deposits: boolean;
let combatOn: boolean;

const planner = (over: Partial<BankRunPlanner> = {}): BankRunPlanner => ({
  here: () => here as never,
  current: () => carrying(0),
  settings: () => ({ banking, enabled: true }),
  routeTo: () => ROUTE,
  walk: () => {
    log.push('walk');
    return null;
  },
  escaping: () => false,
  moveInFlight: () => false,
  looping: () => looping,
  busy: () => busy,
  hold: () => log.push('hold'),
  release: () => log.push('release'),
  nearestBank: () => ({ room: BANK as never, name: 'Bank of Godfrey' }),
  deposit: (keep) => {
    log.push(`deposit:${keep}`);
    return deposits;
  },
  combatOffForRun: () => {
    log.push('combat-off');
    const was = combatOn;
    combatOn = false;
    return was;
  },
  combatOnAfterRun: () => {
    log.push('combat-on');
    combatOn = true;
  },
  ...over
});

beforeEach(() => {
  vi.useFakeTimers();
  log = [];
  notices = [];
  here = LOOP_ROOM;
  looping = true;
  busy = false;
  deposits = true;
  combatOn = true;
  banking = { ...DEFAULT_CONFIG.automation.banking, atPercent: 90, runOnLoop: true };
});

afterEach(() => {
  vi.useRealTimers();
});

const make = (over: Partial<BankRunPlanner> = {}): BankRun =>
  new BankRun(planner(over), { notice: (message) => notices.push(message) });

describe("a bank run from a loop (ewalters' fork)", () => {
  it('runs to the bank at the line, banks, and gives the lap back', () => {
    const run = make();
    run.onCharacter(carrying(4925));
    expect(log).toEqual(['hold', 'combat-off', 'walk']);
    expect(run.busy).toBe(true);
    here = BANK;
    run.onWalkEnded(true, null, carrying(4925));
    expect(log.at(-1)).toBe(`deposit:${banking.keepCopper}`);
    run.onBlock(block('user-deposits', { amount: '912345' }));
    expect(log.at(-1)).toBe('release');
    // On the way back: not holding the lap, but still away, so nothing searches.
    expect(run.busy).toBe(false);
    expect(run.away).toBe(true);
    expect(combatOn).toBe(false);
    // The lap's leg reaches its stop: combat back on.
    here = LOOP_ROOM;
    run.onWalkEnded(true, null, carrying(1960));
    expect(log.at(-1)).toBe('combat-on');
    expect(run.away).toBe(false);
  });

  it('stays put below the line', () => {
    const run = make();
    run.onCharacter(carrying(4900));
    expect(log).toEqual([]);
  });

  it('stays put with its switch off, the percent still set', () => {
    banking = { ...banking, runOnLoop: false };
    const run = make();
    run.onCharacter(carrying(5400));
    expect(log).toEqual([]);
  });

  it('stays put at a percent of 0', () => {
    banking = { ...banking, atPercent: 0 };
    const run = make();
    run.onCharacter(carrying(5400));
    expect(log).toEqual([]);
  });

  it('never leaves a character that is not on a loop', () => {
    looping = false;
    const run = make();
    run.onCharacter(carrying(5400));
    expect(log).toEqual([]);
  });

  /* The bugbear caves: always a fight or a step, so the lap is held first. */
  it('holds the lap mid-fight and goes once the fight is over', () => {
    const run = make();
    run.onCharacter(carrying(5000, { inCombat: true }));
    expect(log).toEqual(['hold']);
    expect(run.busy).toBe(true);
    run.onCharacter(carrying(5000, { inCombat: true }));
    expect(log).toEqual(['hold']);
    run.onCharacter(carrying(5000));
    expect(log).toEqual(['hold', 'combat-off', 'walk']);
  });

  it('waits for the step on the wire before going', () => {
    let moving = true;
    const run = make({ moveInFlight: () => moving });
    run.onCharacter(carrying(5000));
    expect(log).toEqual(['hold']);
    moving = false;
    run.onCharacter(carrying(5000));
    expect(log).toEqual(['hold', 'combat-off', 'walk']);
  });

  it('gives the held lap back when the loop stops before it leaves', () => {
    const run = make();
    run.onCharacter(carrying(5000, { inCombat: true }));
    looping = false;
    run.onCharacter(carrying(5000, { inCombat: true }));
    expect(log).toEqual(['hold', 'release']);
  });

  it('waits for anybody else trip', () => {
    busy = true;
    const run = make();
    run.onCharacter(carrying(5000));
    expect(log).toEqual([]);
  });

  it('plans the next leg after a fight stops the walk', () => {
    const run = make();
    run.onCharacter(carrying(5000));
    run.onWalkEnded(false, 'a fight', carrying(5000, { inCombat: true }));
    expect(log.filter((each) => each === 'walk')).toHaveLength(1);
    run.onCharacter(carrying(5000));
    expect(log.filter((each) => each === 'walk')).toHaveLength(2);
  });

  it('gives the lap and combat back when nothing was banked, and waits for the line again', () => {
    const run = make();
    run.onCharacter(carrying(5000));
    here = BANK;
    run.onWalkEnded(true, null, carrying(5000));
    vi.advanceTimersByTime(tuning().cashRun.bankMs + 1);
    expect(log.slice(-2)).toEqual(['release', 'combat-on']);
    expect(notices.at(-1)).toMatch(/Bank run stopped/);
    log = [];
    // Still loaded: not tried again until the load has been under the line.
    run.onCharacter(carrying(5000));
    expect(log).toEqual([]);
    here = LOOP_ROOM;
    run.onCharacter(carrying(3000));
    run.onCharacter(carrying(5000));
    expect(log).toEqual(['hold', 'combat-off', 'walk']);
  });

  it('says once when no bank is in reach, and the loop goes on', () => {
    const run = make({ nearestBank: () => null });
    run.onCharacter(carrying(5000));
    run.onCharacter(carrying(5001));
    expect(log).toEqual([]);
    expect(notices).toHaveLength(1);
  });

  it('ends when the player stops the loop on the way', () => {
    const run = make();
    run.onCharacter(carrying(5000));
    looping = false;
    run.onCharacter(carrying(5000));
    expect(log.slice(-2)).toEqual(['release', 'combat-on']);
    expect(run.away).toBe(false);
  });

  it('leaves combat off where it was already off', () => {
    combatOn = false;
    const run = make();
    run.onCharacter(carrying(5000));
    here = BANK;
    run.onWalkEnded(true, null, carrying(5000));
    run.onBlock(block('user-deposits', { amount: '1' }));
    run.onWalkEnded(true, null, carrying(10));
    expect(log).not.toContain('combat-on');
  });
});
