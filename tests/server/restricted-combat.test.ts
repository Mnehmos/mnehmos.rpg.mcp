import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import { getDb, closeDb } from '../../src/storage/index.js';
import { EncounterRepository } from '../../src/storage/repos/encounter.repo.js';
import { CombatRNG } from '../../src/engine/combat/rng.js';
import { handleCreateEncounter, clearCombatState } from '../../src/server/handlers/combat-handlers.js';
import { restrictedCombat, restrictedInput } from '../../src/server/restricted-combat.js';
import { atomicHandler, serializedHandler } from '../../src/server/types.js';
import { handleCombatAction } from '../../src/server/consolidated/combat-action.js';
import { responseFailure } from '../../src/utils/tool-response.js';

const ctx = { sessionId: 'locked' };
let id: string;
const play = (input: unknown) => serializedHandler(atomicHandler(async () =>
    restrictedCombat(id)(restrictedInput.parse(input), ctx)))(undefined);
const state = () => new EncounterRepository(getDb()).loadState(id);
const hero = () => state().participants.find((p: any) => p.id === 'hero');
const first = { actorId: 'hero', revision: 0 };
const advance = (actorId: string, revision: number) => play({ actorId, revision, action: 'advance' });

describe('prepared combat', () => {
    beforeEach(async () => {
        closeDb();
        getDb(':memory:');
        clearCombatState();
        const participants = ['hero', 'enemy', 'ally'].map((name, i) => ({
            id: name, name, initiativeBonus: 40 - i * 30, isEnemy: i === 1, ac: 12,
            hp: 50, maxHp: 50, position: { x: [5, 6, 5][i], y: [5, 5, 6][i] },
            abilityScores: { strength: 14, dexterity: 12, constitution: 10, intelligence: 10, wisdom: 10, charisma: 10 }
        }));
        const result = await handleCreateEncounter({ seed: 'play', participants }, ctx);
        id = result.content[0].text.match(/Encounter ID: (encounter-[^\n`]+)/)![1];
    });
    afterEach(() => vi.restoreAllMocks());

    it('rejects GM overrides, out-of-turn actions, missing actors and stale requests', async () => {
        expect(restrictedInput.safeParse({ ...first, action: 'attack', damage: 100 }).success).toBe(false);
        await expect(play({ ...first, actorId: 'enemy', action: 'dash' })).rejects.toThrow(/active/);
        const missing = await handleCombatAction({ action: 'dodge', actorId: 'ghost', encounterId: 'gone' }, ctx);
        expect(responseFailure(missing)).toBeTruthy();
        await play({ ...first, action: 'dash' });
        clearCombatState();
        expect(hero()).toMatchObject({ movementRemaining: 60, actionUsed: true });
        await expect(play({ ...first, action: 'dash', revision: 1 })).rejects.toThrow(/used/);
        await expect(advance('hero', 0)).rejects.toThrow(/stale/i);
        expect(state().currentTurnIndex).toBe(0);
    });

    it('blocks passing another controller’s turn and rejects a blank allowlist', async () => {
        expect(() => restrictedCombat(id, ' ')).toThrow(/empty/);
        await expect(restrictedCombat(id, 'enemy')({ ...first, action: 'advance' }, ctx))
            .rejects.toThrow(/controller/);
        expect(state().currentTurnIndex).toBe(0);
    });

    it('rolls twice against Dodge, then expires it on the next turn', async () => {
        await play({ ...first, action: 'dodge' });
        await advance('hero', 1);
        const rolls = vi.spyOn(CombatRNG.prototype, 'checkDegreeDetailed');
        await play({ action: 'attack', actorId: 'enemy', targetId: 'hero', revision: 2 });
        expect(rolls).toHaveBeenCalledTimes(2);
        await advance('enemy', 3);
        await advance('ally', 4);
        expect(hero().dodging).toBeUndefined();
    });

    it('grants one assisted attack only to an ally', async () => {
        await expect(play({ ...first, action: 'help', targetId: 'enemy' })).rejects.toThrow(/ally/);
        await play({ ...first, action: 'help', targetId: 'ally' });
        await advance('hero', 1);
        await advance('enemy', 2);
        const rolls = vi.spyOn(CombatRNG.prototype, 'checkDegreeDetailed');
        await play({ action: 'attack', actorId: 'ally', targetId: 'enemy', revision: 3 });
        expect(rolls).toHaveBeenCalledTimes(2);
        expect(state().participants.some((p: any) => p.helpedBy)).toBe(false);
    });

    it('persists Ready and automatically spends its reaction on a witnessed attack', async () => {
        await play({ ...first, action: 'ready', trigger: 'when attacked' });
        expect(hero()).toMatchObject({ readyAttack: 'attacked', actionUsed: true });
        await advance('hero', 1);
        const result = await play({ actorId: 'enemy', action: 'attack', targetId: 'hero', revision: 2 });
        expect(result.content[0].text).toContain('Readied reaction');
        expect(hero().reactionUsed).toBe(true);
        expect(hero().readyAttack).toBeUndefined();
    });
});
