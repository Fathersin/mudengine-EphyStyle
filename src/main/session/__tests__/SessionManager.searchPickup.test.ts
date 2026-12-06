import { describe, expect, it } from 'vitest';
import type net from 'node:net';
import { SessionManager } from '../SessionManager';
import { DEFAULT_CONFIG, type AutomationConfig } from '../../../shared/config';
import { worldOf } from '../../world/__tests__/realmFile';
import { PROMPT_REPAINT } from '../../net/stream-quirks';
import { build, client, collect, port, quiet, until, useSessionServer } from './sessionHarness';

/*
 * ewalters' fork, 2026-12-05 (Ephyoo, bugbear caves, client 0.14): on a walk
 * with search on, a room's search turned up hidden gold, and the next step went
 * out before the `get` it earned — `search`, `ne`, then `get gold` answered
 * "You don't see any gold crowns" in the next room. 109, 128 and 76 gold left.
 *
 * Replayed through the whole session against a scripted server: what matters
 * is the order the commands reach the wire.
 */
useSessionServer();

let manager: SessionManager | null = null;

const PROMPT = '[HP=201/MA=40]:' + PROMPT_REPAINT;

const rooms = (): ReturnType<typeof worldOf> =>
  worldOf(
    [
    { m: 1, r: 1, n: 'Tunnel One', x: { e: { m: 1, r: 2 } } },
    { m: 1, r: 2, n: 'Tunnel Two', x: { w: { m: 1, r: 1 }, e: { m: 1, r: 3 } } },
    { m: 1, r: 3, n: 'Tunnel Three', x: { w: { m: 1, r: 2 }, e: { m: 1, r: 4 } } },
    { m: 1, r: 4, n: 'Tunnel Four', x: { w: { m: 1, r: 3 } } }
    ],
    {
      v: 32,
      mobs: [
        {
          n: 'bugbear captain',
          hp: 300,
          i: [1300],
          d: 'h',
          ac: 30,
          xp: 775,
          pf: [{ a: [[1, 1, 200, 5, 20, 250, 0]], c: [] }]
        }
      ]
    }
  );

let monsterIn: Record<number, string> = {};
const roomText = (n: number): string => {
  const names = ['', 'Tunnel One', 'Tunnel Two', 'Tunnel Three', 'Tunnel Four'];
  const exits = [n > 1 ? 'west' : null, n < 4 ? 'east' : null].filter(Boolean).join(', ');
  const floor = n === 2 ? 'You notice 5 silver nobles here.\r\n' : '';
  const also = monsterIn[n] ? `Also here: ${monsterIn[n]}.\r\n` : '';
  // The bugbear caves print this after the exits of every room (2026-12-05).
  return `${names[n]}\r\n${floor}${also}Obvious exits: ${exits}\r\nThe room is dimly lit\r\n`;
};

const searching: AutomationConfig = {
  ...quiet,
  combat: { ...DEFAULT_CONFIG.automation.combat, engage: 'hostile', attack: 'aa' },
  search: { ...DEFAULT_CONFIG.automation.search, enabled: true, tries: 1 },
  loot: { ...DEFAULT_CONFIG.automation.loot, coins: true, coinKinds: ['runic', 'platinum', 'gold'] }
};

/**
 * A server that answers like Paradigm: a step prints the next room, a bare
 * search lists `hidden` for that room (once), a counted get takes it.
 * Returns the commands received, in order.
 */
function scriptedServer(
  socket: net.Socket,
  hidden: Record<number, string>,
  start: number,
  monster: Record<number, string> = {}
): string[] {
  const received: string[] = [];
  let here = start;
  let buffer = '';
  // Paradigm answers ~100 ms after a command; an instant answer hides the race.
  const say = (text: string): void => void setTimeout(() => socket.write(text), 100);
  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('latin1');
    let at: number;
    while ((at = buffer.indexOf('\r\n')) >= 0) {
      const command = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 2);
      if (command.length === 0) {
        say(PROMPT);
        continue;
      }
      received.push(command);
      if (command === 'e') {
        here += 1;
        // The light line trails the exits in its own packet, as the live
        // server's often does: anything sent on the exits line goes out first.
        const [room, light] = roomText(here).split('The room is dimly lit\r\n');
        say(room!);
        setTimeout(() => socket.write('The room is dimly lit\r\n' + (light ?? '') + PROMPT), 160);
      } else if (command === 'search') {
        const found = hidden[here];
        say(
          (found ? `You notice ${found} here.\r\n` : 'Your search revealed nothing.\r\n') + PROMPT
        );
      } else if (/^get \d+ gold$/.test(command)) {
        const count = command.split(' ')[1];
        delete hidden[here];
        say(`You picked up ${count} gold crowns\r\n` + PROMPT);
      } else if (/^(aa|a|attack|kill) /.test(command) && monster[here]) {
        const name = monster[here]!;
        delete monster[here];
        say(
          `*Combat Engaged*\r\nYou crush ${name} for 99 damage!\r\n` +
            `3 gold drop to the ground.\r\nWith a loud roar the bugbear falls to the ground!\r\n` +
            `+775 exp  10379983 total, 547892 to level 18, 4179 this session\r\n*Combat Off*\r\n` +
            PROMPT
        );
      } else if (command === 'get gold') {
        say('You picked up 3 gold crowns\r\n' + PROMPT);
      } else if (command.startsWith('get ')) {
        say("You don't see any gold crowns\r\n" + PROMPT);
      } else {
        say(PROMPT);
      }
    }
  });
  return received;
}

describe('a walk with search on, and hidden gold in a room (fork, 2026-12-05)', () => {
  it('takes the gold the search found before stepping out of the room', async () => {
    const world = rooms();
    const { sink } = collect();
    manager = build(sink, { world, automation: searching });
    await manager.connect({ host: '127.0.0.1', port, encoding: 'cp437' });
    const socket = await client();
    const received = scriptedServer(
      socket,
      { 2: '109 gold crowns, 350 silver nobles, 2001 copper farthings' },
      1
    );
    socket.write(PROMPT + roomText(1) + PROMPT);
    await until(() => manager!.character.room.number === 1);

    expect(manager.walkRoute(world.route('1/1', '1/4'))).toBeNull();
    await until(() => manager!.character.room.number === 4, 12000);

    const getAt = received.indexOf('get 109 gold');
    // The step out of Tunnel Two is the second `e`.
    const steps = received.flatMap((command, index) => (command === 'e' ? [index] : []));
    expect(received).toContain('get 109 gold');
    expect(getAt).toBeGreaterThan(steps[0]!);
    expect(getAt).toBeLessThan(steps[1]!);
    expect(received.filter((command) => command === 'get gold')).toEqual([]);
  }, 20000);
  /*
   * Closer to the 109 room: a loop with hunting on, a captain killed in the
   * room before (its coins taken with a bare `get gold`), then the step into
   * the room the search finds hidden gold in.
   */
  it('on a loop, after a kill next door, takes the gold before the next step', async () => {
    const world = rooms();
    const { sink } = collect();
    manager = build(sink, { world, automation: searching });
    await manager.connect({ host: '127.0.0.1', port, encoding: 'cp437' });
    const socket = await client();
    monsterIn = { 1: 'bugbear captain' };
    const received = scriptedServer(
      socket,
      { 2: '109 gold crowns, 350 silver nobles, 2001 copper farthings' },
      1,
      monsterIn
    );
    socket.write(PROMPT + roomText(1) + PROMPT);
    await until(() => manager!.character.room.number === 1);

    manager.startLoop({
      name: 'tunnels',
      stops: [{ room: 'Tunnel One 1/1' }, { room: 'Tunnel Four 1/4' }]
    });
    await until(() => manager!.character.room.number === 4, 15000);
    manager.stopMoving();

    const getAt = received.indexOf('get 109 gold');
    const steps = received.flatMap((command, index) => (command === 'e' ? [index] : []));
    expect(received).toContain('get 109 gold');
    expect(getAt).toBeGreaterThan(steps[0]!);
    expect(getAt).toBeLessThan(steps[1]!);
  }, 25000);
});
