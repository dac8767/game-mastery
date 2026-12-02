import { v } from "convex/values";
import {
  mutation,
  query,
  QueryCtx,
  MutationCtx,
} from "./_generated/server";
import { requireDm, requireMember } from "./auth";
import { Doc, Id } from "./_generated/dataModel";
// Relative, not "@/": the Convex tsconfig does not carry the app's alias.
import {
  applyHpChange as hpAfter,
  checkAc,
  checkHpChange,
  checkInitiative,
  checkMaxHp,
  checkTempHp,
  isLethal,
  nextTurn as turnAfter,
  normalizeConditions,
} from "../components/combatRules";

/**
 * Combat tracker — the reactive core of the app.
 *
 * Every player screen subscribes to getEncounterView. Every GM action
 * (damage, next turn, reveal) is a single mutation; Convex pushes the
 * updated view to all clients immediately. There is no refetch step and
 * no polling — the latency problem from the Airtable tracker cannot
 * occur in this architecture.
 *
 * Player-safe shaping happens server-side in getEncounterView:
 * - hidden combatants are omitted entirely
 * - HP is masked into status buckets unless showHpToPlayers
 * - dmNotes never leave the server for non-GM callers
 * - the active combatant is not named while they are hidden, or the
 *   turn marker would give away that something unseen is acting
 */

// ---------- Encounter lifecycle (GM only) ----------

export const createEncounter = mutation({
  args: {
    campaignId: v.id("campaigns"),
    name: v.string(),
    mapId: v.optional(v.id("maps")),
  },
  handler: async (ctx, args) => {
    await requireDm(ctx, args.campaignId);
    return await ctx.db.insert("encounters", {
      campaignId: args.campaignId,
      name: args.name,
      status: "prep",
      round: 0,
      mapId: args.mapId,
    });
  },
});

/** Start combat: sort by initiative, set round 1, point the table at it. */
export const startEncounter = mutation({
  args: { encounterId: v.id("encounters") },
  handler: async (ctx, args) => {
    const encounter = await ctx.db.get(args.encounterId);
    if (!encounter) throw new Error("Encounter not found");
    await requireDm(ctx, encounter.campaignId);

    const combatants = await sortedCombatants(ctx, args.encounterId);
    if (combatants.length === 0) {
      throw new Error("Add combatants before starting");
    }
    const unrolled = combatants.filter((c) => c.needsInitiative);
    if (unrolled.length > 0) {
      throw new Error(
        `Enter initiative for ${unrolled.map((c) => c.name).join(", ")}`
      );
    }
    const first = combatants.find((c) => !c.dead);
    if (!first) throw new Error("Everyone in this encounter is dead");
    await ctx.db.patch(args.encounterId, {
      status: "active",
      round: 1,
      activeCombatantId: first._id,
    });

    // Point the campaign's table state at this encounter — creating it
    // if the campaign predates it, or players would never find the fight.
    const state = await ctx.db
      .query("tableState")
      .withIndex("by_campaign", (q) =>
        q.eq("campaignId", encounter.campaignId)
      )
      .unique();
    if (state) {
      await ctx.db.patch(state._id, {
        activeEncounterId: args.encounterId,
        ...(encounter.mapId ? { activeMapId: encounter.mapId } : {}),
      });
    } else {
      await ctx.db.insert("tableState", {
        campaignId: encounter.campaignId,
        showGrid: true,
        activeEncounterId: args.encounterId,
        ...(encounter.mapId ? { activeMapId: encounter.mapId } : {}),
      });
    }
  },
});

export const endEncounter = mutation({
  args: { encounterId: v.id("encounters") },
  handler: async (ctx, args) => {
    const encounter = await ctx.db.get(args.encounterId);
    if (!encounter) throw new Error("Encounter not found");
    await requireDm(ctx, encounter.campaignId);

    await ctx.db.patch(args.encounterId, {
      status: "ended",
      activeCombatantId: undefined,
    });
    const state = await ctx.db
      .query("tableState")
      .withIndex("by_campaign", (q) =>
        q.eq("campaignId", encounter.campaignId)
      )
      .unique();
    if (state && state.activeEncounterId === args.encounterId) {
      await ctx.db.patch(state._id, { activeEncounterId: undefined });
    }
  },
});

/** Delete an encounter and everyone in it. */
export const deleteEncounter = mutation({
  args: { encounterId: v.id("encounters") },
  handler: async (ctx, args) => {
    const encounter = await ctx.db.get(args.encounterId);
    if (!encounter) throw new Error("Encounter not found");
    await requireDm(ctx, encounter.campaignId);

    const combatants = await ctx.db
      .query("combatants")
      .withIndex("by_encounter", (q) => q.eq("encounterId", args.encounterId))
      .collect();
    for (const c of combatants) await ctx.db.delete(c._id);

    const state = await ctx.db
      .query("tableState")
      .withIndex("by_campaign", (q) =>
        q.eq("campaignId", encounter.campaignId)
      )
      .unique();
    if (state && state.activeEncounterId === args.encounterId) {
      await ctx.db.patch(state._id, { activeEncounterId: undefined });
    }
    await ctx.db.delete(args.encounterId);
  },
});

// ---------- Combatants (GM only) ----------

export const addCombatant = mutation({
  args: {
    encounterId: v.id("encounters"),
    name: v.string(),
    kind: v.union(v.literal("pc"), v.literal("npc"), v.literal("monster")),
    characterId: v.optional(v.id("characters")),
    /** The campaign NPC this row is, for its portrait. */
    npcId: v.optional(v.id("npcs")),
    /** Omitted during setup: the row waits for its roll. */
    initiative: v.optional(v.number()),
    maxHp: v.number(),
    ac: v.optional(v.number()),
    hidden: v.optional(v.boolean()),
    showHpToPlayers: v.optional(v.boolean()),
    dmNotes: v.optional(v.string()),
    /** A map-server image, e.g. a Lookup monster's art. */
    portraitPath: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const encounter = await ctx.db.get(args.encounterId);
    if (!encounter) throw new Error("Encounter not found");
    await requireDm(ctx, encounter.campaignId);
    const maxHp = checkMaxHp(args.maxHp);
    const name = args.name.trim();
    if (!name) throw new Error("A combatant needs a name");

    // The picture comes from the source row, read here rather than
    // trusted from the client — and only from this campaign's rows.
    let portraitId: Id<"_storage"> | undefined;
    let portraitPath = args.portraitPath?.trim() || undefined;
    if (args.characterId) {
      const ch = await ctx.db.get(args.characterId);
      if (!ch || ch.campaignId !== encounter.campaignId) {
        throw new Error("Character not found");
      }
      portraitId = ch.portraitId;
      portraitPath = portraitPath ?? ch.portraitPath;
    }
    if (args.npcId) {
      const npc = await ctx.db.get(args.npcId);
      if (!npc || npc.campaignId !== encounter.campaignId) {
        throw new Error("NPC not found");
      }
      portraitId = npc.portraitId;
      portraitPath = portraitPath ?? npc.portraitPath;
    }

    return await ctx.db.insert("combatants", {
      encounterId: args.encounterId,
      name,
      kind: args.kind,
      characterId: args.characterId,
      initiative:
        args.initiative === undefined ? 0 : checkInitiative(args.initiative),
      needsInitiative: args.initiative === undefined ? true : undefined,
      tiebreak: 0,
      maxHp,
      currentHp: maxHp,
      tempHp: 0,
      ac: args.ac === undefined ? undefined : checkAc(args.ac),
      conditions: [],
      hidden: args.hidden ?? args.kind === "monster",
      showHpToPlayers: args.showHpToPlayers ?? args.kind === "pc",
      dmNotes: args.dmNotes,
      portraitId,
      portraitPath,
    });
  },
});

/** Rename, re-stat or hide a combatant. */
export const updateCombatant = mutation({
  args: {
    combatantId: v.id("combatants"),
    name: v.optional(v.string()),
    maxHp: v.optional(v.number()),
    ac: v.optional(v.union(v.number(), v.null())),
    hidden: v.optional(v.boolean()),
    showHpToPlayers: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const { combatant, encounter } = await dmForCombatant(
      ctx,
      args.combatantId
    );
    const patch: Partial<Doc<"combatants">> = {};
    if (args.name !== undefined) {
      const name = args.name.trim();
      if (!name) throw new Error("A combatant needs a name");
      patch.name = name;
    }
    if (args.maxHp !== undefined) {
      const maxHp = checkMaxHp(args.maxHp);
      patch.maxHp = maxHp;
      // Before the fight, max HP IS the starting HP. During it, a
      // lowered maximum caps what is left; a raised one heals nothing.
      patch.currentHp =
        encounter.status === "prep"
          ? maxHp
          : Math.min(combatant.currentHp, maxHp);
    }
    if (args.ac !== undefined) {
      patch.ac = args.ac === null ? undefined : checkAc(args.ac);
    }
    if (args.hidden !== undefined) patch.hidden = args.hidden;
    if (args.showHpToPlayers !== undefined) {
      patch.showHpToPlayers = args.showHpToPlayers;
    }
    await ctx.db.patch(args.combatantId, patch);
  },
});

export const setInitiative = mutation({
  args: {
    combatantId: v.id("combatants"),
    initiative: v.number(),
    tiebreak: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    await dmForCombatant(ctx, args.combatantId);
    await ctx.db.patch(args.combatantId, {
      initiative: checkInitiative(args.initiative),
      needsInitiative: undefined,
      ...(args.tiebreak !== undefined
        ? { tiebreak: checkInitiative(args.tiebreak, "Tiebreak") }
        : {}),
    });
  },
});

/**
 * Apply damage or healing. Negative amount = healing.
 * Damage consumes tempHp first, per RAW.
 */
export const applyHpChange = mutation({
  args: { combatantId: v.id("combatants"), amount: v.number() },
  handler: async (ctx, args) => {
    const { combatant } = await dmForCombatant(ctx, args.combatantId);
    const after = hpAfter(combatant, checkHpChange(args.amount));
    // Dropping to 0 moves them to the Dead section. They stay there
    // until revived, even if healed, and keep their place in the order
    // so the turn still counts on from them if they die on their own.
    await ctx.db.patch(args.combatantId, {
      ...after,
      ...(isLethal(after.currentHp) ? { dead: true } : {}),
    });
  },
});

export const setTempHp = mutation({
  args: { combatantId: v.id("combatants"), tempHp: v.number() },
  handler: async (ctx, args) => {
    await dmForCombatant(ctx, args.combatantId);
    await ctx.db.patch(args.combatantId, {
      tempHp: checkTempHp(args.tempHp),
    });
  },
});

export const toggleCondition = mutation({
  args: { combatantId: v.id("combatants"), condition: v.string() },
  handler: async (ctx, args) => {
    const { combatant } = await dmForCombatant(ctx, args.combatantId);
    const has = combatant.conditions.includes(args.condition);
    await ctx.db.patch(args.combatantId, {
      conditions: has
        ? combatant.conditions.filter((c) => c !== args.condition)
        : [...combatant.conditions, args.condition],
    });
  },
});

/** Replace a combatant's conditions with a checked list. */
export const setConditions = mutation({
  args: { combatantId: v.id("combatants"), conditions: v.array(v.string()) },
  handler: async (ctx, args) => {
    await dmForCombatant(ctx, args.combatantId);
    await ctx.db.patch(args.combatantId, {
      conditions: normalizeConditions(args.conditions),
    });
  },
});

/**
 * Move a combatant into the Dead section, or back out of it.
 *
 * Reviving brings them back on at least 1 HP — revivify and its kin
 * all leave a creature on 1 — and into the turn order at their
 * initiative. If everyone was dead, the revived one takes the turn.
 */
export const setDead = mutation({
  args: { combatantId: v.id("combatants"), dead: v.boolean() },
  handler: async (ctx, args) => {
    const { combatant, encounter } = await dmForCombatant(
      ctx,
      args.combatantId
    );
    if (args.dead) {
      await ctx.db.patch(args.combatantId, { dead: true });
      return;
    }
    await ctx.db.patch(args.combatantId, {
      dead: undefined,
      currentHp: Math.max(1, combatant.currentHp),
    });
    if (encounter.status === "active" && !encounter.activeCombatantId) {
      await ctx.db.patch(encounter._id, {
        activeCombatantId: combatant._id,
      });
    }
  },
});

export const setConcentration = mutation({
  args: {
    combatantId: v.id("combatants"),
    spell: v.optional(v.string()), // undefined = drop concentration
  },
  handler: async (ctx, args) => {
    await dmForCombatant(ctx, args.combatantId);
    await ctx.db.patch(args.combatantId, { concentrating: args.spell });
  },
});

/** Reveal a hidden combatant to the players ("A shadow steps out..."). */
export const revealCombatant = mutation({
  args: { combatantId: v.id("combatants") },
  handler: async (ctx, args) => {
    await dmForCombatant(ctx, args.combatantId);
    await ctx.db.patch(args.combatantId, { hidden: false });
  },
});

export const removeCombatant = mutation({
  args: { combatantId: v.id("combatants") },
  handler: async (ctx, args) => {
    const { encounter, combatant } = await dmForCombatant(
      ctx,
      args.combatantId
    );
    // If it's their turn, hand it on — skipping them, so the last one
    // standing leaves no active combatant rather than one that is gone.
    if (encounter.activeCombatantId === combatant._id) {
      await advanceTurn(ctx, encounter, combatant._id);
    }
    await ctx.db.delete(args.combatantId);
  },
});

// ---------- Turn management (GM only) ----------

export const nextTurn = mutation({
  args: { encounterId: v.id("encounters") },
  handler: async (ctx, args) => {
    const encounter = await ctx.db.get(args.encounterId);
    if (!encounter) throw new Error("Encounter not found");
    await requireDm(ctx, encounter.campaignId);
    if (encounter.status !== "active") {
      throw new Error("Encounter is not active");
    }
    await advanceTurn(ctx, encounter);
  },
});

// ---------- Views ----------

/**
 * The one subscription both apps use. Shape depends on who's asking:
 * the GM gets everything; players get the player-safe projection.
 */
export const getEncounterView = query({
  args: { encounterId: v.id("encounters") },
  handler: async (ctx, args) => {
    const encounter = await ctx.db.get(args.encounterId);
    if (!encounter) return null;
    const { isDm } = await requireMember(ctx, encounter.campaignId);

    // Players never see prep-stage encounters.
    if (!isDm && encounter.status === "prep") return null;

    const combatants = await sortedCombatants(ctx, args.encounterId);
    const active = combatants.find((c) => c._id === encounter.activeCombatantId);
    const activeShown = isDm || (active !== undefined && !active.hidden);

    const portraits = new Map<Id<"combatants">, string | null>();
    for (const c of combatants) {
      portraits.set(
        c._id,
        c.portraitId ? await ctx.storage.getUrl(c.portraitId) : null
      );
    }

    const shaped = combatants
      .filter((c) => isDm || !c.hidden)
      .map((c) => {
        const portraitUrl = portraits.get(c._id) ?? null;
        const portraitPath = c.portraitPath ?? null;
        const dead = c.dead === true;
        if (isDm) {
          return { ...c, portraitUrl, portraitPath, dead, view: "dm" as const };
        }
        return {
          _id: c._id,
          name: c.name,
          kind: c.kind,
          portraitUrl,
          portraitPath,
          dead,
          initiative: c.initiative,
          conditions: c.conditions,
          concentrating: c.concentrating ?? null,
          isActive: encounter.activeCombatantId === c._id,
          ...(c.showHpToPlayers
            ? {
                currentHp: c.currentHp,
                maxHp: c.maxHp,
                tempHp: c.tempHp,
                hpStatus: hpStatus(c),
              }
            : {
                currentHp: null,
                maxHp: null,
                tempHp: null,
                // Players still get a narrative read on enemies:
                hpStatus: hpStatus(c),
              }),
          view: "player" as const,
        };
      });

    return {
      _id: encounter._id,
      name: encounter.name,
      status: encounter.status,
      round: encounter.round,
      activeCombatantId: activeShown
        ? (encounter.activeCombatantId ?? null)
        : null,
      combatants: shaped,
    };
  },
});

/** GM: list encounters for a campaign (prep + active + recent). */
export const listEncounters = query({
  args: { campaignId: v.id("campaigns") },
  handler: async (ctx, args) => {
    const { isDm } = await requireMember(ctx, args.campaignId);
    if (!isDm) throw new Error("Only the GM can list encounters");
    return await ctx.db
      .query("encounters")
      .withIndex("by_campaign_status", (q) =>
        q.eq("campaignId", args.campaignId)
      )
      .collect();
  },
});

// ---------- Internals ----------

async function sortedCombatants(
  ctx: QueryCtx | MutationCtx,
  encounterId: Id<"encounters">
) {
  const rows = await ctx.db
    .query("combatants")
    .withIndex("by_encounter", (q) => q.eq("encounterId", encounterId))
    .collect();
  return rows.sort(
    (a, b) =>
      b.initiative - a.initiative ||
      b.tiebreak - a.tiebreak ||
      a._creationTime - b._creationTime
  );
}

async function dmForCombatant(
  ctx: MutationCtx,
  combatantId: Id<"combatants">
) {
  const combatant = await ctx.db.get(combatantId);
  if (!combatant) throw new Error("Combatant not found");
  const encounter = await ctx.db.get(combatant.encounterId);
  if (!encounter) throw new Error("Encounter not found");
  await requireDm(ctx, encounter.campaignId);
  return { combatant, encounter };
}

async function advanceTurn(
  ctx: MutationCtx,
  encounter: Doc<"encounters">,
  excluding?: Id<"combatants">
) {
  const order = await sortedCombatants(ctx, encounter._id);
  const skip = order.filter((c) => c.dead).map((c) => c._id);
  if (excluding) skip.push(excluding);
  const { active, wrapped } = turnAfter(
    order.map((c) => c._id),
    encounter.activeCombatantId,
    skip
  );
  await ctx.db.patch(encounter._id, {
    activeCombatantId: active,
    round: wrapped ? encounter.round + 1 : encounter.round,
  });
}

/** Narrative HP bucket for player screens ("bloodied" at half, per 4e/5e slang). */
function hpStatus(c: Doc<"combatants">) {
  if (c.dead || c.currentHp <= 0) return "down";
  if (c.currentHp <= c.maxHp / 2) return "bloodied";
  if (c.currentHp < c.maxHp) return "injured";
  return "healthy";
}
