"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { FunctionReturnType } from "convex/server";
import { api } from "@/convex/_generated/api";
import { Id } from "@/convex/_generated/dataModel";
import {
  CombatPanel,
  Portrait,
  combatantPortrait,
} from "@/components/CombatPanel";
import {
  CONDITIONS,
  EXHAUSTION_MAX,
  exhaustionLabel,
  exhaustionLevel,
} from "@/components/combatRules";
import { formatCr } from "@/components/lookupFields";

/**
 * The Combat Tracker screen.
 *
 * The GM gets two stages of one encounter: SETUP, where the party and
 * the enemies go in and their initiative is entered, and GAMEPLAY,
 * where the order runs — the active row highlighted, a button passing
 * the turn down the list, and the round counting up each time it wraps
 * back to the top. Anyone dropped to 0 HP leaves the order for a
 * greyed Dead section until the GM revives them.
 *
 * Players get the turn order and nothing else, read through the same
 * server-shaped view the Live Table uses — so hidden enemies, enemy HP
 * numbers and GM notes never reach their browser at all.
 */
export function CombatTool({ campaignId }: { campaignId: Id<"campaigns"> }) {
  const campaigns = useQuery(api.campaigns.myCampaigns);
  if (campaigns === undefined) {
    return <p className="centered-note">Loading…</p>;
  }
  const isDm = Boolean(campaigns.find((c) => c._id === campaignId)?.isDm);
  return isDm ? (
    <GmCombat campaignId={campaignId} />
  ) : (
    <PlayerCombat campaignId={campaignId} />
  );
}

// ---------------------------------------------------------------------
// Player side
// ---------------------------------------------------------------------

function PlayerCombat({ campaignId }: { campaignId: Id<"campaigns"> }) {
  const table = useQuery(api.maps.getTableState, { campaignId });
  if (table === undefined) {
    return <p className="centered-note">Loading…</p>;
  }
  if (!table?.activeEncounterId) {
    return (
      <p className="centered-note">
        No fight under way. When the GM starts combat, the turn order
        appears here.
      </p>
    );
  }
  return (
    <div className="combat-tool">
      <CombatPanel encounterId={table.activeEncounterId} />
    </div>
  );
}

// ---------------------------------------------------------------------
// GM side
// ---------------------------------------------------------------------

type EncounterView = NonNullable<
  FunctionReturnType<typeof api.combat.getEncounterView>
>;
type DmRow = Extract<EncounterView["combatants"][number], { view: "dm" }>;
type Kind = "pc" | "npc" | "monster";

const KIND_LABEL: Record<Kind, string> = {
  pc: "Player",
  npc: "NPC",
  monster: "Monster",
};

/** A Convex error's own sentence, without the request id and stack. */
function errorText(e: unknown, fallback: string): string {
  if (!(e instanceof Error)) return fallback;
  const m = /Uncaught Error: ([^\n]*)/.exec(e.message);
  return (m ? m[1] : e.message).trim() || fallback;
}

function GmCombat({ campaignId }: { campaignId: Id<"campaigns"> }) {
  const encounters = useQuery(api.combat.listEncounters, { campaignId });
  const createEncounter = useMutation(api.combat.createEncounter);
  const deleteEncounter = useMutation(api.combat.deleteEncounter);

  const [selectedId, setSelectedId] = useState<Id<"encounters"> | null>(null);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState<string | null>(null);

  const sorted = useMemo(
    () =>
      [...(encounters ?? [])].sort((a, b) => b._creationTime - a._creationTime),
    [encounters]
  );
  // The one the GM picked; otherwise the fight in progress, then the
  // newest still being set up, then the newest of all.
  const current =
    sorted.find((e) => e._id === selectedId) ??
    sorted.find((e) => e.status === "active") ??
    sorted.find((e) => e.status === "prep") ??
    sorted[0] ??
    null;

  if (encounters === undefined) {
    return <p className="centered-note">Loading…</p>;
  }

  const create = async () => {
    const name = newName.trim() || `Encounter ${encounters.length + 1}`;
    setError(null);
    try {
      const id = await createEncounter({ campaignId, name });
      setSelectedId(id);
      setNewName("");
    } catch (e) {
      setError(errorText(e, "Could not create the encounter."));
    }
  };

  const remove = async () => {
    if (!current) return;
    if (!window.confirm(`Delete "${current.name}" and everyone in it?`)) return;
    setError(null);
    try {
      await deleteEncounter({ encounterId: current._id });
      setSelectedId(null);
    } catch (e) {
      setError(errorText(e, "Could not delete the encounter."));
    }
  };

  return (
    <div className="combat-tool">
      <div className="combat-bar">
        {sorted.length > 0 && (
          <select
            className="detail-input combat-select"
            value={current?._id ?? ""}
            onChange={(e) => setSelectedId(e.target.value as Id<"encounters">)}
            aria-label="Encounter"
          >
            {sorted.map((e) => (
              <option key={e._id} value={e._id}>
                {e.name} —{" "}
                {e.status === "prep"
                  ? "setup"
                  : e.status === "active"
                    ? `round ${e.round}`
                    : "ended"}
              </option>
            ))}
          </select>
        )}
        <form
          className="combat-new"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <input
            className="detail-input"
            placeholder="New encounter name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
          <button type="submit" className="npc-btn">
            New encounter
          </button>
        </form>
        {current && (
          <button type="button" className="npc-btn danger" onClick={remove}>
            Delete
          </button>
        )}
      </div>
      {error && <p className="form-error">{error}</p>}

      {current ? (
        <EncounterScreen
          key={current._id}
          campaignId={campaignId}
          encounterId={current._id}
        />
      ) : (
        <p className="centered-note">
          No encounters yet. Name one above to start setting it up.
        </p>
      )}
    </div>
  );
}

function EncounterScreen({
  campaignId,
  encounterId,
}: {
  campaignId: Id<"campaigns">;
  encounterId: Id<"encounters">;
}) {
  // One subscription for the whole screen, per the app's rule.
  const view = useQuery(api.combat.getEncounterView, { encounterId });
  if (view === undefined) return <p className="centered-note">Loading…</p>;
  if (view === null) return <p className="centered-note">Encounter not found.</p>;

  const rows = view.combatants.filter((c): c is DmRow => c.view === "dm");
  return view.status === "prep" ? (
    <SetupStage campaignId={campaignId} view={view} rows={rows} />
  ) : (
    <PlayStage campaignId={campaignId} view={view} rows={rows} />
  );
}

// ---------------------------------------------------------------------
// Stage 1: setup
// ---------------------------------------------------------------------

function SetupStage({
  campaignId,
  view,
  rows,
}: {
  campaignId: Id<"campaigns">;
  view: EncounterView;
  rows: DmRow[];
}) {
  const startEncounter = useMutation(api.combat.startEncounter);
  const setInitiative = useMutation(api.combat.setInitiative);
  const updateCombatant = useMutation(api.combat.updateCombatant);
  const removeCombatant = useMutation(api.combat.removeCombatant);
  const [error, setError] = useState<string | null>(null);

  const run = async (fn: () => Promise<unknown>, fallback: string) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e, fallback));
    }
  };

  const pending = rows.filter((r) => r.needsInitiative).length;

  return (
    <>
      <section className="combat-card">
        <h2 className="combat-card-title">Add combatants</h2>
        <AddCombatantForm
          campaignId={campaignId}
          encounterId={view._id}
          rows={rows}
          requireInitiative={false}
        />
      </section>

      <section className="combat-card">
        <div className="combat-card-head">
          <h2 className="combat-card-title">
            {view.name} · {rows.length} combatant{rows.length === 1 ? "" : "s"}
          </h2>
          <button
            type="button"
            className="npc-btn primary"
            disabled={rows.length === 0 || pending > 0}
            title={
              pending > 0
                ? `${pending} still need${pending === 1 ? "s" : ""} initiative`
                : undefined
            }
            onClick={() =>
              run(
                () => startEncounter({ encounterId: view._id }),
                "Could not start combat."
              )
            }
          >
            Start combat
          </button>
        </div>
        {pending > 0 && (
          <p className="muted combat-hint">
            Enter initiative for everyone highlighted to start combat.
          </p>
        )}
        {error && <p className="form-error">{error}</p>}

        {rows.length === 0 ? (
          <p className="muted combat-hint">
            Nobody here yet — add the party and the enemies above.
          </p>
        ) : (
          <div className="combat-table-wrap">
            <table className="combat-table">
              <thead>
                <tr>
                  <th>Init</th>
                  <th aria-label="Picture" />
                  <th>Name</th>
                  <th>Type</th>
                  <th>AC</th>
                  <th>Max HP</th>
                  <th>Hidden</th>
                  <th aria-label="Remove" />
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c._id} className={c.needsInitiative ? "needs-init" : ""}>
                    <td>
                      <NumberCell
                        key={`${c.initiative}-${c.needsInitiative}`}
                        value={c.needsInitiative ? null : c.initiative}
                        label={`Initiative for ${c.name}`}
                        allowNegative
                        onCommit={(n) =>
                          n !== null &&
                          run(
                            () => setInitiative({ combatantId: c._id, initiative: n }),
                            "Could not set initiative."
                          )
                        }
                      />
                    </td>
                    <td>
                      <Portrait src={combatantPortrait(c)} name={c.name} />
                    </td>
                    <td>
                      <TextCell
                        key={c.name}
                        value={c.name}
                        label="Name"
                        onCommit={(name) =>
                          run(
                            () => updateCombatant({ combatantId: c._id, name }),
                            "Could not rename."
                          )
                        }
                      />
                    </td>
                    <td className="muted">{KIND_LABEL[c.kind]}</td>
                    <td>
                      <NumberCell
                        key={c.ac ?? "none"}
                        value={c.ac ?? null}
                        label={`AC for ${c.name}`}
                        onCommit={(ac) =>
                          run(
                            () => updateCombatant({ combatantId: c._id, ac }),
                            "Could not set AC."
                          )
                        }
                      />
                    </td>
                    <td>
                      <NumberCell
                        key={c.maxHp}
                        value={c.maxHp}
                        label={`Max HP for ${c.name}`}
                        onCommit={(maxHp) =>
                          maxHp !== null &&
                          run(
                            () => updateCombatant({ combatantId: c._id, maxHp }),
                            "Could not set max HP."
                          )
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="checkbox"
                        checked={c.hidden}
                        aria-label={`Hide ${c.name} from players`}
                        onChange={(e) =>
                          run(
                            () =>
                              updateCombatant({
                                combatantId: c._id,
                                hidden: e.target.checked,
                              }),
                            "Could not change visibility."
                          )
                        }
                      />
                    </td>
                    <td>
                      <button
                        type="button"
                        className="text-button combat-x"
                        aria-label={`Remove ${c.name}`}
                        onClick={() =>
                          run(
                            () => removeCombatant({ combatantId: c._id }),
                            "Could not remove."
                          )
                        }
                      >
                        ×
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

// ---------------------------------------------------------------------
// Stage 2: gameplay
// ---------------------------------------------------------------------

function PlayStage({
  campaignId,
  view,
  rows,
}: {
  campaignId: Id<"campaigns">;
  view: EncounterView;
  rows: DmRow[];
}) {
  const nextTurn = useMutation(api.combat.nextTurn);
  const endEncounter = useMutation(api.combat.endEncounter);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const living = rows.filter((r) => !r.dead);
  const dead = rows.filter((r) => r.dead);
  const ended = view.status === "ended";

  const run = async (fn: () => Promise<unknown>, fallback: string) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e, fallback));
    }
  };

  return (
    <>
      <section className="combat-card">
        <div className="combat-card-head">
          <div className="combat-round">
            <span className="combat-round-label">{view.name}</span>
            <span className="combat-round-number">
              {ended ? "Combat ended" : `Round ${view.round}`}
            </span>
          </div>
          {!ended && (
            <div className="combat-actions">
              <button
                type="button"
                className="npc-btn"
                onClick={() => setAdding((a) => !a)}
              >
                {adding ? "Close" : "Add combatant"}
              </button>
              <button
                type="button"
                className="npc-btn danger"
                onClick={() => {
                  if (window.confirm("End this combat?")) {
                    void run(
                      () => endEncounter({ encounterId: view._id }),
                      "Could not end combat."
                    );
                  }
                }}
              >
                End combat
              </button>
              <button
                type="button"
                className="npc-btn primary combat-next"
                disabled={living.length === 0}
                onClick={() =>
                  run(
                    () => nextTurn({ encounterId: view._id }),
                    "Could not pass the turn."
                  )
                }
              >
                Next turn ▸
              </button>
            </div>
          )}
        </div>
        {error && <p className="form-error">{error}</p>}
        {adding && !ended && (
          <div className="combat-add-inline">
            <AddCombatantForm
              campaignId={campaignId}
              encounterId={view._id}
              rows={rows}
              requireInitiative
            />
          </div>
        )}

        <CombatTable
          rows={living}
          activeId={view.activeCombatantId}
          ended={ended}
          onError={setError}
        />
        {living.length === 0 && (
          <p className="muted combat-hint">Nobody is left standing.</p>
        )}
      </section>

      {dead.length > 0 && (
        <section className="combat-card combat-dead">
          <h2 className="combat-card-title">Dead</h2>
          <CombatTable
            rows={dead}
            activeId={view.activeCombatantId}
            ended={ended}
            onError={setError}
          />
        </section>
      )}
    </>
  );
}

function CombatTable({
  rows,
  activeId,
  ended,
  onError,
}: {
  rows: DmRow[];
  activeId: Id<"combatants"> | null;
  ended: boolean;
  onError: (message: string | null) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <div className="combat-table-wrap">
      <table className="combat-table play">
        <thead>
          <tr>
            <th>Init</th>
            <th aria-label="Picture" />
            <th>Name</th>
            <th>AC</th>
            <th>Max HP</th>
            <th>Current HP</th>
            <th>Damage / heal</th>
            <th>Conditions</th>
            <th aria-label="Actions" />
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <CombatRow
              key={c._id}
              c={c}
              active={!ended && c._id === activeId}
              ended={ended}
              onError={onError}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CombatRow({
  c,
  active,
  ended,
  onError,
}: {
  c: DmRow;
  active: boolean;
  ended: boolean;
  onError: (message: string | null) => void;
}) {
  const applyHpChange = useMutation(api.combat.applyHpChange);
  const setTempHp = useMutation(api.combat.setTempHp);
  const setInitiative = useMutation(api.combat.setInitiative);
  const setConditions = useMutation(api.combat.setConditions);
  const setDead = useMutation(api.combat.setDead);
  const updateCombatant = useMutation(api.combat.updateCombatant);
  const removeCombatant = useMutation(api.combat.removeCombatant);
  const [amount, setAmount] = useState("");

  const run = async (fn: () => Promise<unknown>, fallback: string) => {
    onError(null);
    try {
      await fn();
    } catch (e) {
      onError(errorText(e, fallback));
    }
  };

  const parsedAmount = /^\d+$/.test(amount.trim()) ? Number(amount) : null;
  const hp = (sign: 1 | -1) => {
    if (parsedAmount === null || parsedAmount === 0) return;
    setAmount("");
    void run(
      () => applyHpChange({ combatantId: c._id, amount: sign * parsedAmount }),
      sign > 0 ? "Could not apply damage." : "Could not heal."
    );
  };

  const exhaustion = exhaustionLevel(c.conditions);
  const named = c.conditions.filter((x) => !x.startsWith("Exhaustion"));
  const write = (next: string[]) =>
    run(
      () => setConditions({ combatantId: c._id, conditions: next }),
      "Could not update conditions."
    );
  const pct = c.maxHp > 0 ? Math.max(0, Math.min(100, (c.currentHp / c.maxHp) * 100)) : 0;
  const hpColor =
    c.currentHp <= 0
      ? "var(--down)"
      : c.currentHp <= c.maxHp / 2
        ? "var(--bloodied)"
        : c.currentHp < c.maxHp
          ? "var(--injured)"
          : "var(--healthy)";

  return (
    <tr className={[active ? "active" : "", c.dead ? "dead" : ""].join(" ").trim()}>
      <td>
        <NumberCell
          key={c.initiative}
          value={c.initiative}
          label={`Initiative for ${c.name}`}
          allowNegative
          disabled={ended}
          onCommit={(n) =>
            n !== null &&
            run(
              () => setInitiative({ combatantId: c._id, initiative: n }),
              "Could not set initiative."
            )
          }
        />
      </td>
      <td>
        <Portrait src={combatantPortrait(c)} name={c.name} />
      </td>
      <td>
        <div className="combat-name">
          {active && <span className="combat-turn-mark">▶</span>}
          {c.name}
        </div>
        <div className="combat-sub muted">
          {KIND_LABEL[c.kind]}
          {c.hidden && " · hidden from players"}
        </div>
      </td>
      <td className="num">{c.ac ?? "—"}</td>
      <td className="num">{c.maxHp}</td>
      <td>
        <div className="combat-hp">
          <span className="num">
            {c.currentHp}
            {c.tempHp > 0 && <span className="combat-temp"> +{c.tempHp}</span>}
          </span>
          <div className="hp-bar">
            <div className="fill" style={{ width: `${pct}%`, background: hpColor }} />
          </div>
        </div>
      </td>
      <td>
        <form
          className="combat-hp-form"
          onSubmit={(e) => {
            e.preventDefault();
            hp(1);
          }}
        >
          <input
            className="detail-input combat-num"
            inputMode="numeric"
            placeholder="0"
            value={amount}
            disabled={ended}
            aria-label={`Damage or healing for ${c.name}`}
            onChange={(e) => setAmount(e.target.value.replace(/[^\d]/g, ""))}
          />
          <button
            type="submit"
            className="npc-btn combat-dmg"
            disabled={ended || !parsedAmount}
          >
            Damage
          </button>
          <button
            type="button"
            className="npc-btn combat-heal"
            disabled={ended || !parsedAmount}
            onClick={() => hp(-1)}
          >
            Heal
          </button>
          <button
            type="button"
            className="npc-btn"
            title="Set temporary HP to this amount"
            disabled={ended || parsedAmount === null}
            onClick={() => {
              if (parsedAmount === null) return;
              setAmount("");
              void run(
                () => setTempHp({ combatantId: c._id, tempHp: parsedAmount }),
                "Could not set temporary HP."
              );
            }}
          >
            Temp
          </button>
        </form>
      </td>
      <td>
        <div className="combat-conditions">
          {named.map((x) => (
            <span key={x} className="chip combat-chip">
              {x}
              {!ended && (
                <button
                  type="button"
                  className="text-button"
                  aria-label={`Remove ${x}`}
                  onClick={() => write(c.conditions.filter((y) => y !== x))}
                >
                  ×
                </button>
              )}
            </span>
          ))}
          {!ended && (
            <select
              className="detail-input combat-cond-select"
              value=""
              aria-label={`Add a condition to ${c.name}`}
              onChange={(e) => {
                if (e.target.value) write([...c.conditions, e.target.value]);
              }}
            >
              <option value="">+ Condition</option>
              {CONDITIONS.filter(
                (x) => x !== "Exhaustion" && !named.includes(x)
              ).map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
            </select>
          )}
          <select
            className={`detail-input combat-cond-select${exhaustion ? " on" : ""}`}
            value={exhaustion}
            disabled={ended}
            aria-label={`Exhaustion level for ${c.name}`}
            onChange={(e) => {
              const level = Number(e.target.value);
              write([...named, ...(level > 0 ? [exhaustionLabel(level)] : [])]);
            }}
          >
            <option value={0}>Exhaustion –</option>
            {Array.from({ length: EXHAUSTION_MAX }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                Exhaustion {n}
              </option>
            ))}
          </select>
        </div>
      </td>
      <td>
        <div className="combat-row-actions">
          {c.dead ? (
            <button
              type="button"
              className="npc-btn"
              disabled={ended}
              title="Move back into the turn order (at least 1 HP)"
              onClick={() =>
                run(
                  () => setDead({ combatantId: c._id, dead: false }),
                  "Could not revive."
                )
              }
            >
              Revive
            </button>
          ) : (
            <button
              type="button"
              className="text-button"
              disabled={ended}
              title={c.hidden ? "Reveal to players" : "Hide from players"}
              onClick={() =>
                run(
                  () => updateCombatant({ combatantId: c._id, hidden: !c.hidden }),
                  "Could not change visibility."
                )
              }
            >
              {c.hidden ? "Reveal" : "Hide"}
            </button>
          )}
          <button
            type="button"
            className="text-button combat-x"
            disabled={ended}
            aria-label={`Remove ${c.name}`}
            onClick={() => {
              if (window.confirm(`Remove ${c.name} from the encounter?`)) {
                void run(
                  () => removeCombatant({ combatantId: c._id }),
                  "Could not remove."
                );
              }
            }}
          >
            ×
          </button>
        </div>
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------
// Adding combatants
// ---------------------------------------------------------------------

type MonsterHit = {
  _id: string;
  name: string;
  image: string | null;
  cr: number | null;
  ac: number | null;
  hp: number | null;
};

/**
 * One form for every source: a party member, a campaign NPC, a monster
 * from the Lookup library, or a name typed from scratch. Picking a
 * source fills the fields; the GM can still change any of them.
 */
function AddCombatantForm({
  campaignId,
  encounterId,
  rows,
  requireInitiative,
}: {
  campaignId: Id<"campaigns">;
  encounterId: Id<"encounters">;
  rows: DmRow[];
  requireInitiative: boolean;
}) {
  const addCombatant = useMutation(api.combat.addCombatant);
  const characters = useQuery(api.campaigns.listCharacters, { campaignId });
  const npcs = useQuery(api.npcs.listForCampaign, { campaignId });

  const [kind, setKind] = useState<Kind>("monster");
  const [characterId, setCharacterId] = useState<Id<"characters"> | "">("");
  const [npcId, setNpcId] = useState<Id<"npcs"> | "">("");
  const [monsterQuery, setMonsterQuery] = useState("");
  const [portraitPath, setPortraitPath] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [maxHp, setMaxHp] = useState("");
  const [ac, setAc] = useState("");
  const [initiative, setInitiative] = useState("");
  const [count, setCount] = useState("1");
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const monsters = useQuery(api.lookup.indexMonsters, kind === "monster" ? {} : "skip");
  const monsterHits = useMemo<MonsterHit[]>(() => {
    const q = monsterQuery.trim().toLowerCase();
    if (!q || !monsters) return [];
    const starts: MonsterHit[] = [];
    const contains: MonsterHit[] = [];
    for (const m of monsters.rows) {
      const n = m.name.toLowerCase();
      if (n === name.toLowerCase() && n === q) return [];
      if (n.startsWith(q)) starts.push(m);
      else if (n.includes(q)) contains.push(m);
      if (starts.length >= 8) break;
    }
    return [...starts, ...contains].slice(0, 8);
  }, [monsterQuery, monsters, name]);

  const activeCharacters = (characters ?? []).filter((c) => c.active);
  const inEncounter = new Set(rows.map((r) => r.characterId).filter(Boolean));
  const partyLeft = activeCharacters.filter((c) => !inEncounter.has(c._id));

  const reset = () => {
    setCharacterId("");
    setNpcId("");
    setMonsterQuery("");
    setPortraitPath(null);
    setName("");
    setMaxHp("");
    setAc("");
    setInitiative("");
    setCount("1");
    setHidden(false);
  };

  const pickKind = (k: Kind) => {
    reset();
    setKind(k);
  };

  const pickCharacter = (id: string) => {
    setCharacterId(id as Id<"characters"> | "");
    const ch = activeCharacters.find((c) => c._id === id);
    if (ch) {
      setName(ch.name);
      setMaxHp(String(ch.maxHp));
      setAc(ch.ac !== undefined ? String(ch.ac) : "");
    }
  };

  const pickNpc = (id: string) => {
    setNpcId(id as Id<"npcs"> | "");
    const npc = (npcs?.npcs ?? []).find((n) => n._id === id);
    if (npc) setName(npc.name);
  };

  const pickMonster = (m: MonsterHit) => {
    setMonsterQuery(m.name);
    setName(m.name);
    setMaxHp(m.hp !== null ? String(m.hp) : "");
    setAc(m.ac !== null ? String(m.ac) : "");
    setPortraitPath(m.image);
  };

  /** "Goblin 3", carrying on from any goblins already in the fight. */
  const numberedNames = (base: string, n: number): string[] => {
    if (n <= 1) return [base];
    const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} (\\d+)$`);
    const taken = rows
      .map((r) => re.exec(r.name)?.[1])
      .filter(Boolean)
      .map(Number);
    const start = taken.length ? Math.max(...taken) + 1 : 1;
    return Array.from({ length: n }, (_, i) => `${base} ${start + i}`);
  };

  const submit = async () => {
    setError(null);
    const trimmed = name.trim();
    if (!trimmed) return setError("Give the combatant a name.");
    const hpN = Number(maxHp);
    if (!/^\d+$/.test(maxHp.trim()) || hpN < 1) {
      return setError("Max HP must be a whole number of at least 1.");
    }
    const acN = ac.trim() === "" ? undefined : Number(ac);
    if (acN !== undefined && !/^\d+$/.test(ac.trim())) {
      return setError("AC must be a whole number.");
    }
    const initN = initiative.trim() === "" ? undefined : Number(initiative);
    if (initN !== undefined && !/^-?\d+$/.test(initiative.trim())) {
      return setError("Initiative must be a whole number.");
    }
    if (initN === undefined && requireInitiative) {
      return setError("Enter an initiative to join a fight in progress.");
    }
    const n = kind === "pc" ? 1 : Math.max(1, Math.min(20, Number(count) || 1));

    setBusy(true);
    try {
      for (const each of numberedNames(trimmed, n)) {
        await addCombatant({
          encounterId,
          name: each,
          kind,
          characterId: kind === "pc" && characterId ? characterId : undefined,
          npcId: kind === "npc" && npcId ? npcId : undefined,
          portraitPath: kind === "monster" && portraitPath ? portraitPath : undefined,
          maxHp: hpN,
          ac: acN,
          initiative: initN,
          hidden,
        });
      }
      reset();
    } catch (e) {
      setError(errorText(e, "Could not add the combatant."));
    } finally {
      setBusy(false);
    }
  };

  const addParty = async () => {
    setError(null);
    setBusy(true);
    try {
      for (const ch of partyLeft) {
        await addCombatant({
          encounterId,
          name: ch.name,
          kind: "pc",
          characterId: ch._id,
          maxHp: Math.max(1, ch.maxHp),
          ac: ch.ac,
          hidden: false,
        });
      }
    } catch (e) {
      setError(errorText(e, "Could not add the party."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="combat-add">
      <div className="combat-kind-tabs" role="tablist">
        {(["pc", "npc", "monster"] as const).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={kind === k}
            className={`npc-btn${kind === k ? " on" : ""}`}
            onClick={() => pickKind(k)}
          >
            {KIND_LABEL[k]}
          </button>
        ))}
        {partyLeft.length > 0 && !requireInitiative && (
          <button
            type="button"
            className="npc-btn combat-party"
            disabled={busy}
            onClick={addParty}
          >
            Add whole party ({partyLeft.length})
          </button>
        )}
      </div>

      <form
        className="combat-add-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {kind === "pc" && (
          <label className="combat-field wide">
            <span>Character</span>
            <select
              className="detail-input"
              value={characterId}
              onChange={(e) => pickCharacter(e.target.value)}
            >
              <option value="">— Custom —</option>
              {activeCharacters.map((ch) => (
                <option key={ch._id} value={ch._id} disabled={inEncounter.has(ch._id)}>
                  {ch.name}
                  {ch.playerName ? ` (${ch.playerName})` : ""}
                </option>
              ))}
            </select>
          </label>
        )}
        {kind === "npc" && (
          <label className="combat-field wide">
            <span>NPC</span>
            <select
              className="detail-input"
              value={npcId}
              onChange={(e) => pickNpc(e.target.value)}
            >
              <option value="">— Custom —</option>
              {(npcs?.npcs ?? []).map((n) => (
                <option key={n._id} value={n._id}>
                  {n.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {kind === "monster" && (
          <label className="combat-field wide combat-monster-search">
            <span>Monster (from Lookup)</span>
            <input
              className="detail-input"
              placeholder={monsters === undefined ? "Loading monsters…" : "Search, e.g. goblin"}
              value={monsterQuery}
              onChange={(e) => {
                setMonsterQuery(e.target.value);
                setPortraitPath(null);
              }}
            />
            {monsterHits.length > 0 && (
              <ul className="combat-monster-hits">
                {monsterHits.map((m) => (
                  <li key={m._id}>
                    <button type="button" onClick={() => pickMonster(m)}>
                      <span>{m.name}</span>
                      <span className="muted">
                        {m.cr !== null ? `CR ${formatCr(m.cr)}` : ""}
                        {m.hp !== null ? ` · ${m.hp} HP` : ""}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </label>
        )}

        <label className="combat-field wide">
          <span>Name</span>
          <input
            className="detail-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="combat-field">
          <span>Max HP</span>
          <input
            className="detail-input"
            inputMode="numeric"
            value={maxHp}
            onChange={(e) => setMaxHp(e.target.value)}
          />
        </label>
        <label className="combat-field">
          <span>AC</span>
          <input
            className="detail-input"
            inputMode="numeric"
            value={ac}
            onChange={(e) => setAc(e.target.value)}
          />
        </label>
        <label className="combat-field">
          <span>Initiative{requireInitiative ? "" : " (optional)"}</span>
          <input
            className="detail-input"
            inputMode="numeric"
            value={initiative}
            onChange={(e) => setInitiative(e.target.value)}
          />
        </label>
        {kind !== "pc" && (
          <label className="combat-field">
            <span>How many</span>
            <input
              className="detail-input"
              type="number"
              min={1}
              max={20}
              value={count}
              onChange={(e) => setCount(e.target.value)}
            />
          </label>
        )}
        <label className="combat-field check">
          <input
            type="checkbox"
            checked={hidden}
            onChange={(e) => setHidden(e.target.checked)}
          />
          <span>Hidden from players</span>
        </label>
        <button type="submit" className="npc-btn primary" disabled={busy}>
          Add
        </button>
      </form>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------
// Inline cells: edit locally, save on blur or Enter
// ---------------------------------------------------------------------

function NumberCell({
  value,
  label,
  onCommit,
  allowNegative = false,
  disabled = false,
}: {
  value: number | null;
  label: string;
  onCommit: (n: number | null) => unknown;
  allowNegative?: boolean;
  disabled?: boolean;
}) {
  const [text, setText] = useState(value === null ? "" : String(value));
  const commit = () => {
    const t = text.trim();
    const n = t === "" ? null : Number(t);
    const ok = t === "" || (allowNegative ? /^-?\d+$/ : /^\d+$/).test(t);
    if (!ok) {
      setText(value === null ? "" : String(value));
      return;
    }
    if (n !== value) void onCommit(n);
  };
  return (
    <input
      className="detail-input combat-num"
      inputMode="numeric"
      aria-label={label}
      value={text}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

function TextCell({
  value,
  label,
  onCommit,
}: {
  value: string;
  label: string;
  onCommit: (s: string) => unknown;
}) {
  const [text, setText] = useState(value);
  return (
    <input
      className="detail-input"
      aria-label={label}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        const t = text.trim();
        if (!t) setText(value);
        else if (t !== value) void onCommit(t);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
    />
  );
}
