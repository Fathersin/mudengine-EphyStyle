/**
 * A bank run in the middle of a loop (ewalters' fork, 2026-12-05): once the
 * carried weight reaches `banking.atPercent` of what the character can carry,
 * the lap is held, the character **runs** to the nearest bank — auto-combat
 * off for the way, so nothing is started and only what attacks is fought —
 * deposits, and runs back to the loop, which goes on from the stop it was
 * on. Auto-combat comes back on when the lap reaches that stop.
 *
 * Off unless `banking.runOnLoop` is on, and only ever from a running loop.
 * In the shape the other errands have (`OutgrownGear`, `CashRun`): yields to
 * a fight, a move, a rest and anybody else's trip; walks as legs, a fight
 * ending a leg and the next planned from where it left the character; holds
 * the lap rather than ending it; says every ending.
 *
 * A trip that ends without banking (no bank in reach, the way refused, the
 * deposit unanswered) is not tried again until the load has been under the
 * line, so a character that cannot bank walks on rather than leaving the loop
 * on every status line.
 */
import type { SessionModule } from './Module';
import { walkLeg } from './errandLeg';
import { stoppedByPerson } from './personStop';
import { t } from '../app/i18n';
import { tuning } from '../app/tuning';
import type { SafetyDecision } from '../../shared/automation';
import type { Block } from '../../shared/blocks';
import { fightIsRunning, type CharacterState } from '../../shared/character';
import type { BankingConfig } from '../../shared/config';
import { loadAtLeast } from '../../shared/carrying';
import type { DecisionKind, NoticeSink } from '../../shared/decisionSettings';
import type { RoomId, Route } from '../../shared/world';

export interface BankRunPlanner {
  here(): RoomId | null;
  current(): CharacterState;
  /** The banking settings and the master switch, as they stand now. */
  settings(): { banking: BankingConfig; enabled: boolean };
  routeTo(room: RoomId): Route | string;
  walk(route: Route): string | null;
  escaping(): boolean;
  moveInFlight(): boolean;
  /** Whether a lap is running, held for an errand included. */
  looping(): boolean;
  /** Anybody else's trip or escape has the character. */
  busy(): boolean;
  hold(): void;
  /** The lap given back, to walk on from wherever the character stands. */
  release(): void;
  /** The nearest bank to where the character stands, or null where none is in reach. */
  nearestBank(): { room: RoomId; name: string } | null;
  /** A deposit of what the purse holds over `keep`, at the bank it stands in. */
  deposit(keep: number, state: CharacterState): boolean;
  /** Auto-combat off for the way; true where it was on and is now off. */
  combatOffForRun(): boolean;
  /** Auto-combat back on where the run turned it off, said. */
  combatOnAfterRun(arrived: boolean): void;
}

export interface BankRunEvents {
  notice?: NoticeSink;
  decided?(decision: SafetyDecision): void;
}

/**
 * `leaving`: loaded, the lap held so no new leg starts, waiting for the fight
 * and the step on the wire to finish — on a busy loop there is always one or
 * the other, so going had to wait on a moment that never came (Ephyoo at
 * 4926/5472 in the bugbear caves, 2026-12-05). The cash run holds the same way.
 */
type Stage = 'leaving' | 'walking' | 'banking' | 'returning';

interface Run {
  stage: Stage;
  bank: { room: RoomId; name: string };
  /** Whether the lap was running and is held for the run. */
  held: boolean;
  /** Whether this run turned auto-combat off, and so turns it back on. */
  combatOff: boolean;
  legs: number;
  /** Waiting out a fight before the next leg is planned. */
  waiting: boolean;
}

const ACTION = 'bank run';
const DECISION: DecisionKind = 'bank-run';

export class BankRun implements SessionModule {
  private run: Run | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** A run ended without banking: nothing starts again until the load is under the line. */
  private waitBelow = false;

  constructor(
    private readonly planner: BankRunPlanner,
    private readonly events: BankRunEvents = {},
    private readonly now: () => number = () => Date.now()
  ) {}

  configure(): void {
    if (this.run !== null && !this.switchedOn) this.end(t('automation.bankRun.endedSwitchedOff'));
  }

  reset(): void {
    this.clear();
    this.run = null;
    this.waitBelow = false;
  }

  dispose(): void {
    this.clear();
  }

  /** Off the loop for the bank: the lap is held for it. The way back is the lap's own walk. */
  get busy(): boolean {
    return this.run !== null && this.run.stage !== 'returning';
  }

  /**
   * Anywhere between leaving the loop and standing on its stop again: no
   * searching on the way there or back (`AutoSearch` stands down for it).
   */
  get away(): boolean {
    return this.run !== null;
  }

  /** A death or a walk back for a member: the run ends, saying `why`. */
  abandon(why: string): void {
    if (this.run !== null) this.end(why);
  }

  private get switchedOn(): boolean {
    const { banking, enabled } = this.planner.settings();
    return enabled && banking.runOnLoop && banking.atPercent > 0;
  }

  onBlock(block: Block): void {
    const run = this.run;
    if (run === null || run.stage !== 'banking' || block.type !== 'user-deposits') return;
    this.clear();
    this.events.notice?.(
      t('automation.bankRun.banked', {
        amount: Number(block.groups['amount'] ?? 0).toLocaleString(),
        bank: run.bank.name
      }),
      DECISION
    );
    this.back(run);
  }

  onCharacter(state: CharacterState): void {
    const run = this.run;
    if (run === null) {
      this.consider(state);
      return;
    }
    switch (run.stage) {
      case 'leaving':
        if (!this.planner.looping()) {
          this.end(t('automation.bankRun.loopStopped'));
          return;
        }
        this.depart(run, state);
        return;
      case 'walking':
        // The player stopped the loop: there is no lap to bank for or go back to.
        if (!this.planner.looping()) {
          this.end(t('automation.bankRun.loopStopped'));
          return;
        }
        if (!run.waiting || fightIsRunning(state) || this.planner.moveInFlight()) return;
        run.waiting = false;
        this.leg(run);
        return;
      case 'returning':
        // The loop stopped on the way back: nothing will arrive, so the run is over.
        if (!this.planner.looping()) this.finish(run, false);
        return;
      case 'banking':
        return;
      default: {
        const never: never = run.stage;
        return never;
      }
    }
  }

  onWalkEnded(arrived: boolean, reason: string | null, state: CharacterState): void {
    const run = this.run;
    if (run === null) return;
    if (run.stage === 'returning') {
      // The lap's leg back reached its stop: the loop is the loop again.
      if (arrived) this.finish(run, true);
      return;
    }
    if (run.stage !== 'walking' || run.waiting) return;
    if (arrived && this.planner.here() === run.bank.room) {
      this.atBank(run, state);
      return;
    }
    if (!stoppedByPerson(reason) && fightIsRunning(state)) {
      run.waiting = true;
      return;
    }
    this.end(t('automation.bankRun.notReached', { bank: run.bank.name, why: reason ?? '' }));
  }

  /** Loaded to the line on a running loop, with nothing else under way: go. */
  private consider(state: CharacterState): void {
    if (!this.switchedOn || state.phase !== 'in-game') return;
    const { banking } = this.planner.settings();
    const { encumbrance, encumbranceMax } = state.inventory;
    const loaded = loadAtLeast(banking.atPercent, encumbrance, encumbranceMax);
    if (!loaded) {
      this.waitBelow = false;
      return;
    }
    if (this.waitBelow || !this.planner.looping()) return;
    if (this.planner.busy() || this.planner.escaping()) return;
    if (this.planner.here() === null) return;
    const bank = this.planner.nearestBank();
    if (bank === null) {
      this.waitBelow = true;
      this.say(t('automation.bankRun.noBank'));
      return;
    }
    // Held now, so the lap starts no new leg; gone once the fight and the step are over.
    this.planner.hold();
    const run: Run = {
      stage: 'leaving',
      bank,
      held: true,
      combatOff: false,
      legs: 0,
      waiting: false
    };
    this.run = run;
    this.depart(run, state);
  }

  /** Off the loop once nothing is fighting, resting or moving: combat off for the way, and go. */
  private depart(run: Run, state: CharacterState): void {
    if (fightIsRunning(state) || state.vitals.resting || state.vitals.meditating) return;
    if (this.planner.moveInFlight()) return;
    const { banking } = this.planner.settings();
    const { encumbrance, encumbranceMax } = state.inventory;
    const bank = run.bank;
    run.stage = 'walking';
    run.combatOff = this.planner.combatOffForRun();
    this.events.notice?.(
      t('automation.bankRun.going', {
        bank: bank.name,
        percent: banking.atPercent,
        carried: encumbrance ?? 0,
        max: encumbranceMax ?? 0
      }),
      DECISION
    );
    this.events.decided?.({
      at: this.now(),
      action: ACTION,
      because: t('automation.bankRun.because', { percent: banking.atPercent }),
      acted: true
    });
    if (this.planner.here() === bank.room) {
      this.atBank(run, state);
      return;
    }
    this.leg(run);
  }

  private leg(run: Run): void {
    run.legs += 1;
    const refused = walkLeg(
      this.planner,
      run.bank.room,
      run.bank.name,
      run.legs,
      tuning().cashRun.maxLegs
    );
    if (refused === null) return;
    this.end(
      'ends' in refused
        ? refused.ends
        : t('automation.bankRun.notReached', { bank: run.bank.name, why: refused.notReached })
    );
  }

  private atBank(run: Run, state: CharacterState): void {
    run.stage = 'banking';
    const { banking } = this.planner.settings();
    if (!this.planner.deposit(banking.keepCopper, state)) {
      this.end(t('automation.bankRun.notBanked', { bank: run.bank.name }));
      return;
    }
    this.arm(tuning().cashRun.bankMs, () => {
      if (this.run === run) this.end(t('automation.bankRun.notBanked', { bank: run.bank.name }));
    });
  }

  /** Banked: the lap is given back and walks to its stop, auto-combat still off for the way. */
  private back(run: Run): void {
    run.stage = 'returning';
    if (!this.planner.looping()) {
      this.finish(run, false);
      return;
    }
    this.events.notice?.(t('automation.bankRun.returning'), DECISION);
    this.giveLapBack(run);
  }

  /** On the loop again, or the loop gone: auto-combat back on where the run turned it off. */
  private finish(run: Run, arrived: boolean): void {
    this.run = null;
    this.giveLapBack(run);
    if (run.combatOff) this.planner.combatOnAfterRun(arrived);
  }

  private giveLapBack(run: Run): void {
    if (!run.held) return;
    run.held = false;
    this.planner.release();
  }

  /** Over without banking: said, the lap given back, and not tried again until under the line. */
  private end(why: string): void {
    const run = this.run;
    if (run === null) return;
    this.clear();
    this.waitBelow = true;
    this.say(t('automation.bankRun.ended', { why }));
    this.finish(run, false);
  }

  private arm(ms: number, fire: () => void): void {
    this.clear();
    this.timer = setTimeout(() => {
      this.timer = null;
      fire();
    }, ms);
    this.timer.unref?.();
  }

  private clear(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private say(message: string): void {
    this.events.notice?.(message, DECISION);
    this.events.decided?.({
      at: this.now(),
      action: ACTION,
      because: t('automation.bankRun.because', {
        percent: this.planner.settings().banking.atPercent
      }),
      acted: false,
      refused: message
    });
  }
}
