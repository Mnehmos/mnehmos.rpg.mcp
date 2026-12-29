import { z } from 'zod';
import { CombatEngine, type CombatState } from '../engine/combat/engine.js';
import { DEFAULT_GRID_BOUNDS } from '../schema/encounter.js';
import { getDb } from '../storage/index.js';
import { CharacterRepository } from '../storage/repos/character.repo.js';
import { EncounterRepository } from '../storage/repos/encounter.repo.js';
import { responseFailure } from '../utils/tool-response.js';
import { handleCombatAction } from './consolidated/combat-action.js';
import { handleAdvanceTurn, handleGetEncounterState } from './handlers/combat-handlers.js';
import { getCombatManager } from './state/combat-manager.js';
import type { SessionContext } from './types.js';

// Separate protocol surface. Never pass through the general tool router, batch
// dispatcher, arbitrary rolls, character edits, or caller-provided attack stats.
export const restrictedInput = z.object({
    action: z.enum(['get', 'advance', 'attack', 'move', 'dash', 'dodge', 'disengage', 'help', 'ready', 'cast_spell']),
    revision: z.number().int().nonnegative().optional(),
    actorId: z.string().min(1).optional(),
    targetId: z.string().min(1).optional(),
    targetPosition: z.object({ x: z.number().int(), y: z.number().int() }).optional(),
    spellName: z.enum(['Fire Bolt', 'Sacred Flame', 'Magic Missile', 'Cure Wounds', 'Healing Word', 'Fireball']).optional(),
    slotLevel: z.number().int().min(1).max(9).optional(),
    trigger: z.enum(['when attacked', 'when an enemy enters reach']).optional()
}).strict();

export const restrictedDescription = 'Prepared encounter. Start with get. Include the current revision and active actorId for every change. Attack is melee. Use targetPosition for move and Fireball, targetId for other spells, attack and help. Ready reserves one melee attack. Advance ends the active turn.';

type Input = z.infer<typeof restrictedInput>;

function validateIntent(input: Input, engine: CombatEngine, state: CombatState) {
    const { action, actorId, targetId, targetPosition: point, spellName } = input;
    if (!actorId || actorId !== state.turnOrder[state.currentTurnIndex]) throw new Error('Expected active actorId');
    if (action === 'advance') return;
    const actor = engine.getCurrentParticipant();
    if (!actor || !engine.canTakeActions(actorId)) throw new Error('Actor cannot act');
    if (!actor.position) throw new Error('Prepared combat requires actor positions');
    if (action === 'cast_spell' && !spellName) throw new Error('Missing spellName');
    const blast = action === 'cast_spell' && spellName === 'Fireball';
    if (action === 'move' || blast) {
        const bounds = state.gridBounds ?? DEFAULT_GRID_BOUNDS;
        if (!point || point.x < bounds.minX || point.y < bounds.minY ||
            point.x > bounds.maxX || point.y > bounds.maxY || targetId)
            throw new Error('Supply only an in-bounds targetPosition');
        return;
    }
    if (point) throw new Error('Unexpected targetPosition');
    if (action === 'attack' || action === 'help' || action === 'cast_spell') {
        const target = state.participants.find(p => p.id === targetId);
        if (!target?.position || targetId?.includes(',') || targetId !== targetId?.trim())
            throw new Error('Expected a single positioned participant');
        if (action === 'help' && !engine.isAdjacent(actor.position, target.position))
            throw new Error('Help requires an adjacent ally');
        if (action === 'attack' && target === actor) throw new Error('Choose another participant');
    }
}

// This handler is registered with the same serialized transaction as GM tools.
// Every request starts from the committed row, even after cache eviction.
export function restrictedCombat(encounterId: string, actors?: string) {
    const allowed = actors === undefined ? null : new Set(actors.split(',').map(id => id.trim()).filter(Boolean));
    if (allowed?.size === 0) throw new Error('RPG_LOCKED_ACTORS cannot be empty');
    if (!encounterId.trim()) throw new Error('RPG_LOCKED_ENCOUNTER must identify a prepared encounter');
    return async (input: Input, ctx: SessionContext) => {
        const repo = new EncounterRepository(getDb());
        const row = repo.findById(encounterId);
        if (row?.status !== 'active') throw new Error('No active prepared encounter');
        const state: CombatState = repo.loadState(encounterId);
        const characters = new CharacterRepository(getDb());
        const seen = new Set<string>();
        for (const p of state.participants) {
            if (seen.has(p.id) || p.id === 'LAIR' || p.hp > p.maxHp)
                throw new Error('Invalid prepared participant');
            seen.add(p.id);
            const sheet = characters.findById(p.id);
            if (sheet && (sheet.hp !== p.hp || sheet.maxHp !== p.maxHp))
                throw new Error('Character and encounter HP disagree. Reconcile them in GM mode.');
        }
        const checkpoint = row.play_checkpoint ? JSON.parse(row.play_checkpoint) : null;
        const revision: number = checkpoint?.revision ?? 0;
        const engine = new CombatEngine(encounterId);
        if (checkpoint) engine.restore({ state, rng: checkpoint.rng });
        else engine.loadState(state);
        const key = `${ctx.sessionId}:${encounterId}`;
        const manager = getCombatManager();
        manager.delete(key);
        manager.create(key, engine);
        const changing = input.action !== 'get';
        if (changing) {
            if (input.revision !== revision) throw new Error('Stale or missing revision. Get current state.');
            if (allowed && (!input.actorId || !allowed.has(input.actorId)))
                throw new Error('This actor belongs to another controller');
            validateIntent(input, engine, state);
        }
        const response = !changing ? await handleGetEncounterState({ encounterId }, ctx)
            : input.action === 'advance' ? await handleAdvanceTurn({ encounterId }, ctx)
            : await handleCombatAction({ ...input, encounterId, readiedAction: 'attack' }, ctx);
        const failure = responseFailure(response);
        if (failure) throw new Error(failure);
        const next = changing ? revision + 1 : revision;
        if (changing) repo.savePlayCheckpoint(encounterId, next, engine.snapshot().rng);
        return { content: [{ type: 'text' as const, text: `Revision: ${next}\n${response.content[0].text}` }] };
    };
}
