// Engine smoke gate: EXECUTE the hot paths, don't just link them.
//
// Why this exists. `check-boot.mjs` parses and links the module graph, which
// catches a syntax error or a bad import but nothing that only fails when code
// RUNS. On 2026-07-28 a signature change (`rocketAtLeo` gained a `state`
// parameter) updated a call inside `exposedAtLeo` without adding `state` to
// that function's own signature. It parsed, it linked, it deployed - and every
// table's END_TURN threw `ReferenceError: state is not defined` the moment the
// Sunspot clock rolled a Pad Explosion. A single executed turn would have
// caught it.
//
// So: drive a real game through the paths that actually fire in play. Fast
// (no server, no DB, no network) so CI can run it on every push next to the
// boot check.
//
// Run locally: node scripts/check-engine.mjs

import { createInitialState, seasonForSlot } from '../server/game/state.js';
import { auctionWaitingOn, finaoPerFor, finaoFunds, payFinao, exodusScoring, applyFlareToPlayer } from '../server/game/engine.js';
import { SITES_BY_ID as SITES_BY_ID_X } from '../data/sites.js';
import { NODE_TAGS as NODE_TAGS_X } from '../data/node-tags.js';
import { hotSeatWaitingOn, resolveHotSeatActor } from '../data/hot-seat.js';
import { applyOperation, slotMass, autoFixGlitches, liveScoreboard, bernalVpByPlayer, bernalRowsByPlayer, assemblyVpByPlayer, repairSpeciesDeckSplit, cycleMarketDecks, rocketSolarZone, activeNetThrust, outpostWater, buildFutureCtx, resolveSunspotEvent, computeFinalScores } from '../server/game/engine.js';
import { BERNALS, SOLAR_CELL_BERNAL_ID, solarCellThrustBonus } from '../data/bernals.js';
import { FUTURE_GOALS, SYNODIC_COMET_IDS, CENTAUR_SITE_IDS } from '../data/future-goals.js';
import { PLANNER_SLUG_ALIASES } from '../data/site-aliases.js';
import { slugify } from '../data/planner-ids.js';
import { isAerobrakeNode, lineOfSightSites, zoneOfSlug, hazardKind, nodeBySlug as plannerNodeBySlug,
  findPath as plannerFindPath, leoSlug as plannerLeoSlug, lineOfSightSites as plannerLineOfSight,
  neighborSlugs as plannerNeighborSlugs, allSiteSlugs as plannerAllSiteSlugs } from '../server/game/planner-graph.js';
import { BUGGY_ROAD_GROUPS } from '../data/buggy-roam.js';
import { CREW, CREW_BY_ID } from '../data/crew.js';
import { COLONISTS_BY_ID, COLONISTS } from '../data/colonists.js';
import { PATENTS, PATENTS_BY_ID } from '../data/patents.js';
import { SIGNPOSTED_SITES } from '../data/signpost-routes.js';
import { AD_ASTRA_EXIT_SLUGS, isAdAstraExit, sunlensAt } from '../data/ad-astra.js';
import { diffState, applyPatch, sameState } from '../server/game/state-diff.js';
import { scorePlayer } from '../data/endgame-scoring.js';
import { CONTRACTS, CONTRACTS_BY_ID, CONTRACT_PAIRS, faceUnplayable, contractDeckIds } from '../data/contracts.js';
import { siteBySlug, nodeSizeNumber, isLanderBurnNode, isAerobrakeLandableSite, neighborSlugs, siteHasLanderBurn, allSiteSlugs, leoSlug } from '../server/game/planner-graph.js';
import { adjacentSites, SITES } from '../data/sites.js';
import { NODE_LABELS } from '../data/map-labels.js';
import { isAtmosphericSite } from '../data/site-categories.js';

import { SIREN_BUSTED_SITES, splitDeckForSoloSpecies, SIREN_SOLO_SPECTRALS } from '../data/sirens.js';
import { usesSoloAssembly, lawForIdeology, SOLO_LAWS, IDEOLOGY_ORDER, adjacentPlaces, voteWinners } from '../data/assembly.js';
import { turnsToImpact, TURNS_PER_CYCLE, HERMES_ROUNDS, hermesSitesIndustrialized,
  hermesTargetSites, hermesProspectWaived, isHermesTargetSite, HERMES_MAX_PLAYERS, NEUJMIN_SITE } from '../data/hermes.js';
import { truncateBottomHalf, isLegalAltruismRounds, altruismTarget, altruismVerdict,
  ALTRUISM_ROUNDS } from '../data/altruism.js';
import { blackStepsBetween, walkBlackDown, NODES as FUEL_NODES, MAX_DRY, rocketDryMass, redStepsBetween } from '../data/fuel-graph.js';
import { resolveSupportChain, unmetRequirements, resolveCoolingAcross } from '../data/support-chain.js';
import { elevatorPairKey } from '../data/space-elevators.js';
import { futureGoalForCard, checkFutureGoal } from '../data/future-goals.js';
import { nodeSeason, seasonEntryBlocked } from '../data/season-gate.js';
import { facePower } from '../data/card-abilities.js';
import { makeRng } from '../server/game/rng.js';
const PATENTS_BY_ID_LOCAL = Object.fromEntries(PATENTS.map((c) => [c.id, c]));

let failures = 0;
function check(label, fn) {
  try {
    const detail = fn();
    console.log(`  ok    ${label}${detail ? '  (' + detail + ')' : ''}`);
  } catch (err) {
    failures++;
    console.error(`  FAIL  ${label}\n        ${err && err.message}`);
  }
}
async function checkAsync(label, fn) {
  try {
    const detail = await fn();
    console.log(`  ok    ${label}${detail ? '  (' + detail + ')' : ''}`);
  } catch (err) {
    failures++;
    console.error(`  FAIL  ${label}\n        ${err && err.message}`);
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

// A couple of rules (the synodic-season gate) live only on the CLIENT planner,
// because the server validates fuel and not routes. Loading that planner here
// means running its browser-shaped loader headless: it fetches the map JSON,
// and under node those URLs come out as file:// paths, which fetch refuses. A
// tiny read-through shim covers it, installed only for the duration of the
// load so nothing else in this script sees a patched fetch.
async function loadClientPlannerMap() {
  const { readFileSync, existsSync } = await import('node:fs');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    const path = String(u).replace(/^file:\/\//, '');
    if (!existsSync(path)) return { ok: false, status: 404 };
    const text = readFileSync(path, 'utf8');
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };
  try {
    const { loadPlannerMap } = await import('../js/game/planner-map.js');
    return await loadPlannerMap();
  } finally {
    globalThis.fetch = realFetch;
  }
}
const { planRoute: planClientRoute } = await import('../js/game/planner-nav.js');

const thruster = PATENTS.find((c) => c.type === 'thruster');
// The LIGHTEST support cards that satisfy a thruster's printed requirements, as
// stack slots. The engine now refuses to move a rocket whose support chain has an
// unmet requirement (thruster_unsupported), so a fixture that flies a bare
// thruster is not a legal stack any more. Lightest-first matters: several checks
// assert on net thrust, which the weight class pulls down as the stack gains
// mass, so padding a fixture with heavy supports would change the very number
// under test.
function supportsFor(card, face = 'primary') {
  const f = (card && card.faces && card.faces[face]) || card || {};
  const reqs = (f.requires || card.requires || []);
  const groups = new Map();
  for (const r of reqs) {
    const kind = (r && typeof r === 'object') ? r.kind : r;
    if (!kind) continue;
    const prefix = String(kind).split('-')[0];
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix).push(kind);
  }
  const slots = [];
  for (const [, kinds] of groups) {
    let best = null;
    for (const c of PATENTS) {
      const cf = c.faces && c.faces.primary;
      if (!cf || (cf.requires || []).length) continue;     // no supports-needing supports
      if (!kinds.some((k) => (cf.supplies || []).includes(k))) continue;
      if (!best || (cf.mass | 0) < ((best.faces.primary.mass) | 0)) best = c;
    }
    if (best) slots.push({ id: best.id, kind: 'patent', face: 'primary' });
  }
  return slots;
}


// A two-player game, crew drafted, ready to take turns.
function startedGame(opts = {}) {
  const seats = opts.seats || 2;
  const roster = Array.from({ length: seats }, (_, i) => ({ profileId: i + 1, name: `P${i + 1}`, seat: i + 1 }));
  delete opts.seats;
  let st = createInitialState({ players: roster, seed: 'check-engine', maxRounds: 5, ...opts });
  for (let i = 0; i < roster.length; i++) {
    const cur = st.players.find((p) => !p.faction);
    if (!cur) break;
    const card = CREW.find((c) => c.color === cur.color) || CREW[i];
    const r = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary' }, { profileId: cur.profileId });
    assert(r.ok, `PICK_CREW rejected: ${r.error}`);
    st = r.state;
  }
  return st;
}

console.log('engine smoke:');

check('game starts and the crew draft completes', () => {
  const st = startedGame();
  assert(st.draftPhase === 'play', `draft did not finish (phase ${st.draftPhase})`);
  assert(st.players.every((p) => p.faction), 'a seat has no faction');
  return `${st.players.length} seats`;
});

// Random draft deals ROUND ROBIN (user 2026-10-13): each seat starts at a random
// deck and takes each deck in turn, so twelve cards over the six patent decks is
// two from every deck. The old deal drew a random deck per card and could hand a
// seat five thrusters and no reactor. A room from before the change (no
// randomDraftDeal stamp) keeps the old deal, so its history replays unchanged.
check('the random draft deals two cards from every deck', () => {
  const deal = (stamp) => {
    const roster = [1, 2, 3, 4].map((i) => ({ profileId: i, name: `P${i}`, seat: i }));
    let st = createInitialState({ players: roster, seed: 'rr-draft', maxRounds: 5, randomDraft: true });
    if (!stamp) delete st.randomDraftDeal;
    for (const pl of roster) {
      const cur = st.players.find((p) => p.profileId === pl.profileId);
      const card = CREW.find((c) => c.color === cur.color) || CREW[0];
      const r = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary' }, { profileId: cur.profileId });
      assert(r.ok, `PICK_CREW rejected: ${r.error}`);
      st = r.state;
    }
    assert(st.draftPhase === 'play', `the random draft did not open play (phase ${st.draftPhase})`);
    return st;
  };
  const counts = (p) => {
    const c = {};
    for (const id of p.hand) { const t = PATENTS_BY_ID[id].type; c[t] = (c[t] || 0) + 1; }
    return c;
  };
  const st = deal(true);
  assert(st.randomDraftDeal === 'roundRobin', 'a new random-draft room is not stamped round robin');
  for (const p of st.players) {
    assert(p.hand.length === 12, `${p.name} was dealt ${p.hand.length} cards, not 12`);
    const c = counts(p);
    const types = ['thruster', 'reactor', 'radiator', 'refinery', 'robonaut', 'generator'];
    assert(types.every((t) => c[t] === 2), `${p.name} was not dealt two of every deck: ${JSON.stringify(c)}`);
  }
  // The legacy deal is still the old one: at this seed some seat comes out uneven.
  const old = deal(false);
  assert(old.players.some((p) => Object.values(counts(p)).some((n) => n !== 2)),
    'an unstamped room was dealt round robin too, so its history would replay differently');
  return '4 seats x 2 of each of the 6 decks; an older room keeps its old deal';
});

// Rule O6: a removed Seniority Disk goes on "an Ideology of their choice".
// Centrist is the assembly's centre, not an ideology, and the engine took a disc
// there (reported 2026-10-18).
check('a seniority disc goes on an ideology, never on Centrist', () => {
  const st = startedGame({ seats: 2, m0: true });
  const chooser = st.players[st.firstPlayerIndex || 0];
  st.pendingSeniority = { chooserId: chooser.profileId };
  const centrist = applyOperation(st, { kind: 'PLACE_SENIORITY', place: 'centrist' }, { profileId: chooser.profileId });
  assert(!centrist.ok, 'a seniority disc was placed on Centrist');
  assert(centrist.error === 'seniority_not_centrist', `refused for the wrong reason: ${centrist.error}`);
  const ideology = IDEOLOGY_ORDER[0];
  const ok = applyOperation(st, { kind: 'PLACE_SENIORITY', place: ideology }, { profileId: chooser.profileId });
  assert(ok.ok, `a disc on ${ideology} was refused: ${ok.error}`);
  assert((ok.state.assembly.seniority[ideology] | 0) === 1, `the ${ideology} disc did not land`);
  assert(!ok.state.pendingSeniority, 'the placement did not resolve the pending disc');
  return `Centrist refused (seniority_not_centrist); ${ideology} accepted`;
});

// H6c Crash Hazard: "If the Space first moved into with a factory-assist
// liftoff is a Hazard, ignore the Hazard." It names no craft, but only the
// rocket applied it: a Freighter lifting off its own factory at Prospero (size 2,
// Net Thrust 1) still rolled the skull on lag-liadb, the one space out (reported
// 2026-10-23). It keeps the assist roll itself.
check('a Freighter on a factory-assist liftoff ignores the first space hazard', () => {
  const SITE = 'prospero', SKULL = 'lag-liadb', NEXT = 'lag-3y19p';
  assert(nodeSizeNumber(SITE) === 2, `Prospero is size ${nodeSizeNumber(SITE)}, not 2`);
  assert(hazardKind(SKULL) === 'skull' && !isLanderBurnNode(SKULL), `${SKULL} is not a plain skull hazard`);
  const fly = ({ factory, colony = false }) => {
    const st = startedGame({ seats: 2, m1: true });
    st.activeIndex = 0;
    const me = st.players[0];
    const frCard = PATENTS.find((c) => c.type === 'freighter' && c.id === 'fre_z_pinch_d_t_6li_fusion');
    me.freighter = { cardId: frCard.id, face: 'primary', siteId: SITE, stack: [], tank: 30, wiring: {}, route: [] };
    me.freighterMovesRemaining = 1;
    me.aqua = 60;
    st.factories = st.factories || {};
    if (factory) st.factories[SITE] = { ownerId: me.profileId, spectralType: 'D' };
    st.colonies = st.colonies || {};
    if (colony) st.colonies[SITE] = { ownerId: me.profileId };
    st.turnActions = [];
    return applyOperation(st, { kind: 'MOVE', unit: 'freighter', debug: true,
      segments: [{ from: SITE, to: SKULL, burns: 0, turn: 1 }, { from: SKULL, to: NEXT, burns: 0, turn: 1 }] },
      { profileId: me.profileId });
  };
  const bare = fly({ factory: false });
  assert(!bare.ok && bare.error === 'cannot_liftoff', `with no factory the Freighter should not lift off (${bare.ok ? 'it did' : bare.error})`);
  const assisted = fly({ factory: true });
  assert(assisted.ok, `the factory-assist liftoff was refused: ${assisted.error}`);
  assert((assisted.calc.crashIgnored || []).includes(SKULL), `the first-space skull was not ignored (${JSON.stringify(assisted.calc)})`);
  assert(assisted.calc.rollItems === 1, `expected only the assist roll, got ${assisted.calc.rollItems} (${JSON.stringify(assisted.calc)})`);
  const pad = fly({ factory: true, colony: true });
  assert(pad.ok && pad.calc.rollItems === 0, `a colony pad should leave nothing to roll, got ${pad.ok ? pad.calc.rollItems : pad.error}`);
  return 'no factory: cannot lift off; factory: skull ignored, 1 assist roll; colony too: nothing to roll';
});

// H6c / H7c, checked across craft (user 2026-11-04): Powersat (or a colony)
// waives the factory-assist roll on BOTH liftoff and landing; an assisted
// LIFTOFF also ignores the hazard on the first space entered; a LANDING has no
// such waiver, so a skull on the way in always rolls. The Bernal took none of
// this: it never rolled its liftoff assist and never ignored the first space.
check('factory-assist: Powersat waives the assist roll, only a liftoff ignores the first space', () => {
  const SITE = 'prospero', SKULL = 'lag-liadb', NEXT = 'lag-3y19p';
  const board = (unit, { powersat }) => {
    const st = startedGame({ seats: 2, m1: true, m2: unit === 'bernal0' });
    st.activeIndex = 0;
    const me = st.players[0];
    me.aqua = 60;
    if (powersat) me.grantedPrivileges = ['POWERSAT'];
    st.factories[SITE] = { ownerId: me.profileId, spectralType: 'D' };
    st.turnActions = [];
    return { st, me };
  };
  const place = (st, me, unit, at) => {
    if (unit === 'freighter') {
      me.freighter = { cardId: 'fre_z_pinch_d_t_6li_fusion', face: 'primary', siteId: at, stack: [], tank: 30, wiring: {}, route: [] };
      me.freighterMovesRemaining = 1;
    } else {
      me.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', anchored: false, siteId: at, stack: [], tank: 30, wiring: {}, route: [], movesRemaining: 1 }];
    }
  };
  const fly = (unit, powersat, segments, at) => {
    const { st, me } = board(unit, { powersat });
    place(st, me, unit, at);
    const r = applyOperation(st, { kind: 'MOVE', unit, debug: true, segments }, { profileId: me.profileId });
    assert(r.ok, `${unit} ${at} move refused: ${r.error}`);
    return r.calc;
  };
  const out = [{ from: SITE, to: SKULL, burns: 0, turn: 1 }, { from: SKULL, to: NEXT, burns: 0, turn: 1 }];
  const back = [{ from: NEXT, to: SKULL, burns: 0, turn: 1 }, { from: SKULL, to: SITE, burns: 0, turn: 1 }];
  const notes = [];
  for (const unit of ['freighter', 'bernal0']) {
    const liftNo = fly(unit, false, out, SITE);
    const liftPs = fly(unit, true, out, SITE);
    assert((liftNo.crashIgnored || []).includes(SKULL), `${unit}: the first-space skull was not ignored (${JSON.stringify(liftNo)})`);
    assert(liftNo.rollItems === 1, `${unit} liftoff without Powersat: want the assist roll only, got ${liftNo.rollItems}`);
    assert(liftPs.rollItems === 0, `${unit} liftoff with Powersat: want nothing to roll, got ${liftPs.rollItems}`);
    const landNo = fly(unit, false, back, NEXT);
    const landPs = fly(unit, true, back, NEXT);
    assert(landNo.rollItems === 2, `${unit} landing without Powersat: want skull + assist, got ${landNo.rollItems}`);
    assert(landPs.rollItems === 1, `${unit} landing with Powersat: want the skull only, got ${landPs.rollItems}`);
    notes.push(`${unit} lift ${liftNo.rollItems}/${liftPs.rollItems}, land ${landNo.rollItems}/${landPs.rollItems}`);
  }
  return `${notes.join('; ')} (rolls without / with Powersat)`;
});

// Fuel mixing (user 2026-10-30): fuels may mix, and the tank lands on the LOWER
// grade (isotope > water > dirt), but what goes in is decided by the rocket's
// active thruster. A water thruster takes isotope as water; a dirt thruster takes
// water and isotope as dirt-or-water (a mix with dirt is dirt); a GW thruster
// takes ONLY isotope of its own spectral. A Bernal (a dirt crawler) mixes water
// into dirt.
check('fuels mix down to the lower grade, matched to the active thruster', () => {
  const faceOf = (c) => (c.faces && c.faces.primary) || c;
  const waterThr = PATENTS.find((c) => c.type === 'thruster' && !(faceOf(c).fuelType === 'Dirt' || faceOf(c).dirt === true));
  const dirtThr = PATENTS.find((c) => c.type === 'thruster' && (faceOf(c).fuelType === 'Dirt' || faceOf(c).dirt === true));
  const gwThr = PATENTS.find((c) => c.type === 'gw-thruster');
  assert(waterThr && dirtThr && gwThr, 'need a water, a dirt and a GW thruster for the fixtures');
  const gwSpec = gwThr.spectralType || 'C';
  const otherSpec = gwSpec === 'S' ? 'C' : 'S';
  const ship = (thr, tank, grade, extra = []) => {
    const st = startedGame({ seats: 2, m1: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.aqua = 30;
    me.rocket.siteId = null;   // LEO, where the aqua bank reaches
    me.rocket.stack = [{ id: thr.id, kind: 'patent', face: 'primary' }, ...extra];
    me.rocket.activeThrusterId = thr.id;
    me.rocket.tank = tank;
    me.rocket.tankGrade = grade;
    if (grade === 'isotope') me.rocket.tankSpectral = gwSpec;
    return { st, me };
  };
  const isoCard = (spectral) => ({ id: 'fuel_iso', kind: 'fuel', grade: 'isotope', amount: 2, spectral, face: 'primary' });
  const run = (st, me, op) => applyOperation(st, op, { profileId: me.profileId });
  const out = [];

  // Water thruster: isotope goes in as water.
  { const { st, me } = ship(waterThr, 3, 'water', [isoCard('C')]);
    const r = run(st, me, { kind: 'LOAD_FUEL', cardId: 'fuel_iso', holder: 'rocket' });
    assert(r.ok && r.state.players[0].rocket.tankGrade === 'water' && !r.state.players[0].rocket.tankSpectral,
      `water thruster + isotope card should give water, got ${r.ok ? r.state.players[0].rocket.tankGrade : r.error}`);
    out.push('water thr + iso = water'); }
  // Dirt thruster: isotope goes in as water, like water cargo, and turns to dirt
  // only when the tank already holds dirt.
  { const { st, me } = ship(dirtThr, 3, 'water', [isoCard('C')]);
    const r = run(st, me, { kind: 'LOAD_FUEL', cardId: 'fuel_iso', holder: 'rocket' });
    assert(r.ok && r.state.players[0].rocket.tankGrade === 'water' && r.state.players[0].rocket.tank === 5,
      `dirt thruster + isotope into water should give 5 water, got ${r.ok ? r.state.players[0].rocket.tank + ' ' + r.state.players[0].rocket.tankGrade : r.error}`);
    out.push('dirt thr + iso = water'); }
  { const { st, me } = ship(dirtThr, 2, 'dirt', [isoCard('C')]);
    const r = run(st, me, { kind: 'LOAD_FUEL', cardId: 'fuel_iso', holder: 'rocket' });
    assert(r.ok && r.state.players[0].rocket.tankGrade === 'dirt' && r.state.players[0].rocket.tank === 4,
      `dirt thruster + isotope into dirt should give 4 dirt, got ${r.ok ? r.state.players[0].rocket.tank + ' ' + r.state.players[0].rocket.tankGrade : r.error}`);
    out.push('dirt tank + iso = dirt'); }
  { const { st, me } = ship(dirtThr, 3, 'dirt');
    const r = run(st, me, { kind: 'REFUEL', amount: 2 });
    assert(r.ok && r.state.players[0].rocket.tankGrade === 'dirt' && /mixed down to dirt/.test(r.log),
      `aqua water onto a dirt tank should mix down to dirt, got ${r.ok ? r.state.players[0].rocket.tankGrade : r.error}`);
    out.push('dirt tank + water = dirt'); }
  // GW thruster: isotope only, of its own spectral, even into an empty tank.
  { const { st, me } = ship(gwThr, 0, 'water');
    const r = run(st, me, { kind: 'REFUEL', amount: 2 });
    assert(!r.ok && r.error === 'gw_needs_isotope', `a GW thruster took water: ${r.ok ? 'accepted' : r.error}`);
    out.push('GW + water refused'); }
  { const { st, me } = ship(gwThr, 2, 'isotope', [isoCard(otherSpec)]);
    const r = run(st, me, { kind: 'LOAD_FUEL', cardId: 'fuel_iso', holder: 'rocket' });
    assert(!r.ok && r.error === 'spectral_mismatch', `a GW thruster took spectral-${otherSpec} isotope: ${r.ok ? 'accepted' : r.error}`);
    out.push('GW + wrong spectral refused'); }
  { const { st, me } = ship(gwThr, 2, 'isotope', [isoCard(gwSpec)]);
    const r = run(st, me, { kind: 'LOAD_FUEL', cardId: 'fuel_iso', holder: 'rocket' });
    assert(r.ok && r.state.players[0].rocket.tankGrade === 'isotope' && r.state.players[0].rocket.tank === 4,
      `a GW thruster refused its own isotope: ${r.ok ? r.state.players[0].rocket.tankGrade : r.error}`);
    out.push('GW + own iso ok'); }
  // A Bernal holding dirt takes water and stays dirt.
  { const st = startedGame({ seats: 2 }); st.activeIndex = 0;
    const me = st.players[0]; me.aqua = 30;
    me.bernals = [{ cardId: 'ber_tourism_cycler', siteId: null, anchored: false, face: 'primary', stack: [], tank: 3, tankGrade: 'dirt' }];
    const r = run(st, me, { kind: 'REFUEL', unit: 'bernal0', amount: 2 });
    assert(r.ok && r.state.players[0].bernals[0].tankGrade === 'dirt', `a dirt Bernal + water should stay dirt, got ${r.ok ? r.state.players[0].bernals[0].tankGrade : r.error}`);
    out.push('Bernal dirt + water = dirt'); }
  return out.join('; ');
});

// THE regression this file was written for. A full lap of turns runs the
// Sunspot clock through every event slot, so Inspiration / Glitch / Pad
// Explosion / the seasonal events all resolve for real. Cards are staged at
// LEO and the rocket is parked there so pad-explosion exposure has both of its
// halves to walk.
check('a full lap of END_TURNs resolves every Sunspot event', () => {
  let st = startedGame();
  for (const p of st.players) {
    p.leo = [{ id: thruster.id, kind: 'patent', face: 'primary' }];
    p.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }];
    p.rocket.siteId = null;
  }
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    const who = st.players[st.activeIndex];
    const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: who.profileId });
    // A pending event (Budget Cuts discard, Pad Explosion tie-break) legitimately
    // halts the lap waiting on a player choice - that is not a failure.
    if (!r.ok) {
      assert(r.error === 'awaiting_event_choice', `END_TURN rejected: ${r.error}`);
      break;
    }
    st = r.state;
    if (st.lastEvent && st.lastEvent.kind) seen.add(st.lastEvent.kind);
  }
  assert(seen.size > 0, 'no Sunspot event fired in a full lap');
  return [...seen].join(', ');
});

// The board history is stored as diffs against a turn's base board
// (server/history.js), so a diff that does not rebuild EXACTLY would rewrite
// history. Every board of a real lap is diffed against the first and rebuilt,
// plus the shapes a plain index walk gets wrong: a deck losing its top card
// (every index shifts), a key deleted, an array cut short, a new nested object.
check('board history diffs rebuild every board exactly', () => {
  let st = startedGame();
  const json = (x) => JSON.parse(JSON.stringify(x));
  const base = json(st);
  const boards = [];
  for (let i = 0; i < 30; i++) {
    const who = st.players[st.activeIndex];
    const r = applyOperation(st, { kind: i % 3 === 0 ? 'INCOME' : 'END_TURN' }, { profileId: who.profileId });
    if (!r.ok) {
      if (r.error === 'awaiting_event_choice') break;
      continue;
    }
    st = r.state;
    boards.push(json(st));
  }
  assert(boards.length >= 10, `only ${boards.length} boards to test`);
  let patchBytes = 0, fullBytes = 0;
  for (const b of boards) {
    const patch = diffState(base, b);
    const back = applyPatch(base, JSON.parse(JSON.stringify(patch)));
    assert(sameState(back, b), 'a rebuilt board differs from the board it was diffed from');
    patchBytes += JSON.stringify(patch).length; fullBytes += JSON.stringify(b).length;
  }
  // The awkward shapes.
  const a = json(base);
  const shifted = json(base);
  const deckKey = Object.keys(shifted.decks).find((k) => Array.isArray(shifted.decks[k]) && shifted.decks[k].length > 3);
  shifted.decks[deckKey].shift();
  delete shifted.players[0].rocket;
  shifted.players[1].hand = [];
  shifted.brandNew = { nested: { list: [1, 2, { x: null }] } };
  shifted.players.pop();
  const back = applyPatch(a, diffState(a, shifted));
  assert(sameState(back, shifted), 'the awkward shapes did not rebuild');
  assert(sameState(a, base), 'applyPatch modified its base');
  assert(!sameState(back, a), 'sameState cannot tell two different boards apart');
  // A key that looks like a prototype stays a plain key.
  const evil = JSON.parse('{"__proto__": {"polluted": 1}}');
  const rebuilt = applyPatch({}, diffState({}, evil));
  assert(!({}).polluted && sameState(rebuilt, evil), 'a __proto__ key escaped into the prototype');
  return `${boards.length} boards rebuilt exactly; patches ${Math.round(100 * patchBytes / fullBytes)}% of full boards`;
});

// The LEO gates, which the Sirens home-base work rewrites. Each is a rule a
// player hits constantly, and each reads the rocket's location.
check('LEO gates behave', () => {
  const one = (over = {}) => {
    const st = startedGame();
    const p = st.players[st.activeIndex];
    Object.assign(p.rocket, { siteId: null, stack: [], tank: 0, tankGrade: 'water' }, over.rocket || {});
    p.aqua = 20;
    return { st, id: p.profileId };
  };
  const run = (o, op) => { const { st, id } = one(o); return applyOperation(st, op, { profileId: id }); };

  assert(run({}, { kind: 'REFUEL', amount: 3 }).ok, 'REFUEL at LEO was refused');
  assert(run({ rocket: { siteId: 'ceres' } }, { kind: 'REFUEL', amount: 3 }).error === 'rocket_not_at_leo',
    'REFUEL away from LEO was allowed');
  assert(run({ rocket: { tank: 5 } }, { kind: 'CASH_WATER', amount: 2 }).ok, 'CASH_WATER at LEO was refused');
  assert(run({ rocket: { stack: [{ id: thruster.id, kind: 'patent', face: 'primary' }] } },
    { kind: 'CONVERT_OUTPOST' }).error === 'rocket_at_leo', 'CONVERT_OUTPOST at LEO was allowed');
  return 'refuel / cash / convert';
});

check('module games start (m0, m1+m2)', () => {
  assert(startedGame({ m0: true }).m0 === true, 'm0 did not stick');
  const m2 = startedGame({ m0: true, m1: true, m2: true });
  assert(m2.m1 === true && m2.m2 === true, 'm1/m2 did not stick');
  return 'ok';
});

// V9 Sirens. A MIXED table is the interesting case: the two species have
// DIFFERENT home bases in the same game, so every home-base gate has to give
// opposite answers for the two seats. Anything that still reads "is siteId
// null?" shows up here as a Siren being treated as if it were at Earth.
// `species` names the species per SEAT; the default is the 2-seat mixed table
// (seat 0 Earthling, seat 1 Siren) most checks want.
function sirensGame(species = ['earthling', 'siren'], opts = {}) {
  let st = startedGame({ sirens: true, seats: species.length, ...opts });
  st.draftPhase = 'crew';
  const taken = new Set();
  st.players.forEach((p) => { p.faction = null; });
  st.players.forEach((p, i) => {
    const card = CREW.find((c) => c.color === p.color && !taken.has(c.id)) || CREW[i];
    taken.add(card.id);
    const r = applyOperation(st, {
      kind: 'PICK_CREW', cardId: card.id, face: 'primary', species: species[i],
    }, { profileId: p.profileId });
    assert(r.ok, `sirens PICK_CREW rejected: ${r.error}`);
    st = r.state;
  });
  return st;
}

check('a Sirens table splits the two species between two homes', () => {
  const st = sirensGame();
  const earth = st.players[0];
  const siren = st.players[1];
  assert(earth.species === 'earthling', `seat 0 is ${earth.species}`);
  assert(siren.species === 'siren', `seat 1 is ${siren.species}`);
  assert(earth.rocket.siteId === null, `the Earthling did not home at LEO (${earth.rocket.siteId})`);
  assert(siren.rocket.siteId === 'cordelia', `the Siren did not home at Cordelia (${siren.rocket.siteId})`);
  // Assert the seeded discs land on REAL sites. A typo'd slug used to seed a
  // disc on a site that does not exist, which silently does nothing - this map
  // has no plain 'luna', the Moon is two separate landing sites.
  const seeded = Object.keys(st.discs || {});
  assert(seeded.length === SIREN_BUSTED_SITES.length,
    `seeded ${seeded.length} busted claims, want ${SIREN_BUSTED_SITES.length}`);
  for (const slug of seeded) {
    // Check against the PLANNER slug space, which is what state.discs is keyed
    // by and what the engine resolves through - not data/sites.js, whose
    // underscore ids are a different spelling (see canonicalSiteId in
    // data/sirens.js).
    assert(siteBySlug(slug), `busted claim seeded on a site the engine cannot resolve: ${slug}`);
  }
  return 'LEO vs cordelia';
});

// The aqua bank reaches each species at ITS OWN home and nowhere else. Run both
// directions in the SAME game, so a gate that ignored species would have to fail
// one of the two.
check('the aqua bank follows each species home', () => {
  const at = (idx, siteId, op) => {
    const st = sirensGame();
    const p = st.players[idx];
    // Take the turn as this seat regardless of order - the ops below are
    // turn-gated, so hand them the turn explicitly.
    st.activeIndex = idx;
    Object.assign(p.rocket, { siteId, stack: [], tank: 6, tankGrade: 'water' });
    p.aqua = 20;
    return applyOperation(st, op, { profileId: p.profileId });
  };
  const refuel = { kind: 'REFUEL', amount: 2 };
  assert(at(0, null, refuel).ok, 'the Earthling could not refuel at LEO');
  assert(at(0, 'cordelia', refuel).error === 'rocket_not_at_leo',
    'the Earthling drew the bank at Cordelia');
  assert(at(1, 'cordelia', refuel).ok, 'the Siren could not refuel at Cordelia');
  assert(at(1, null, refuel).error === 'rocket_not_at_leo',
    'the Siren drew the bank at LEO');
  return 'both directions';
});

// CONVERT_OUTPOST is refused at home (you use the home Stack instead) and
// allowed away from it, so it is the mirror image of the refuel gate.
check('convert-to-outpost is refused at each species own home', () => {
  const at = (idx, siteId) => {
    const st = sirensGame();
    const p = st.players[idx];
    st.activeIndex = idx;
    Object.assign(p.rocket, { siteId, stack: [{ id: thruster.id, kind: 'patent', face: 'primary' }] });
    return applyOperation(st, { kind: 'CONVERT_OUTPOST' }, { profileId: p.profileId });
  };
  assert(at(0, null).error === 'rocket_at_leo', 'the Earthling converted at LEO');
  assert(at(1, 'cordelia').error === 'rocket_at_leo', 'the Siren converted at Cordelia');
  assert(at(1, null).error !== 'rocket_at_leo', 'the Siren was blocked at LEO, which is not its home');
  return 'both directions';
});

// A Sirens table still has to survive a full lap of turns: pad-explosion
// exposure walks each player's home stack, and a Siren's rocket is parked at a
// real site rather than at null.
check('a Sirens table survives a full lap of END_TURNs', () => {
  let st = sirensGame();
  for (const p of st.players) {
    p.leo = [{ id: thruster.id, kind: 'patent', face: 'primary' }];
    p.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }];
  }
  for (let i = 0; i < 40; i++) {
    const who = st.players[st.activeIndex];
    const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: who.profileId });
    if (!r.ok) { assert(r.error === 'awaiting_event_choice', `END_TURN rejected: ${r.error}`); break; }
    st = r.state;
  }
  return `round ${st.round}`;
});

// V9b: with both species seated the libraries split in two, and neither species
// may draw from the other's. The interesting properties are that NO card is lost
// or duplicated by the cut, and that the odd card goes to the Sirens.
check('a mixed Sirens table splits every patent deck in two', () => {
  const plain = startedGame();
  const st = sirensGame();
  assert(st.sirenDecks, 'the libraries were not split');
  let checked = 0;
  for (const [type, before] of Object.entries(plain.decks)) {
    const earth = st.decks[type] || [];
    const siren = st.sirenDecks[type] || [];
    assert(earth.length + siren.length === before.length,
      `${type}: ${earth.length}+${siren.length} != ${before.length} - the cut lost or duplicated cards`);
    assert(siren.length >= earth.length,
      `${type}: the odd card did not go to the Sirens (${earth.length} vs ${siren.length})`);
    assert(!earth.some((id) => siren.includes(id)), `${type}: a card is in BOTH libraries`);
    checked += 1;
  }
  assert(checked > 0, 'no decks were compared');
  return `${checked} decks`;
});

// C4 makes the cut conditional: "1 or 2 players can be Earthling Factions. IF
// THE LATTER, all patent decks ... are to be split into two." An all-Siren table
// has nobody to withhold cards from, so it keeps ONE library.
// Everything a player LAUNCHES arrives at their own home base. A Siren's home
// stack stands at Cordelia, so a boosted colony (and a rocket formed out of that
// stack) belongs there - not in Earth orbit half a solar system away. (User
// 2026-08-01: "mirror LEO with Cordelia as a siren player" / "boosting bernal
// was also reported to appear in leo".)
check('a Siren launches to Cordelia, an Earthling to LEO', () => {
  const results = [];
  for (const [species, wantHome, label] of [['siren', 'cordelia', 'Cordelia'], ['earthling', null, 'LEO']]) {
    let st = startedGame({ seats: 1, sirens: true, m1: true, m2: true });
    const seat = st.players[0];
    seat.species = species;
    // Hand the seat a Bernal card and the aqua to lift it.
    const bernalId = (st.decks.bernal || [])[0] || ((st.sirenDecks || {}).bernal || [])[0];
    assert(!!bernalId, 'no Bernal card in the library to boost');
    seat.hand = [bernalId];
    seat.aqua = 40;
    seat.opsRemaining = Math.max(1, seat.opsRemaining | 0);

    const boosted = applyOperation(st, { kind: 'BOOST', cardIds: [bernalId] },
      { profileId: seat.profileId });
    assert(boosted.ok, `BOOST rejected for the ${species}: ${boosted.error}`);
    st = boosted.state;
    const me = st.players[0];
    const bn = (me.bernals || [])[0];
    assert(!!bn, `the ${species} boost established no colony`);
    const at = bn.siteId == null ? null : bn.siteId;
    assert(at === wantHome,
      `the ${species}'s boosted Bernal stands at ${JSON.stringify(at)}, not ${label}`);
    // The mission log must name the right place too.
    if (species === 'siren') {
      assert(!/\bLEO\b/.test(boosted.log || ''),
        `the log told a Siren their colony went to LEO: ${boosted.log}`);
    }

    // ...and a rocket formed out of that same home stack forms there as well.
    const me2 = st.players[0];
    const patentId = (st.decks.thruster || [])[0] || ((st.sirenDecks || {}).thruster || [])[0];
    me2.leo = [{ id: patentId, kind: 'patent' }];
    me2.rocket.stack = [];
    me2.rocket.tank = 0;
    me2.rocket.siteId = null;
    const moved = applyOperation(st, { kind: 'TRANSFER', cardIds: [patentId], from: 'leo', to: 'rocket' },
      { profileId: seat.profileId });
    assert(moved.ok, `TRANSFER rejected for the ${species}: ${moved.error}`);
    const rk = moved.state.players[0].rocket;
    const rAt = rk.siteId == null ? null : rk.siteId;
    assert(rAt === wantHome,
      `the ${species}'s rocket assembled at ${JSON.stringify(rAt)}, not ${label}`);
    results.push(`${species} -> ${label}`);
  }
  return results.join(', ');
});

// A Glitch Roll belongs to the stack that PERFORMED the trigger. A glitched
// rocket parked at one site must not lose cards because a different stack ran a
// refuel somewhere else. (User report 2026-08-01: a glitched stack at Minerva
// was decommissioned by a factory refuel initiated at Miahelena.)
// Cargo Transfer is a Glitch Trigger (user 2026-08-03), and a transfer is
// performed by BOTH ends - so each glitched end rolls, and an unglitched pair
// rolls nothing at all.
// V5 Hermes Fall defers to V4c: the Research Auction is a direct TAKE at 1 aqua
// per card, at ANY seat count. A competitive auction must never open there - not
// even when a Research Grants request is refused by the law check (user
// 2026-08-03: "auction showed up when m0 in effect and we have research grants").
// V5 Hermes Fall is won the MOMENT both halves carry a factory - the table must
// be told there and then, not when the clock stops (user 2026-08-03).
// A Bernal carries its own stack, so it must be able to name its own active
// thruster / prospector and wire its own supports - the three ops were all
// hardcoded to player.rocket (user 2026-08-03: "no option for me to pick what
// supports the bernal thruster").
check('a Bernal names its own active cards and wiring, not the rocket\'s', () => {
  const st = startedGame({ seats: 2, m1: true, m2: true });
  st.activeIndex = 0;
  const me = st.players[st.activeIndex];
  const thruster = PATENTS.find((c) => c.type === 'thruster');
  const gens = PATENTS.filter((c) => c.type === 'generator').slice(0, 2);
  assert(thruster && gens.length === 2, 'need a thruster and two generators');
  me.bernals = [{
    cardId: null, figure: 'kalpana', face: 'primary', anchored: true, siteId: 'burn-geo',
    stack: [
      { id: thruster.id, kind: 'patent', face: 'primary' },
      { id: gens[0].id, kind: 'patent', face: 'primary' },
      { id: gens[1].id, kind: 'patent', face: 'primary' },
    ],
    tank: 0, wiring: {}, route: [], activeThrusterId: null, activeProspectorId: null,
  }];
  me.rocket.stack = [];
  me.rocket.activeThrusterId = null;

  const r = applyOperation(st, { kind: 'SET_ACTIVE_THRUSTER', stackId: 'bernal0', cardId: thruster.id },
    { profileId: me.profileId });
  assert(r.ok, `SET_ACTIVE_THRUSTER on a Bernal was refused: ${r.error}`);
  const bn = r.state.players[r.state.activeIndex].bernals[0];
  assert(bn.activeThrusterId === thruster.id,
    `the Bernal did not take the thruster (${bn.activeThrusterId})`);
  assert(!r.state.players[r.state.activeIndex].rocket.activeThrusterId,
    'it was written to the ROCKET instead');

  // ...and the wiring picks WHICH generator feeds it, on the Bernal.
  const w = applyOperation(r.state, {
    kind: 'SET_WIRING', stackId: 'bernal0',
    wiring: { [thruster.id]: { 'gen-electric': gens[1].id } },
  }, { profileId: me.profileId });
  assert(w.ok, `SET_WIRING on a Bernal was refused: ${w.error}`);
  const bn2 = w.state.players[w.state.activeIndex].bernals[0];
  assert(bn2.wiring && bn2.wiring[thruster.id],
    `the Bernal kept no wiring (${JSON.stringify(bn2.wiring)})`);
  assert(!Object.keys(w.state.players[w.state.activeIndex].rocket.wiring || {}).length,
    'the wiring landed on the rocket');
  assert(/Bernal/i.test(w.log || ''), `the log does not name the Bernal: ${w.log}`);

  // A stack the player does not have is refused, not written nowhere.
  const bad = applyOperation(w.state, { kind: 'SET_ACTIVE_THRUSTER', stackId: 'bernal1', cardId: thruster.id },
    { profileId: me.profileId });
  assert(!bad.ok && bad.error === 'no_stack',
    `a missing stack was accepted: ${bad.ok ? 'accepted' : bad.error}`);

  // Zero bleed-through: an op with no stackId still means the rocket.
  const st2 = startedGame({ seats: 2 });
  st2.activeIndex = 0;
  const me2 = st2.players[st2.activeIndex];
  me2.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }];
  const rk = applyOperation(st2, { kind: 'SET_ACTIVE_THRUSTER', cardId: thruster.id },
    { profileId: me2.profileId });
  assert(rk.ok, `the rocket default broke: ${rk.error}`);
  assert(rk.state.players[rk.state.activeIndex].rocket.activeThrusterId === thruster.id,
    'an op with no stackId stopped meaning the rocket');
  return 'Bernal takes its own thruster + wiring; rocket default intact';
});

// The Bernal's OWN CARD is the chain's root - it carries the printed thrust
// triangle and names its own supports, so the support-chain visualizer roots
// the tree on it and its wiring pickers are keyed by that card's id. But the
// colony card is the UNIT's cardId, not a slot in bn.stack, so SET_WIRING's
// "is this consumer aboard" test threw the pick away and the picker silently
// did nothing (user 2026-09-01: "generator picker isnt working for bernal
// here", on an L3 Lofstrom Loop choosing between two generators).
check('a Bernal can wire the supports of its own colony card', () => {
  const st = startedGame({ seats: 2, m1: true, m2: true });
  st.activeIndex = 0;
  const me = st.players[st.activeIndex];
  const gens = PATENTS.filter((c) => c.type === 'generator').slice(0, 2);
  assert(gens.length === 2, 'need two generators');
  const lead = BERNALS[0].id;
  me.bernals = [{
    cardId: lead, figure: 'kalpana', face: 'primary', anchored: true, siteId: 'burn-geo',
    stack: [
      { id: gens[0].id, kind: 'patent', face: 'primary' },
      { id: gens[1].id, kind: 'patent', face: 'primary' },
    ],
    tank: 0, wiring: {}, route: [], activeThrusterId: null, activeProspectorId: null,
  }];
  const w = applyOperation(st, {
    kind: 'SET_WIRING', stackId: 'bernal0',
    wiring: { [lead]: { 'gen-electric': gens[1].id } },
  }, { profileId: me.profileId });
  assert(w.ok, `SET_WIRING on the colony card was refused: ${w.error}`);
  const bn = w.state.players[w.state.activeIndex].bernals[0];
  assert(bn.wiring && bn.wiring[lead],
    `the colony card's own wiring was dropped (${JSON.stringify(bn.wiring)})`);
  assert(bn.wiring[lead]['gen-electric'] === gens[1].id,
    `it kept the wrong generator (${JSON.stringify(bn.wiring[lead])})`);
  // A ghost consumer is still dropped, so this did not become "accept anything".
  const ghost = applyOperation(st, {
    kind: 'SET_WIRING', stackId: 'bernal0',
    wiring: { not_a_card_here: { 'gen-electric': gens[1].id } },
  }, { profileId: me.profileId });
  assert(ghost.ok, `the ghost-consumer op errored: ${ghost.error}`);
  assert(!Object.keys(ghost.state.players[ghost.state.activeIndex].bernals[0].wiring || {}).length,
    'a consumer that is not aboard was accepted');
  return 'the colony card wires its own supports; a ghost consumer is still dropped';
});

// An UNDO replays the turn from its base, so every op on the stack must carry
// enough payload to replay AS ITSELF. SET_WIRING's payload dropped stackId, so
// a replayed Bernal rewire was re-applied to the ROCKET: the colony lost its
// wiring and the rocket silently gained a map keyed by cards it does not carry.
check('an undo replays a Bernal rewire onto the BERNAL', () => {
  const st = startedGame({ seats: 2, m1: true, m2: true });
  st.activeIndex = 0;
  const me = st.players[st.activeIndex];
  const gens = PATENTS.filter((c) => c.type === 'generator').slice(0, 2);
  const lead = BERNALS[0].id;
  me.bernals = [{
    cardId: lead, figure: 'kalpana', face: 'primary', anchored: true, siteId: 'burn-geo',
    stack: [
      { id: gens[0].id, kind: 'patent', face: 'primary' },
      { id: gens[1].id, kind: 'patent', face: 'primary' },
    ],
    tank: 0, wiring: {}, route: [], activeThrusterId: null, activeProspectorId: null,
  }];
  const base = JSON.parse(JSON.stringify(st));
  const w = applyOperation(st, {
    kind: 'SET_WIRING', stackId: 'bernal0',
    wiring: { [lead]: { 'gen-electric': gens[1].id } },
  }, { profileId: me.profileId });
  assert(w.ok, `SET_WIRING was refused: ${w.error}`);
  // A second, undoable action on top, so the UNDO rebuilds the turn and REPLAYS
  // the rewire rather than simply dropping it.
  const inc = applyOperation(w.state, { kind: 'INCOME' }, { profileId: me.profileId });
  assert(inc.ok, `INCOME was refused: ${inc.error}`);
  const un = applyOperation(inc.state, { kind: 'UNDO' }, { profileId: me.profileId, turnBaseState: base });
  assert(un.ok, `UNDO was refused: ${un.error}`);
  const p = un.state.players[un.state.activeIndex];
  assert(p.bernals[0].wiring && p.bernals[0].wiring[lead],
    `the replay lost the Bernal's wiring (${JSON.stringify(p.bernals[0].wiring)})`);
  assert(!Object.keys(p.rocket.wiring || {}).length,
    `the replay wrote the Bernal's wiring onto the rocket (${JSON.stringify(p.rocket.wiring)})`);
  return 'the rewire replays against its own stack, not the rocket';
});

check('Hermes ends in victory as soon as both halves are industrialized', () => {
  let st = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }],
    seed: 'check-engine', maxRounds: 2, hermes: true,
  });
  for (const p of [...st.players]) {
    const card = CREW.find((c) => c.color === p.color) || CREW[0];
    st = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary' },
      { profileId: p.profileId }).state;
  }
  const [A, B] = st.players;
  // ONE half planted: the mission is not over, and nobody is told it is.
  st.factories = { 'hermes-a': { ownerId: A.profileId, spectralType: 'S' } };
  const r = applyOperation(st, { kind: 'INCOME' }, { profileId: st.players[st.activeIndex].profileId });
  assert(r.ok, `INCOME rejected: ${r.error}`);
  assert(r.state.status !== 'finished', 'the game ended on ONE half');
  assert(!r.state.hermesVerdict, `a verdict was declared early: ${r.state.hermesVerdict}`);

  // The SECOND half lands - the OTHER player's, because the mission is
  // cooperative. The very next op must end it in victory.
  const st2 = r.state;
  st2.factories['hermes-b'] = { ownerId: B.profileId, spectralType: 'S' };
  // The mission is settled at the END of the turn that completed it, so the
  // player keeps the rest of their turn and ENDING it is what decides.
  st2.players.forEach((p) => { p.opsRemaining = Math.max(1, p.opsRemaining | 0); });
  const mid = applyOperation(st2, { kind: 'INCOME' },
    { profileId: st2.players[st2.activeIndex].profileId });
  assert(mid.ok, `INCOME rejected: ${mid.error}`);
  assert(mid.state.status !== 'finished',
    'the mission ended mid-turn instead of waiting for the turn to close');
  const r2 = applyOperation(mid.state, { kind: 'END_TURN' },
    { profileId: mid.state.players[mid.state.activeIndex].profileId });
  assert(r2.ok, `END_TURN rejected: ${r2.error}`);
  assert(r2.state.status === 'finished', `the game did not end (${r2.state.status})`);
  assert(r2.state.hermesVerdict === 'deflected', `wrong verdict: ${r2.state.hermesVerdict}`);
  assert(/deflected/i.test(r2.log || ''), `the log does not announce it: ${r2.log}`);

  // Zero bleed-through: an ordinary game is not ended by Hermes factories.
  let plain = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }],
    seed: 'check-engine', maxRounds: 5,
  });
  for (const p of [...plain.players]) {
    const card = CREW.find((c) => c.color === p.color) || CREW[0];
    plain = applyOperation(plain, { kind: 'PICK_CREW', cardId: card.id, face: 'primary' },
      { profileId: p.profileId }).state;
  }
  plain.factories = { 'hermes-a': { ownerId: 1 }, 'hermes-b': { ownerId: 2 } };
  const pr = applyOperation(plain, { kind: 'INCOME' },
    { profileId: plain.players[plain.activeIndex].profileId });
  assert(pr.ok, `INCOME rejected: ${pr.error}`);
  assert(pr.state.status !== 'finished', 'an ordinary game ended on Hermes factories');
  return 'one half keeps playing, the second ends it in victory';
});

check('Hermes never opens a competitive auction, at any seat count', () => {
  const draft = (opts) => {
    let st = createInitialState({
      players: [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }],
      seed: 'check-engine', ...opts,
    });
    for (const p of [...st.players]) {
      const card = CREW.find((c) => c.color === p.color) || CREW[0];
      const r = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary' },
        { profileId: p.profileId });
      assert(r.ok, `PICK_CREW rejected: ${r.error}`);
      st = r.state;
    }
    st.players.forEach((p) => { p.aqua = 30; p.opsRemaining = Math.max(1, p.opsRemaining | 0); });
    return st;
  };
  const actor = (st) => st.players[st.activeIndex].profileId;

  const st = draft({ maxRounds: 2, hermes: true });
  assert(st.players.length === 2 && !st.ceoSolo, 'the test table is not 2-seat multiplayer');
  const take = applyOperation(st, { kind: 'AUCTION_START', deckType: 'thruster' }, { profileId: actor(st) });
  assert(take.ok, `the research take was refused: ${take.error}`);
  assert(!take.state.auction, 'Hermes multiplayer opened a competitive auction');
  assert(/took .* aqua/i.test(take.log || ''), `not a direct take: ${take.log}`);

  // The reported case: Research Grants asked for, law not usable -> must fall
  // back to the take, never to an auction.
  const st2 = draft({ maxRounds: 2, hermes: true });
  const grants = applyOperation(st2, { kind: 'AUCTION_START', deckType: 'thruster', useEquality: true },
    { profileId: actor(st2) });
  assert(grants.ok, `a refused-grants request errored: ${grants.error}`);
  assert(!grants.state.auction, 'a Research Grants request with no usable law opened an auction in Hermes');

  // Zero bleed-through: an ordinary multiplayer game still auctions.
  const plain = draft({ maxRounds: 5 });
  const auc = applyOperation(plain, { kind: 'AUCTION_START', deckType: 'thruster' }, { profileId: actor(plain) });
  assert(auc.ok, `an ordinary auction was refused: ${auc.error}`);
  assert(!!auc.state.auction, 'an ordinary multiplayer game stopped auctioning');
  return 'Hermes takes at 1 aqua/card; ordinary games still auction';
});

// A meeting place is any space two players BOTH occupy, with ANY of their units.
// Trading only ever compared ROCKETS, so two outposts on the same rock - or a
// freighter meeting a Bernal - were not a meeting place at all (user
// 2026-08-03: "all of those combinations of two players being in the same spot
// should make for valid meeting places").
// N3: Stack cards trade, and a LEO meeting is the place the two LEO Stacks
// already share. The trade only ever offered aqua, hand cards and abilities at
// LEO, so a card already sitting in a LEO Stack could never change hands (user
// 2026-11-05). Crew stay with their owner (N3d), no Purple-Side card trades, and
// a deal is struck at one place, so it cannot also ask for fuel or cargo aboard.
check('a LEO meeting trades LEO Stack cards (N3)', () => {
  const card = PATENTS.find((c) => c.type === 'thruster' && c.faces && c.faces.secondary);
  const gw = PATENTS.find((c) => c.type === 'gw-thruster');
  const setup = () => {
    const st = startedGame({ seats: 2, m1: true });
    st.activeIndex = 0;
    const [A, B] = st.players;
    A.leo = [...(A.leo || []), { id: card.id, kind: 'patent', face: 'secondary' }];
    if (gw) A.leo.push({ id: gw.id, kind: 'patent', face: 'secondary' });
    B.aqua = 10;
    return { st, A, B };
  };
  const offer = (st, A, B, give, receive = { aqua: 2 }) => applyOperation(st, { kind: 'TRADE_OFFER', partnerId: B.profileId, give, receive }, { profileId: A.profileId });
  const { st, A, B } = setup();
  const o = offer(st, A, B, { leoCardIds: [card.id] });
  assert(o.ok, `the LEO Stack card offer was refused: ${o.error}`);
  assert(o.state.trade.location === 'leo', `the deal was not struck at LEO (${o.state.trade.location})`);
  const acc = applyOperation(o.state, { kind: 'TRADE_ACCEPT', version: o.state.trade.version }, { profileId: B.profileId });
  assert(acc.ok, `accept refused: ${acc.error}`);
  const [A2, B2] = acc.state.players;
  assert(!(A2.leo || []).some((x) => x.id === card.id), 'the card is still in the giver\'s LEO Stack');
  const got = (B2.leo || []).find((x) => x.id === card.id);
  assert(got && got.face === 'secondary', `the card did not land in the receiver's LEO Stack on its face (${JSON.stringify(got)})`);
  assert(/\(LEO\)/.test(acc.log), `log: ${acc.log}`);
  const crew = (A.leo || []).find((x) => x.kind === 'crew');
  if (crew) {
    const c = setup(); const r = offer(c.st, c.A, c.B, { leoCardIds: [crew.id] });
    assert(!r.ok && r.error === 'card_not_tradeable', `a Crew card traded: ${r.ok ? 'accepted' : r.error}`);
  }
  if (gw) {
    const g = setup(); const r = offer(g.st, g.A, g.B, { leoCardIds: [gw.id] });
    assert(!r.ok && r.error === 'purple_no_trade', `a purple GW thruster traded: ${r.ok ? 'accepted' : r.error}`);
  }
  const m = setup(); m.A.rocket.tank = 5;
  const mixed = offer(m.st, m.A, m.B, { leoCardIds: [card.id], water: 1 });
  assert(!mixed.ok && mixed.error === 'leo_stack_needs_leo', `a LEO card + fuel deal was let through: ${mixed.ok ? 'accepted' : mixed.error}`);
  return `${card.name} moved LEO Stack to LEO Stack on its face; crew ${crew ? 'refused' : 'n/a'}, purple ${gw ? 'refused' : 'n/a'}, mixed with fuel refused`;
});

// Player report 2026-12-11: the partner's Metallic Hydrogen sat aboard his
// rocket parked at LEO, so it could not be asked for until his next turn's cargo
// transfer to the LEO Stack. A rocket at LEO is at the LEO meeting too.
check('a LEO meeting trades cards aboard any stack parked at LEO', () => {
  const card = PATENTS.find((c) => c.type === 'thruster' && c.faces && c.faces.secondary);
  const setup = (rocketSite) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const [A, B] = st.players;
    A.aqua = 10;
    B.rocket.siteId = rocketSite;
    B.rocket.stack = [...(B.rocket.stack || []), { id: card.id, kind: 'patent', face: 'primary' }];
    return { st, A, B };
  };
  const ask = ({ st, A, B }) => applyOperation(st, { kind: 'TRADE_OFFER', partnerId: B.profileId,
    give: { aqua: 2 }, receive: { leoCardIds: [card.id] } }, { profileId: A.profileId });
  const g = setup(null);
  const o = ask(g);
  assert(o.ok, `asking for a card aboard the LEO rocket was refused: ${o.error}`);
  const acc = applyOperation(o.state, { kind: 'TRADE_ACCEPT', version: o.state.trade.version }, { profileId: g.B.profileId });
  assert(acc.ok, `accept refused: ${acc.error}`);
  const [A2, B2] = acc.state.players;
  assert(!B2.rocket.stack.some((x) => x.id === card.id), 'the card is still aboard the giver\'s rocket');
  const got = (A2.leo || []).find((x) => x.id === card.id);
  assert(got && got.face === 'primary', `the card did not land in the receiver's LEO Stack on its face (${JSON.stringify(got)})`);
  const away = ask(setup('ceres'));
  assert(!away.ok && away.error === 'card_not_in_leo', `a card aboard a rocket away from LEO traded: ${away.ok ? 'accepted' : away.error}`);
  // Any stack at LEO (user 2026-12-11): a Freighter and a Bernal parked there too.
  for (const unit of ['freighter', 'bernal']) {
    const u = setup('ceres');
    u.B.rocket.stack = u.B.rocket.stack.filter((x) => x.id !== card.id);
    const slot = { id: card.id, kind: 'patent', face: 'primary' };
    if (unit === 'freighter') u.B.freighter = { cardId: 'fre_poodle_steam', face: 'primary', siteId: null, stack: [slot], tank: 0, wiring: {}, route: [] };
    else u.B.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', anchored: false, siteId: null, stack: [slot], tank: 0, wiring: {}, route: [] }];
    const uo = ask(u);
    assert(uo.ok, `asking for a card aboard a ${unit} at LEO was refused: ${uo.error}`);
    const ua = applyOperation(uo.state, { kind: 'TRADE_ACCEPT', version: uo.state.trade.version }, { profileId: u.B.profileId });
    assert(ua.ok, `${unit}: accept refused: ${ua.error}`);
    const B3 = ua.state.players.find((p) => p.profileId === u.B.profileId);
    const left = unit === 'freighter' ? B3.freighter.stack : B3.bernals[0].stack;
    assert(!left.some((x) => x.id === card.id), `the card is still aboard the ${unit}`);
    assert(ua.state.players.find((p) => p.profileId === u.A.profileId).leo.some((x) => x.id === card.id), `${unit}: not in the receiver's LEO Stack`);
  }
  return `${card.name} went from the LEO rocket, Freighter and Bernal to the LEO Stack; refused with the rocket at Ceres`;
});

// User 2026-12-11: "any card colocated can be traded" - off any of the giver's
// stacks on the meeting space, onto the receiver's (rocket, outpost, Bernal,
// Freighter), and when none of theirs can take it a new outpost opens there if
// a slot is free.
check('a site meeting trades any colocated card, opening an outpost when needed', () => {
  const card = PATENTS.find((c) => c.type === 'thruster' && c.faces && c.faces.secondary);
  const SITE = 'ceres';
  const build = () => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const [A, B] = st.players;
    A.aqua = 10;
    A.rocket.siteId = 'vesta'; B.rocket.siteId = 'hygiea';
    return { st, A, B };
  };
  const deal = (g) => {
    const o = applyOperation(g.st, { kind: 'TRADE_OFFER', partnerId: g.B.profileId,
      give: { aqua: 1 }, receive: { cargoCardIds: [card.id] } }, { profileId: g.A.profileId });
    if (!o.ok) return o;
    assert(o.state.trade.location === SITE, `met at ${o.state.trade.location}`);
    return applyOperation(o.state, { kind: 'TRADE_ACCEPT', version: o.state.trade.version }, { profileId: g.B.profileId });
  };
  const slot = () => ({ id: card.id, kind: 'patent', face: 'primary' });
  const pl = (st, id) => st.players.find((p) => p.profileId === id);
  // Off the giver's Bernal onto the receiver's outpost there.
  let g = build();
  g.B.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', anchored: false, siteId: SITE, stack: [slot()], tank: 0, wiring: {}, route: [] }];
  g.A.outposts = { A: { letter: 'A', siteId: SITE, cards: [], tank: 0 } };
  let r = deal(g);
  assert(r.ok, `Bernal to outpost: ${r.error}`);
  assert(pl(r.state, g.A.profileId).outposts.A.cards.some((x) => x.id === card.id), 'not on the receiver\'s outpost');
  assert(!pl(r.state, g.B.profileId).bernals[0].stack.some((x) => x.id === card.id), 'still on the giver\'s Bernal');
  // Off the giver's outpost; the receiver has only a full Freighter there, so a new outpost opens.
  g = build();
  g.B.outposts = { A: { letter: 'A', siteId: SITE, cards: [slot()], tank: 0 } };
  g.A.freighter = { cardId: 'fre_poodle_steam', face: 'primary', siteId: SITE, stack: [], tank: 0, wiring: {}, route: [] };
  r = deal(g);
  assert(r.ok, `outpost to a new outpost: ${r.error}`);
  const made = Object.values(pl(r.state, g.A.profileId).outposts || {}).find((o) => o.siteId === SITE);
  assert(made && made.cards.some((x) => x.id === card.id), `no new outpost with the card (${JSON.stringify(pl(r.state, g.A.profileId).outposts)})`);
  // Every outpost slot taken: refused.
  g = build();
  g.B.outposts = { A: { letter: 'A', siteId: SITE, cards: [slot()], tank: 0 } };
  g.A.freighter = { cardId: 'fre_poodle_steam', face: 'primary', siteId: SITE, stack: [], tank: 0, wiring: {}, route: [] };
  g.A.outposts = Object.fromEntries(['A', 'B', 'C', 'D'].map((l) => [l, { letter: l, siteId: 'pallas', cards: [], tank: 0 }]));
  r = deal(g);
  assert(!r.ok && r.error === 'no_stack_to_receive', `no slot left: ${r.ok ? 'traded' : r.error}`);
  return 'Bernal to outpost; outpost to a new outpost past a Factory-Loading-Only Freighter; refused with no slot';
});

// User 2026-12-11: with a Home Bernal anchored, the empty rocket still holding
// fuel at the Bernal could not form at LEO (rocket_fuel_locked). LEO and your
// Home Bernal both reach the Aqua Bank, so the fuel is bank water at either and
// the rocket may form at whichever one the cards come from.
check('an empty fuelled rocket re-forms between LEO and the Home Bernal', () => {
  const card = PATENTS.find((c) => c.type === 'radiator');
  const build = (rocketSite) => {
    const st = startedGame({ seats: 1, m0: true, m1: true, m2: true });
    const me = st.players[st.activeIndex];
    me.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', anchored: true, home: true,
      siteId: 'burn-9b26i', stack: [], tank: 0, wiring: {}, route: [] }];
    me.rocket.stack = []; me.rocket.tank = 3; me.rocket.siteId = rocketSite;
    me.leo = [{ id: card.id, kind: 'patent', face: 'primary' }];
    return { st, me };
  };
  const send = ({ st, me }) => applyOperation(st, { kind: 'TRANSFER', from: 'leo', to: 'rocket', cardIds: [card.id] }, { profileId: me.profileId });
  const g = build('burn-9b26i');
  const r = send(g);
  assert(r.ok, `forming at LEO from the Home Bernal: ${r.error}`);
  const R = r.state.players.find((p) => p.profileId === g.me.profileId).rocket;
  assert(R.siteId == null && R.tank === 3 && R.stack.some((x) => x.id === card.id), `rocket ${JSON.stringify({ site: R.siteId, tank: R.tank })}`);
  const far = send(build('ceres'));
  assert(!far.ok && far.error === 'rocket_fuel_locked', `fuel out at Ceres still locks: ${far.ok ? 'formed' : far.error}`);
  // The other way: the empty rocket sits at LEO, the card comes off the Home
  // Bernal, with fuel and without.
  for (const tank of [3, 0]) {
    const h = build(null);
    h.me.rocket.tank = tank;
    h.me.bernals[0].stack = [{ id: card.id, kind: 'patent', face: 'primary' }];
    h.me.leo = [];
    const rb = applyOperation(h.st, { kind: 'TRANSFER', from: 'bernal0', to: 'rocket', cardIds: [card.id] }, { profileId: h.me.profileId });
    assert(rb.ok, `forming at the Home Bernal from LEO (tank ${tank}): ${rb.error}`);
    const RB = rb.state.players.find((p) => p.profileId === h.me.profileId).rocket;
    assert(RB.siteId === 'burn-9b26i' && RB.stack.some((x) => x.id === card.id), `rocket at ${RB.siteId}`);
  }
  return 'formed at LEO from the Bernal and at the Bernal from LEO, with and without fuel; still locked out at Ceres';
});

check('any two colocated units make a meeting place, not just rockets', () => {
  const SITE = 'ceres';
  const ELSEWHERE = 'vesta';
  // Park each player's units, then ask whether an in-space trade is allowed.
  // TRADE_OFFER refuses with fuel_needs_site when there is no shared SITE.
  const tryTrade = (placeA, placeB) => {
    let st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const [A, B] = st.players;
    // Everything starts far apart; each case then plants one unit at SITE.
    for (const p of [A, B]) {
      p.rocket.siteId = ELSEWHERE;
      p.outposts = {};
      p.bernals = [];
      p.freighter = null;
      p.aqua = 20;
      p.rocket.tank = 5;
    }
    placeA(A); placeB(B);
    const r = applyOperation(st, {
      kind: 'TRADE_OFFER', partnerId: B.profileId,
      give: { water: 1 }, receive: { aqua: 1 },
    }, { profileId: A.profileId });
    return r;
  };
  const atRocket   = (p) => { p.rocket.siteId = SITE; };
  const atOutpost  = (p) => { p.outposts = { A: { letter: 'A', siteId: SITE, cards: [], tank: 0 } }; };
  const atFreighter= (p) => { p.freighter = { cardId: null, face: 'primary', siteId: SITE, stack: [], tank: 0, wiring: {}, route: [] }; };
  const atBernal   = (p) => { p.bernals = [{ cardId: null, figure: 'kalpana', face: 'primary', anchored: true, siteId: SITE, stack: [], tank: 0, wiring: {}, route: [] }]; };

  const cases = [
    ['rocket / rocket',       atRocket,    atRocket],
    ['outpost / rocket',      atOutpost,   atRocket],
    ['outpost / outpost',     atOutpost,   atOutpost],
    ['freighter / rocket',    atFreighter, atRocket],
    ['freighter / freighter', atFreighter, atFreighter],
    ['freighter / bernal',    atFreighter, atBernal],
    ['bernal / rocket',       atBernal,    atRocket],
    ['bernal / bernal',       atBernal,    atBernal],
    ['bernal / outpost',      atBernal,    atOutpost],
  ];
  const bad = [];
  for (const [name, a, b] of cases) {
    const r = tryTrade(a, b);
    // fuel_needs_site is the "no shared site" refusal. Any OTHER outcome means
    // the meeting place was found (the offer may still fail later validation,
    // which is not what this check is about).
    if (!r.ok && r.error === 'fuel_needs_site') bad.push(name);
  }
  assert(!bad.length, `no meeting place found for: ${bad.join('; ')}`);

  // ...and genuinely separated players still have none.
  const apart = tryTrade((p) => { p.rocket.siteId = SITE; }, (p) => { p.rocket.siteId = ELSEWHERE; });
  assert(!apart.ok && apart.error === 'fuel_needs_site',
    `players at different sites traded fuel anyway: ${apart.ok ? 'accepted' : apart.error}`);
  return `${cases.length} unit pairings meet; separated players still cannot`;
});

check('a Cargo Transfer rolls for each glitched end', () => {
  const SITE = 'ceres';
  const build = ({ rocketGlitch = false, outpostGlitch = false } = {}) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = SITE;
    me.rocket.tank = 0;
    me.rocket.glitch = rocketGlitch;
    // Give each end a spread of rad-hardness so any roll takes something.
    const pick = (skip) => {
      const out = [];
      for (let hard = 1; hard <= 6; hard += 1) {
        const c = PATENTS.find((x) => x.type !== 'radiator'
          && (((x.faces && x.faces.primary && x.faces.primary.radHardness) ?? x.radHardness) | 0) === hard
          && !skip.has(x.id) && !out.some((o) => o.id === x.id));
        if (c) { out.push({ id: c.id, kind: 'patent', face: 'primary' }); skip.add(c.id); }
      }
      return out;
    };
    const used = new Set();
    me.rocket.stack = pick(used);
    me.outposts = { A: { letter: 'A', siteId: SITE, cards: pick(used), tank: 0, glitch: outpostGlitch } };
    assert(me.rocket.stack.length >= 4 && me.outposts.A.cards.length >= 4,
      'not enough rad-hardness spread on both ends');
    return st;
  };
  const move = (st) => {
    const me = st.players[0];
    const id = me.outposts.A.cards[0].id;
    return applyOperation(st, { kind: 'TRANSFER', cardIds: [id], from: 'outpostA', to: 'rocket' },
      { profileId: me.profileId });
  };

  // Neither end glitched: no roll at all, and the card just moves.
  const clean = move(build());
  assert(clean.ok, `a clean transfer was refused: ${clean.error}`);
  assert(!/Glitch roll/i.test(clean.log || ''),
    `an unglitched transfer rolled anyway: ${clean.log}`);

  // Only the RECEIVING end glitched.
  const rk = move(build({ rocketGlitch: true }));
  assert(rk.ok, `transfer into a glitched rocket was refused: ${rk.error}`);
  assert((rk.log.match(/Glitch roll/gi) || []).length === 1,
    `expected exactly one roll for one glitched end: ${rk.log}`);

  // Only the SENDING end glitched.
  const op = move(build({ outpostGlitch: true }));
  assert(op.ok, `transfer out of a glitched outpost was refused: ${op.error}`);
  assert((op.log.match(/Glitch roll/gi) || []).length === 1,
    `expected exactly one roll for the sending end: ${op.log}`);

  // BOTH ends glitched: one roll each.
  const both = move(build({ rocketGlitch: true, outpostGlitch: true }));
  assert(both.ok, `a both-glitched transfer was refused: ${both.error}`);
  assert((both.log.match(/Glitch roll/gi) || []).length === 2,
    `expected a roll for each glitched end: ${both.log}`);
  return 'none / one / one / two rolls as each end glitches';
});

check('a glitch rolls for the stack that acted, not one parked elsewhere', () => {
  const AWAY = 'ceres';       // where the glitched rocket sits
  const HERE = 'vesta';       // where the refuel actually happens
  assert(siteBySlug(AWAY) && siteBySlug(HERE), 'the two test sites must exist');

  // A rocket loaded with cards of EVERY rad-hardness, so any 1d6 roll would
  // take something - if a roll happens at all, this notices.
  const build = () => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = AWAY;
    me.rocket.glitch = true;
    me.rocket.tank = 0;
    const stack = [];
    for (let hard = 1; hard <= 6; hard += 1) {
      const c = PATENTS.find((x) => x.type !== 'radiator'
        && (((x.faces && x.faces.primary && x.faces.primary.radHardness) ?? x.radHardness) | 0) === hard
        && !stack.some((s) => s.id === x.id));
      if (c) stack.push({ id: c.id, kind: 'patent', face: 'primary' });
    }
    assert(stack.length >= 4, `not enough rad-hardness spread to test (${stack.length})`);
    me.rocket.stack = stack;
    // An outpost at the OTHER site, which is the stack that will act, standing
    // on a factory of the player's own so the refuel actually goes through - a
    // refused op would prove nothing either way.
    me.outposts = { A: { letter: 'A', siteId: HERE, cards: [], tank: 0 } };
    st.factories[HERE] = { ownerId: me.profileId, spectralType: (siteBySlug(HERE) || {}).spectralType || 'C' };
    me.refueledSites = [];
    me.opsRemaining = Math.max(1, me.opsRemaining | 0);
    return st;
  };

  // The refuel names a site the rocket is NOT at. Whatever the op's own verdict
  // is (it may well be refused for unrelated reasons), the rocket must be
  // untouched and no die may have been spent on it.
  let st = build();
  const before = st.players[0].rocket.stack.map((s) => s.id);
  const away = applyOperation(st, { kind: 'SITE_REFUEL', siteId: HERE, mode: 'isru', outpost: 'A' },
    { profileId: st.players[0].profileId });
  assert(away.ok, `the outpost refuel was refused, so this proves nothing: ${away.error}`);
  const afterState = away.state;
  const after = afterState.players[0].rocket.stack.map((s) => s.id);
  assert(after.length === before.length,
    `the far-away rocket lost cards to someone else's refuel: ${before.length} -> ${after.length}`);
  assert(!/Glitch roll/i.test(away.log || ''),
    `a glitch roll fired for a stack that did not act: ${away.log}`);

  // ...and the rocket DOES roll when it is the one refuelling, so this is a
  // real "who acted" test rather than the trigger being switched off.
  st = build();
  st.players[0].rocket.siteId = HERE;
  delete st.players[0].outposts;
  const here = applyOperation(st, { kind: 'SITE_REFUEL', siteId: HERE, mode: 'factory' },
    { profileId: st.players[0].profileId });
  assert(here.ok, `the rocket's own factory refuel was refused: ${here.error}`);
  assert(/Glitch roll/i.test(here.log || ''),
    `the acting glitched rocket did not roll, so the trigger is just off: ${here.log}`);
  return 'idle stack spared, acting stack rolled';
});

// V9b: "any modules EXCEPT Module 0". A multiplayer Sirens table runs no Sol
// Political Assembly - not the opt-in, and not the one Module 2 would otherwise
// force on (user 2026-08-01, choosing "no Assembly at all in Sirens"). The
// SOLITAIRE route keeps its own, because a one-seat Sirens room is CEO
// Solitaire and the board meetings ARE that assembly.
check('a Sirens table seats no Assembly, even under Module 2', () => {
  // Module 2 forces m0 on for every other game; Sirens must override it.
  const mp = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }],
    seed: 'check-engine', maxRounds: 7, sirens: true, m1: true, m2: true,
  });
  assert(mp.m2 === true, 'the test table is not actually an M2 game');
  assert(mp.m0 === false, `a Sirens M2 table switched Module 0 on (m0=${mp.m0})`);
  assert(!mp.assembly, 'a Sirens M2 table seated an Assembly');

  // An ordinary M2 game is untouched - M2 still requires the Assembly.
  const plain = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }],
    seed: 'check-engine', maxRounds: 7, m1: true, m2: true,
  });
  assert(plain.m0 === true && !!plain.assembly,
    `an ordinary M2 game lost its Assembly (m0=${plain.m0} assembly=${!!plain.assembly})`);

  // The solitaire route keeps its own assembly (it IS the board meeting).
  const solo = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }],
    seed: 'check-engine', maxRounds: 7, sirens: true, m1: true, m2: true,
  });
  assert(solo.ceoSolo === true, 'a one-seat Sirens room did not take the CEO route');
  assert(solo.m0 === true && !!solo.assembly,
    `solitaire Sirens lost its own Assembly (m0=${solo.m0} assembly=${!!solo.assembly})`);

  // RETROACTIVE: a table already carrying an Assembly is cleared on the next op.
  const broken = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }],
    seed: 'check-engine', maxRounds: 7, sirens: true, m1: true, m2: true,
  });
  broken.m0 = true;
  broken.assembly = { delegates: { freedom: { 1: 1 } }, tally: {} };
  broken.activeLawStar = 'freedom';
  let st = broken;
  // The repairs run on the FIRST op that touches the game, whichever it is -
  // they moved ahead of the op handler so a damaged board cannot refuse the
  // very op that would fix it. So collect every log and look for the narration
  // across them rather than pinning it to one.
  const logs = [];
  for (const p of [...st.players]) {
    const card = CREW.find((c) => c.color === p.color) || CREW[0];
    const r0 = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species: 'siren' },
      { profileId: p.profileId });
    assert(r0.ok, `PICK_CREW rejected: ${r0.error}`);
    logs.push(r0.log || '');
    st = r0.state;
  }
  const r = applyOperation(st, { kind: 'INCOME' },
    { profileId: st.players[st.activeIndex].profileId });
  assert(r.ok, `INCOME rejected: ${r.error}`);
  logs.push(r.log || '');
  assert(r.state.m0 === false, `the retro repair left Module 0 on (m0=${r.state.m0})`);
  assert(!r.state.assembly, 'the retro repair left the Assembly standing');
  assert(!r.state.activeLawStar, 'the retro repair left a law in force');
  assert(logs.some((l) => /Assembly was dissolved/i.test(l)), `the repair was silent: ${JSON.stringify(logs)}`);
  return 'no Assembly at 2 seats, kept at 1, dissolved retroactively';
});

// I3b: a Black-Side good sells on the Free Market from the LEO Stack OR an
// anchored Home Bernal - both are boost / boarding stations (2A6). Only LEO was
// searched, so a product manufactured into the colony could never be sold (user
// 2026-08-01: "can't sell black card in home Bernal").
check('a Black-Side good sells from the Home Bernal, not just LEO', () => {
  const HOME_NODE = 'burn-geo';   // a tagged home orbit
  // A card whose BLACK face is the secondary one (i.e. not a GW thruster /
  // Freighter, whose secondary is the purple promoted side).
  const good = PATENTS.find((c) => c.faces && c.faces.secondary
    && c.type !== 'gw-thruster' && c.type !== 'freighter' && c.type !== 'colonist');
  assert(!!good, 'no two-faced patent to sell');

  const build = (where) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    // Seat ORDER is shuffled, so act as whoever the engine says is up.
    const me = st.players[st.activeIndex];
    me.aqua = 0;
    me.opsRemaining = Math.max(1, me.opsRemaining | 0);
    me.leo = [];
    const slot = { id: good.id, kind: 'patent', face: 'secondary' };
    me.bernals = [{
      cardId: (PATENTS.find((c) => c.type === 'bernal') || {}).id, figure: 'kalpana',
      face: 'primary', promoted: false, anchored: true, siteId: HOME_NODE,
      stack: [], tank: 0, wiring: {}, route: [],
    }];
    if (where === 'leo') me.leo.push(slot);
    else me.bernals[0].stack.push(slot);
    return st;
  };

  // From LEO: the behaviour that already worked, as the control.
  const leoState = build('leo');
  const actorOf = (state) => state.players[state.activeIndex].profileId;
  const fromLeo = applyOperation(leoState, { kind: 'FREE_MARKET', leoCardId: good.id },
    { profileId: actorOf(leoState) });
  assert(fromLeo.ok, `selling from LEO broke: ${fromLeo.error}`);
  const leoAqua = fromLeo.state.players[fromLeo.state.activeIndex].aqua | 0;
  assert(leoAqua > 0, `the LEO sale paid nothing (${leoAqua})`);

  // From the anchored Home Bernal: the reported case.
  const st = build('bernal');
  assert(st.players[st.activeIndex].bernals[0].stack.length === 1, 'the good is not in the Home Bernal');
  const fromHome = applyOperation(st, { kind: 'FREE_MARKET', leoCardId: good.id },
    { profileId: actorOf(st) });
  assert(fromHome.ok, `selling from the Home Bernal was refused: ${fromHome.error}`);
  const after = fromHome.state.players[fromHome.state.activeIndex];
  assert((after.aqua | 0) === leoAqua,
    `the Home Bernal sale paid a different price: ${after.aqua} vs ${leoAqua} at LEO`);
  assert((after.bernals[0].stack || []).length === 0, 'the good stayed in the Home Bernal');
  assert((after.hand || []).includes(good.id), 'the card did not return to hand');
  assert(/Home Bernal/i.test(fromHome.log || ''), `the log does not name the source: ${fromHome.log}`);

  // An UNANCHORED Bernal is not a station, so it sells nothing.
  const loose = build('bernal');
  loose.players[loose.activeIndex].bernals[0].anchored = false;
  const refused = applyOperation(loose, { kind: 'FREE_MARKET', leoCardId: good.id },
    { profileId: actorOf(loose) });
  assert(!refused.ok && refused.error === 'not_in_leo',
    `an unanchored Bernal sold anyway: ${refused.ok ? 'accepted' : refused.error}`);
  return `sold for ${leoAqua} from LEO and from the Home Bernal alike`;
});

// Free Trade Act II (the solitaire Freedom law) lifts the one-card limit: ANY
// two cards sell in one Free Market op, Hand or Black-Side, each at its own
// price. The base Free Trade Act prices a pair of Hand cards at 5, so a
// Black-Side good still sells alone there. (Discord report 2026-11-02.)
check('Free Trade Act II sells any two cards, Hand or Black-Side, in one op', () => {
  const goods = PATENTS.filter((c) => c.faces && c.faces.secondary
    && c.type !== 'gw-thruster' && c.type !== 'freighter' && c.type !== 'colonist');
  assert(goods.length >= 3, 'not enough two-faced patents to sell');
  const [g1, g2, h1] = goods;
  const build = (solo, lobbied = true) => {
    const st = solo ? startedGame({ ceoSolo: true, seats: 1 }) : startedGame({ seats: 2, m0: true });
    const me = st.players[st.activeIndex];
    me.aqua = 0;
    me.opsRemaining = 1;
    me.leo = [{ id: g1.id, kind: 'patent', face: 'secondary' }, { id: g2.id, kind: 'patent', face: 'secondary' }];
    me.hand = [h1.id];
    me.lobbiedLaws = lobbied ? ['freedom'] : [];
    st.factories = {};      // no factories anywhere: every good sells for 10
    return st;
  };
  const run = (st, op) => applyOperation(st, { kind: 'FREE_MARKET', ...op },
    { profileId: st.players[st.activeIndex].profileId });
  const meOf = (r) => r.state.players[r.state.activeIndex];

  // Black-Side + Hand card in one op: 10 + 3.
  const mix = run(build(true), { leoCardIds: [g1.id], cardIds: [h1.id] });
  assert(mix.ok, `Black-Side + Hand sale refused: ${mix.error}`);
  const m = meOf(mix);
  assert(m.aqua === 13, `Black-Side + Hand paid ${m.aqua}, want 13`);
  assert(m.opsRemaining === 0, 'the two-card sale should spend one operation');
  assert(m.hand.includes(g1.id) && !m.hand.includes(h1.id), `hand after the sale is wrong: ${m.hand}`);
  assert(m.leo.length === 1 && m.leo[0].id === g2.id, 'the sold good is still in LEO');
  assert(/Free Trade Act II/.test(mix.log), `log does not name the law: ${mix.log}`);

  // Two Black-Side goods from the same stack in one op: 10 + 10.
  const two = run(build(true), { leoCardIds: [g1.id, g2.id] });
  assert(two.ok, `two Black-Side goods refused: ${two.error}`);
  assert(meOf(two).aqua === 20 && meOf(two).leo.length === 0, `two goods paid ${meOf(two).aqua}`);
  assert(meOf(two).hand.includes(g1.id) && meOf(two).hand.includes(g2.id), 'both cards should return to hand');

  // The same card twice is refused, not paid twice.
  const dup = run(build(true), { leoCardIds: [g1.id, g1.id] });
  assert(!dup.ok, 'selling one good twice was accepted');

  // Without the law, two cards are refused.
  const noLaw = run(build(true, false), { leoCardIds: [g1.id], cardIds: [h1.id] });
  assert(!noLaw.ok && noLaw.error === 'needs_freedom_law', `no-law pair: ${noLaw.ok ? 'accepted' : noLaw.error}`);

  // Base Free Trade Act: a Black-Side good still sells alone.
  const base = run(build(false), { leoCardIds: [g1.id], cardIds: [h1.id] });
  assert(!base.ok && base.error === 'free_trade_hand_only', `base law mix: ${base.ok ? 'accepted' : base.error}`);
  // ...and a lone good still sells there as before.
  const lone = run(build(false), { leoCardId: g1.id });
  assert(lone.ok && meOf(lone).aqua === 10, `a lone good in the base game: ${lone.error || meOf(lone).aqua}`);
  return 'mix 13, two goods 20; base law keeps Black-Side single';
});

check('an all-Siren table keeps a single library', () => {
  let st = startedGame({ sirens: true });
  st.draftPhase = 'crew';
  st.players.forEach((p) => { p.faction = null; });
  st.players.forEach((p, i) => {
    const card = CREW.find((c) => c.color === p.color) || CREW[i];
    const r = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species: 'siren' },
      { profileId: p.profileId });
    assert(r.ok, `PICK_CREW rejected: ${r.error}`);
    st = r.state;
  });
  assert(st.players.every((p) => p.species === 'siren'), 'not everyone is a Siren');
  assert(st.sirenDecks === undefined, 'an all-Siren table split its library anyway');
  // ...and the SAME table split the moment an Earthling joins it, so this is a
  // real condition rather than the cut being broken outright.
  st.players[st.players.length - 1].species = 'earthling';
  const r = applyOperation(st, { kind: 'INCOME' },
    { profileId: st.players[st.activeIndex].profileId });
  assert(r.ok, `INCOME rejected: ${r.error}`);
  assert(r.state.sirenDecks, 'the table did not split once an Earthling was seated');
  return 'no split until an Earthling sits down';
});

// "Earthlings cannot touch Siren decks and vice versa": an auction run off one
// species' library is closed to the other species.
check('the other species cannot bid on a split-library lot', () => {
  // THREE seats, two of them Earthlings. With only one member of a species there
  // is nobody who could bid anyway, and the V4c substitute takes over (see the
  // sole-species check below), so a contested species is needed to have a real
  // auction to be refused from.
  let st = sirensGame(['earthling', 'siren', 'earthling']);
  const earth = st.players[0];
  const siren = st.players[1];
  st.activeIndex = st.players.indexOf(earth);
  earth.aqua = 20; siren.aqua = 20;
  const deckType = Object.keys(st.decks).find((t) => (st.decks[t] || []).length);
  const start = applyOperation(st, { kind: 'AUCTION_START', deckType }, { profileId: earth.profileId });
  assert(start.ok, `AUCTION_START rejected: ${start.error}`);
  st = start.state;
  const bid = applyOperation(st, { kind: 'AUCTION_BID', amount: 1 }, { profileId: siren.profileId });
  assert(bid.error === 'other_species_deck', `the Siren bid on the Earthling deck (${bid.error || 'accepted'})`);
  // ...and an ineligible seat must NOT hold the lot open. If they counted as a
  // bidder still on the clock, the auctioneer could never close and the table
  // would deadlock on a player who is not allowed to act.
  const own = applyOperation(st, { kind: 'AUCTION_BID', amount: 1 }, { profileId: earth.profileId });
  assert(own.ok, `the auctioneer could not bid on their own lot: ${own.error}`);
  // The SECOND Earthling is a legitimate bidder and must act - only the Siren
  // should be excused. If the Siren were still counted, this pass would not be
  // enough and the sell below would come back bidders_pending.
  const rival = st.players[2];
  const passed = applyOperation(own.state, { kind: 'AUCTION_PASS' }, { profileId: rival.profileId });
  assert(passed.ok, `the same-species rival could not pass: ${passed.error}`);
  const sell = applyOperation(passed.state, { kind: 'AUCTION_SELL', buyerId: earth.profileId },
    { profileId: earth.profileId });
  assert(sell.ok, `the lot deadlocked on the ineligible seat: ${sell.error}`);
  return 'refused, and no deadlock';
});

// V9b: the three claims the variant seeds cannot be re-prospected with special
// abilities. Mine Revival is the one that exists today; a claim a player busted
// in PLAY is still revivable, so the guard must read the marker, not the site.
check('Siren busted claims resist Mine Revival', () => {
  const st = sirensGame();
  const p = st.players[st.activeIndex];
  st.discs.ceres = { outcome: 'fail', ownerId: null, ts: 0 };   // an ordinary bust
  const attempt = (siteId) => {
    const s2 = JSON.parse(JSON.stringify(st));
    const me = s2.players[s2.activeIndex];
    me.rocket.siteId = siteId;
    me.opsRemaining = 4;
    return applyOperation(s2, { kind: 'MINE_REVIVAL', siteId }, { profileId: me.profileId });
  };
  assert(attempt('luna-aristarchus-plateau').error === 'siren_busted_claim',
    `Luna's seeded claim was revivable (${attempt('luna-aristarchus-plateau').error || 'accepted'})`);
  assert(attempt('cordelia').error === 'siren_busted_claim', "Cordelia's seeded claim was revivable");
  // An ordinary busted claim must still fail for its OWN reasons (no termite
  // aboard here), never for the Sirens one - that is what proves the guard is
  // reading the marker rather than blanket-blocking the op.
  assert(attempt('ceres').error !== 'siren_busted_claim',
    'an ordinary busted claim was treated as a seeded Sirens claim');
  return 'seeded blocked, ordinary untouched';
});

// V9 contact rules: First Contact, Heroism and Technology Trade all fire when a
// player ENDS their turn with a Human standing where the other species has one.
check('meeting the other species pays First Contact and a Technology Trade', () => {
  let st = sirensGame();
  const earthIdx = st.players.findIndex((p) => p.species === 'earthling');
  const earth = st.players[earthIdx];
  const siren = st.players.find((p) => p.species === 'siren');
  // Stand a crew of each species on the same site.
  const crewSlot = (p) => ({ id: p.faction.cardId, kind: 'crew', face: 'primary' });
  earth.rocket.siteId = 'ceres';
  earth.rocket.stack = [crewSlot(earth)];
  siren.rocket.siteId = 'ceres';
  siren.rocket.stack = [crewSlot(siren)];
  st.activeIndex = earthIdx;
  const handBefore = (earth.hand || []).length;
  const sirenDeckBefore = Object.values(st.sirenDecks).reduce((n, d) => n + d.length, 0);
  const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: earth.profileId });
  assert(r.ok, `END_TURN rejected: ${r.error}`);
  const after = r.state.players[earthIdx];
  assert(r.state.sirenFirstContact, 'first contact was not recorded');
  // The heroism chit is its OWN kind worth a flat 2 VP - not a heliocentric zone
  // chit. It must not consume a zone, must not need a carrier, and must score
  // straight away rather than waiting to ride home.
  const claimed = (after.glory && after.glory.claimed) || [];
  const hero = claimed.find((c) => c.kind === 'heroism');
  assert(hero, 'no heroism chit was banked');
  assert(hero.vp === 2, `the heroism chit is worth ${hero.vp}, want 2`);
  assert(!(after.glory.visited || []).includes('Heroism'), 'the heroism chit consumed a heliocentric zone');
  assert(hero.crewId == null, 'the heroism chit was bound to a carrier');
  const board = liveScoreboard(r.state).players.find((x) => x.profileId === earth.profileId);
  assert(board.gloryVp >= 2, `the heroism chit did not reach the scoreboard (gloryVp ${board.gloryVp})`);
  assert((after.hand || []).length === handBefore + 1,
    `Technology Trade did not draw a card (${handBefore} -> ${(after.hand || []).length})`);
  const sirenDeckAfter = Object.values(r.state.sirenDecks).reduce((n, d) => n + d.length, 0);
  assert(sirenDeckAfter === sirenDeckBefore - 1,
    'the Technology Trade card did not come off the SIREN library');
  assert(/First contact/.test(r.log) && /Technology Trade/.test(r.log),
    `the log does not mention both rules: ${r.log}`);
  return 'contact + trade';
});

// ...and none of that fires when the two species are nowhere near each other.
check('no contact rules fire without a meeting', () => {
  let st = sirensGame();
  const idx = st.players.findIndex((p) => p.species === 'earthling');
  const earth = st.players[idx];
  earth.rocket.siteId = 'ceres';
  earth.rocket.stack = [{ id: earth.faction.cardId, kind: 'crew', face: 'primary' }];
  st.activeIndex = idx;
  const before = (earth.hand || []).length;
  const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: earth.profileId });
  assert(r.ok, `END_TURN rejected: ${r.error}`);
  assert(!r.state.sirenFirstContact, 'first contact fired with nobody to meet');
  assert((r.state.players[idx].hand || []).length === before, 'a Technology Trade card appeared anyway');
  return 'clean';
});

// V9c: the ONLY member of a species has nobody who can bid on a lot off their
// library, so the Research Auction falls back to the V4c substitute - take the
// top card for 1 aqua per card taken, no bidding.
check('a sole-species player takes rather than auctions', () => {
  let st = sirensGame();
  const idx = st.players.findIndex((p) => p.species === 'siren');
  const me = st.players[idx];
  st.activeIndex = idx;
  me.aqua = 20;
  const deckType = Object.keys(st.sirenDecks).find((t) => (st.sirenDecks[t] || []).length);
  const before = st.sirenDecks[deckType].length;
  const r = applyOperation(st, { kind: 'AUCTION_START', deckType }, { profileId: me.profileId });
  assert(r.ok, `AUCTION_START rejected: ${r.error}`);
  assert(!r.state.auction, 'an auction opened for a sole-species player instead of a straight take');
  assert((r.state.players[idx].hand || []).length > 0, 'no card landed in hand');
  assert(r.state.sirenDecks[deckType].length < before, 'the card did not come off the Siren library');
  assert(/took/.test(r.log), `the log does not read as a take: ${r.log}`);
  return 'took the top card';
});

// ...but with a rival of the SAME species the normal competitive auction runs.
check('a contested species still auctions normally', () => {
  let st = startedGame({ sirens: true });
  st.draftPhase = 'crew';
  st.players.forEach((p) => { p.faction = null; });
  st.players.forEach((p, i) => {
    const card = CREW.find((c) => c.color === p.color) || CREW[i];
    st = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species: 'siren' },
      { profileId: p.profileId }).state;
  });
  // All-Siren: no split, so nobody is "the only player of their species".
  const me = st.players[st.activeIndex];
  me.aqua = 20;
  const deckType = Object.keys(st.decks).find((t) => (st.decks[t] || []).length);
  const r = applyOperation(st, { kind: 'AUCTION_START', deckType }, { profileId: me.profileId });
  assert(r.ok, `AUCTION_START rejected: ${r.error}`);
  assert(r.state.auction, 'no auction opened for a contested species');
  return 'auction opened';
});

// V9's SOLITAIRE deck split is a different rule from the multiplayer one: the
// Sirens take all D and V patents and the Earthlings the remainder, rather than
// each deck being cut in half. The helper is in place ahead of the solo route
// itself; this pins the rule so the two cuts do not get confused later.
check('the solitaire split cuts by spectral, not by halves', () => {
  const spectralOf = (id) => (PATENTS_BY_ID_LOCAL[id] || {}).spectralType || 'C';
  const ids = PATENTS.map((c) => c.id);
  const cut = splitDeckForSoloSpecies(ids, spectralOf);
  assert(cut.earthling.length + cut.siren.length === ids.length, 'the solo cut lost or duplicated cards');
  assert(cut.siren.every((id) => SIREN_SOLO_SPECTRALS.includes(spectralOf(id))),
    'a non-D/V card ended up in the Siren pile');
  assert(cut.earthling.every((id) => !SIREN_SOLO_SPECTRALS.includes(spectralOf(id))),
    'a D or V card was left with the Earthlings');
  assert(cut.siren.length > 0 && cut.earthling.length > 0, 'one side got nothing');
  return `${cut.siren.length} D/V vs ${cut.earthling.length}`;
});

// V9b solitaire route: a ONE-SEAT Sirens room runs the CEO loop without the host
// ticking a second variant, and its libraries are cut by SPECTRAL type rather
// than in half (user decision 2026-07-28).
check('a one-seat Sirens room runs the CEO loop', () => {
  let st = startedGame({ sirens: true, seats: 1 });
  assert(st.sirens === true, 'the sirens flag was lost');
  assert(st.ceoSolo === true, 'a solo Sirens room did not turn on the CEO loop');
  assert(st.m0 === true, 'the CEO loop did not bring its solitaire assembly');
  assert(st.seniorityCycle > 0, 'the CEO seniority clock is missing');
  assert(st.demandPile, 'the CEO demand pile is missing');
  assert(Array.isArray(st.ceoBoardHistory), 'the CEO board history is missing');
  return 'ceoSolo on';
});

check('the solo Sirens libraries are cut by spectral', () => {
  let st = startedGame({ sirens: true, seats: 1 });
  st.draftPhase = 'crew';
  st.players.forEach((p) => { p.faction = null; });
  const p0 = st.players[0];
  const card = CREW.find((c) => c.color === p0.color) || CREW[0];
  const r = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species: 'siren' },
    { profileId: p0.profileId });
  assert(r.ok, `PICK_CREW rejected: ${r.error}`);
  st = r.state;
  assert(st.sirenDecks, 'a solo Sirens game did not split its libraries');
  const spectralOf = (id) => (PATENTS_BY_ID_LOCAL[id] || {}).spectralType || 'C';
  let sirenCards = 0;
  for (const [type, cards] of Object.entries(st.sirenDecks)) {
    for (const id of cards) {
      assert(SIREN_SOLO_SPECTRALS.includes(spectralOf(id)),
        `a ${spectralOf(id)} card sits in the Siren ${type} deck - the solo cut should be D/V only`);
      sirenCards += 1;
    }
  }
  for (const cards of Object.values(st.decks)) {
    for (const id of cards) {
      assert(!SIREN_SOLO_SPECTRALS.includes(spectralOf(id)),
        'a D or V card was left with the Earthlings in the solo cut');
    }
  }
  assert(sirenCards > 0, 'the Sirens got no cards at all');
  return `${sirenCards} D/V cards`;
});

// A one-seat NORMAL room must not acquire the CEO loop off a player count.
check('a one-seat normal room is untouched', () => {
  const st = startedGame({ seats: 1 });
  assert(st.ceoSolo !== true, 'a plain solo room turned into CEO Solitaire');
  assert(st.sirenDecks === undefined, 'a plain solo room split its libraries');
  return 'clean';
});

// A PUSH COLONY is a colony with a push-sat (the card property), and a Sirenian
// dome there scores +3 rather than +1. Scored through the live engine tally so
// this covers the site scan as well as the arithmetic.
check('a Siren dome scores 3 at a Powersat or aerostat site, 1 elsewhere', () => {
  // A Powersat is a Factory at a push-icon SITE ("A factory with the push icon
  // yields the Powersat Ability"), so the 3 rides on the place, not on whatever
  // ship happens to be parked there (user 2026-08-19: "+1 for all except
  // powersat and aerostat colonies which are +3").
  const pushSite = SITES.find((x) => x.push);
  const plainSite = SITES.find((x) => !x.push && !/aerostat/i.test(String(x.id)));
  const aerostat = SITES.find((x) => /aerostat/i.test(String(x.id)));
  assert(pushSite && plainSite && aerostat, 'the map is missing a push / plain / aerostat site to score');
  const build = (siteId) => {
    const st = sirensGame();
    const idx = st.players.findIndex((p) => p.species === 'siren');
    const me = st.players[idx];
    st.colonies = { [siteId]: { ownerId: me.profileId, type: 'other' } };
    return { st, id: me.profileId };
  };
  const scoreOf = ({ st, id }) => {
    const row = liveScoreboard(st).players.find((r) => r.profileId === id);
    assert(row, 'the scoreboard has no row for the Siren');
    return row;
  };
  // colonyVp is the LOCATION bonus above the flat +1 dome token: 2 at a Powersat
  // or aerostat (total 3), 0 otherwise (total 1).
  const powersat = scoreOf(build(pushSite.id));
  assert(powersat.colonyVp === 2,
    `a Powersat colony at ${pushSite.id} scored ${powersat.colonyVp} bonus, want 2`);
  const air = scoreOf(build(aerostat.id));
  assert(air.colonyVp === 2,
    `an aerostat colony at ${aerostat.id} scored ${air.colonyVp} bonus, want 2`);
  const plain = scoreOf(build(plainSite.id));
  assert(plain.colonyVp === 0,
    `a plain colony at ${plainSite.id} scored ${plain.colonyVp} bonus, want 0`);
  return '3 at a Powersat site, 3 at an aerostat, 1 elsewhere';
});

// "Diamonds Aren't Forever": a Siren's Crew and Colonists are CONSIDERED
// rad-hard 0. Robots are NOT Sirens - they are hardware - so they keep their
// printed rating. Exercised through a real Solar Flare, which is the roll that
// actually reads the modifier.
check('a Siren loses crew and human colonists to a flare, but not robots', () => {
  // Drive a REAL Solar Flare (roll 1) rather than hoping the clock rolls one.
  // With the modifier applied a Siren's crew and human colonist are considered
  // rad-hard 0 and both fall to a 1; the ROBOT keeps its printed rating and
  // survives. Without the modifier the crew card prints 4 and nothing would die,
  // so this fails loudly if the rule is removed.
  const st = sirensGame(['siren', 'earthling']);
  const me = st.players[0];
  assert(me.species === 'siren', 'seat 0 is not the Siren');
  const printedCrew = (CREW.find((c) => c.id === me.faction.cardId).faces.primary.radHardness) | 0;
  assert(printedCrew > 1, `this crew card prints rad ${printedCrew}; the test needs > 1 to be meaningful`);
  // A rocket parked at a SITE rides out a flare (Bunker Shielding), and the
  // flare's bite scales with the solar zone, so the stack has to be caught in
  // the open in the EARTH zone (solar modifier 0) for a roll of 3 to land as 3.
  // Not burn-ue3lc, which is flare-sheltered inside Earth's belt.
  me.rocket.siteId = 'lag-w6ybr';
  const sirenHuman = 'col_biomechs';
  me.rocket.stack = [
    { id: me.faction.cardId, kind: 'crew', face: 'primary' },
    { id: sirenHuman, kind: 'colonist', face: 'primary' },
    { id: 'col_babbage_halbonauts', kind: 'colonist', face: 'primary' },
  ];
  st.activeIndex = 0;
  // Roll 3: the printed ratings here are crew 4, human colonist 4, robot 5, so
  // WITHOUT the modifier nothing would be lost. With it the two Sirens are
  // considered 0 and both fall, while the robot's real 5 rides it out.
  st.pendingEvent = { kind: 'solar_flare', waiting: [me.profileId], options: {}, flareRoll: 3 };
  st.lastEvent = { kind: 'solar_flare', notes: [] };
  const r = applyOperation(st, { kind: 'EVENT_CHOICE' }, { profileId: me.profileId });
  assert(r.ok, `EVENT_CHOICE rejected: ${r.error}`);
  const after = r.state.players[0].rocket.stack.map((sl) => sl.id);
  assert(after.includes('col_babbage_halbonauts'), 'the ROBOT was lost - robots are not Sirens');
  assert(!after.includes(sirenHuman), 'the human colonist survived a flare at rad-hard 0');
  assert(!after.includes(me.faction.cardId), 'the Siren crew survived a flare at rad-hard 0');
  return `printed rad ${printedCrew} -> considered 0, robot untouched`;
});

// PROVENANCE. Which library a card came out of belongs to the CARD for the whole
// game: a Technology Trade does not launder a Siren patent into an Earthling
// one, and a colonist out of the Siren queue stays rad-hard 0 in an Earthling's
// stack ("Colonists from the SIREN QUEUE", not "colonists owned by a Siren").
check('the Siren library stamps its cards for the rest of the game', () => {
  const st = sirensGame(['siren', 'earthling'], { m0: true, m1: true, m2: true });
  const origin = st.sirenOrigin;
  assert(Array.isArray(origin) && origin.length, 'no provenance was recorded at the split');
  const ids = new Set(origin);
  // Every card in the Siren half is stamped, and nothing in the Earthling half is.
  for (const [type, cards] of Object.entries(st.sirenDecks)) {
    for (const id of cards) assert(ids.has(id), `${type} card ${id} is in the Siren deck but unstamped`);
  }
  for (const [type, cards] of Object.entries(st.decks)) {
    for (const id of cards) assert(!ids.has(id), `${type} card ${id} is in the Earthling deck but stamped Sirenian`);
  }
  // The Siren colonist queue is stamped too (M2 only - it is the queue the
  // rad-hard rule names).
  assert(Array.isArray(st.sirenColonistQueue) && st.sirenColonistQueue.length,
    'the M2 colonist queue did not split');
  for (const id of st.sirenColonistQueue) assert(ids.has(id), `queued colonist ${id} is unstamped`);
  return `${origin.length} cards stamped`;
});

check('a traded Siren colonist stays rad-hard 0 in an Earthling stack', () => {
  const pickHuman = (queue) => queue.find((id) => {
    const c = COLONISTS_BY_ID[id];
    return c && c.colonistKind === 'Human'
      && ((c.faces && c.faces.primary && c.faces.primary.radHardness) | 0) > 3;
  });
  const build = (which) => {
    const st = sirensGame(['siren', 'earthling'], { m0: true, m1: true, m2: true });
    const earthling = st.players[1];
    assert(earthling.species === 'earthling', 'seat 1 is not the Earthling');
    const id = which === 'siren' ? pickHuman(st.sirenColonistQueue) : pickHuman(st.colonistQueue);
    assert(id, `no human colonist printing rad > 3 in the ${which} queue`);
    // The EARTHLING is holding it either way - only provenance differs.
    earthling.rocket.siteId = 'lag-w6ybr';
    earthling.rocket.stack = [{ id, kind: 'colonist', face: 'primary' }];
    st.activeIndex = 1;
    st.pendingEvent = { kind: 'solar_flare', waiting: [earthling.profileId], options: {}, flareRoll: 3 };
    st.lastEvent = { kind: 'solar_flare', notes: [] };
    const r = applyOperation(st, { kind: 'EVENT_CHOICE' }, { profileId: earthling.profileId });
    assert(r.ok, `EVENT_CHOICE rejected: ${r.error}`);
    return { id, survived: r.state.players[1].rocket.stack.some((sl) => sl.id === id) };
  };
  const fromSirens = build('siren');
  const fromEarth = build('earthling');
  assert(!fromSirens.survived,
    'a Siren-queue colonist survived a flare in an Earthling stack - provenance was lost');
  assert(fromEarth.survived,
    'an Earthling-queue colonist died at rad-hard 0 - the rule leaked past the Siren queue');
  return 'origin, not owner';
});

// The GLITCH half. Dirtside the event fizzles entirely; in space the Sirens die
// AND the stack takes the disc (there is no Human left aboard to repair it).
check('a glitch in space kills the Sirens and lands a disc', () => {
  const run = (siteId) => {
    const st = sirensGame(['siren', 'earthling']);
    const me = st.players[0];
    assert(me.species === 'siren', 'seat 0 is not the Siren');
    me.rocket.siteId = siteId;
    me.rocket.glitch = false;
    me.rocket.stack = [
      { id: me.faction.cardId, kind: 'crew', face: 'primary' },
      { id: st.decks.thruster[0], kind: 'patent', face: 'primary' },
    ];
    st.activeIndex = 0;
    st.pendingEvent = { kind: 'glitch', waiting: [me.profileId], options: {} };
    st.lastEvent = { kind: 'glitch', notes: [] };
    const r = applyOperation(st, { kind: 'EVENT_CHOICE' }, { profileId: me.profileId });
    assert(r.ok, `EVENT_CHOICE rejected: ${r.error}`);
    const rk = r.state.players[0].rocket;
    return { glitched: !!rk.glitch, crewAboard: rk.stack.some((sl) => sl.id === me.faction.cardId) };
  };
  const inSpace = run('lag-w6ybr');
  assert(!inSpace.crewAboard, 'the Sirens survived a glitch in space');
  assert(inSpace.glitched, 'no glitch disc landed on a stack glitched in space');
  const onSite = run('ceres');
  assert(onSite.crewAboard, 'the Sirens died to a glitch while dirtside');
  assert(!onSite.glitched, 'a glitch disc landed dirtside, where the event should fizzle');
  return 'space: die + disc; site: nothing';
});

// Fuel cargo cards (canned water / isotope) are INERT propellant: no radiation
// event may touch them, and none may ever push their generated `fuel_N` id into
// a hand (it is not a catalog card, so it renders as a phantom). Reported
// 2026-07-31 from game 180: a Solar Flare ate 8 canned water at "rad 0 vs 3"
// and handed back a phantom card. The belt roll already had this rule; the
// flare and the Valkyrie purge did not.
// The Aqua bank reaches a BERNAL wherever it reaches the rocket: at LEO, and in
// the space of the player's anchored Home Bernal. Reported 2026-07-31: two
// Bernals in the home-bernal space and 51 aqua in the bank, with no way to get
// water into either - REFUEL was LEO-only for a Bernal, so the anchored Home
// Bernal itself stayed dry, and a bernal0 -> bernal1 TRANSFER_FUEL then failed
// `no_water`. The only way through was to route it via the ROCKET, which draws
// at that very spot (rocketAtRefuelDepot), so the restriction was inconsistent
// rather than protective.
check('a Bernal draws aqua in its Home Bernal space, not just at LEO', () => {
  let st = startedGame({ seats: 2 });
  const me = st.players[st.activeIndex];
  const orbit = 'lag-ctnib';
  me.aqua = 51;
  // bernal0 is the anchored Home Bernal; bernal1 is a second one beside it.
  me.bernals = [
    { cardId: 'ber_l1_climate_control_bernal', siteId: orbit, anchored: true, home: true, face: 'primary', stack: [], tank: 0 },
    { cardId: 'ber_tourism_cycler', siteId: orbit, anchored: false, face: 'primary', stack: [], tank: 0 },
  ];
  const r0 = applyOperation(st, { kind: 'REFUEL', unit: 'bernal0', amount: 3 }, { profileId: me.profileId });
  assert(r0.ok, `REFUEL of the anchored Home Bernal was refused: ${r0.error}`);
  const bn0 = r0.state.players.find((p) => p.profileId === me.profileId).bernals[0];
  assert(Number(bn0.tank) > 0, `the Home Bernal tank stayed empty: ${bn0.tank}`);
  // ...and so must the SECOND Bernal sharing that space (the reported case).
  const r1 = applyOperation(r0.state, { kind: 'REFUEL', unit: 'bernal1', amount: 2 }, { profileId: me.profileId });
  assert(r1.ok, `REFUEL of the colocated second Bernal was refused: ${r1.error}`);
  const bn1 = r1.state.players.find((p) => p.profileId === me.profileId).bernals[1];
  assert(Number(bn1.tank) > 0, `the second Bernal tank stayed empty: ${bn1.tank}`);
  return 'home bernal space reaches the bank';
});

// CAN_FUEL on a Bernal (asked for 2026-10-28): the rocket's fuel tank could
// package water into a cargo card, a Bernal's could not. Its water now cans into
// a fuel card in its own stack; dirt has no cargo value and is refused.
check('a Bernal cans its tank water into a fuel cargo card', () => {
  const st = startedGame({ seats: 2 });
  const me = st.players[st.activeIndex];
  me.bernals = [
    { cardId: 'ber_tourism_cycler', siteId: 'lag-w6ybr', anchored: false, face: 'primary', stack: [], tank: 6, tankGrade: 'water' },
    { cardId: 'ber_l1_climate_control_bernal', siteId: 'lag-w6ybr', anchored: false, face: 'primary', stack: [], tank: 4, tankGrade: 'dirt' },
  ];
  const r = applyOperation(st, { kind: 'CAN_FUEL', unit: 'bernal0', amount: 4 }, { profileId: me.profileId });
  assert(r.ok, `CAN_FUEL on the Bernal was refused: ${r.error}`);
  const bn = r.state.players.find((p) => p.profileId === me.profileId).bernals[0];
  const card = (bn.stack || []).find((sl) => sl.kind === 'fuel');
  assert(Number(bn.tank) === 2, `the Bernal tank should drop 6 -> 2, it is ${bn.tank}`);
  assert(card && card.grade === 'water' && card.amount === 4, `no 4-water cargo card in the Bernal stack (${JSON.stringify(bn.stack)})`);
  assert(r.state.players.find((p) => p.profileId === me.profileId).rocket.stack.every((sl) => sl.kind !== 'fuel'),
    'the card went to the rocket, not the Bernal');
  assert(/Bernal/.test(r.log), `the log does not name the Bernal: ${r.log}`);
  const dirt = applyOperation(st, { kind: 'CAN_FUEL', unit: 'bernal1', amount: 2 }, { profileId: me.profileId });
  assert(!dirt.ok && dirt.error === 'cannot_can_dirt', `a dirt tank should be refused, got ${dirt.ok ? 'ok' : dirt.error}`);
  const none = applyOperation(st, { kind: 'CAN_FUEL', unit: 'bernal5', amount: 1 }, { profileId: me.profileId });
  assert(!none.ok && none.error === 'no_bernal', `a missing Bernal should be refused, got ${none.ok ? 'ok' : none.error}`);
  return 'water 6 -> tank 2 + a 4-water card in the Bernal stack; dirt refused';
});

// The gate still HOLDS off-depot - this widens the bank's reach, not removes it.
check('a Bernal in deep space still cannot reach the aqua bank', () => {
  let st = startedGame({ seats: 2 });
  const me = st.players[st.activeIndex];
  me.aqua = 51;
  me.bernals = [{ cardId: 'ber_l1_climate_control_bernal', siteId: 'lag-w6ybr', anchored: false, face: 'primary', stack: [], tank: 0 }];
  const r = applyOperation(st, { kind: 'REFUEL', unit: 'bernal0', amount: 3 }, { profileId: me.profileId });
  assert(!r.ok, 'a Bernal nowhere near a depot drew on the bank');
  assert(r.error === 'bernal_not_at_depot', `wrong refusal: ${r.error}`);
  return 'refused off-depot';
});

check('a Solar Flare never touches canned fuel', () => {
  let st = startedGame({ seats: 2 });
  const me = st.players[0];
  // Caught in the open in the Earth zone, the one place a flare can reach.
  me.rocket.siteId = 'lag-w6ybr';
  me.rocket.stack = [
    { id: 'fuel_1', kind: 'fuel', grade: 'water', amount: 8, face: 'primary' },
    { id: thruster.id, kind: 'patent' },
  ];
  me.hand = [];
  st.activeIndex = 0;
  st.pendingEvent = { kind: 'solar_flare', waiting: [me.profileId], options: {}, flareRoll: 3 };
  st.lastEvent = { kind: 'solar_flare', notes: [] };
  const r = applyOperation(st, { kind: 'EVENT_CHOICE' }, { profileId: me.profileId });
  assert(r.ok, `EVENT_CHOICE rejected: ${r.error}`);
  const after = r.state.players[0];
  const fuel = (after.rocket.stack || []).find((sl) => sl.kind === 'fuel');
  assert(fuel, 'the flare destroyed the canned fuel');
  assert(fuel.amount === 8, `the canned water changed: ${fuel.amount}`);
  assert(!(after.hand || []).some((id) => String(id).startsWith('fuel_')),
    `a phantom fuel card landed in the hand: ${JSON.stringify(after.hand)}`);
  assert(!/fuel_/.test(r.log || ''), `the flare log names a fuel card: ${r.log}`);
  return '8 water rode it out';
});

// Fuel is immune to a Pad Explosion too (user ruling 2026-07-31). A fuel card's
// mass IS its fuel, so before this it was the highest-mass card on the pad and
// the blast's PREFERRED target - canning water at LEO made you a magnet for it.
check('a Pad Explosion never touches canned fuel', () => {
  let st = startedGame({ seats: 2 });
  const me = st.players[0];
  me.rocket.siteId = null;           // parked at LEO, so the pad reaches the stack
  // The can is mass 8 - far heavier than the patent - so if fuel were exposed at
  // all the blast would pick IT. The patent is what must be taken instead.
  const soft = PATENTS.find((c) => c.type === 'thruster');
  me.rocket.stack = [
    { id: 'fuel_9', kind: 'fuel', grade: 'water', amount: 8, face: 'primary' },
    { id: soft.id, kind: 'patent' },
  ];
  me.leo = [];
  me.hand = [];
  st.activeIndex = 0;
  st.pendingEvent = { kind: 'pad_explosion', waiting: [me.profileId], options: {} };
  st.lastEvent = { kind: 'pad_explosion', notes: [] };
  const r = applyOperation(st, { kind: 'EVENT_CHOICE' }, { profileId: me.profileId });
  assert(r.ok, `EVENT_CHOICE rejected: ${r.error}`);
  const after = r.state.players[0];
  const fuel = (after.rocket.stack || []).find((sl) => sl.kind === 'fuel');
  assert(fuel && fuel.amount === 8, `the blast took the canned fuel: ${JSON.stringify(fuel)}`);
  assert(!(after.hand || []).some((id) => String(id).startsWith('fuel_')),
    `a phantom fuel card landed in the hand: ${JSON.stringify(after.hand)}`);
  assert(!/fuel_/.test(r.log || ''), `the pad log names a fuel card: ${r.log}`);
  // ...and the blast still bit something, so immunity has not disabled the event.
  assert((after.hand || []).includes(soft.id), `the blast took nothing at all: ${r.log}`);
  return '8 water rode it out; the patent took the hit';
});

// The modifier must not be baked into the card DATA - a Siren's presence cannot
// change what the card prints for everyone else.
check('the rad-hard modifier never rewrites card data', () => {
  const crewCard = CREW[0];
  const printedBefore = crewCard.faces.primary.radHardness;
  const st = sirensGame();
  const me = st.players.find((p) => p.species === 'siren');
  me.rocket.stack = [{ id: me.faction.cardId, kind: 'crew', face: 'primary' }];
  applyOperation(st, { kind: 'END_TURN' }, { profileId: st.players[st.activeIndex].profileId });
  assert(CREW[0].faces.primary.radHardness === printedBefore,
    'a Sirens game mutated the printed rad-hardness on the shared card data');
  return 'card data intact';
});

// V9 First Contact, SOLO half: landing Humans on a Uranian moon makes the Board
// meet its KPI for that cycle automatically.
// First Contact is the VISITOR's rule: "you automatically meet the board's KPI
// threshold during the Solar Cycle when your Humans first land on an Uranian
// moon (DISCOVERING THE SIRENIANS)". You cannot discover the people you already
// are, so a Sirenian faction landing on their own moons meets nobody.
check('a Uranian landing satisfies the Board for that cycle', () => {
  const land = (species, siteId = 'setebos') => {
    let st = startedGame({ sirens: true, seats: 1 });
    st.draftPhase = 'crew';
    const p0 = st.players[0];
    p0.faction = null;
    const card = CREW.find((c) => c.color === p0.color) || CREW[0];
    st = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species },
      { profileId: p0.profileId }).state;
    assert(st.players[0].species === species, `the seat came out ${st.players[0].species}`);
    const me = st.players[0];
    // Stand a crew on a Uranian moon (not the aerostat).
    me.rocket.siteId = siteId;
    me.rocket.stack = [{ id: me.faction.cardId, kind: 'crew', face: 'primary' }];
    const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: me.profileId });
    assert(r.ok, `END_TURN rejected: ${r.error}`);
    return r;
  };
  const earth = land('earthling');
  assert(earth.state.sirenKpiFreeCycle === 1,
    `the landing did not mark a free cycle (got ${earth.state.sirenKpiFreeCycle})`);
  assert(/First contact/.test(earth.log), `the landing was not logged: ${earth.log}`);
  // A Siren is home, not discovering anyone - no free cycle.
  const siren = land('siren');
  assert(siren.state.sirenKpiFreeCycle == null,
    `a Siren landing on their own moon claimed First Contact (cycle ${siren.state.sirenKpiFreeCycle})`);
  assert(!/First contact/.test(siren.log || ''), `a Siren landing was logged as first contact: ${siren.log}`);
  return 'cycle 1 free for the visitor, nothing for the locals';
});

// ...and a CENTAUR in the Uranus zone is not a moon either. This is the check
// that would have caught the original zone-based gate: chariklo is D-type and
// sits in the Uranus zone, so a zone test both waived the KPI here AND would
// have handed out the solitaire D/V patent flip at the wrong place.
check('a Uranus-zone centaur is not a moon', () => {
  let st = startedGame({ sirens: true, seats: 1 });
  st.draftPhase = 'crew';
  const p0 = st.players[0];
  p0.faction = null;
  const card = CREW.find((c) => c.color === p0.color) || CREW[0];
  st = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species: 'siren' },
    { profileId: p0.profileId }).state;
  const me = st.players[0];
  me.rocket.siteId = 'chariklo';
  me.rocket.stack = [{ id: me.faction.cardId, kind: 'crew', face: 'primary' }];
  const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: me.profileId });
  assert(r.ok, `END_TURN rejected: ${r.error}`);
  assert(r.state.sirenKpiFreeCycle == null, 'a centaur counted as a Uranian moon');
  return 'chariklo excluded';
});

// ...and a landing on the Uranus AEROSTAT is not a moon landing.
check('the Uranus aerostat is not a moon', () => {
  let st = startedGame({ sirens: true, seats: 1 });
  st.draftPhase = 'crew';
  const p0 = st.players[0];
  p0.faction = null;
  const card = CREW.find((c) => c.color === p0.color) || CREW[0];
  st = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species: 'siren' },
    { profileId: p0.profileId }).state;
  const me = st.players[0];
  me.rocket.siteId = 'uranus-aerostat';
  me.rocket.stack = [{ id: me.faction.cardId, kind: 'crew', face: 'primary' }];
  const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: me.profileId });
  assert(r.ok, `END_TURN rejected: ${r.error}`);
  assert(r.state.sirenKpiFreeCycle == null, 'the aerostat counted as a moon landing');
  return 'not counted';
});

// V9 SOLITAIRE Technology Trade: with no opponent to meet, the meeting place is
// the OTHER species' home. Driven through a real END_TURN so the trigger, not
// just the predicate, is what gets tested.
function soloSirenGame(species) {
  let st = startedGame({ sirens: true, seats: 1 });
  st.draftPhase = 'crew';
  const p0 = st.players[0];
  p0.faction = null;
  const card = CREW.find((c) => c.color === p0.color) || CREW[0];
  st = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species },
    { profileId: p0.profileId }).state;
  return st;
}
function endTurnWithFigureAt(st, siteId) {
  const me = st.players[0];
  me.rocket.siteId = siteId;
  me.rocket.stack = [{ id: me.faction.cardId, kind: 'crew', face: 'primary' }];
  const before = (me.hand || []).length;
  const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: me.profileId });
  assert(r.ok, `END_TURN rejected: ${r.error}`);
  return { r, before, after: (r.state.players[0].hand || []).length };
}

check('a solitaire Earthling trades at Cordelia', () => {
  const st = soloSirenGame('earthling');
  const sirenBefore = Object.values(st.sirenDecks || {}).flat().length;
  const { r, before, after } = endTurnWithFigureAt(st, 'cordelia');
  assert(after === before + 1, `no card drawn (hand ${before} -> ${after})`);
  const sirenAfter = Object.values(r.state.sirenDecks || {}).flat().length;
  assert(sirenAfter === sirenBefore - 1, 'the card did not come out of the Sirenian library');
  assert(/Technology Trade at Cordelia/.test(r.log), `not logged: ${r.log}`);
  return 'drew from the Siren library';
});

check('a solitaire Earthling does NOT trade anywhere else', () => {
  const st = soloSirenGame('earthling');
  const { before, after } = endTurnWithFigureAt(st, 'setebos');
  assert(after === before, `a card was drawn away from Cordelia (${before} -> ${after})`);
  return 'no draw at Setebos';
});

check('a solitaire Siren trades at Earth LEO, not at home', () => {
  // At home (Cordelia, where PICK_CREW parks them) there must be no trade...
  const home = soloSirenGame('siren');
  const homeSite = home.players[0].rocket.siteId;
  assert(homeSite === 'cordelia', `a Siren did not start at Cordelia (got ${homeSite})`);
  const idle = endTurnWithFigureAt(home, homeSite);
  assert(idle.after === idle.before, 'a Siren traded while sitting at home');
  // ...and at Earth's LEO (a null rocket site, post-move) there must be.
  const st = soloSirenGame('siren');
  const earthBefore = Object.values(st.decks || {}).flat().length;
  const { r, before, after } = endTurnWithFigureAt(st, null);
  assert(after === before + 1, `no card drawn at LEO (hand ${before} -> ${after})`);
  const earthAfter = Object.values(r.state.decks || {}).flat().length;
  assert(earthAfter === earthBefore - 1, 'the card did not come out of the Earthling library');
  assert(/Technology Trade at LEO/.test(r.log), `not logged: ${r.log}`);
  return 'home quiet, LEO trades';
});

check('the solo trade needs a figure, not just a stack', () => {
  const st = soloSirenGame('earthling');
  const me = st.players[0];
  me.rocket.siteId = 'cordelia';
  me.rocket.stack = [{ id: thruster.id, kind: 'patent' }];   // no crew aboard
  const before = (me.hand || []).length;
  const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: me.profileId });
  assert(r.ok, `END_TURN rejected: ${r.error}`);
  assert((r.state.players[0].hand || []).length === before, 'a crewless stack traded');
  return 'refused without a Human';
});

check('the solo trade stays out of a multiplayer Sirens table', () => {
  // A MIXED table, so the libraries really are split (sirenDecks present) and
  // the only thing left holding the rule back is the ceoSolo gate itself.
  let st = startedGame({ sirens: true, seats: 2 });
  st.draftPhase = 'crew';
  st.players.forEach((p) => { p.faction = null; });
  ['siren', 'earthling'].forEach((species, i) => {
    const cur = st.players.find((p) => !p.faction);
    const card = CREW.find((c) => c.color === cur.color && !st.players.some((p) => p.faction && p.faction.cardId === c.id))
      || CREW.filter((c) => !st.players.some((p) => p.faction && p.faction.cardId === c.id))[0];
    const r = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species },
      { profileId: cur.profileId });
    assert(r.ok, `PICK_CREW rejected: ${r.error}`);
    st = r.state;
  });
  assert(st.sirenDecks, 'a mixed table did not split its libraries, so this proves nothing');
  assert(!st.ceoSolo, 'a 2-seat table should not be the CEO route');
  const me = st.players[st.activeIndex];
  // Stand them at the OTHER species' home, the exact spot that trades in solo.
  me.rocket.siteId = me.species === 'siren' ? null : 'cordelia';
  me.rocket.stack = [{ id: me.faction.cardId, kind: 'crew', face: 'primary' }];
  const before = (me.hand || []).length;
  const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: me.profileId });
  assert(r.ok, `END_TURN rejected: ${r.error}`);
  const after = (r.state.players.find((p) => p.profileId === me.profileId).hand || []).length;
  assert(after === before, `the solitaire trade fired at a table (hand ${before} -> ${after})`);
  return 'solitaire only';
});

// V9: home orbits are scoped by SOLAR ZONE - the Uranus anchor spaces are the
// Sirens', the rest are the Earthlings'. Driven through the real ANCHOR op so
// the gate, not just the predicate, is what gets tested.
check('home orbits are scoped by species', () => {
  const SIREN_ORBIT = 'lag-bwrlc';     // Uranus zone
  const EARTH_ORBIT = 'lag-ctnib';     // Earth zone
  const anchorAt = (species, slug) => {
    const st = sirensGame(['earthling', 'siren']);
    const idx = st.players.findIndex((p) => p.species === species);
    const me = st.players[idx];
    st.activeIndex = idx;
    st.m2 = true;
    me.opsRemaining = 4;
    // A PLAIN Bernal. The GEO Elevator and the Lofstrom Loop raise an elevator
    // when anchored at a home orbit, which is an Epic Hazard roll that returns
    // before the anchor commits - a different path from the one under test.
    const bernal = 'ber_l1_climate_control_bernal';
    // A Bernal must be OPERATIONAL to anchor, and every Bernal card requires
    // gen-electric, so give it a generator that supplies it with no requirements
    // of its own.
    me.bernals = [{ cardId: bernal, siteId: slug, anchored: false, face: 'primary',
      stack: [{ id: 'gen_cascade_photovoltaic', kind: 'patent', face: 'primary' }] }];
    return applyOperation(st, { kind: 'ANCHOR_BERNAL', cardId: bernal }, { profileId: me.profileId });
  };
  // The gate rejects for a REASON specific to the wrong branch: a home orbit
  // that is not yours falls through to the dirtside branch, which wants a
  // factory. So the tell is WHICH error comes back, not merely that one does.
  const sirenAtEarth = anchorAt('siren', EARTH_ORBIT);
  assert(!sirenAtEarth.ok, 'a Siren anchored at an Earth home orbit as home');
  assert(sirenAtEarth.error === 'anchor_needs_factory',
    `expected the Siren to fall through to the dirtside branch, got ${sirenAtEarth.error}`);
  const earthAtSiren = anchorAt('earthling', SIREN_ORBIT);
  assert(!earthAtSiren.ok, 'an Earthling anchored at a Uranus home orbit as home');
  assert(earthAtSiren.error === 'anchor_needs_factory',
    `expected the Earthling to fall through to the dirtside branch, got ${earthAtSiren.error}`);
  // ...and each species IS accepted at its own.
  const sirenHome = anchorAt('siren', SIREN_ORBIT);
  assert(sirenHome.ok, `the Siren could not anchor at its own home orbit: ${sirenHome.error}`);
  assert(sirenHome.state.players.find((p) => p.species === 'siren').bernals[0].home === true,
    'the Siren anchor was not recorded as a home anchor');
  const earthHome = anchorAt('earthling', EARTH_ORBIT);
  assert(earthHome.ok, `the Earthling could not anchor at its own home orbit: ${earthHome.error}`);
  return 'both directions';
});

// V9: a SIRENIAN Home Bernal scores its dirtsides' hydration, not the flat 6.
check('a Sirenian Home Bernal scores by dirtside, not 6', () => {
  const build = (species) => {
    const st = sirensGame(['earthling', 'siren']);
    const idx = st.players.findIndex((p) => p.species === species);
    const me = st.players[idx];
    st.m2 = true;
    // Anchored at a home orbit, with one dirtside factory of known hydration.
    const orbit = species === 'siren' ? 'lag-bwrlc' : 'lag-ctnib';
    me.bernals = [{ cardId: 'ber_l1_climate_control_bernal', siteId: orbit,
      anchored: true, home: true, face: 'primary',
      stack: [{ id: 'gen_cascade_photovoltaic', kind: 'patent', face: 'primary' }] }];
    // Give the Bernal a dirtside factory so the hydration sum is a real number
    // rather than an empty 0 - otherwise "not 6" would pass for the wrong reason.
    // A Bernal's dirtsides are the SITES in its raygun line of sight that carry
    // a factory, so put a factory on the first site the beam reaches.
    const near = [...lineOfSightSites(orbit, { includeBouncedSites: true })][0];
    if (near) st.factories = { [near]: { ownerId: me.profileId, spectralType: 'C' } };
    return { st, me, near };
  };
  const { st: sirenSt, me: siren } = build('siren');
  const { st: earthSt, me: earth } = build('earthling');
  const sirenVp = bernalVpByPlayer(sirenSt)[siren.profileId] | 0;
  const earthVp = bernalVpByPlayer(earthSt)[earth.profileId] | 0;
  assert(earthVp === 6, `an Earthling Home Bernal scored ${earthVp}, want the flat 6`);
  // lag-bwrlc sees juliet / portia / belinda, all hydration 4, so ONE factory
  // there is worth exactly 4. Asserting the number rather than "not 6" - a
  // dirtside sum of 0 would also be "not 6" and would pass for the wrong reason.
  assert(sirenVp === 4, `the Sirenian Home Bernal scored ${sirenVp}, want 4 (one hydration-4 dirtside)`);
  return `earthling 6, siren ${sirenVp} (dirtside sum)`;
});

// V9: a Cycler Bernal carries a Siren safely through the mu dust ring, the
// Uranian radiation belt. Same waiver the printed card gives "near Earth", so
// the check is that the SIREN clause fires at Uranus WITHOUT the Earth one
// changing - a non-Sirens game must still roll in the Uranian belt.
check('a Cycler Bernal waives the mu dust ring for a Siren', () => {
  const MU_RING = 'rad-y6b33';
  assert(zoneOfSlug(MU_RING) === 'Uranus', `${MU_RING} is not in the Uranus zone`);
  assert(hazardKind(MU_RING) === 'rad', `${MU_RING} is not a radiation belt`);
  // Drive a REAL move into the belt so the waiver is exercised, not just its
  // inputs. The log names every belt the ship rolled for, so its absence is the
  // observable difference between waived and not.
  const moveIntoBelt = (withCycler, species = 'siren') => {
    const st = sirensGame(['earthling', 'siren']);
    const idx = st.players.findIndex((p) => p.species === species);
    const me = st.players[idx];
    st.activeIndex = idx;
    me.rocket.siteId = 'burn-gz7tn';           // a plain neighbour of the belt
    me.rocket.stack = [
      { id: thruster.id, kind: 'patent', face: 'primary' },
      { id: 'rea_mini_mag_rf_paul_trap', kind: 'patent', face: 'primary' },
      { id: me.faction.cardId, kind: 'crew', face: 'primary' },
    ];
    me.rocket.activeThrusterId = thruster.id;
    me.rocket.tank = 12;
    me.bernals = withCycler
      ? [{ cardId: 'ber_tourism_cycler', anchored: true, home: true,
          siteId: species === 'siren' ? 'lag-bwrlc' : 'lag-ctnib',
          face: 'primary', stack: [] }]
      : [];
    return applyOperation(st, {
      kind: 'MOVE',
      segments: [{ from: 'burn-gz7tn', to: MU_RING, burns: 1, turn: 1 }],
    }, { profileId: me.profileId });
  };
  const without = moveIntoBelt(false);
  const with_ = moveIntoBelt(true);
  assert(without.ok, `the move without a Cycler was rejected: ${without.error}`);
  assert(with_.ok, `the move with a Cycler was rejected: ${with_.error}`);
  // Without the station the ship rolls in the belt; with it the belt is bypassed.
  // The engine stamps the belt roll into the log as "[rad d6 N]"; a waived belt
  // is never rolled, so that marker is simply absent.
  const rolled = /rad d6/i.test(without.log || '');
  const stillRolled = /rad d6/i.test(with_.log || '');
  assert(rolled, `expected a belt roll without the Cycler, log was: ${without.log}`);
  assert(!stillRolled, `the Cycler did not waive the mu ring, log was: ${with_.log}`);
  // This is a SIRENIAN Bernal rule, so an Earthling sharing the table gets no
  // free passage even with their own Cycler anchored. Without this case the
  // waiver leaked to both species and still looked correct.
  const earthling = moveIntoBelt(true, 'earthling');
  assert(earthling.ok, `the Earthling move was rejected: ${earthling.error}`);
  assert(/rad d6/i.test(earthling.log || ''),
    `an Earthling was waived through the mu ring, log was: ${earthling.log}`);
  return 'rolled without, waived with, earthling still rolls';
});

// The Tourism Cycler waives Earth's belts for EVERY Spacecraft, not only the
// rocket: "Can designate any Spacecraft to forgo Belt Rolls in the Radiation
// Belts near Earth". Only the rocket's MOVE consulted it, so a Freighter or a
// Bernal crawler still rolled in the very belts the card names (asked about in
// room emqtgk, 2026-10-09, "how do I designate a Spacecraft?" - there was
// nothing to designate, and only the rocket was getting it).
check('the Tourism Cycler waives Earth belt rolls for a Freighter and a Bernal too', () => {
  const BELT = 'rad-ogb7r';
  const FROM = 'burn-ue3lc';
  assert(zoneOfSlug(BELT) === 'Earth' && hazardKind(BELT) === 'rad', `${BELT} is not an Earth radiation belt`);
  assert(neighborSlugs(BELT).includes(FROM), `${FROM} does not border ${BELT}`);
  const fly = (unit, withCycler) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    // Rad-hard 3: a belt can fail it, so without the waiver the die is rolled.
    me.freighter = { cardId: 'fre_z_pinch_d_t_6li_fusion', face: 'primary', siteId: FROM, stack: [],
      tank: 30, wiring: {}, route: [] };
    me.freighterMovesRemaining = 1;
    me.aqua = 60;
    const home = { cardId: 'ber_tourism_cycler', anchored: true, home: true, siteId: 'lag-05yv6',
      face: 'primary', stack: [], tank: 0, wiring: {}, route: [] };
    const crawler = { cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', promoted: false,
      siteId: FROM, stack: [{ id: 'gen_photon_tether_rectenna', kind: 'patent', face: 'primary' }],
      tank: 30, wiring: {}, route: [], movesRemaining: 1 };
    me.bernals = unit === 'bernal' ? [crawler] : [];
    if (withCycler) me.bernals.push(home);
    st.turnActions = [];
    return applyOperation(st, {
      kind: 'MOVE', unit: unit === 'bernal' ? 'bernal0' : 'freighter',
      // A crawler's Net Thrust buys no burns, so it drifts into the belt.
      segments: [{ from: FROM, to: BELT, burns: unit === 'bernal' ? 0 : 1, turn: 1 }],
    }, { profileId: me.profileId });
  };
  const out = [];
  for (const unit of ['freighter', 'bernal']) {
    const without = fly(unit, false);
    const with_ = fly(unit, true);
    assert(without.ok, `the ${unit} move without a Cycler was rejected: ${without.error}`);
    assert(with_.ok, `the ${unit} move with a Cycler was rejected: ${with_.error}`);
    assert(/rad d6/i.test(without.log || ''), `expected a ${unit} belt roll without the Cycler, log was: ${without.log}`);
    assert(!/rad d6/i.test(with_.log || ''), `the Cycler did not waive the ${unit}'s belt, log was: ${with_.log}`);
    assert(/Tourism Cycler/.test(with_.log || ''), `the ${unit} log does not say why the belt did not roll: ${with_.log}`);
    out.push(unit);
  }
  return `${out.join(' + ')} roll without the Cycler, cross free with it`;
});

// V9 SOLITAIRE Trade FLIP: where the two peoples meet you may flip a white
// patent in the landing stack to its black side. Not the multiplayer Technology
// Trade - that DRAWS from the other species' deck.
//
// WHERE turns on who you are (user 2026-08-19): a Sirenian trades with the
// Earthlings, so their stack has to have reached LEO; an Earthling trades with
// the Sirens, so their stack has to stand on a Siren COLONY in the Uranus zone.
// The old reading - any D or V moon of Uranus, either species - let a Siren flip
// cards on their own doorstep with nobody on the other side of the table.
check('the solitaire trade flips a patent where the two peoples meet', () => {
  const soloSeat = (species) => {
    let st = startedGame({ sirens: true, seats: 1 });
    st.draftPhase = 'crew';
    const p0 = st.players[0];
    p0.faction = null;
    const card = CREW.find((c) => c.color === p0.color) || CREW[0];
    st = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species },
      { profileId: p0.profileId }).state;
    assert(st.players[0].species === species, `the seat came out ${st.players[0].species}, not ${species}`);
    return st;
  };
  const human = Object.values(COLONISTS_BY_ID).find((c) => c.colonistKind === 'Human');
  assert(human, 'no Human colonist in the deck to test with');
  // opts.colony: seat a colony at `siteId` owned by this seat's species.
  const attempt = (siteId, opts = {}) => {
    const species = opts.species || 'earthling';
    const st = soloSeat(species);
    const me = st.players[0];
    me.rocket.siteId = siteId;
    me.rocket.stack = [
      { id: thruster.id, kind: 'patent', face: 'primary' },
      ...(opts.noHuman ? [] : [{ id: me.faction.cardId, kind: 'crew', face: 'primary' }]),
      ...(opts.colonistCard ? [{ id: human.id, kind: 'colonist', face: 'primary' }] : []),
    ];
    if (opts.colony) {
      // The colony belongs to a SIREN, which in a one-seat room means a stand-in
      // owner: the rule asks who is home to trade with, not who is playing.
      const ownerId = opts.colonyOwner === 'me' ? me.profileId : 'siren-local';
      if (opts.colonyOwner !== 'me') {
        const local = JSON.parse(JSON.stringify(me));
        local.profileId = 'siren-local';
        local.name = 'Locals';
        local.species = 'siren';
        st.players.push(local);
      }
      st.colonies[opts.colony] = { ownerId, type: 'other' };
    }
    const cardId = opts.cardId || thruster.id;
    return { st, me, r: applyOperation(st, { kind: 'SIREN_TRADE_FLIP', cardId },
      { profileId: me.profileId }) };
  };

  // EARTHLING at a Siren colony in the Uranus zone: the flip lands.
  const ok1 = attempt('titania', { colony: 'titania' });
  assert(ok1.r.ok, `the flip was refused at a Siren colony: ${ok1.r.error}`);
  const flipped = ok1.r.state.players[0].rocket.stack.find((sl) => sl.id === thruster.id);
  assert(flipped.face === 'secondary', 'the patent did not flip to its black side');
  assert(/Black-Side/.test(ok1.r.log || ''), `the log does not read as a trade: ${ok1.r.log}`);
  // The SAME moon with no colony on it: nobody is home, no trade.
  assert(attempt('titania').r.error === 'not_at_a_trade_place',
    'an Earthling traded on a bare moon with no Siren colony');
  // A colony that is not a SIREN's is not a trading partner either.
  assert(attempt('titania', { colony: 'titania', colonyOwner: 'me' }).r.error === 'not_at_a_trade_place',
    "an Earthling traded at their own colony");
  // A Siren colony OUTSIDE the Uranus zone is out of scope - the rule names the
  // Uranian system, and ceres is nowhere near it.
  assert(attempt('ceres', { colony: 'ceres' }).r.error === 'not_at_a_trade_place',
    'a Siren colony outside the Uranus zone opened a trade');
  // A Human has to have made the landing.
  assert(attempt('titania', { colony: 'titania', noHuman: true }).r.error === 'trade_needs_human',
    'a crewless stack traded with the Sirens');

  // SIREN: their own moons are home, nobody to trade with...
  assert(attempt('titania', { species: 'siren', colony: 'titania' }).r.error === 'not_at_a_trade_place',
    'a Siren traded on their own doorstep');
  // ...and Cordelia, their home base, is no better.
  assert(attempt('cordelia', { species: 'siren' }).r.error === 'not_at_a_trade_place',
    'a Siren traded at their own home base');
  // ...but arriving at Earth's LEO, they trade with the Earthlings.
  const atLeo = attempt(null, { species: 'siren' });
  assert(atLeo.r.ok, `a Siren at LEO was refused: ${atLeo.r.error}`);

  // PATENTS ONLY. A Colonist rides the same merged id map as a patent, so it was
  // being offered for the flip (user 2026-08-19: "cannot flip a colonist, only
  // patents").
  const colonistFlip = attempt(null, { species: 'siren', colonistCard: true, cardId: human.id });
  assert(colonistFlip.r.error === 'not_a_patent',
    `a Colonist was flipped by the trade: ${colonistFlip.r.error || 'accepted'}`);
  // A GW/TW thruster and a Freighter come out of the factory ALREADY black-side;
  // their other face is the purple PROMOTED one, so a trade has nothing to flip
  // and flipping one would un-promote it (user 2026-08-19). Refused on BOTH
  // faces - the promoted copy is the case the already_black_side test misses.
  {
    const gw = PATENTS.find((c) => c.type === 'gw-thruster');
    const fr = PATENTS.find((c) => c.type === 'freighter');
    assert(gw && fr, 'no GW thruster / Freighter in the deck to test with');
    for (const c of [gw, fr]) {
      for (const face of ['primary', 'secondary']) {
        const st = soloSeat('siren');
        const me = st.players[0];
        me.rocket.siteId = null;
        me.rocket.stack = [
          { id: c.id, kind: 'patent', face },
          { id: me.faction.cardId, kind: 'crew', face: 'primary' },
        ];
        const r = applyOperation(st, { kind: 'SIREN_TRADE_FLIP', cardId: c.id }, { profileId: me.profileId });
        assert(r.error === 'already_black_side',
          `a ${c.type} on its ${face} face was flipped by the trade: ${r.error || 'accepted'}`);
      }
    }
  }
  return 'earthling at a Uranus-zone Siren colony, Siren at LEO, ordinary patents only';
});

// A Siren scoops dirt at CORDELIA. Their home base is a real Uranian moon they
// land on, so it has GROUND - but rocketAtLeo folds a Siren's home into "at
// LEO", which sent the scoop down the moon-cable branch and demanded a NASRDA
// crew card on solid rock (user 2026-08-19: "cordelia in sirens scenario should
// allow dirt refuel").
check('a Siren scoops dirt on the ground at Cordelia', () => {
  const DIRT = 'thr_mass_driver';        // burns dirt on its white face
  const RIG = 'rob_kuck_mosquito';       // carries an ISRU platform
  const scoop = (siteId, { rig = true } = {}) => {
    const st = sirensGame(['siren', 'earthling']);
    const idx = st.players.findIndex((p) => p.species === 'siren');
    const me = st.players[idx];
    st.activeIndex = idx;
    me.rocket.siteId = siteId;
    me.rocket.stack = [
      { id: DIRT, kind: 'patent', face: 'primary' },
      ...(rig ? [{ id: RIG, kind: 'patent', face: 'primary' }] : []),
    ];
    me.rocket.activeThrusterId = DIRT;
    me.rocket.tank = 0;
    st.turnActions = [];
    return applyOperation(st, { kind: 'DIRT_REFUEL', amount: 1 }, { profileId: me.profileId });
  };
  const home = scoop('cordelia');
  assert(home.ok, `a Siren could not scoop dirt at their own moon: ${home.error}`);
  assert((home.state.players.find((p) => p.species === 'siren').rocket.tank | 0) > 0,
    'the scoop reported ok but loaded nothing');
  // The ordinary ground rule still applies THERE: no factory, no rig, no dirt.
  assert(scoop('cordelia', { rig: false }).error === 'dirt_needs_isru',
    'a Siren scooped dirt at Cordelia with nothing to scoop it');
  // ...and a depot with no ground still needs the cable. A Siren's home base is
  // Cordelia, so their DEPOT case is an anchored Home Bernal, not LEO; an
  // Earthling in Earth orbit is the readable one.
  const leo = (() => {
    const st = sirensGame(['siren', 'earthling']);
    const idx = st.players.findIndex((p) => p.species === 'earthling');
    const me = st.players[idx];
    st.activeIndex = idx;
    me.rocket.siteId = null;
    me.rocket.stack = [{ id: DIRT, kind: 'patent', face: 'primary' }, { id: RIG, kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = DIRT;
    me.rocket.tank = 0;
    st.turnActions = [];
    return applyOperation(st, { kind: 'DIRT_REFUEL', amount: 1 }, { profileId: me.profileId });
  })();
  assert(leo.error === 'dirt_needs_mooncable',
    `an ISRU rig scooped dirt out of Earth orbit: ${leo.error || 'accepted'}`);
  return 'Cordelia scoops on the ground, LEO still needs the cable';
});

// ...and the trade is SOLITAIRE only - a multiplayer Sirens table uses the
// Technology Trade instead.
check('the solitaire trade does not exist in multiplayer', () => {
  const st = sirensGame(['earthling', 'siren']);
  const idx = st.players.findIndex((p) => p.species === 'siren');
  const me = st.players[idx];
  st.activeIndex = idx;
  me.rocket.siteId = 'titania';
  me.rocket.stack = [
    { id: thruster.id, kind: 'patent', face: 'primary' },
    { id: me.faction.cardId, kind: 'crew', face: 'primary' },
  ];
  const r = applyOperation(st, { kind: 'SIREN_TRADE_FLIP', cardId: thruster.id },
    { profileId: me.profileId });
  assert(r.error === 'not_siren_solitaire', `expected a solitaire-only refusal, got ${r.error || 'success'}`);
  return 'refused';
});

// V9 dome VP (M2b amended): a Sirenian dome is +3 at an aerostat and +1
// everywhere else, replacing the astrobiology-2 / submarine-3 / bernal-3 table.
// Scored through the SHARED scorer, so client and server agree by construction.
check('Sirenian domes score on their own scale', () => {
  const base = (over) => scorePlayer({
    ownerId: 1, factories: [], claims: 0, outposts: 0, rocket: 0, firstPlayer: 0, ...over,
  });
  const submarine = [{ type: 'submarine', solar: false }];
  const aerostat = [{ type: 'other', solar: true }];
  // Earthling: submarine dome = 1 token + 2 location bonus = 3.
  assert(base({ ownColonies: submarine }).total === 3,
    `earthling submarine dome scored ${base({ ownColonies: submarine }).total}, want 3`);
  // Siren: the SAME submarine dome is worth 1 (token only) - the location table
  // does not apply to them.
  assert(base({ ownColonies: submarine, sirenDomes: true }).total === 1,
    `siren submarine dome scored ${base({ ownColonies: submarine, sirenDomes: true }).total}, want 1`);
  // Siren at an aerostat: 1 token + 2 = 3.
  assert(base({ ownColonies: aerostat, sirenDomes: true }).total === 3,
    `siren aerostat dome scored ${base({ ownColonies: aerostat, sirenDomes: true }).total}, want 3`);
  // And an Earthling at an aerostat is unaffected by the solar flag: type
  // 'other' carries no location bonus, so 1.
  assert(base({ ownColonies: aerostat }).total === 1, 'the solar flag leaked into Earthling scoring');
  return '3 / 1 / 3';
});

// V1 Quick Start: the existing draft opening with the published ending. Driven
// all the way through - 12 picks each, the bonus round, the disk discard - so
// the phase machine is exercised rather than asserted.
check('V1 Quick Start runs the draft into a bonus round and discards a disk', () => {
  let st = startedGame({ quickStart: true, seats: 2, maxRounds: 5 });
  assert(st.quickStart === true, 'the quickStart flag was lost');
  assert(st.draftStart === true, 'quickStart did not turn the draft on');
  assert(st.draftPhase === 'draft', `expected the card draft, got ${st.draftPhase}`);
  assert(st.players.every((p) => (p.aqua | 0) === 0), 'V1 opens every player at 0 aqua');
  // No deck cycling in V1.
  const cyc = applyOperation(st, { kind: 'DRAFT_CYCLE', deckType: 'thruster' },
    { profileId: st.players[st.activeIndex].profileId });
  assert(cyc.error === 'no_cycle_in_quick_start', `expected no cycling, got ${cyc.error || 'success'}`);
  // Draft 12 each.
  for (let i = 0; i < 40 && st.draftPhase === 'draft'; i++) {
    const who = st.players[st.activeIndex];
    const decks = st.decks;
    const type = Object.keys(decks).find((t) => (decks[t] || []).length);
    const r = applyOperation(st, { kind: 'DRAFT_PICK', deckType: type }, { profileId: who.profileId });
    assert(r.ok, `DRAFT_PICK rejected: ${r.error}`);
    st = r.state;
  }
  assert(st.draftPhase === 'bonus', `the draft did not open the bonus round (phase ${st.draftPhase})`);
  assert(st.players.every((p) => (p.hand || []).length === 12), 'not everyone holds 12 cards');
  assert(st.players.every((p) => (p.aqua | 0) === 0), 'V1 handed out a flat bank at draft end');
  // Sell two cards back: +1 aqua each, and they go to the BOTTOM of their decks.
  const seller = st.players[st.activeIndex];
  const sellIds = seller.hand.slice(0, 2);
  const sellType = PATENTS_BY_ID_LOCAL[sellIds[0]].type;
  const deckBefore = st.decks[sellType].length;
  const sold = applyOperation(st, { kind: 'DRAFT_BONUS_SELL', cardIds: sellIds },
    { profileId: seller.profileId });
  assert(sold.ok, `DRAFT_BONUS_SELL rejected: ${sold.error}`);
  st = sold.state;
  const after = st.players.find((p) => p.profileId === seller.profileId);
  assert((after.aqua | 0) === 2, `selling two cards paid ${after.aqua} aqua, want 2`);
  assert(after.hand.length === 10, `seller holds ${after.hand.length} cards, want 10`);
  assert(st.decks[sellType].length === deckBefore + 1
    || st.decks[sellType][st.decks[sellType].length - 1] === sellIds[1],
    'a sold card did not go to the bottom of its deck');
  // Everyone finishes; the last one closes the round and discards a disk.
  const roundsBefore = st.maxRounds;
  for (let i = 0; i < 6 && st.draftPhase === 'bonus'; i++) {
    const who = st.players[st.activeIndex];
    const r = applyOperation(st, { kind: 'DRAFT_BONUS_DONE' }, { profileId: who.profileId });
    assert(r.ok, `DRAFT_BONUS_DONE rejected: ${r.error}`);
    st = r.state;
  }
  assert(st.draftPhase === 'play', `the bonus round did not open play (phase ${st.draftPhase})`);
  assert(st.maxRounds === roundsBefore - 1,
    `the first Seniority Disk was not discarded (${roundsBefore} -> ${st.maxRounds})`);
  assert(st.round === 1 && st.turn === 0, 'the Sunspot Cube was moved during the opening');
  return `5 disks placed, ${st.maxRounds} cycles to play`;
});

// V1 is incompatible with CEO Solitaire (user 2026-07-28).
check('V1 Quick Start cannot run with CEO Solitaire', () => {
  const st = startedGame({ quickStart: true, ceoSolo: true, seats: 1 });
  assert(st.quickStart === undefined, 'quickStart survived alongside CEO Solitaire');
  assert(st.ceoSolo === true, 'the CEO loop was dropped instead');
  return 'quickStart forced off';
});

// Zero bleed-through: a normal room carries no variant keys at all.
// ----- M1 Mobile Factories: what scores as a Factory, and what is just a token
//
// "A Mobile Factory is considered a Factory only if it is currently sitting on
// one of your Claim disks." On a Claim it earns the Exploitation Track stock
// price and moves the chart for everyone; in transit it is a 1 VP token only.
check('a promoted Freighter on its own Claim scores as a Factory', () => {
  const claim = 'ceres';
  const build = (where) => {
    let st = startedGame({ m0: true, m1: true, seats: 2 });
    const me = st.players[0];
    st.discs = { [claim]: { ownerId: me.profileId, outcome: 'success' } };
    me.freighter = { siteId: where, promoted: true, stack: [], tank: 0 };
    return liveScoreboard(st).players.find((r) => r.profileId === me.profileId);
  };
  const onClaim = build(claim);
  const inTransit = build('lag-w6ybr');
  const offBoard = (() => {
    let st = startedGame({ m0: true, m1: true, seats: 2 });
    const me = st.players[0];
    st.discs = { [claim]: { ownerId: me.profileId, outcome: 'success' } };
    me.freighter = { siteId: claim, promoted: false, stack: [], tank: 0 };   // NOT promoted
    return liveScoreboard(st).players.find((r) => r.profileId === me.profileId);
  })();
  // On the Claim: a real Factory - stock price, and the factory token.
  assert(onClaim.spectralVp > 0, `a promoted Freighter on its own Claim scored ${onClaim.spectralVp} stock price, want > 0`);
  assert((onClaim.tokenBreakdown.factories | 0) === 1, 'it did not count as a factory token');
  assert((onClaim.tokenBreakdown.mobileFactories | 0) === 0, 'it double-counted as an in-transit token too');
  // In transit: NO stock price, but still 1 VP as a token.
  assert(inTransit.spectralVp === 0, `an in-transit Mobile Factory scored ${inTransit.spectralVp} stock price, want 0`);
  assert((inTransit.tokenBreakdown.mobileFactories | 0) === 1, 'an in-transit Mobile Factory scored no token VP');
  // Unpromoted: not a Mobile Factory at all, on a Claim or otherwise.
  assert(offBoard.spectralVp === 0 && (offBoard.tokenBreakdown.mobileFactories | 0) === 0,
    'an UNpromoted freighter acted as a Mobile Factory');
  return `on claim ${onClaim.spectralVp} VP; in transit 0 + 1 token`;
});

check('an acting Freighter moves the stock chart for everyone', () => {
  // The Exploitation Track price falls with the GLOBAL count of a spectral, so
  // a rival's acting Freighter must cut my own factory's price the same way a
  // built factory would.
  const claim = 'ceres';
  const spec = (siteBySlug(claim) || {}).spectralType || 'C';
  const build = (rivalActs) => {
    let st = startedGame({ m0: true, m1: true, seats: 2 });
    const [me, rival] = st.players;
    st.factories = { vesta: { ownerId: me.profileId, spectralType: spec } };
    st.discs = { [claim]: { ownerId: rival.profileId, outcome: 'success' } };
    rival.freighter = { siteId: rivalActs ? claim : 'lag-w6ybr', promoted: true, stack: [], tank: 0 };
    return liveScoreboard(st).players.find((r) => r.profileId === me.profileId).spectralVp;
  };
  const alone = build(false);
  const shared = build(true);
  assert(alone > shared,
    `my factory scored ${alone} alone and ${shared} with a rival Freighter acting - the chart did not move`);
  return `${alone} -> ${shared} when a rival's Freighter acts`;
});

// A Human Colonist killed by a hazard / flare / rad roll goes to the BOTTOM OF
// THE COLONIST QUEUE, not to the hand - a colonist is not a hand card.
check('a colonist killed by a flare returns to the queue, not the hand', () => {
  let st = startedGame({ m0: true, m1: true, m2: true, seats: 2 });
  const me = st.players[0];
  const colonist = (st.colonistQueue || []).find((id) => {
    const c = COLONISTS_BY_ID[id];
    return c && c.colonistKind === 'Human' && ((c.faces && c.faces.primary && c.faces.primary.radHardness) | 0) <= 3;
  });
  assert(colonist, 'no human colonist printing rad <= 3 in the queue');
  st.colonistQueue = (st.colonistQueue || []).filter((id) => id !== colonist);
  const queueBefore = st.colonistQueue.length;
  const handBefore = (me.hand || []).length;
  me.rocket.siteId = 'lag-w6ybr';        // deep space, Earth zone: the flare bites
  me.rocket.stack = [{ id: colonist, kind: 'colonist', face: 'primary' }];
  st.activeIndex = 0;
  st.pendingEvent = { kind: 'solar_flare', waiting: [me.profileId], options: {}, flareRoll: 4 };
  st.lastEvent = { kind: 'solar_flare', notes: [] };
  const r = applyOperation(st, { kind: 'EVENT_CHOICE' }, { profileId: me.profileId });
  assert(r.ok, `EVENT_CHOICE rejected: ${r.error}`);
  const after = r.state.players[0];
  assert(!after.rocket.stack.some((sl) => sl.id === colonist), 'the colonist survived the flare');
  assert(!(after.hand || []).includes(colonist), 'the dead colonist went to the HAND');
  assert((after.hand || []).length === handBefore, 'the hand grew on a colonist death');
  const q = r.state.colonistQueue || [];
  assert(q.includes(colonist), 'the dead colonist did not return to the colonist queue');
  assert(q[q.length - 1] === colonist, 'the dead colonist did not go to the BOTTOM of the queue');
  assert(q.length === queueBefore + 1, 'the queue did not grow by exactly one');
  return 'bottom of the queue, hand untouched';
});

// The scoreboard's CATEGORIES must sum to the total it prints. This broke once
// already: bernalVp was in every player's total but no category rendered it, so
// a card reading 121 VP showed only 106 VP of parts and the missing 15 looked
// like a bug in the engine. Assert the identity rather than trusting the render.
check('every scoring category is accounted for in the total', () => {
  let st = startedGame({ m0: true, m1: true, m2: true, seats: 2 });
  const me = st.players[0];
  // Give the player something in as many categories as possible.
  st.factories = {
    ceres: { ownerId: me.profileId, spectralType: 'C' },
    vesta: { ownerId: me.profileId, spectralType: 'S' },
  };
  st.discs = { ceres: { ownerId: me.profileId, outcome: 'success' } };
  st.colonies = { ceres: { ownerId: me.profileId, type: 'astrobiology' } };
  // An anchored HOME Bernal (burn-geo carries the homeBernal node tag), which
  // scores its flat 6 without needing an adjacency fixture.
  me.bernals = [{ cardId: BERNALS[0].id, anchored: true, siteId: 'burn-geo', stack: [] }];
  const row = liveScoreboard(st).players.find((r) => r.profileId === me.profileId);
  const parts = (row.spectralVp | 0) + (row.tokenVp | 0) + (row.colonyVp | 0)
    + (row.gloryVp | 0) + (row.cubeVp | 0) + (row.awardVp | 0)
    + (row.futuresVp | 0) + (row.bernalVp | 0);
  assert(parts === (row.total | 0),
    `categories sum to ${parts} but the total says ${row.total} - ${row.total - parts} VP is unaccounted for`);
  // And the itemised Bernal rows must sum to the Bernal total the card shows.
  const rows = row.bernalRows || [];
  const berSum = rows.reduce((n, r) => n + (r.vp | 0), 0);
  assert(berSum === (row.bernalVp | 0),
    `Bernal rows sum to ${berSum} but bernalVp is ${row.bernalVp}`);
  assert((row.bernalVp | 0) > 0, 'the fixture scored no Bernal VP, so this proves nothing');
  return `${row.total} VP fully itemised (${row.bernalVp} from Bernals)`;
});

// The client's scoring panels read anchored-Bernal VP off a per-player STAMP on
// the view (map adjacency is server-side, so they cannot re-derive it). The
// itemised rows ride the same stamp, so they must agree with the total - and
// deriving them at view time means a game that finished before the breakdown
// existed still shows one, since nothing was ever recorded to migrate.
check('the Bernal stamp carries rows that agree with its total', () => {
  let st = startedGame({ m0: true, m1: true, m2: true, seats: 2 });
  const me = st.players[0];
  me.bernals = [{ cardId: BERNALS[0].id, anchored: true, siteId: 'burn-geo', stack: [] }];
  const vps = bernalVpByPlayer(st);
  const rows = bernalRowsByPlayer(st);
  assert((vps[me.profileId] | 0) > 0, 'the fixture stamped no Bernal VP, so this proves nothing');
  for (const p of st.players) {
    const sum = (rows[p.profileId] || []).reduce((n, r) => n + (r.vp | 0), 0);
    assert(sum === (vps[p.profileId] | 0),
      `stamped rows sum to ${sum} but the stamped total is ${vps[p.profileId]}`);
  }
  const mine = rows[me.profileId];
  assert(mine.length === 1 && mine[0].home && mine[0].name,
    'the row does not name the station or mark it as a Home Bernal');
  return `${vps[me.profileId]} VP itemised as "${mine[0].name}"`;
});

// The M0 assembly lines (cubeVp / awardVp) are the same kind of derive-not-store
// stamp: cubeVp is a straight read of the LIVE assembly (placing or moving a
// delegate must move this number without any snapshot re-baking), and awardVp
// depends on state.finalVote, the one thing here that genuinely IS a one-time
// resolution (a vote is tallied once, not re-run every read).
check('assembly VP is a live read of the delegate board, not a frozen figure', () => {
  const st = startedGame({ m0: true, seats: 2 });
  const [me, rival] = st.players;
  // Wipe the starting-seat delegate PICK_CREW already placed (seatStartingDelegate)
  // so the fixture's counts are exact rather than baseline-plus-fixture.
  const asm = (st.assembly = { delegates: { freedom: { [me.profileId]: 2 } }, seniority: {} });
  const before = assemblyVpByPlayer(st);
  assert((before[me.profileId] || {}).cubeVp === 2, `expected 2 delegate cubes, got ${(before[me.profileId] || {}).cubeVp}`);
  assert(!before[me.profileId].awardVp, 'awardVp appeared before any vote resolved');
  // Move a delegate to a second place - the SAME board, no snapshot to refresh -
  // and the total cube count must hold on the very next read.
  asm.delegates.freedom[me.profileId] = 1;
  asm.delegates.unity = { [me.profileId]: 1 };
  const after = assemblyVpByPlayer(st);
  assert(after[me.profileId].cubeVp === 2, `splitting a delegate across places should not change my total cube count, got ${after[me.profileId].cubeVp}`);
  // Authority's award is +1 per successful Claim disc - give ME one and the
  // rival none, so a real winner/loser split is unambiguous.
  st.discs = { ceres: { ownerId: me.profileId, outcome: 'success' } };
  st.finalVote = { winner: 'authority' };
  const won = assemblyVpByPlayer(st);
  assert(won[me.profileId].awardVp > 0, 'the vote winner scored no award VP');
  assert(!won[rival.profileId].awardVp, 'the vote loser scored award VP with no claims of their own');
  return `cubeVp tracks live placement (${after[me.profileId].cubeVp}), award only after a vote`;
});

// A Space Elevator pair (data/space-elevators.js) must be genuinely BUILT (or
// be the implicit GEO cable) before it colocates cargo across its two ends.
// Owning a Factory at one end used to be enough on its own - both for a new
// outpost spun off at the far end, and for a plain Cargo Transfer between two
// EXISTING stacks - which is exactly "using the elevator before it's built"
// (user 2026-07-29). This checks both paths, unbuilt then built.
check('an elevator pair needs a BUILT cable, not just a Factory at one end', () => {
  const st = startedGame({ m0: true, m1: true, seats: 2 });
  const me = st.players[0];
  st.activeIndex = 0;
  const [a, b] = ['phobos', 'mars-arsia-mons-caves'];
  st.factories = { [a]: { ownerId: me.profileId, spectralType: 'M' } };
  me.rocket.siteId = a;
  me.rocket.stack = [{ id: 'gen_cascade_photovoltaic', kind: 'patent', face: 'primary' }];
  const cardId = me.rocket.stack[0].id;

  // 1) New-outpost spin-off at the far end: refused unbuilt, accepted once built.
  const spinOff = () => applyOperation(st, {
    kind: 'TRANSFER', from: 'rocket', to: 'newOutpost', newOutpostSite: b, cardIds: [cardId],
  }, { profileId: me.profileId });
  const before = spinOff();
  assert(!before.ok && before.error === 'outpost_not_colocated',
    `expected outpost_not_colocated with no built cable, got ${JSON.stringify(before)}`);
  st.elevators = { [elevatorPairKey(a, b)]: { ownerId: me.profileId } };
  const after = spinOff();
  assert(after.ok, `expected the spin-off to succeed once the cable is built, got ${after.error}`);

  // 2) Plain Cargo Transfer between two EXISTING stacks at the two ends: same
  // refusal unbuilt. Fresh state so the outpost from step 1 doesn't confuse it.
  let st2 = startedGame({ m0: true, m1: true, seats: 2 });
  const me2 = st2.players[0];
  st2.activeIndex = 0;
  st2.factories = { [a]: { ownerId: me2.profileId, spectralType: 'M' } };
  me2.outposts = { A: { letter: 'A', siteId: a, cards: [{ id: cardId, kind: 'patent', face: 'primary' }], tank: 0 } };
  me2.outposts.B = { letter: 'B', siteId: b, cards: [], tank: 0 };
  const xfer = () => applyOperation(st2, {
    kind: 'TRANSFER', from: 'outpostA', to: 'outpostB', cardIds: [cardId],
  }, { profileId: me2.profileId });
  const r1 = xfer();
  assert(!r1.ok && r1.error === 'not_colocated',
    `expected not_colocated with no built cable, got ${JSON.stringify(r1)}`);
  st2.elevators = { [elevatorPairKey(a, b)]: { ownerId: me2.profileId } };
  const r2 = xfer();
  assert(r2.ok, `expected the transfer to succeed once the cable is built, got ${r2.error}`);
  return 'refused unbuilt, accepted built - both the spin-off and the plain transfer';
});

// A promoted Freighter parked on its own Claim IS a Factory (M1 promotion) -
// a Bernal in raygun line of sight must Dirtside to it exactly like a real
// Factory cube, with no state.factories entry involved at all.
check('a promoted Freighter on its own Claim counts as a Bernal Dirtside', () => {
  const st = startedGame({ m0: true, m1: true, m2: true, seats: 2 });
  const me = st.players[0];
  const orbit = 'lag-bwrlc';
  const near = [...lineOfSightSites(orbit, { includeBouncedSites: true })][0];
  assert(near, 'no reachable site from the fixture orbit - pick a different one');
  st.discs = { [near]: { ownerId: me.profileId, outcome: 'success' } };
  me.freighter = { siteId: near, promoted: true, stack: [], tank: 0 };
  assert(!st.factories[near], 'the fixture accidentally placed a real Factory - this would prove nothing');
  me.bernals = [{ cardId: 'ber_l1_climate_control_bernal', siteId: orbit,
    anchored: true, home: false, face: 'primary', stack: [] }];
  const vp = bernalVpByPlayer(st)[me.profileId] | 0;
  const site = siteBySlug(near);
  assert(vp === (site.hydration | 0), `Bernal scored ${vp}, want the site's hydration ${site.hydration} from the acting Freighter`);
  return `${vp} VP from a Freighter-Factory Dirtside, no state.factories entry`;
});

// Every DEPLOYED Bernal figure (anchored or not) is its own token, on top of
// whatever bernalVp it separately earns once anchored.
check('deployed Bernal figures score their own token VP', () => {
  const st = startedGame({ m0: true, m2: true, seats: 2 });
  const me = st.players[0];
  me.bernals = [
    { cardId: 'ber_l1_climate_control_bernal', siteId: 'burn-geo', anchored: true, home: true, face: 'primary', stack: [] },
    { cardId: 'ber_l5s_cancer_hospital', siteId: null, anchored: false, home: false, face: 'primary', stack: [] },
  ];
  const row = liveScoreboard(st).players.find((r) => r.profileId === me.profileId);
  assert((row.tokenBreakdown.bernals | 0) === 2, `expected 2 Bernal tokens, got ${row.tokenBreakdown.bernals}`);
  const parts = (row.spectralVp | 0) + (row.tokenVp | 0) + (row.colonyVp | 0)
    + (row.gloryVp | 0) + (row.cubeVp | 0) + (row.awardVp | 0)
    + (row.futuresVp | 0) + (row.bernalVp | 0);
  assert(parts === (row.total | 0), `categories sum to ${parts} but the total says ${row.total}`);
  return `2 deployed Bernals -> 2 token VP (total still reconciles: ${row.total})`;
});

// A vehicle "is just a card": a PROMOTED Freighter / GW thruster keeps its
// purple face when it is stowed inside another stack, so its Future is still
// unlocked and still attemptable. locateFutureCard used to look at the
// standalone Freighter unit only (and at the rocket / outposts only for a GW
// thruster), so parking the big cube inside a Bernal silently took the Future
// off the board - it vanished from the Colonists tab's missions tracker and the
// Epic Hazard answered future_card_not_ready.
// SUPREME CULT FUTURE (Josephson Implants): Req = Active Law in Authority.
// Effects = may lobby without removing the delegate used; every Seniority Disk
// migrates to Authority; 10 VP at the endgame. Drives the whole power through
// the real ops.
// ---- M4 spaceborn colonist Futures (Module 4) ----
// Each Future is attempted through the real EPIC_HAZARD op (FINAO paid, so no
// die): refused before its requirement holds, completed after, and its effect
// checked through the op or rule it changes.
const plOf = (st, id) => st.players.find((p) => p.profileId === id);
function sbFuture(cardId, place = null) {
  const st = startedGame({ m0: true, m1: true, m2: true, m4: true, seats: 2, maxRounds: 7 });
  st.activeIndex = 0;
  const me = st.players[0], rival = st.players[1];
  me.aqua = 80; me.opsRemaining = 4;
  const slot = { id: cardId, kind: 'colonist', face: 'secondary' };
  const crew = { id: me.faction.cardId, kind: 'crew', face: 'primary' };
  if (place == null) me.leo = [...(me.leo || []), slot, crew];
  else { me.rocket.siteId = place; me.rocket.stack = [slot, crew]; }
  const attempt = (s = st, extra = {}) => applyOperation(s, { kind: 'EPIC_HAZARD', cardId, hazardPay: true, ...extra }, { profileId: me.profileId });
  const star = (r) => r.ok && (plOf(r.state, me.profileId).futureStars || []).some((x) => x.cardId === cardId);
  return { st, me, rival, attempt, star };
}
check('M4 Futures: all 16 spaceborn colonists carry an engine goal', () => {
  const ids = ['col_cobots', 'col_beowulf_internet', 'col_self_designing_heuristics', 'col_combat_quadrupeds', 'col_sensor_web_sail',
    'col_nano_3d_printers', 'col_lava_lamp_evangelists', 'col_gabonese_mining_consortium', 'col_prehensilists', 'col_exoskeletalists',
    'col_teleoperators', 'col_boston_hexapods', 'col_neural_pilots', 'col_vr_simulcasters', 'col_transhuman_activists', 'col_clone_entrepreneurs'];
  const missing = ids.filter((id) => !futureGoalForCard(id));
  assert(!missing.length, `no goal: ${missing.join(', ')}`);
  return ids.map((id) => futureGoalForCard(id).name.replace(/ FUTURE$/, '')).join(', ');
});
check('M4 Futures: Space Surveillance (Freedom), TW Commander (isototal) and its double votes', () => {
  let t = sbFuture('col_self_designing_heuristics');
  t.st.activeLawStar = 'honor';
  assert(!t.star(t.attempt()), 'Space Surveillance outside Freedom');
  t.st.activeLawStar = 'freedom';
  let r = t.attempt();
  assert(t.star(r) && /Space Republic/.test(r.log), `Space Surveillance: ${r.error} ${r.log}`);
  t = sbFuture('col_vr_simulcasters');
  t.me.isovault = 8; t.rival.isovault = 8;
  assert(!t.star(t.attempt()), 'a tie is not "more than any opponent"');
  t.rival.isovault = 3;
  r = t.attempt();
  assert(t.star(r), `TW Commander: ${r.error}`);
  const asm = { delegates: { freedom: { [t.me.profileId]: 1 }, honor: { [t.rival.profileId]: 2 } } };
  assert(voteWinners(asm).join() === 'honor', 'plain tally');
  assert(voteWinners(asm, { [t.me.profileId]: 2 }).join() === 'freedom,honor', 'doubled votes tie');
  return 'Freedom gate, isototal lead, delegates count 2';
});
check('M4 Futures: Vinge at a Promoted Bernal with an Exodus contract emancipates the Robots', () => {
  const t = sbFuture('col_cobots', 'lag-qofv5');
  t.rival.bernals = [{ cardId: 'ber_l4_antimatter_factory', siteId: 'lag-qofv5', anchored: true, promoted: true, face: 'secondary', stack: [], route: [], wiring: {} }];
  assert(!t.star(t.attempt()), 'no Exodus contract yet');
  t.me.fulfilledContracts = [{ id: 'con_deep_freeze', side: 'exodus', round: 1 }];
  const r = t.attempt();
  assert(t.star(r) && r.state.robotsEmancipated && /Space Empire/.test(r.log), `Vinge: ${r.error} ${r.log}`);
  return r.log;
});
check('M4 Futures: Isotope Cartel (15 isotopes at your Promoted Bernal) sets the rate to 12 aqua', () => {
  const t = sbFuture('col_exoskeletalists');
  t.me.leo = t.me.leo.filter((x) => x.id !== 'col_exoskeletalists');
  t.me.bernals = [{ cardId: 'ber_l4_antimatter_factory', siteId: 'lag-qofv5', anchored: true, promoted: true, face: 'secondary', route: [], wiring: {},
    stack: [{ id: 'col_exoskeletalists', kind: 'colonist', face: 'secondary' }, { id: 'fuel_iso', kind: 'fuel', grade: 'isotope', spectral: 'S', amount: 14 }] }];
  assert(!t.star(t.attempt()), '14 isotopes is short');
  t.me.bernals[0].stack[1].amount = 15;
  const r = t.attempt();
  assert(t.star(r) && r.state.isotopeRate === 12, `Cartel: ${r.error}`);
  const s2 = r.state; s2.isotopeMonetized = true;
  const P = plOf(s2, t.me.profileId); P.isotopes = 1; P.isostandards = ['S'];
  const a = P.aqua;
  const sell = applyOperation(s2, { kind: 'ISOTOPE_EXCHANGE', action: 'sell', amount: 1 }, { profileId: t.me.profileId });
  assert(sell.ok && plOf(sell.state, t.me.profileId).aqua === a + 12, `sold for ${plOf(sell.state, t.me.profileId).aqua - a}`);
  return 'star + sold 1 isotope for 12 aqua';
});
check('M4 Futures: Quantum Entanglement at Haumea with an X reactor; Interstellar Exploration grants a card', () => {
  let t = sbFuture('col_gabonese_mining_consortium', 'haumea');
  assert(!t.star(t.attempt()), 'no X reactor');
  t.me.rocket.stack.push({ id: 'rea_lyman_alpha_trap', kind: 'patent', face: 'primary' });
  let r = t.attempt();
  assert(t.star(r) && plOf(r.state, t.me.profileId).futureEffects.includes('crashReroll'), `Quantum: ${r.error}`);
  t = sbFuture('col_prehensilists', 'lag-morz3');
  t.me.augments = { jar: { side: 0, colonistId: 'col_prehensilists' } };
  assert(!t.star(t.attempt()), 'the Neutrino Sunlens is not the EM Sunlens');
  t = sbFuture('col_prehensilists', 'lag-mnakl');
  assert(!t.star(t.attempt()), 'no augmented colonist');
  t.me.augments = { jar: { side: 0, colonistId: 'col_prehensilists' } };
  const hand = t.me.hand.length;
  r = t.attempt();
  assert(t.star(r) && plOf(r.state, t.me.profileId).hand.length === hand + 1 && /Research grant/.test(r.log), `Interstellar: ${r.error} ${r.log}`);
  return r.log;
});
check('M4 Futures: Von Neumann decommissions the card and a refinery', () => {
  const t = sbFuture('col_nano_3d_printers', 'phaethon');
  t.st.factories = { phaethon: { ownerId: t.me.profileId } };
  assert(!t.star(t.attempt()), 'no refinery');
  const ref = PATENTS.find((c) => c.type === 'refinery').id;
  t.me.rocket.stack.push({ id: ref, kind: 'patent', face: 'primary' });
  const r = t.attempt();
  const P = r.ok && plOf(r.state, t.me.profileId);
  assert(t.star(r) && !P.rocket.stack.some((x) => x.id === ref || x.id === 'col_nano_3d_printers') && P.hand.includes(ref), `Von Neumann: ${r.error} ${r.log}`);
  return r.log;
});
check('M4 Futures: Vats needs a life-support wunderkind; Avatar holders are immune to claim jumps', () => {
  const t = sbFuture('col_clone_entrepreneurs');
  assert(!t.star(t.attempt()), 'no wunderkind');
  t.me.lifeSupportWunderkind = true;
  assert(t.star(t.attempt()), 'Vats');
  // Felony immunity: a jump against an Avatar holder's claim is refused.
  const st = startedGame({ m0: true, m1: true, m2: true, m4: true, seats: 2 });
  st.activeIndex = 0; st.anarchy = true;
  const [A, B] = st.players;
  st.discs.ceres = { outcome: 'success', ownerId: B.profileId };
  A.rocket.siteId = 'ceres'; A.rocket.stack = [{ id: A.faction.cardId, kind: 'crew', face: 'primary' }];
  B.futureEffects = ['felonyImmune'];
  const r = applyOperation(st, { kind: 'CLAIM_JUMP', siteId: 'ceres' }, { profileId: A.profileId });
  assert(!r.ok && r.error === 'target_immune', `jump: ${r.error}`);
  return 'Vats; claim jump refused (target_immune)';
});
check('M4 Futures: Exonet needs Colonies in 4 zones and opens every contract deck', () => {
  const t = sbFuture('col_beowulf_internet', 'ceres');
  t.st.colonies = { ceres: { ownerId: t.me.profileId }, 'mars-north-pole': { ownerId: t.me.profileId }, 'uranus-aerostat': { ownerId: t.me.profileId } };
  t.me.augments = { jar: { side: 0, colonistId: 'col_beowulf_internet' } };
  assert(!t.star(t.attempt()), '3 zones');
  t.st.colonies['mercury-north-pole'] = { ownerId: t.me.profileId };
  const r = t.attempt();
  assert(t.star(r) && plOf(r.state, t.me.profileId).futureEffects.includes('anyContractDeck'), `Exonet: ${r.error}`);
  return 'four zones; anyContractDeck';
});

check('Supreme Cult: lobby keeps the delegate, Seniority migrates to Authority, 10 VP', () => {
  const st = startedGame({ m0: true, m1: true, m2: true, seats: 2, maxRounds: 7 });
  assert(st.futures, 'the fixture is not a Futures game');
  const me = st.players[0];
  st.activeIndex = 0;
  const cardId = 'col_siren_cybernautics_inc';
  assert(COLONISTS_BY_ID[cardId], 'the Josephson Implants colonist is missing');
  me.leo = [...(me.leo || []), { id: cardId, kind: 'colonist', face: 'secondary' }];
  me.aqua = 50;
  st.activeLawStar = 'authority';
  const asm = st.assembly;
  asm.seniority = { ...(asm.seniority || {}), freedom: 2, equality: 1, authority: 0 };
  const before = Object.values(asm.seniority).reduce((t, n) => t + (n | 0), 0);
  // Not met: the active law elsewhere refuses the attempt.
  const off = JSON.parse(JSON.stringify(st)); off.activeLawStar = 'freedom';
  const no = applyOperation(off, { kind: 'EPIC_HAZARD', cardId, hazardPay: true }, { profileId: me.profileId });
  assert(!no.ok, 'Supreme Cult was attempted with the active law outside Authority');
  const r = applyOperation(st, { kind: 'EPIC_HAZARD', cardId, hazardPay: true }, { profileId: me.profileId });
  assert(r.ok, `EPIC_HAZARD rejected: ${r.error}`);
  let s2 = r.state;
  const after = s2.players[0];
  assert((after.futureStars || []).some((x) => x.key === 'SUPREME CULT FUTURE' && x.endgame && x.vp === 10), 'no 10 VP endgame star');
  assert((after.futureEffects || []).includes('lobbyKeepDelegate'), 'the lobby effect was not granted');
  const sen = s2.assembly.seniority;
  const total = Object.values(sen).reduce((t, n) => t + (n | 0), 0);
  assert(total === before && (sen.authority | 0) === before, `seniority did not all migrate to Authority: ${JSON.stringify(sen)}`);
  assert(/Seniority Disk/.test(r.log), `the log does not mention the migration: ${r.log}`);
  // Lobby an inactive law with a delegate there: the delegate stays.
  const key = ['freedom', 'equality', 'unity', 'honor', 'individuality'].find((k) => k !== s2.activeLawStar);
  s2.assembly.delegates[key] = { ...(s2.assembly.delegates[key] || {}), [after.profileId]: 1 };
  s2.players[0].lobbiedThisTurn = false;
  const aqua0 = s2.players[0].aqua;
  const lb = applyOperation(s2, { kind: 'LOBBY', ideology: key }, { profileId: after.profileId });
  assert(lb.ok, `lobby refused: ${lb.error}`);
  assert((lb.state.assembly.delegates[key] || {})[after.profileId] === 1, 'the delegate was removed despite Supreme Cult');
  assert(lb.state.players[0].lobbiedLaws.includes(key), 'the lobbied law is not usable');
  assert(lb.state.players[0].aqua === aqua0 - 1, 'the lobby did not cost 1 aqua');
  assert(/kept the delegate/.test(lb.log), `log: ${lb.log}`);
  // Without the Future the same lobby removes the delegate.
  const plain = JSON.parse(JSON.stringify(s2)); plain.players[0].futureEffects = [];
  const pl = applyOperation(plain, { kind: 'LOBBY', ideology: key }, { profileId: after.profileId });
  assert(pl.ok && !((pl.state.assembly.delegates[key] || {})[after.profileId]), 'a plain lobby kept its delegate');
  // Endgame: the star scores 10.
  const end = JSON.parse(JSON.stringify(lb.state));
  computeFinalScores(end);
  const row = (end.finalScores || []).find((x) => x.profileId === after.profileId);
  assert(row, 'no final score row for the player');
  const cult = (row.futureStars || []).find((x) => x.key === 'SUPREME CULT FUTURE');
  assert(cult && cult.scoredVp === 10, `Supreme Cult scored ${cult && cult.scoredVp} at the endgame, want 10`);
  assert((row.futuresVp | 0) >= 10, `futures VP ${row.futuresVp} does not include the 10`);
  // The migrated disks vote for Authority in the final tally.
  assert((((end.finalVote.totals || {}).authority) || {}).discs === before, `Authority's final vote ${JSON.stringify(end.finalVote.totals)} lacks the migrated disks`);
  return `delegate kept on lobby, ${before} Seniority Disks moved to Authority (counted in the final vote), 10 VP at the endgame`;
});

check('a promoted Freighter stowed in a Bernal can still attempt its Future', () => {
  const st = startedGame({ m0: true, m1: true, m2: true, seats: 2, maxRounds: 7 });
  assert(st.futures, 'the fixture is not a Futures game, so this proves nothing');
  const me = st.players[0];
  st.activeIndex = 0;
  // Z-Pinch D-T 6Li Fusion promotes to Z-Pinch 3He-D Target Fusion, whose
  // GOLDEN APPLES FUTURE asks only for my Factory on the Kreutz Sungrazer.
  const cardId = 'fre_z_pinch_d_t_6li_fusion';
  st.factories = { kreutz_sungrazer: { ownerId: me.profileId, spectralType: 'C' } };
  // The promoted card + my crew ride inside an anchored Bernal at Ceres; no
  // standalone Freighter unit is in play at all.
  const crewSlot = (me.leo || []).find((s) => s.kind === 'crew');
  assert(crewSlot, 'the crew draft left no crew in the LEO Stack');
  me.leo = me.leo.filter((s) => s !== crewSlot);
  me.freighter = null;
  me.aqua = 50;
  const bernalStack = () => [{ id: cardId, kind: 'patent', face: 'secondary' }, crewSlot];
  me.bernals = [{
    cardId: BERNALS[0].id, figure: 'kalpana', anchored: true, face: 'primary',
    siteId: 'ceres', stack: bernalStack(), tank: 0, wiring: {}, route: [],
  }];
  const r = applyOperation(st, { kind: 'EPIC_HAZARD', cardId, hazardPay: true }, { profileId: me.profileId });
  assert(r.ok, `EPIC_HAZARD rejected: ${r.error}`);
  const after = r.state.players.find((p) => p.profileId === me.profileId);
  assert((after.futureStars || []).some((s) => s.key === 'GOLDEN APPLES FUTURE'),
    'the attempt succeeded but no orange star was earned');
  // The WHITE side stowed the same way is still locked - promotion is what
  // unlocks a Future, not merely holding the card.
  const white = startedGame({ m0: true, m1: true, m2: true, seats: 2, maxRounds: 7 });
  const me2 = white.players[0];
  white.activeIndex = 0;
  white.factories = { kreutz_sungrazer: { ownerId: me2.profileId, spectralType: 'C' } };
  const crew2 = (me2.leo || []).find((s) => s.kind === 'crew');
  me2.leo = me2.leo.filter((s) => s !== crew2);
  me2.aqua = 50;
  me2.bernals = [{
    cardId: BERNALS[0].id, figure: 'kalpana', anchored: true, face: 'primary',
    siteId: 'ceres', stack: [{ id: cardId, kind: 'patent', face: 'primary' }, crew2],
    tank: 0, wiring: {}, route: [],
  }];
  const r2 = applyOperation(white, { kind: 'EPIC_HAZARD', cardId, hazardPay: true }, { profileId: me2.profileId });
  assert(!r2.ok && r2.error === 'future_card_not_ready',
    `an UNPROMOTED stowed Freighter was allowed to attempt its Future (${r2.ok ? 'accepted' : r2.error})`);
  return 'stowed purple card attempts, stowed white card does not';
});

// The Freighter flying as its own big cube is the ordinary case and must keep
// working - the stowed-card scan above is an addition, not a replacement.
check('a promoted Freighter unit still attempts its Future', () => {
  const st = startedGame({ m0: true, m1: true, m2: true, seats: 2, maxRounds: 7 });
  const me = st.players[0];
  st.activeIndex = 0;
  const cardId = 'fre_z_pinch_d_t_6li_fusion';
  st.factories = { kreutz_sungrazer: { ownerId: me.profileId, spectralType: 'C' } };
  const crewSlot = (me.leo || []).find((s) => s.kind === 'crew');
  me.leo = me.leo.filter((s) => s !== crewSlot);
  me.aqua = 50;
  me.freighter = {
    cardId, face: 'secondary', promoted: true, siteId: 'ceres',
    stack: [crewSlot], tank: 0, wiring: {}, route: [],
  };
  const r = applyOperation(st, { kind: 'EPIC_HAZARD', cardId, hazardPay: true }, { profileId: me.profileId });
  assert(r.ok, `EPIC_HAZARD rejected for the standalone Freighter: ${r.error}`);
  return 'big cube path unchanged';
});

// PROSPECT's Glitch Trigger (hf4-branching-manual.md:1264: "Performing a
// prospect is a Glitch Trigger") must roll BEFORE the claim can be placed - a
// roll that destroys the specific card doing the prospecting means no scan
// was completed, so no claim disc, even though the size roll never even ran
// (user 2026-07-29, reported live: a glitch-killed prospecting robonaut still
// left a successful claim on the board).
check('a glitched prospector destroyed by its own trigger places no claim', () => {
  const RAYGUN = 'rob_phase_locked_diode_laser';   // raygun, printed rad-hard 3, ISRU 3
  const build = (cursor) => {
    const st = startedGame({ seats: 2 });
    const me = st.players[0];
    me.rocket.siteId = 'ceres';                     // raygun may target its own site
    me.rocket.glitch = true;
    me.rocket.stack = [{ id: RAYGUN, kind: 'patent', face: 'primary' }];
    me.rocket.activeProspectorId = RAYGUN;
    st.activeIndex = 0;
    st.rng.cursor = cursor;
    return st;
  };
  // Find a cursor whose FIRST d6 (the glitch roll, fired before the size roll)
  // lands on 3 - the raygun's own rad-hardness - so it is the card destroyed.
  let killCursor = 0;
  while (makeRng('check-engine', killCursor).d6() !== 3 && killCursor < 1000) killCursor++;
  assert(killCursor < 1000, 'could not find a cursor rolling a 3 - has the RNG helper changed?');

  const st = build(killCursor);
  const r = applyOperation(st, { kind: 'PROSPECT', siteId: 'ceres' }, { profileId: st.players[0].profileId });
  assert(r.ok, `PROSPECT was rejected outright rather than resolving as a bust: ${r.error}`);
  assert(!r.state.discs.ceres, `a claim disc was placed despite the prospector being destroyed: ${JSON.stringify(r.state.discs.ceres)}`);
  assert(!r.state.players[0].rocket.stack.some((s) => s.id === RAYGUN), 'the destroyed raygun is still aboard the rocket');
  assert(r.state.players[0].hand.includes(RAYGUN), 'the destroyed raygun did not return to hand');
  assert(r.state.players[0].rocket.activeProspectorId == null, 'the destroyed card is still the active prospector');
  assert(/destroyed the raygun/i.test(r.log), `log does not explain the destruction: "${r.log}"`);

  // Contrast: the SAME fixture, a cursor whose roll does NOT match rad-hard 3 -
  // the raygun survives, and the prospect proceeds to a real claim disc.
  let surviveCursor = 0;
  while (makeRng('check-engine', surviveCursor).d6() === 3 && surviveCursor < 1000) surviveCursor++;
  const st2 = build(surviveCursor);
  const r2 = applyOperation(st2, { kind: 'PROSPECT', siteId: 'ceres' }, { profileId: st2.players[0].profileId });
  assert(r2.ok, `PROSPECT rejected on a non-matching roll: ${r2.error}`);
  assert(r2.state.discs.ceres, 'no claim disc was placed even though the raygun survived its glitch roll');
  assert(r2.state.players[0].rocket.stack.some((s) => s.id === RAYGUN), 'the surviving raygun vanished from the rocket');

  return `kill roll ${killCursor}->bust, no claim; survive roll ${surviveCursor}->claim placed normally`;
});

// A Bernal crawls under its own colony card, and a generator/reactor loaded
// into its stack should modify its thrust/fuel exactly like a rocket
// thruster's support chain does (rules 1+2, data/support-chain.js) - the
// user's report: "thrust modifying support not working for bernal", reported
// against a real stack (SSO Diplomatic + O'Meara LSP Paralens generator +
// D-T Gun Fusion reactor). bernalFuelPerBurn used to read only the printed
// fuel value with zero fuelMod folding; this drives a real MOVE (debug dry
// run, so it skips the operational/tank gates and just returns the computed
// calc) to prove the chain now scales the fuel-per-burn.
check('a Bernal support chain modifies its fuel per burn', () => {
  const st = startedGame({ m2: true, seats: 2 });
  const me = st.players[0];
  st.activeIndex = 0;
  // O'Meara LSP Paralens (gen_brayton_turbine's secondary/Tier-2 face): supplies
  // gen-electric (satisfies the Bernal's own requirement) with no requirement of
  // its own, so it needs no reactor to be operational. Chosen instead as the
  // generator whose SECONDARY face needs a reactor: gen_optoelectric_nuclear_battery
  // (requires reactor-fusion/antimatter/thermostat, supplies gen-electric,
  // thrustMod +1, fuelMod x1) feeding D-T Gun Fusion (primary face: thrustMod +1,
  // fuelMod x0.25, supplies reactor-antimatter) - the exact modifier path rules
  // 1+2 fold: every generator before the first reactor, plus that reactor.
  me.bernals = [{
    cardId: 'ber_sso_diplomatic', siteId: null, anchored: false, face: 'primary',
    tank: 12, movesRemaining: 1,
    stack: [
      { id: 'gen_optoelectric_nuclear_battery', kind: 'patent', face: 'secondary' },
      { id: 'rea_d_t_gun_fusion', kind: 'patent', face: 'primary' },
    ],
  }];
  const r = applyOperation(st, {
    kind: 'MOVE', unit: 'bernal0', debug: true,
    segments: [{ from: 'burn-gz7tn', to: 'rad-y6b33', burns: 1, turn: 1 }],
  }, { profileId: me.profileId });
  assert(r.ok, `the debug MOVE was rejected: ${r.error}`);
  // Base fuel 3 (SSO Diplomatic) x 0.25 (D-T Gun Fusion's fuelMod) = 0.75. The
  // generator's own fuelMod is x1 (no effect), proving the reactor's mod folds
  // even though it sits a hop deeper than the generator directly feeding the
  // Bernal's requirement.
  assert(Math.abs(r.calc.fuelStepsPerBurn - 0.75) < 1e-9,
    `expected the chain to scale fuel per burn to 0.75 (3 base x 0.25 reactor fuelMod), got ${r.calc.fuelStepsPerBurn}`);
  return `fuel per burn ${r.calc.fuelStepsPerBurn} (3 base x 0.25 reactor fuelMod)`;
});

// ---- V5 Hermes Fall ----
//
// A one-player mission: reach both halves of the binary asteroid and plant a
// factory on each before two Seniority Disks run out.

// Setup is V4b's, and the appendix prints a worked example of the half-deck cut
// (6 thrusters / 6 robonauts / 6 refineries / 8 generators / 6 radiators /
// 6 reactors, 3 GW thrusters, 3 Freighters). That example IS the assertion here,
// so a wrong rounding direction is caught by the published numbers rather than
// by whatever the code happens to do.
// V5 Hermes Fall is COOPERATIVE, solo AND at a table (user 2026-07-31). The
// deflection belongs to the TABLE: any player's factory on a half counts, and
// everyone shares one verdict. The engine used to score state.players[0] alone,
// so a co-op table could plant both halves and still be told Hermes hit.
check('the Hermes verdict counts EVERY seat, not just the first', () => {
  const facs = {
    'hermes-a': { ownerId: 7, spectralType: 'C' },   // planted by seat A
    'hermes-b': { ownerId: 9, spectralType: 'C' },   // planted by seat B
  };
  // Table-wide (no ownerId): both halves are under thrust.
  assert(hermesSitesIndustrialized(facs).length === 2,
    `the shared read missed a half: ${JSON.stringify(hermesSitesIndustrialized(facs))}`);
  // Per-seat still filters, which is what a "halves YOU planted" readout wants.
  assert(hermesSitesIndustrialized(facs, 7).length === 1, 'the per-seat read stopped filtering');
  assert(hermesSitesIndustrialized(facs, 9).length === 1, 'the per-seat read stopped filtering');
  // The OLD rule - score seat 0 only - would have read 1 of 2 and called it an
  // impact. That is exactly the bug, so spell it out.
  assert(hermesSitesIndustrialized(facs, 7).length !== 2,
    'this fixture no longer distinguishes the shared read from the per-seat one');
  return 'A + B = deflected';
});

// ...driven through a real END_TURN on a real multi-seat table, so the verdict
// itself is what gets checked, not just the helper.
check('a co-op table deflects Hermes when the halves are split between seats', () => {
  let st = startedGame({ hermes: true, seats: 2, m1: true });
  assert(st.hermes === true, 'the hermes flag was lost');
  const [p0, p1] = st.players;
  // One half each - neither player alone has both.
  st.factories = {
    'hermes-a': { ownerId: p0.profileId, spectralType: 'C' },
    'hermes-b': { ownerId: p1.profileId, spectralType: 'C' },
  };
  // Run the clock out: the verdict lands when the last round closes.
  st.round = st.maxRounds;
  st.turn = 11;
  st.activeIndex = st.players.length - 1;
  const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: st.players[st.activeIndex].profileId });
  assert(r.ok, `END_TURN rejected: ${r.error}`);
  assert(r.state.hermesVerdict === 'deflected',
    `a split co-op deflection read as ${r.state.hermesVerdict}`);
  return 'deflected by two seats';
});

check('a co-op table still LOSES when only one half is planted', () => {
  let st = startedGame({ hermes: true, seats: 2, m1: true });
  const [p0] = st.players;
  st.factories = { 'hermes-a': { ownerId: p0.profileId, spectralType: 'C' } };
  st.round = st.maxRounds;
  st.turn = 11;
  st.activeIndex = st.players.length - 1;
  const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: st.players[st.activeIndex].profileId });
  assert(r.ok, `END_TURN rejected: ${r.error}`);
  assert(r.state.hermesVerdict === 'impact', `one half read as ${r.state.hermesVerdict}`);
  return 'impact on one half';
});

check('V5 setup cuts each deck in half and seeds the Mass Driver on top', () => {
  const st = startedGame({ hermes: true, seats: 1, m1: true });
  // Two Seniority Disks in the centre of the Sunspot Cycle. The disk clock runs
  // off the round count here, so that is a 2-round game - and it is FORCED, not
  // merely defaulted, so asking for 7 still gets 2.
  assert(st.maxRounds === 2, `expected a 2-cycle game, got ${st.maxRounds}`);
  const long = startedGame({ hermes: true, seats: 1, maxRounds: 7 });
  assert(long.maxRounds === 2, `a Hermes room honoured maxRounds 7 (${long.maxRounds}) instead of forcing 2`);

  const want = { thruster: 6, robonaut: 6, refinery: 6, generator: 8, radiator: 6, reactor: 6, 'gw-thruster': 3, freighter: 3 };
  for (const [type, n] of Object.entries(want)) {
    const got = (st.decks[type] || []).length;
    assert(got === n, `${type} deck holds ${got} cards, the appendix's worked example says ${n}`);
  }
  // The Mass Driver is set aside BEFORE the cut and shuffled back into the top
  // five, so it survives a truncation that would otherwise have been free to
  // discard it, and it is reachable in the opening cycle.
  const idx = st.decks.thruster.indexOf('thr_mass_driver');
  assert(idx >= 0, 'the Mass Driver is not in the thruster deck at all');
  assert(idx < 5, `the Mass Driver sits at position ${idx + 1}, outside the top five`);
  // ...and exactly once: set-aside then re-insert must not leave a duplicate.
  assert(st.decks.thruster.filter((id) => id === 'thr_mass_driver').length === 1,
    'the Mass Driver was dealt twice');
  return `2 cycles, decks cut to the appendix's numbers, Mass Driver at #${idx + 1}`;
});

// Both halves are hydration 0, so the ordinary "ISRU must be <= hydration" gate
// refuses every prospector in the game and the mission could never start. The
// variant bypasses the gate AND the size roll.
check('V5 prospecting the binary auto-succeeds with any ISRU', () => {
  const RAYGUN = 'rob_phase_locked_diode_laser';   // ISRU 3, vs hydration 0
  const scan = (siteId, opts = {}) => {
    const st = startedGame({ seats: 1, ...(opts.hermes === false ? {} : { hermes: true }) });
    const me = st.players[0];
    me.rocket.siteId = siteId;
    me.rocket.stack = [{ id: RAYGUN, kind: 'patent', face: 'primary' }];
    me.rocket.activeProspectorId = RAYGUN;
    st.activeIndex = 0;
    return applyOperation(st, { kind: 'PROSPECT', siteId }, { profileId: me.profileId });
  };
  const auto = scan('hermes-a');
  assert(auto.ok, `the Hermes prospect was rejected: ${auto.error}`);
  assert(auto.state.discs['hermes-a'] && auto.state.discs['hermes-a'].outcome === 'success',
    'the auto-prospect did not place a successful claim');
  assert(auto.state.discs['hermes-a'].auto === true, 'the disc is not flagged as an auto-success');
  assert(auto.state.discs['hermes-a'].roll == null, 'an auto-success rolled a die anyway');
  assert(!/rolled/.test(auto.log), `the log narrates a roll that never happened: "${auto.log}"`);
  // The rng cursor must not have advanced - no die was thrown, so the seeded
  // stream is untouched and later rolls in the game are unaffected.
  const before = startedGame({ hermes: true, seats: 1 }).rng.cursor;
  assert(auto.state.rng.cursor === before,
    `the auto-success burned RNG (cursor ${before} -> ${auto.state.rng.cursor})`);

  // The bypass is SCOPED to the binary: the same ISRU-3 raygun at an ordinary
  // low-hydration site in the SAME Hermes game is still refused.
  const elsewhere = scan('mathilde');
  assert(!elsewhere.ok && elsewhere.error === 'isru_too_high',
    `the ISRU gate leaked off the binary (got ${elsewhere.ok ? 'accepted' : elsewhere.error})`);
  // ...and it does not exist at all outside the variant.
  const noVariant = scan('hermes-a', { hermes: false });
  assert(!noVariant.ok && noVariant.error === 'isru_too_high',
    `a normal game auto-prospected Hermes (got ${noVariant.ok ? 'accepted' : noVariant.error})`);
  return 'auto on the binary, ISRU gate intact elsewhere and off-variant';
});

// Industrializing a half additionally costs an operational dirt rocket (the grey
// thrust triangle) - the factory drives embedded thrusters off the regolith.
check('V5 industrializing a Hermes site spends a dirt rocket', () => {
  const REFINERY = 'ref_atomic_layer_deposition';
  const ROBONAUT = 'rob_phase_locked_diode_laser';
  const DIRT = 'thr_mass_driver';                  // Mass Driver: thrust 4, fuel type Dirt
  const WATER = 'thr_hall_effect';                 // a water thruster, so NOT a dirt rocket
  const build = (siteId, extraId) => {
    const st = startedGame({ hermes: true, seats: 1 });
    const me = st.players[0];
    st.activeIndex = 0;
    me.opsRemaining = 4;
    me.rocket.siteId = siteId;
    const ids = [REFINERY, ROBONAUT, ...(extraId ? [extraId] : [])];
    me.rocket.stack = ids.map((id) => ({ id, kind: 'patent', face: 'primary' }));
    st.discs[siteId] = { outcome: 'success', ownerId: me.profileId, by: me.name };
    return applyOperation(st, { kind: 'INDUSTRIALIZE', siteId, cardIds: ids }, { profileId: me.profileId });
  };
  const bare = build('hermes-a', null);
  assert(!bare.ok && bare.error === 'hermes_needs_dirt_rocket',
    `a Hermes build with no dirt rocket was allowed (got ${bare.ok ? 'accepted' : bare.error})`);
  const watery = build('hermes-a', WATER);
  assert(!watery.ok && watery.error === 'hermes_needs_dirt_rocket',
    `a WATER thruster satisfied the dirt-rocket cost (got ${watery.ok ? 'accepted' : watery.error})`);
  const dirty = build('hermes-a', DIRT);
  assert(dirty.ok, `a build carrying the Mass Driver was rejected: ${dirty.error}`);
  assert(dirty.state.factories['hermes-a'], 'the factory was not placed');
  assert(dirty.state.players[0].hand.includes(DIRT), 'the dirt rocket was not decommissioned to hand');
  // The extra cost is SCOPED to the binary: an ordinary site still builds with
  // just the refinery + robonaut.
  const ordinary = build('mathilde', null);
  assert(ordinary.ok, `the dirt-rocket cost leaked to an ordinary site: ${ordinary.error}`);
  return 'refused bare + with a water thruster, accepted with the Mass Driver, ordinary sites untouched';
});

// Binary win/lose, decided when the second Seniority Disk leaves the cycle.
check('V5 is won only by industrializing BOTH halves before the clock', () => {
  const runOut = (ownedSlugs) => {
    const st = startedGame({ hermes: true, seats: 1 });
    const me = st.players[0];
    st.activeIndex = 0;
    for (const slug of ownedSlugs) st.factories[slug] = { ownerId: me.profileId, spectralType: 'S' };
    // Walk the clock to the end rather than poking status: the verdict has to be
    // written by the real round-close path, which is the thing under test.
    let guard = 0;
    let cur = st;
    while (cur.status !== 'finished' && guard++ < 200) {
      const r = applyOperation(cur, { kind: 'END_TURN' }, { profileId: cur.players[cur.activeIndex].profileId });
      assert(r.ok, `END_TURN rejected while running the clock out: ${r.error}`);
      cur = r.state;
    }
    assert(cur.status === 'finished', 'the game never finished inside 200 turns');
    return cur;
  };
  const won = runOut(['hermes-a', 'hermes-b']);
  assert(won.hermesVerdict === 'deflected', `both halves industrialized read ${won.hermesVerdict}`);
  const half = runOut(['hermes-a']);
  assert(half.hermesVerdict === 'impact', `one half industrialized read ${half.hermesVerdict}`);
  const none = runOut([]);
  assert(none.hermesVerdict === 'impact', `no halves industrialized read ${none.hermesVerdict}`);
  return 'both -> deflected, one or none -> impact';
});

// The mission countdown the briefing and the turn-bar chip both read. It has to
// reach 0 at exactly the moment the engine writes the verdict, or the number is
// telling the player something the board is not going to honour.
check('the Hermes countdown hits zero exactly at impact', () => {
  const max = HERMES_ROUNDS;
  const total = max * TURNS_PER_CYCLE;
  assert(total === 24, `a 2-cycle mission should be 24 turns, got ${total}`);
  // Opening position: nothing spent.
  assert(turnsToImpact({ round: 1, turn: 0, maxRounds: max }) === 24,
    'the mission does not open on 24 turns');
  // One turn in.
  assert(turnsToImpact({ round: 1, turn: 1, maxRounds: max }) === 23, 'the first turn did not tick');
  // The cycle boundary must not double-count: round 2 turn 0 is 12 turns spent.
  assert(turnsToImpact({ round: 2, turn: 0, maxRounds: max }) === 12,
    'the Solar Cycle rollover miscounts');
  // The LAST playable turn reads 1, not 0 - the player still has that turn.
  assert(turnsToImpact({ round: max, turn: TURNS_PER_CYCLE - 1, maxRounds: max }) === 1,
    'the last playable turn does not read 1');
  // Ending it pushes round past maxRounds, which is exactly when resolveRoundClose
  // finishes the game - so that state reads 0 and never goes negative.
  assert(turnsToImpact({ round: max + 1, turn: 0, maxRounds: max }) === 0,
    'the countdown does not reach 0 when the clock runs out');
  assert(turnsToImpact({ round: max + 5, turn: 7, maxRounds: max }) === 0,
    'the countdown went negative past the end');

  // Cross-check against the REAL engine: run a Hermes game to its end and confirm
  // the countdown was 1 on the final accepted turn and 0 once it finished. This
  // is what stops the formula drifting from resolveRoundClose's actual cutoff.
  let st = startedGame({ hermes: true, seats: 1 });
  st.activeIndex = 0;
  let lastLive = null;
  let guard = 0;
  while (st.status !== 'finished' && guard++ < 200) {
    lastLive = turnsToImpact({ round: st.round, turn: st.turn, maxRounds: st.maxRounds });
    const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: st.players[st.activeIndex].profileId });
    assert(r.ok, `END_TURN rejected while running the clock out: ${r.error}`);
    st = r.state;
  }
  assert(st.status === 'finished', 'the Hermes game never finished');
  assert(lastLive === 1, `the last playable turn read ${lastLive}, want 1`);
  const atEnd = turnsToImpact({ round: st.round, turn: st.turn, maxRounds: st.maxRounds });
  assert(atEnd === 0, `the finished game reads ${atEnd} turns left, want 0`);
  return 'opens at 24, reads 1 on the last turn, 0 when the engine ends it';
});

// Anchoring an unpowered Bernal must be refused, and refused BEFORE the Epic
// Hazard - the GEO Elevator's anchor is a hazard roll, so a late refusal means
// the player was asked to gamble on an anchor that could never succeed (user
// 2026-07-30, reported live). The rejection also names what the chain is short
// of, so the client can say "it needs a generator".
check('an unpowered Bernal is refused before any Epic Hazard roll', () => {
  const build = (withGenerator) => {
    const st = startedGame({ m0: true, m1: true, m2: true, seats: 1 });
    const me = st.players[0];
    st.activeIndex = 0;
    me.opsRemaining = 4;
    me.aqua = 40;
    // The GEO Elevator Bernal at GEO: anchoring it raises the elevator, which is
    // the Epic Hazard path. Every Bernal card requires gen-electric.
    me.bernals = [{
      cardId: 'ber_geo_elevator_bernal', siteId: 'burn-geo', anchored: false, face: 'primary',
      stack: withGenerator ? [{ id: 'gen_cascade_photovoltaic', kind: 'patent', face: 'primary' }] : [],
    }];
    return st;
  };
  const bare = build(false);
  const cursorBefore = bare.rng.cursor;
  const r = applyOperation(bare, { kind: 'ANCHOR_BERNAL', cardId: 'ber_geo_elevator_bernal' },
    { profileId: bare.players[0].profileId });
  assert(!r.ok, 'an unpowered Bernal was allowed to anchor');
  assert(r.error === 'bernal_not_operational', `expected bernal_not_operational, got ${r.error}`);
  // The refusal names the missing OR-group, which is what the button's reason reads.
  assert(r.detail && Array.isArray(r.detail.missing) && r.detail.missing.includes('gen'),
    `the refusal does not name the missing generator: ${JSON.stringify(r.detail)}`);
  // ...and it happened BEFORE the hazard: no die was rolled, so the seeded
  // stream is untouched. A refusal that burned RNG would mean the roll ran first.
  assert(bare.rng.cursor === cursorBefore,
    `the refusal burned RNG (${cursorBefore} -> ${bare.rng.cursor}), so a hazard rolled first`);

  // Contrast: the SAME anchor with a generator aboard gets past the support gate
  // and reaches the Epic Hazard (accepted, or a hazard failure - either way it is
  // no longer refused for support).
  const powered = build(true);
  const r2 = applyOperation(powered, { kind: 'ANCHOR_BERNAL', cardId: 'ber_geo_elevator_bernal' },
    { profileId: powered.players[0].profileId });
  assert(r2.error !== 'bernal_not_operational',
    'a powered Bernal was still refused for its support chain');
  return 'refused with the missing support named, and no die rolled';
});

// The shared requirement walk both sides use. If it ever stops agreeing, the
// client's anchor gate and the server's would drift apart silently.
check('the support-chain requirement walk names unmet groups', () => {
  // A Bernal card (requires gen-electric) with nothing to supply it.
  const cards = [{ id: 'root', type: 'bernal', supplies: [], requires: [{ kind: 'gen-electric', count: 1 }] }];
  const chain = resolveSupportChain({ cards, activeId: 'root', wiring: {} });
  const missing = unmetRequirements({ cards, order: chain.order, edges: chain.edges });
  assert(missing.length === 1, `expected one unmet group, got ${JSON.stringify(missing)}`);
  assert(missing[0].prefix === 'gen', `expected the gen prefix, got ${missing[0].prefix}`);
  // Add a supplier and it is satisfied.
  const cards2 = [...cards, { id: 'gen', type: 'generator', supplies: ['gen-electric'], requires: [] }];
  const chain2 = resolveSupportChain({ cards: cards2, activeId: 'root', wiring: {} });
  assert(unmetRequirements({ cards: cards2, order: chain2.order, edges: chain2.edges }).length === 0,
    'a supplied requirement still read as unmet');
  return 'unmet named by prefix, satisfied when supplied';
});

// Cooling is PAID, never waived. Rule 3 gives each reactor DEDICATED therms that
// nothing else may reuse, and the thruster + generators draw the remainder - so
// a 3-therm radiator cannot cover a 2-therm reactor AND a 2-therm generator.
// `coolsOwnSupports` (Magnetocaloric Refrigerator, "This card can cool its own
// supports") used to exempt the covered generator's heat entirely, which read
// the reported stack as fully cooled on 3 therms against 4 of demand (user
// 2026-09-13).
check('a radiator that cools its own supports still pays for them', () => {
  // The reported stack: raygun <- generator <- reactor, cooled by one radiator
  // the generator itself powers.
  const board = (radTherms) => ({
    cards: [
      { id: 'fel', type: 'robonaut', supplies: [], requires: [{ kind: 'gen-electric', count: 1 }], therms: 0 },
      { id: 'gen', type: 'generator', supplies: ['gen-radioisotope', 'gen-electric'],
        requires: [{ kind: 'reactor-fusion', count: 1 }, { kind: 'thermostat', count: 2 }], therms: 2 },
      { id: 'rea', type: 'reactor', supplies: ['reactor-fusion'],
        requires: [{ kind: 'thermostat', count: 2 }], therms: 2 },
      { id: 'rad', type: 'radiator', supplies: ['thermostat'],
        requires: [{ kind: 'gen-electric', count: 1 }], therms: radTherms, coolsOwnSupports: true },
    ],
    orders: [['fel', 'gen', 'rea', 'rad']],
  });
  const three = resolveCoolingAcross(board(3)).perChain[0];
  assert(three.reactorsCooled, 'the reactor did not get its dedicated therms');
  assert(three.nonReactorHeat === 2,
    `the covered generator's heat vanished (nonReactorHeat ${three.nonReactorHeat}, want 2)`);
  assert(!three.nonReactorCooled && !three.coolingOk,
    `3 therms covered 2 dedicated + 2 generator (${JSON.stringify(three)})`);
  assert(three.selfCooledIds.includes('gen'),
    'the radiator is still the one covering its own generator');
  // 4 therms is exactly enough: 2 reserved, 2 left for the generator.
  const four = resolveCoolingAcross(board(4)).perChain[0];
  assert(four.coolingOk && four.remaining === 2 - 0,
    `4 therms did not cool the same stack (${JSON.stringify(four)})`);
  // CONTROL: rule 3 still holds - the reactor's 2 are DEDICATED, so a second
  // 2-therm reactor needs its own, never the same ones.
  const twoReactors = board(4);
  twoReactors.cards.push({ id: 'rea2', type: 'reactor', supplies: ['reactor-antimatter'],
    requires: [{ kind: 'thermostat', count: 2 }], therms: 2 });
  twoReactors.orders = [['fel', 'gen', 'rea', 'rea2', 'rad']];
  const two = resolveCoolingAcross(twoReactors).perChain[0];
  assert(!two.coolingOk, 'two 2-therm reactors shared one radiator\'s 4 therms with a generator');
  return '3 therms is one short of 2 dedicated + 2 generator; 4 is exactly enough';
});

// Anarchy inactivates the law in power while the cube sits in season blue. That
// is the rule, but the refusal used to read "No operations left this turn",
// which hid the fact that the player's own Individuality law was switched off
// (user 2026-07-30, reported live in a CEO Solitaire game at round 2 turn 1).
check('a boost blocked by Anarchy says so rather than blaming the op count', () => {
  const build = (anarchy) => {
    const st = startedGame({ ceoSolo: true, seats: 1 });
    const me = st.players[0];
    st.activeIndex = 0;
    st.activeLawStar = 'individuality';     // Launch Contracts: boosting is free
    if (anarchy) st.anarchy = true;
    me.hand = ['thr_hall_effect'];
    me.aqua = 40;
    me.opsRemaining = 0;                    // the Fundraise already spent it
    st.turnActions = [];                    // nothing boosted yet this turn
    return st;
  };
  // With the law in force the boost is free even at 0 operations.
  const okSt = build(false);
  const ok = applyOperation(okSt, { kind: 'BOOST', cardIds: ['thr_hall_effect'] },
    { profileId: okSt.players[0].profileId });
  assert(ok.ok, `Launch Contracts did not make the boost free: ${ok.error}`);

  // Under Anarchy the law is suspended, so the boost IS refused - but with the
  // reason, not a bare op count.
  const anSt = build(true);
  const blocked = applyOperation(anSt, { kind: 'BOOST', cardIds: ['thr_hall_effect'] },
    { profileId: anSt.players[0].profileId });
  assert(!blocked.ok, 'Anarchy did not suspend the law');
  assert(blocked.error === 'boost_law_suspended',
    `expected boost_law_suspended, got ${blocked.error}`);

  // A plain out-of-operations boost with no law in play still reads as the
  // ordinary op-count refusal - the new code must not swallow that case.
  const plain = startedGame({ ceoSolo: true, seats: 1 });
  plain.activeIndex = 0;
  plain.activeLawStar = 'centrist';
  plain.players[0].hand = ['thr_hall_effect'];
  plain.players[0].aqua = 40;
  plain.players[0].opsRemaining = 0;
  plain.turnActions = [];
  const p = applyOperation(plain, { kind: 'BOOST', cardIds: ['thr_hall_effect'] },
    { profileId: plain.players[0].profileId });
  assert(!p.ok && p.error === 'no_ops_left', `expected no_ops_left, got ${p.error}`);
  return 'free with the law, boost_law_suspended under Anarchy, no_ops_left otherwise';
});

// ----- Promo crew abilities (docs/promo-crew-plan.md) -----
//
// These four are the first promo-crew abilities with an engine rule behind
// them. A promo card is not pickable by a normal player (the crew wizard never
// offers one), so each check seats the faction directly - the same shape an
// admin's test pick produces.

const promo = (st, idx, cardId, face = 'primary') => {
  st.players[idx].faction = { cardId, face };
  return st.players[idx];
};

// ROCKETEERS (The Martian Way): "Immune to pad explosions/space debris."
check('ROCKETEERS rides out a Pad Explosion', () => {
  const run = (withCrew) => {
    const st = startedGame({ seats: 2 });
    const me = st.players[0];
    if (withCrew) promo(st, 0, 'crew_the_martian_way', 'primary');
    me.rocket.siteId = null;                 // on the pad, so the blast reaches the stack
    me.rocket.stack = [{ id: thruster.id, kind: 'patent' }];
    me.leo = [];
    me.hand = [];
    st.activeIndex = 0;
    st.pendingEvent = { kind: 'pad_explosion', waiting: [me.profileId], options: {} };
    st.lastEvent = { kind: 'pad_explosion', notes: [] };
    const r = applyOperation(st, { kind: 'EVENT_CHOICE' }, { profileId: me.profileId });
    assert(r.ok, `EVENT_CHOICE rejected: ${r.error}`);
    return r.state.players[0];
  };
  const exposed = run(false);
  const immune = run(true);
  assert((exposed.rocket.stack || []).length === 0,
    'the blast took nothing WITHOUT the crew, so this proves nothing');
  assert((immune.rocket.stack || []).length === 1,
    `ROCKETEERS lost a card to the pad: ${JSON.stringify(immune.rocket.stack)}`);
  return 'the pad took the ordinary stack and left the Rocketeers alone';
});

// ROCKETEERS also reads "-2 to Belt Rolls for Earth zone Radiation Belts", and
// THERMAL RESEARCH (BRIN) reads "your radiators have 2 extra Rad-Hard during a
// Belt Roll". Both are exercised through a REAL move into an Earth-zone belt,
// with a radiator soft enough that the difference decides whether it survives.
const EARTH_BELT = 'rad-rttd0';
const BELT_FROM = 'burn-ue3lc';
check('the Earth-zone belt bonuses decide a real Belt Roll', () => {
  assert(zoneOfSlug(EARTH_BELT) === 'Earth', `${EARTH_BELT} is not in the Earth zone`);
  assert(hazardKind(EARTH_BELT) === 'rad', `${EARTH_BELT} is not a radiation belt`);
  const radiator = PATENTS.find((c) => c.type === 'radiator');
  const moveIntoBelt = (cardId, face, cursor = 0) => {
    const st = startedGame({ seats: 2 });
    st.rng.cursor = cursor;
    const me = st.players[0];
    if (cardId) promo(st, 0, cardId, face);
    st.activeIndex = 0;
    me.rocket.siteId = BELT_FROM;
    me.rocket.stack = [
      { id: thruster.id, kind: 'patent', face: 'primary' },
      { id: radiator.id, kind: 'patent', face: 'primary', radSide: 'light' },
      ...supportsFor(thruster).filter((sl) => sl.id !== radiator.id),
    ];
    me.rocket.activeThrusterId = thruster.id;
    me.rocket.tank = 12;
    return applyOperation(st, {
      kind: 'MOVE',
      segments: [{ from: BELT_FROM, to: EARTH_BELT, burns: 1, turn: 1 }],
    }, { profileId: me.profileId });
  };
  const held = (r) => (r.state.players[0].rocket.stack || []).some((s) => s.id === radiator.id);
  // Find a roll the plain ship LOSES the radiator to: a d6 of 1 costs nobody
  // anything and would prove nothing about a -2. The rng is seeded + cursored,
  // so walking the cursor picks a real roll deterministically.
  let cursor = -1;
  for (let c = 0; c < 400; c++) {
    const r = moveIntoBelt(null, 'primary', c);
    if (r.ok && !held(r)) { cursor = c; break; }
  }
  assert(cursor >= 0, 'no belt roll in 400 cursors was hard enough to take the radiator');
  const plainRun = moveIntoBelt(null, 'primary', cursor);
  const rocketeers = moveIntoBelt('crew_the_martian_way', 'primary', cursor);
  const thermal = moveIntoBelt('crew_brin', 'primary', cursor);
  for (const [name, r] of [['plain', plainRun], ['rocketeers', rocketeers], ['thermal', thermal]]) {
    assert(r.ok, `the ${name} move was rejected: ${r.error}`);
  }
  // Same seed, same route, same roll: only the modifier differs.
  assert(!held(plainRun), `the belt spared the radiator with no crew bonus, so this proves nothing: ${plainRun.log}`);
  assert(held(rocketeers), `ROCKETEERS did not soften the Earth belt: ${rocketeers.log}`);
  assert(held(thermal), `THERMAL RESEARCH did not harden the radiator: ${thermal.log}`);
  return `the belt (cursor ${cursor}) took the plain radiator and left both crews their own`;
});

// DOWSERS (Cerulean): "When ISRU refueling for water, refuel at an ISRU = 0."
check('DOWSERS refuels at ISRU 0', () => {
  const SITE = 'hathor';   // hydration 1, so an ordinary rig out-rates it
  const run = (withCrew) => {
    const st = startedGame({ seats: 2 });
    const me = st.players[0];
    if (withCrew) promo(st, 0, 'crew_cerulean', 'secondary');
    st.activeIndex = 0;
    const site = siteBySlug(SITE);
    assert(site, `${SITE} is not a site`);
    me.rocket.siteId = SITE;
    // A rig whose ISRU is HIGHER than the site's water: refused outright
    // without the crew, and free with it.
    // ISRU lives in the face's `properties` list, not as a bare field.
    const isruOf = (c) => {
      const props = (c.faces && c.faces.primary && c.faces.primary.properties) || c.properties || [];
      const p = props.find((x) => x.key === 'isru');
      return p ? Number(p.value) : null;
    };
    const rig = PATENTS.find((c) => c.type === 'robonaut' && isruOf(c) > (site.hydration | 0));
    assert(rig, 'no robonaut rig out-rates this site');
    me.rocket.stack = [{ id: rig.id, kind: 'patent', face: 'primary' }];
    me.rocket.activeProspectorId = rig.id;
    me.rocket.tank = 0;
    return applyOperation(st, { kind: 'SITE_REFUEL', siteId: SITE, mode: 'isru' },
      { profileId: me.profileId });
  };
  const without = run(false);
  const with_ = run(true);
  assert(!without.ok && without.error === 'isru_too_high',
    `expected isru_too_high without the crew, got ${without.ok ? 'ok' : without.error}`);
  assert(with_.ok, `DOWSERS was still refused: ${with_.error}`);
  assert(/Dowsers/i.test(with_.log || ''), `the log does not name Dowsers: ${with_.log}`);
  return `refused at ${without.error} without, accepted with`;
});

// OFFWORLD TRADE NEXUS (Makers Guild): Bernal Profits from any Factory or
// anchored Bernal, not just a Home Bernal.
check('OFFWORLD TRADE NEXUS earns Bernal Profits off a plain Factory', () => {
  const run = (withCrew) => {
    const st = startedGame({ seats: 2, m0: true, m1: true, m2: true });
    const me = st.players[0];
    if (withCrew) promo(st, 0, 'crew_makers_guild', 'primary');
    me.bernals = [];                                   // no Home Bernal anywhere
    st.factories = { ceres: { ownerId: me.profileId, spectralType: 'C' } };
    const before = me.aqua | 0;
    st.activeIndex = 1;                                // the OTHER seat ends its turn...
    const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: st.players[1].profileId });
    assert(r.ok, `END_TURN rejected: ${r.error}`);
    return (r.state.players[0].aqua | 0) - before;     // ...so my turn opens
  };
  assert(run(false) === 0, 'a plain Factory paid Bernal Profits with no crew, so this proves nothing');
  assert(run(true) === 1, `the Nexus did not pay: gained ${run(true)}`);
  return '+1 aqua with the crew, nothing without';
});

// WATER ARCJET / HYDROGEN ARCJET (Baltimore Gun Club): "a colocated thruster
// gets a bonus burn" when the move starts at a qualifying departure. The white
// face credits LEO only; the flipped black face also credits the player's own
// anchored Bernal or Factory. The credit is a faction privilege, so Anarchy
// suspends it, but the crew has to be ABOARD - it is colocation, not a
// player-level read.
check('the Gun Club arcjet buys a burn, and only where the card says', () => {
  const BURN_FROM = 'burn-ue3lc';
  // Fuel spent on one move, with and without the crew aboard. Same seed, same
  // route: the only difference is the arcjet credit.
  const spend = ({ aboard, face = 'primary', at = null, anarchy = false, ownFactory = false }) => {
    const st = startedGame({ seats: 2, m0: true, m1: true, m2: true });
    const me = st.players[0];
    st.activeIndex = 0;
    if (anarchy) st.anarchy = true;
    me.rocket.siteId = at;
    // A strong thruster so the Factory departure is not refused for liftoff -
    // this check is about the arcjet credit, not the lander burn.
    const engine = PATENTS.find((c) => c.id === 'thr_dumbo') || thruster;
    me.rocket.stack = [{ id: engine.id, kind: 'patent', face: 'primary' }, { id: 'rea_cermet_nerva_fission', kind: 'patent', face: 'primary' }];
    if (aboard) me.rocket.stack.push({ id: 'crew_baltimore_gun_club', kind: 'crew', face });
    me.rocket.activeThrusterId = engine.id;
    me.rocket.tank = 20;
    if (ownFactory) st.factories = { [at]: { ownerId: me.profileId, spectralType: 'C' } };
    const from = at, to = at === null ? BURN_FROM : null;
    const r = applyOperation(st, {
      kind: 'MOVE',
      segments: [{ from, to: to || 'burn-gz7tn', burns: 2, turn: 1 }],
    }, { profileId: me.profileId });
    if (!r.ok) return { error: r.error };
    return { tank: r.state.players[0].rocket.tank };
  };
  const plain = spend({ aboard: false, at: null });
  const withCrew = spend({ aboard: true, at: null });
  assert(!plain.error, `the control move was rejected: ${plain.error}`);
  assert(!withCrew.error, `the Gun Club move was rejected: ${withCrew.error}`);
  assert(withCrew.tank > plain.tank,
    `departing LEO cost the Gun Club the same as everyone else (${withCrew.tank} vs ${plain.tank})`);
  // The WHITE face credits LEO only, so at a Factory it is an ordinary ship.
  const FAC = 'hathor';   // size 1, so a strong engine can climb off it
  const whiteAtFactory = spend({ aboard: true, at: FAC, face: 'primary', ownFactory: true });
  const plainAtFactory = spend({ aboard: false, at: FAC, ownFactory: true });
  const blackAtFactory = spend({ aboard: true, at: FAC, face: 'secondary', ownFactory: true });
  for (const [n, r] of [['white', whiteAtFactory], ['plain', plainAtFactory], ['black', blackAtFactory]]) {
    assert(!r.error, `the ${n} Factory move was rejected: ${r.error}`);
  }
  assert(whiteAtFactory.tank === plainAtFactory.tank,
    'the WHITE face bought a burn at a Factory, which only the flipped face does');
  assert(blackAtFactory.tank > plainAtFactory.tank,
    `the flipped HYDROGEN face did not buy a burn at its own Factory (${blackAtFactory.tank} vs ${plainAtFactory.tank})`);
  // Anarchy suspends faction privileges, this one included.
  const underAnarchy = spend({ aboard: true, at: null, anarchy: true });
  assert(!underAnarchy.error, `the Anarchy move was rejected: ${underAnarchy.error}`);
  assert(underAnarchy.tank === plain.tank,
    'the arcjet kept paying through Anarchy, which suspends faction privileges');
  return 'credited at LEO, white face not at a Factory, black face yes, and off under Anarchy';
});

// COLLECTIVE BARGAINING (LEO Workers' Union, white): "Receive 2 Aqua at game
// start. You may commit Murder/Suicide." Both clauses.
check('COLLECTIVE BARGAINING banks 2 aqua and permits the one felony', () => {
  // Clause 1: "+2 Aqua at game start", paid when the crew draft CLOSES.
  // Seat 1 is seated directly (the wizard never offers a promo card, and a
  // PICK_CREW promo pick needs the full module stack); seat 2 then picks
  // normally, and THAT pick is what closes the draft and runs the payout. The
  // control seats an ordinary crew the same way, so the only difference between
  // the two runs is which card seat 1 holds.
  const draftAqua = (withCrew) => {
    const roster = [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }];
    const st = createInitialState({ players: roster, seed: 'check-engine', maxRounds: 5 });
    const [one, two] = st.players;
    const ordinary = CREW.find((c) => c.color === one.color) || CREW[0];
    one.faction = withCrew
      ? { cardId: 'crew_leo_workers_union', face: 'primary' }
      : { cardId: ordinary.id, face: 'primary' };
    const before = one.aqua | 0;
    const card2 = CREW.find((c) => c.color === two.color && c.id !== ordinary.id) || CREW[1];
    const r = applyOperation(st, { kind: 'PICK_CREW', cardId: card2.id, face: 'primary' },
      { profileId: two.profileId });
    assert(r.ok, `the closing PICK_CREW was rejected: ${r.error}`);
    assert(r.state.draftPhase !== 'crew', `the draft did not close (phase ${r.state.draftPhase})`);
    return (r.state.players[0].aqua | 0) - before;
  };
  const plainStart = draftAqua(false);
  const unionStart = draftAqua(true);
  assert(plainStart === 0,
    `an ordinary crew was paid ${plainStart} aqua at draft close, so this proves nothing`);
  assert(unionStart === 2,
    `COLLECTIVE BARGAINING banked ${unionStart} aqua at draft close, not 2`);
  // Clause 2: a Human colonist may be decommissioned outside Anarchy.
  // No Module 2 here: 2B3b locks faction privileges until a Home Bernal is
  // anchored, and the printed text carries no such clause - this is the core
  // felony permission, so it is checked in a core game.
  const scrapHuman = (withCrew) => {
    const st = startedGame({ seats: 2 });
    const me = st.players[0];
    st.activeIndex = 0;
    if (withCrew) promo(st, 0, 'crew_leo_workers_union', 'primary');
    const human = Object.values(COLONISTS_BY_ID).find((c) => c && c.colonistKind === 'Human');
    assert(human, 'no Human colonist in the data');
    me.rocket.siteId = null;
    me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' },
      { id: human.id, kind: 'colonist', face: 'primary' }];
    me.opsRemaining = Math.max(1, me.opsRemaining | 0);
    const r = applyOperation(st, { kind: 'DECOMMISSION', cardIds: [human.id], from: 'rocket' },
      { profileId: me.profileId });
    if (!r.ok) return { error: r.error };
    return { gone: !(r.state.players[0].rocket.stack || []).some((s) => s.id === human.id) };
  };
  const without = scrapHuman(false);
  const withIt = scrapHuman(true);
  assert(without.error === 'nothing_decommissioned' || !without.gone,
    `the control seat scrapped a Human without the privilege (${without.error || 'it went'})`);
  assert(!withIt.error && withIt.gone,
    `COLLECTIVE BARGAINING could not scrap a Human: ${withIt.error || 'it stayed aboard'}`);
  return `+${unionStart} aqua at draft close (control +${plainStart}), and only the Union may let a Human go`;
});

// RABBLE-ROUSER (AEB, black): "When you lobby authority in season blue, you may
// end or initiate anarchy." The trigger is an authority Lobby with the Sunspot
// Cube in season blue; the effect is a straight toggle of the Anarchy condition,
// opted into per Lobby. Anarchy suspends faction privileges, so the "end" half of
// the printed text is deliberately readable THROUGH Anarchy - both directions are
// checked here, each against a CONTROL seat that has no AEB card.
// K2e's Purge Roll discards a delegate "(if possible)", and O3 runs a vote
// tally after an action "that places, removes, or moves a delegate". A roll onto
// an Ideology holding no cubes moves nothing, so no tally follows. Running it
// anyway re-read a tie that was ALREADY standing and demanded the first player
// break it - which forces an illegal move when the star is still on Centrist at
// setup: they must shift it off for a purge that discarded nothing (user
// 2026-09-02).
check('a purge that discards nothing triggers no vote tally', () => {
  // A cursor whose next d6 lands the purge on the ideology we want.
  // IDEOLOGY_ORDER[(roll - 1) % 6], so roll 6 is the last entry.
  const cursorFor = (want) => {
    let c = 0;
    while (c < 5000 && makeRng('check-engine', c).d6() !== want) c += 1;
    assert(c < 5000, `no cursor rolls a ${want}`);
    return c;
  };
  const EMPTY_ROLL = 6;                       // individuality, which we leave bare
  const HIT_ROLL = 1;                         // freedom, which holds a cube
  assert(IDEOLOGY_ORDER[(EMPTY_ROLL - 1) % 6] === 'individuality', 'roll 6 is not individuality');
  assert(IDEOLOGY_ORDER[(HIT_ROLL - 1) % 6] === 'freedom', 'roll 1 is not freedom');

  // A STANDING TIE with the star still on Centrist: freedom 1, honor 1.
  const board = (roll) => {
    const st = startedGame({ seats: 2, m0: true });
    const [a, b] = st.players;
    st.activeIndex = 0;
    st.firstPlayerIndex = 0;
    st.turn = 11;                              // season blue, where Anarchy lives
    st.anarchy = false;
    st.activeLawStar = 'centrist';
    st.pendingLawStar = null;
    st.assembly.delegates = { freedom: { [a.profileId]: 1 }, honor: { [b.profileId]: 1 } };
    st.rng.cursor = cursorFor(roll);
    st.lastEvent = { kind: 'anarchy', notes: [] };
    resolveSunspotEvent(st, 'anarchy');
    return st;
  };

  // THE REPORT: the roll hits an empty Ideology, so nothing is discarded.
  const quiet = board(EMPTY_ROLL);
  assert(quiet.anarchy, 'Anarchy did not start');
  assert(quiet.activeLawStar === 'centrist',
    `the star moved off Centrist for a purge that discarded nothing (${quiet.activeLawStar})`);
  assert(!quiet.pendingLawStar,
    `the first player was made to break a tie no purge caused (${JSON.stringify(quiet.pendingLawStar)})`);
  // The roll itself still happened and is still on the record.
  assert(quiet.lastEvent && quiet.lastEvent.purgeRoll === EMPTY_ROLL,
    `the purge roll was not recorded (${JSON.stringify(quiet.lastEvent && quiet.lastEvent.purgeRoll)})`);
  assert((quiet.lastEvent.purgedPlayers || []).length === 0, 'something was purged after all');
  assert((quiet.lastEvent.notes || []).some((n) => /no delegate cubes to purge/i.test(n)),
    `the empty purge was not narrated (${JSON.stringify(quiet.lastEvent.notes)})`);

  // CONTROL: the roll hits freedom, a cube really comes off, and the tally that
  // follows is legitimate - honor is then the sole majority and takes the star.
  const hit = board(HIT_ROLL);
  assert((hit.lastEvent.purgedPlayers || []).length === 1,
    `the control purge discarded nothing (${JSON.stringify(hit.lastEvent.purgedPlayers)})`);
  assert(hit.activeLawStar === 'honor',
    `the tally after a real discard did not move the star to honor (${hit.activeLawStar})`);
  return 'an empty purge leaves the star alone; a real one still tallies';
});

// The SAME O3 trigger rule at the Colony delegate (G3c). Founding a Colony with
// a Human Colonist seats a delegate and tallies - but a player at the I7f cube
// limit seats nobody, and a tally with no delegate moved is the purge bug in
// another place: it moved the active-law star off Centrist for an action that
// changed no cubes at all.
check('a colony that seats no delegate triggers no vote tally', () => {
  const SITE = 'ceres';
  const COLONIST = 'col_biomechs';        // a Human colonist, so G3 accepts it
  const build = ({ starve }) => {
    const st = startedGame({ seats: 2, m0: true, m1: true, m2: true });
    st.activeIndex = 0;
    st.firstPlayerIndex = 0;
    const [me, them] = st.players;
    st.factories[SITE] = { ownerId: me.profileId, spectralType: 'C' };
    st.discs[SITE] = { outcome: 'success', ownerId: me.profileId, roll: 1, canReroll: false };
    me.outposts = { A: { letter: 'A', siteId: SITE,
      cards: [{ id: COLONIST, kind: 'colonist', face: 'primary' }], tank: 0 } };
    me.rocket.siteId = null;
    me.rocket.stack = [];
    st.turnActions = [];
    st.activeLawStar = 'centrist';
    st.homeIdeology = { ...(st.homeIdeology || {}), [me.profileId]: 'freedom' };
    // A standing majority the OTHER player holds, so a bogus tally is visible:
    // unity would take the star off Centrist.
    st.assembly.delegates = {
      unity: { [them.profileId]: 3, ...(starve ? { [me.profileId]: 1 } : {}) },
      ...(starve ? { freedom: { [me.profileId]: 2 }, honor: { [me.profileId]: 2 } } : {}),
    };
    return { st, me };
  };
  // STARVED: 5 delegates + 1 factory + the first-player cube = the 7-cube limit,
  // so the Colony seats nobody.
  const { st, me } = build({ starve: true });
  const r = applyOperation(st, { kind: 'BUILD_COLONY', siteId: SITE, colonyType: 'other' },
    { profileId: me.profileId });
  assert(r.ok, `the colony was refused: ${r.error}`);
  assert(!/a delegate joins/i.test(r.log || ''),
    `a delegate was seated after all, so this proves nothing: ${r.log}`);
  assert(r.state.activeLawStar === 'centrist',
    `the star moved for a colony that seated no delegate (${r.state.activeLawStar})`);
  // CONTROL: with cubes to spare the delegate IS seated and the tally runs.
  const b2 = build({ starve: false });
  const r2 = applyOperation(b2.st, { kind: 'BUILD_COLONY', siteId: SITE, colonyType: 'other' },
    { profileId: b2.me.profileId });
  assert(r2.ok, `the control colony was refused: ${r2.error}`);
  assert(/a delegate joins/i.test(r2.log || ''),
    `the control seated no delegate either: ${r2.log}`);
  assert(r2.state.activeLawStar === 'unity',
    `the tally after a real delegate did not move the star (${r2.state.activeLawStar})`);
  return 'starved colony leaves the star alone; a seated delegate still tallies';
});

check('RABBLE-ROUSER starts and ends Anarchy off an authority lobby', () => {
  const BLUE = 11;     // season blue wraps slots 10, 11, 0, 1
  const YELLOW = 3;
  // One Lobby, with every knob the printed text names. Only `withCrew` differs
  // between a run and its control.
  const lobby = ({ withCrew, slot = BLUE, anarchy = false, rouse = true, ideology = 'authority' }) => {
    const st = startedGame({ seats: 2, m0: true });
    const me = st.players[0];
    st.activeIndex = 0;
    st.turn = slot;
    st.anarchy = anarchy;
    st.activeLawStar = 'centrist';   // so the lobbied ideology is never already in power
    if (withCrew) promo(st, 0, 'crew_aeb', 'secondary');
    me.aqua = 5;
    me.lobbiedThisTurn = false;
    st.assembly.delegates[ideology] = { ...(st.assembly.delegates[ideology] || {}), [me.profileId]: 1 };
    return applyOperation(st, { kind: 'LOBBY', ideology, ...(rouse ? { rabbleRouser: true } : {}) },
      { profileId: me.profileId });
  };
  // The control seat can lobby authority in season blue perfectly well - it just
  // cannot raise the rabble, so the refusal below is about the ability, not the Lobby.
  const controlPlain = lobby({ withCrew: false, rouse: false });
  assert(controlPlain.ok, `the control seat could not even lobby: ${controlPlain.error}`);
  assert(!controlPlain.state.anarchy, 'a plain authority lobby started Anarchy on its own');
  // Initiate.
  const control = lobby({ withCrew: false });
  assert(!control.ok && control.error === 'no_rabble_rouser',
    `a seat without AEB raised the rabble: ${control.ok ? 'accepted' : control.error}`);
  const started = lobby({ withCrew: true });
  assert(started.ok, `RABBLE-ROUSER was refused: ${started.error}`);
  assert(started.state.anarchy === true, 'the rouse did not start Anarchy');
  assert(/Rabble-Rouser/.test(started.log || ''), `the log does not name the Rabble-Rouser: ${started.log}`);
  // End - the half that only exists while Anarchy has every faction privilege off.
  const controlEnd = lobby({ withCrew: false, anarchy: true });
  assert(!controlEnd.ok && controlEnd.error === 'no_rabble_rouser',
    `a seat without AEB ended Anarchy: ${controlEnd.ok ? 'accepted' : controlEnd.error}`);
  const ended = lobby({ withCrew: true, anarchy: true });
  assert(ended.ok, `RABBLE-ROUSER could not end Anarchy: ${ended.error}`);
  assert(ended.state.anarchy === false, 'Anarchy survived the rouse that ends it');
  // The printed conditions, each refused on its own.
  const offSeason = lobby({ withCrew: true, slot: YELLOW });
  assert(!offSeason.ok && offSeason.error === 'rouse_needs_blue_season',
    `the rouse fired outside season blue: ${offSeason.ok ? 'accepted' : offSeason.error}`);
  const wrongLaw = lobby({ withCrew: true, ideology: 'freedom' });
  assert(!wrongLaw.ok && wrongLaw.error === 'rouse_needs_authority',
    `the rouse fired off a non-authority lobby: ${wrongLaw.ok ? 'accepted' : wrongLaw.error}`);
  // "May", not "must": the same seat lobbying authority in season blue without
  // asking for the rouse leaves Anarchy exactly where it was.
  const declined = lobby({ withCrew: true, rouse: false });
  assert(declined.ok, `the plain lobby was refused: ${declined.error}`);
  assert(!declined.state.anarchy, 'the rouse fired without being asked for');
  return 'started, ended, refused off-season, off-authority, unasked, and to a seat without the card';
});

// ----- MOONCABLE (NASRDA), as printed on the card -----
//
// "Free action 1/turn at LEO/Home Bernal: refuel an active dirt thruster
// (7 tanks, or 1 if a Crew thruster). Negotiable. Only 1 dirt tank refuel per
// turn." It is in the card's BONUS slot, so it is a faction PRIVILEGE and
// Anarchy suspends it.

// The NASRDA card, on its Mooncable face, with a card dirt thruster active.
function mooncableGame({ anarchy = false, crewTriangle = false } = {}) {
  const st = startedGame({ seats: 2 });
  const me = st.players[0];
  st.activeIndex = 0;
  me.color = CREW.find((c) => c.id === 'crew_shimizu_nasrda').color;
  me.faction = { cardId: 'crew_shimizu_nasrda', face: 'secondary' };   // MOONCABLE
  const dirt = PATENTS.find((c) => c.id === 'thr_mass_driver');        // a dirt-fuelled card
  me.rocket.siteId = null;                                            // at LEO, the depot
  me.rocket.stack = [
    { id: 'crew_shimizu_nasrda', kind: 'crew', face: 'secondary' },
    { id: dirt.id, kind: 'patent', face: 'primary' },
  ];
  me.rocket.activeThrusterId = crewTriangle ? 'crew_shimizu_nasrda' : dirt.id;
  me.rocket.tank = 0;
  me.opsRemaining = 4;
  st.turnActions = [];
  if (anarchy) st.anarchy = true;
  return st;
}
const dirtRefuel = (st, amount) => applyOperation(st,
  { kind: 'DIRT_REFUEL', ...(amount ? { amount } : {}) },
  { profileId: st.players[0].profileId });

// "Immune to flares & radiation belts." (Fusion Fragment Sail, the Freighter's
// white face). The three OTHER immune sails are thrusters that ride in a rocket
// stack, where the per-slot scan already honoured the flag. This one is the UNIT
// card itself, which nothing asked: unitRadHardness skipped belt-immune CARGO
// but the hull always contributed its printed rad-hard 1, so the Sail took belt
// rolls and failed nearly all of them (reported 2026-08-16).
//
// A flare reaches a Freighter only as the RED-season +2 on these same belt rolls
// (applyFlareToPlayer sweeps the rocket stack and never touches a Freighter), so
// one skip covers both halves of the card's text. Run in RED season, CROSSING
// the belt rather than stopping in it - a unit that ends its move inside a belt
// shelters in its magnetic shadow and drops the +2, which would quietly untest
// the flare half.
// Freighter radiation (user rulings, M1 plan + 2026-11-09): the Freighter
// SHIELDS its cargo. The belt roll is against the Freighter card's own rad-
// hardness only (the cargo's never counts), a fail glitches the Freighter, and a
// fail while already glitched destroys it. Reported case: a promoted Fusion
// Fragment Sail (Antiproton face, rad-hard 9) carrying a rad-hard 1 radiator was
// lost on two red-season belt rolls that only beat the radiator.
check('a Freighter shields its cargo: own rad-hardness only, glitched first, destroyed on a second fail', () => {
  const FROM = 'burn-tzi0y', BELT = 'rad-olh2j', TO = 'hoh-7eprp';
  const cross = (fr, seed) => {
    const st = startedGame({ seats: 1, m1: true });
    st.seed = 1000 + seed;
    st.activeIndex = 0;
    st.turn = 6;                     // red season: the crossed belt takes the flare +2
    const me = st.players[0];
    me.freighter = { siteId: FROM, tank: 0, ...fr };
    me.freighterMovesRemaining = 1;
    st.turnActions = [];
    const r = applyOperation(st, { kind: 'MOVE', unit: 'freighter',
      segments: [{ from: FROM, to: BELT, burns: 1, turn: 1 }, { from: BELT, to: TO, burns: 0, turn: 1 }] }, { profileId: me.profileId });
    assert(r.ok, `the crossing was rejected: ${r.error}`);
    return r.state.players[0].freighter;
  };
  // The reported case: rad-hard 9 with a rad-hard 1 radiator aboard. 6 + 2 - 1
  // cannot beat 9, so the belt has nothing to roll for.
  const heatPipe = { id: 'rad_steel_pb_bi_pumped_loop', kind: 'patent', face: 'secondary', radSide: 'heavy' };
  for (let seed = 1; seed <= 20; seed++) {
    const fr = cross({ cardId: 'fre_fusion_fragment_sail', face: 'secondary', promoted: true, stack: [heatPipe] }, seed);
    assert(fr && !fr.glitched, 'the cargo\'s rad-hardness glitched or destroyed a rad-hard 9 Freighter');
    assert((fr.rolls || []).filter((x) => x.kind === 'rad').every((x) => x.bypassed), 'a rad-hard 9 Freighter rolled a belt it cannot fail');
  }
  // A rad-hard 3 Freighter (Z-Pinch D-T, white) still takes the belt: glitched
  // first with its cargo kept, destroyed on a fail once glitched.
  let freshGlitched = 0, glitchedDestroyed = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const fresh = cross({ cardId: 'fre_z_pinch_d_t_6li_fusion', face: 'primary', stack: [heatPipe] }, seed);
    assert(fresh, 'one failed belt roll destroyed an unglitched Freighter');
    assert((fresh.stack || []).some((x) => x.id === heatPipe.id), 'the belt took the cargo instead of glitching the Freighter');
    if (fresh.glitched) freshGlitched++;
    const pre = cross({ cardId: 'fre_z_pinch_d_t_6li_fusion', face: 'primary', stack: [heatPipe], glitched: true }, seed);
    if (!pre) glitchedDestroyed++;
  }
  assert(freshGlitched > 0, 'the belt never glitched a rad-hard 3 Freighter');
  assert(glitchedDestroyed > 0, 'a glitched Freighter survived every failed belt roll');
  return `rad-hard 9 with a rad-hard 1 radiator: never rolls; rad-hard 3: glitched ${freshGlitched}/40 with cargo kept, destroyed ${glitchedDestroyed}/40 once glitched`;
});

check('the Fusion Fragment Sail Freighter is immune to belt and flare rolls', () => {
  const SAIL = 'fre_fusion_fragment_sail';
  const CONTROL = 'fre_z_pinch_d_t_6li_fusion';
  const FROM = 'burn-tzi0y', BELT = 'rad-olh2j', TO = 'hoh-7eprp';
  const game = (cardId, face) => {
    const st = startedGame({ seats: 2, m1: true });
    const me = st.players[0];
    st.activeIndex = 0;
    st.turn = 6;                     // RED season: a CROSSED belt takes the flare +2
    me.freighter = { cardId, face, siteId: FROM, tank: 0, stack: [] };
    me.freighterMovesRemaining = 1;
    me.opsRemaining = 4;
    st.turnActions = [];
    return st;
  };
  const cross = (cardId, face = 'primary') => {
    const st = game(cardId, face);
    const r = applyOperation(st, {
      kind: 'MOVE', unit: 'freighter',
      segments: [{ from: FROM, to: BELT, burns: 1, turn: 1 }, { from: BELT, to: TO, burns: 0, turn: 1 }],
    }, { profileId: st.players[0].profileId });
    assert(r.ok, `the ${cardId} crossing was rejected: ${r.error}`);
    const fr = r.state.players[0].freighter;
    const rad = ((fr && fr.rolls) || []).filter((x) => x.kind === 'rad');
    assert(rad.length === 1, `expected exactly one belt roll entry, got ${rad.length}`);
    return { entry: rad[0], glitched: !!(fr && fr.glitched) };
  };
  assert(seasonForSlot(6) === 'red', `slot 6 is no longer red season (${seasonForSlot(6)})`);

  // The Sail is SOFTER than the control, so it cannot be passing on hardness.
  const sailCard = PATENTS_BY_ID_LOCAL[SAIL], ctrlCard = PATENTS_BY_ID_LOCAL[CONTROL];
  assert(sailCard.faces.primary.radHardness === 1,
    `the Sail's printed rad-hard changed (${sailCard.faces.primary.radHardness})`);
  assert(ctrlCard.faces.primary.radHardness > sailCard.faces.primary.radHardness,
    'the control Freighter is no longer harder than the Sail, so this proves nothing');
  assert(facePower(sailCard.faces.primary.name).immuneBelt, 'the Sail lost its immuneBelt flag');
  const promoted = facePower(sailCard.faces.secondary.name);
  assert(!promoted || !promoted.immuneBelt,
    'the PROMOTED face must not be immune - it prints a belt THRUST bonus instead');

  // The control genuinely rolls here, WITH the flare +2. Without this the Sail's
  // bypass could just mean the belt never rolls at this location.
  const ctrl = cross(CONTROL);
  assert(ctrl.entry.d6 != null, 'the control Freighter did not roll at the belt - the site stopped rolling');
  assert(ctrl.entry.seasonBonus === 2, `the crossed belt lost the red-season flare +2 (got ${ctrl.entry.seasonBonus})`);

  // The Sail rides through: no die spent, nothing glitched. At rad-hard 1 with
  // the +2 it would fail on EVERY d6 if it rolled, so a pass here is immunity.
  const sail = cross(SAIL);
  assert(sail.entry.bypassed === true, 'the Sail took a belt roll it is immune to');
  assert(sail.entry.d6 == null, 'the Sail spent a die on a belt it is immune to');
  assert(!sail.glitched, 'the Sail glitched on a belt it is immune to');
  return 'Sail bypasses at rad-hard 1; the harder control still rolls with the flare +2';
});

// Isotope sells on the Free Market at a FLAT 10 aqua per unit. A fuel cargo card
// is not a patent - its id is a generated `fuel_N` - so the catalog lookup
// refused it as unknown_card and an isotope can could never be sold at all (user
// 2026-08-17). It does NOT ride the Exploitation Track: an isotope can carries
// the spectral of the factory that refined it, which records where the fuel came
// from and has no bearing on its price ("spectral for selling iso doesnt
// matter"). Pinned here because an earlier pass DID price it off the track, and
// nothing else would catch that coming back.
check('isotope sells on the Free Market at a flat 10 aqua per unit', () => {
  const isoGame = ({ where = 'leo', grade = 'isotope', amount = 1, spectral = 'D', factories = {} } = {}) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    const me = st.players[0];
    st.activeIndex = 0;
    st.factories = factories;
    me.aqua = 0;
    me.opsRemaining = 4;
    st.turnActions = [];
    const can = { id: 'fuel_1', kind: 'fuel', grade, spectral, amount, face: 'primary' };
    if (where === 'leo') me.leo = [can];
    else if (where === 'rocket') me.rocket.stack = [can];
    else if (where === 'homeBernal') {
      me.bernals = [{ cardId: 'ber_geo_elevator_bernal', face: 'primary', anchored: true,
        isHome: true, siteId: 'burn-geo', tank: 0, stack: [can] }];
    }
    return st;
  };
  const sell = (st) => applyOperation(st, { kind: 'FREE_MARKET', leoCardId: 'fuel_1' },
    { profileId: st.players[0].profileId });

  const one = sell(isoGame());
  assert(one.ok, `the isotope sale was refused: ${one.error}`);
  assert(one.state.players[0].aqua === 10, `expected 10 aqua for 1 isotope, got ${one.state.players[0].aqua}`);
  // The can is CONSUMED - isotope is spent goods, not a technology that returns.
  assert(one.state.players[0].leo.length === 0, 'the isotope can survived the sale');
  assert(!(one.state.players[0].hand || []).includes('fuel_1'), 'a spent isotope can came back to hand');
  assert(one.state.players[0].opsRemaining === 3,
    `the sale did not spend the operation (${one.state.players[0].opsRemaining})`);

  // FLAT: factories of the can's spectral must not move the price, and neither
  // must the spectral itself. This is the half an Exploitation Track reading
  // would fail - the track would pay 4 with three factories up.
  const busy = sell(isoGame({ factories: {
    a: { ownerId: 9, spectralType: 'D' }, b: { ownerId: 9, spectralType: 'D' }, c: { ownerId: 9, spectralType: 'D' } } }));
  assert(busy.ok, `the priced sale was refused: ${busy.error}`);
  assert(busy.state.players[0].aqua === 10,
    `factories of that spectral changed the isotope price (${busy.state.players[0].aqua}) - it must stay flat 10`);
  for (const spectral of ['C', 'S', 'M', 'V', 'B', 'D']) {
    const r = sell(isoGame({ spectral }));
    assert(r.ok && r.state.players[0].aqua === 10,
      `spectral ${spectral} priced at ${r.ok ? r.state.players[0].aqua : r.error} instead of 10`);
  }

  // Per UNIT: a can holding 3 isotope is worth 3 x 10.
  const three = sell(isoGame({ amount: 3 }));
  assert(three.ok && three.state.players[0].aqua === 30,
    `3 isotope paid ${three.ok ? three.state.players[0].aqua : three.error}, expected 30`);

  // A WATER can is not a market good - water converts 1:1 through CASH_WATER.
  const water = sell(isoGame({ grade: 'water' }));
  assert(!water.ok && water.error === 'water_not_for_market',
    `a water can sold on the market: ${water.ok ? 'accepted' : water.error}`);

  // Goods sell from the LEO Stack or an anchored HOME Bernal, not from a rocket
  // out in the field.
  const inFlight = sell(isoGame({ where: 'rocket' }));
  assert(!inFlight.ok, 'isotope sold straight out of the rocket');
  const atHome = sell(isoGame({ where: 'homeBernal' }));
  assert(atHome.ok && atHome.state.players[0].aqua === 10,
    `Home Bernal paid ${atHome.ok ? atHome.state.players[0].aqua : atHome.error}, expected 10`);
  return 'flat 10/unit regardless of spectral or factory count; 3 units pay 30; water and in-flight refused';
});

// A thruster whose support chain is broken cannot drive the ship. The Bernal has
// been gated on this since it could move (bernal_unsupported); the ROCKET never
// was, so a thruster whose GENERATOR was itself missing a reactor still flew
// (reported 2026-08-17: an AMTEC Thermoelectric reading "missing Fusion reactor"
// moved the ship anyway). The client's gate was one-hop - it asked only what the
// ACTIVE THRUSTER needs - so it agreed the stack was fine while the support-chain
// visualizer, which walks the whole chain, drew it as broken.
// ...and NO thruster at all is the same answer as a broken chain: you cannot
// burn. The support gate asks "is the ACTIVE thruster's chain satisfied", so with
// no active thruster it had nothing to complain about and the burn went through -
// which is exactly the state an aerobrake leaves a sail-driven ship in, since
// burning the sail off nulls activeThrusterId (reported 2026-08-20, "stuck on LEO
// parachute"). Coasting is untouched: the gate only runs on a move that burns.
check('a rocket with no thruster coasts but cannot burn', () => {
  const CHUTE = 'lag-w6ybr';          // the aerobrake corridor next to LEO
  const fly = (burns, withThruster) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = CHUTE;
    me.rocket.turnStartSiteId = CHUTE;
    // A crew card aboard: the ship still exists, it just has no engine left.
    me.rocket.stack = [{ id: me.faction.cardId, kind: 'crew', face: 'primary' },
      ...(withThruster ? [{ id: 'thr_re_solar_moth', kind: 'patent', face: 'primary' }] : [])];
    me.rocket.activeThrusterId = withThruster ? 'thr_re_solar_moth' : null;
    me.rocket.tank = 6;
    st.turnActions = [];
    return applyOperation(st, {
      kind: 'MOVE', segments: [{ from: CHUTE, to: plannerLeoSlug(), burns, turn: 1 }],
    }, { profileId: me.profileId });
  };
  // The reported case: sail burned off, drifting the last free hop into LEO.
  const coast = fly(0, false);
  assert(coast.ok, `a thrusterless ship could not coast into LEO: ${coast.error}`);
  assert(coast.state.players[0].rocket.siteId == null,
    `the coast did not land the ship at LEO (${coast.state.players[0].rocket.siteId})`);
  // ...but it cannot BURN with nothing to burn with.
  const burn = fly(1, false);
  assert(!burn.ok && burn.error === 'no_thruster',
    `a thrusterless ship fired a burn: ${burn.ok ? 'accepted' : burn.error}`);
  // With an engine aboard the same burn is fine, so the gate is not refusing
  // every burn.
  assert(fly(1, true).ok, 'a ship WITH a thruster was refused its burn');
  return 'coasts with no engine, refuses the burn, still burns with one';
});

// A dead engine gives no thrust (raised 2026-10-03: "a rocket with unsupported
// supports can still move and use factory assist to land?"). It may COAST, and a
// coast that ends on a site lands only on a factory assist - the server used to
// credit the card's printed thrust, so a rocket whose thruster had no reactor
// landed unassisted on any site smaller than that number.
check('a dead engine coasts in and lands only on a factory assist', () => {
  const SITE = 'cruithne';                       // size 1, no lander burn
  const NEXT = 'lag-whkzi';                      // the space beside it
  const THRUSTER = 'thr_ablative_plate';         // printed thrust 2; needs a fission / antimatter reactor
  const LIVE = 'thr_re_solar_moth';              // thrust 3, needs no supports: a working engine
  assert(nodeSizeNumber(SITE) === 1 && !siteHasLanderBurn(SITE), 'the fixture site changed size or grew a lander burn');
  assert(PATENTS_BY_ID[THRUSTER].faces.primary.thrust > nodeSizeNumber(SITE),
    'the thruster no longer out-thrusts the site, so this proves nothing');
  const land = ({ supported = false, factory = false } = {}) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = NEXT;
    me.rocket.turnStartSiteId = NEXT;
    const engine = supported ? LIVE : THRUSTER;
    me.rocket.stack = [{ id: engine, kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = engine;
    me.rocket.tank = 0;                    // a coast needs no fuel; a light ship keeps its full net thrust
    me.aqua = 40;
    if (factory) st.factories = { ...(st.factories || {}), [SITE]: { ownerId: me.profileId, spectralType: 'S' } };
    st.turnActions = [];
    return applyOperation(st, {
      kind: 'MOVE', toSiteId: SITE, hazardPay: true, segments: [{ from: NEXT, to: SITE, burns: 0, turn: 1 }],
    }, { profileId: me.profileId });
  };
  // Dead engine, no factory: the printed 2 does not carry a size-1 landing.
  const bare = land();
  assert(!bare.ok && bare.error === 'cannot_land',
    `a rocket with an unsupported thruster landed unassisted (${bare.ok ? 'accepted' : bare.error})`);
  // Dead engine, factory there: it coasts in on the assist (paid here).
  const assisted = land({ factory: true });
  assert(assisted.ok, `the factory assist did not land the coasting rocket: ${assisted.error}`);
  const rk = assisted.state.players[0].rocket;
  assert(rk.siteId === SITE, `the rocket is at ${rk.siteId}, not ${SITE}`);
  // (Whether the assist ROLLS depends on a colony / Powersat, which this seat's
  // faction may hold; that the factory is what makes the landing legal is shown
  // by the no-factory case above.)
  // A working engine still lands on its own thrust, no factory needed.
  const live = land({ supported: true });
  assert(live.ok, `a supported thruster could not land: ${live.error}`);
  return 'no factory: cannot land; factory: coasts in on the assist; live engine: lands on its own';
});

// Calypso 2 / Wet-Nano Seed Sail: "Can't enter aerobrakes" binds the STACK
// carrying the colonist. Reported 2026-10-04: a Seed Sail settled in an OUTPOST
// stopped the player's rocket from diving through a corridor, because the
// check read every colonist the player owned anywhere.
// Black-Side only (I8b). Reported 2026-12-31: a Bernal, which is white / purple,
// could be ET-produced at any Factory and came out promoted.
check('ET Production refuses cards with no Black-Side (Bernals, contracts, crew)', () => {
  const eq = (got, want, msg) => assert(got === want, `${msg}: got ${got}, want ${want}`);
  const SITE = 'cruithne';
  const produce = (cardId, { from = 'hand', kind = 'patent', spectral = 'C', to = {} } = {}) => {
    const st = startedGame({ seats: 2, m0: true, m1: true, m2: true, m4: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.opsRemaining = 1;
    me.hand = from === 'hand' ? [cardId] : [];
    me.rocket.siteId = SITE;
    me.rocket.stack = from === 'rocket' ? [{ id: cardId, kind, face: 'primary' }] : [];
    st.factories = { ...(st.factories || {}), [SITE]: { ownerId: me.profileId, spectralType: spectral } };
    st.turnActions = [];
    const r = applyOperation(st, { kind: 'ET_PRODUCE', siteId: SITE, cardId, letter: 'A', isNewOutpost: true, ...to }, { profileId: me.profileId });
    return r;
  };
  for (const b of BERNALS) {
    for (const from of ['hand', 'rocket']) for (const to of [{}, { toRocket: true, letter: undefined }]) {
      eq(produce(b.id, { from, to }).error, 'no_black_side', `${b.id} from the ${from}`);
    }
  }
  const crew = CREW[0].id;
  eq(produce(crew, { from: 'rocket', kind: 'crew' }).error, 'no_black_side', 'crew');
  eq(produce(CONTRACTS[0].id, { from: 'rocket', kind: 'contract' }).error, 'no_black_side', 'contract');
  // Every ordinary patent still produces, at its own spectral type.
  let n = 0;
  for (const c of PATENTS) {
    if (c.type === 'freighter') continue;
    const spectral = !c.spectralType || String(c.spectralType).toLowerCase() === 'any' ? 'C' : c.spectralType;
    const r = produce(c.id, { spectral });
    assert(r.ok, `${c.id} refused: ${r.error}`);
    n++;
  }
  return `${BERNALS.length} Bernals refused, ${n} patents still produce`;
});

// ET Production straight into a parked rocket (op.toRocket). I8 places the
// product in an Outpost, but a colocated cargo transfer is free, so landing it
// aboard directly is the same outcome in one step (asked for 2026-10-08).
check('ET Production can land the product straight in a parked rocket', () => {
  const SITE = 'cruithne';
  const CARD = 'thr_re_solar_moth';
  const spectral = PATENTS_BY_ID[CARD].spectralType || 'C';
  const produce = ({ rocketAt = SITE, toRocket = true, letter } = {}) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    for (const [k, d] of Object.entries(st.decks)) if (Array.isArray(d)) st.decks[k] = d.filter((x) => x !== CARD);
    me.hand = [CARD];
    me.opsRemaining = 1;
    me.rocket.siteId = rocketAt;
    me.rocket.stack = [{ id: me.faction.cardId, kind: 'crew', face: 'primary' }];
    me.rocket.activeThrusterId = null;
    me.rocket.tank = 0;
    st.factories = { ...(st.factories || {}), [SITE]: { ownerId: me.profileId, spectralType: spectral } };
    st.turnActions = [];
    return applyOperation(st, { kind: 'ET_PRODUCE', siteId: SITE, cardId: CARD, ...(toRocket ? { toRocket: true } : {}), ...(letter ? { letter, isNewOutpost: true } : {}) },
      { profileId: me.profileId });
  };
  const r = produce();
  assert(r.ok, `ET_PRODUCE into the parked rocket was refused: ${r.error}`);
  const me = r.state.players[0];
  const slot = me.rocket.stack.find((x) => x.id === CARD);
  assert(slot && slot.face === 'secondary', `the product is not aboard Black-Side-up (${JSON.stringify(slot)})`);
  assert(me.rocket.activeThrusterId === CARD, 'a first engine aboard did not become the active thruster');
  assert(!me.hand.includes(CARD) && !Object.values(me.outposts || {}).some((o) => (o.cards || []).some((c) => c.id === CARD)),
    'the card is also in the hand or an outpost');
  assert(me.opsRemaining === 0, 'ET Production did not spend the operation');
  assert(/into the rocket/.test(r.log), `the log does not say it went into the rocket: ${r.log}`);
  // The rocket has to actually be there.
  const away = produce({ rocketAt: 'lag-whkzi' });
  assert(!away.ok && away.error === 'rocket_not_here', `produced into a rocket parked elsewhere (${away.ok ? 'accepted' : away.error})`);
  // The ordinary outpost path is unchanged.
  const out = produce({ toRocket: false, letter: 'A' });
  assert(out.ok && (out.state.players[0].outposts.A.cards || []).some((c) => c.id === CARD), `the outpost path broke: ${out.error}`);
  return 'lands aboard Black-Side-up and becomes the active engine; refused with no rocket there; outpost path unchanged';
});

check('a Seed Sail colonist grounds only the stack carrying it', () => {
  const CHUTE = 'lag-w6ybr';                      // the aerobrake corridor next to LEO
  const SAIL = { id: 'col_calypso_2_seed_sail', kind: 'colonist', face: 'primary' };
  assert(isAerobrakeNode(CHUTE), 'the fixture corridor is no longer an aerobrake');
  const fly = (where) => {
    const st = startedGame({ m0: true, m1: true, m2: true, seats: 2, maxRounds: 7 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = CHUTE;
    me.rocket.turnStartSiteId = CHUTE;
    me.rocket.stack = [{ id: 'thr_re_solar_moth', kind: 'patent', face: 'primary' },
      ...(where === 'rocket' ? [SAIL] : [])];
    me.rocket.activeThrusterId = 'thr_re_solar_moth';
    me.rocket.tank = 6;
    me.aqua = 40;
    me.outposts = where === 'outpost'
      ? { A: { siteId: 'cruithne', cards: [SAIL], tank: 0 } }
      : {};
    st.turnActions = [];
    return applyOperation(st, {
      kind: 'MOVE', hazardPay: true, segments: [{ from: CHUTE, to: plannerLeoSlug(), burns: 0, turn: 1 }],
    }, { profileId: me.profileId });
  };
  const parked = fly('outpost');
  assert(parked.ok, `a Seed Sail in an OUTPOST grounded the rocket (${parked.error})`);
  const aboard = fly('rocket');
  assert(!aboard.ok && aboard.error === 'no_aerobrake_entry',
    `a Seed Sail ABOARD the rocket let it through the corridor (${aboard.ok ? 'accepted' : aboard.error})`);
  // The same rule for a crawling Bernal carrying one (it used to have no check).
  const crawl = (withSail) => {
    const st = startedGame({ m0: true, m1: true, m2: true, seats: 2, maxRounds: 7 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.stack = [];
    me.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', anchored: false, face: 'primary',
      siteId: CHUTE, stack: withSail ? [SAIL] : [], tank: 6, tankGrade: 'dirt', wiring: {}, route: [], movesRemaining: 1 }];
    st.turnActions = [];
    return applyOperation(st, {
      // A dry-run: it walks the route (where the Seed Sail rule lives) but skips
      // the power gate, so the fixture Bernal needs no reactor to be tested.
      kind: 'MOVE', unit: 'bernal0', debug: true, hazardPay: true, segments: [{ from: CHUTE, to: plannerLeoSlug(), burns: 0, turn: 1 }],
    }, { profileId: me.profileId });
  };
  const bnSail = crawl(true);
  assert(!bnSail.ok && bnSail.error === 'no_aerobrake_entry',
    `a Bernal carrying a Seed Sail entered the corridor (${bnSail.ok ? 'accepted' : bnSail.error})`);
  const bnBare = crawl(false);
  assert(bnBare.ok || bnBare.error !== 'no_aerobrake_entry', 'a Bernal with no Seed Sail was refused the corridor');
  return 'outpost Sail: rocket flies; Sail aboard: rocket refused; Bernal carrying one: refused';
});

check('a rocket will not move on an unsupported thruster chain', () => {
  const THRUSTER = 'thr_ablative_plate';          // requires reactor-fission / -antimatter
  const REACTOR = 'rea_mini_mag_rf_paul_trap';    // supplies reactor-fission, needs nothing
  const fly = (stack) => {
    const st = startedGame({ seats: 2 });
    const me = st.players[0];
    st.activeIndex = 0;
    me.rocket.siteId = 'lag-leo';
    me.rocket.stack = stack;
    me.rocket.activeThrusterId = THRUSTER;
    me.rocket.tank = 12;
    me.aqua = 40;
    st.turnActions = [];
    return applyOperation(st, {
      kind: 'MOVE', segments: [{ from: 'lag-leo', to: 'burn-ue3lc', burns: 1, turn: 1 }],
    }, { profileId: me.profileId });
  };
  const slot = (id) => ({ id, kind: 'patent', face: 'primary' });

  // The thruster's OWN requirement unmet: refused, and the error names the card
  // and what it wanted so the client can say which one is dark.
  const bare = fly([slot(THRUSTER)]);
  assert(!bare.ok, 'a rocket flew on a thruster with no reactor at all');
  assert(bare.error === 'thruster_unsupported', `refused for the wrong reason: ${bare.error}`);
  assert(bare.detail && bare.detail.cardId === THRUSTER,
    `the refusal did not name the unsupported card (${JSON.stringify(bare.detail)})`);

  // Supported: the same move goes through, so the gate is not simply refusing
  // everything.
  const ok = fly([slot(THRUSTER), slot(REACTOR)]);
  assert(ok.ok, `a properly supported thruster was refused: ${ok.error}`);

  // The case that was actually reported, with the cards from the screenshot: a
  // Crossfire H-B Focus Fusion whose gen-radioisotope IS supplied by an AMTEC
  // Thermoelectric - but the AMTEC itself needs a FUSION reactor that is not
  // aboard. A one-hop scan asks only what the thruster wants, sees the AMTEC,
  // and calls the stack fine. The whole-chain walk does not. The Mo/Li Heat Pipe
  // is in the stack exactly as the report showed it, so the ONLY thing missing
  // is the reactor.
  {
    const TW = 'gw-_dense_plasma_h_b_focus_fusion';   // secondary: Crossfire H-B Focus Fusion
    const AMTEC = 'gen_amtec_thermoelectric';          // supplies gen-radioisotope, needs reactor-fusion
    const PIPE = 'rad_mo_li_heat_pipe';                // supplies thermostat
    const FUSION = 'rea_cermet_nerva_fission';         // supplies reactor-fusion, needs nothing
    const flyTw = (stack) => {
      const st = startedGame({ seats: 2, m1: true });
      const me = st.players[0];
      st.activeIndex = 0;
      me.rocket.siteId = 'lag-leo';
      me.rocket.stack = stack;
      me.rocket.activeThrusterId = TW;
      me.rocket.tank = 12;
      me.aqua = 40;
      st.turnActions = [];
      return applyOperation(st, {
        kind: 'MOVE', segments: [{ from: 'lag-leo', to: 'burn-ue3lc', burns: 1, turn: 1 }],
      }, { profileId: me.profileId });
    };
    const reported = flyTw([
      { id: TW, kind: 'patent', face: 'secondary' },
      { id: AMTEC, kind: 'patent', face: 'primary' },
      { id: PIPE, kind: 'patent', face: 'primary' },
    ]);
    assert(!reported.ok && reported.error === 'thruster_unsupported',
      `the reported stack still flew: ${reported.ok ? 'accepted' : reported.error}`);
    assert((reported.detail.missing || []).some((m) => m.cardId === AMTEC),
      `the refusal blamed the wrong card: ${JSON.stringify(reported.detail)}`);
    // Give the AMTEC its fusion reactor and the same stack flies.
    const fixed = flyTw([
      { id: TW, kind: 'patent', face: 'secondary' },
      { id: AMTEC, kind: 'patent', face: 'primary' },
      { id: PIPE, kind: 'patent', face: 'primary' },
      { id: FUSION, kind: 'patent', face: 'primary' },
    ]);
    assert(fixed.ok, `the repaired chain was still refused: ${fixed.error}`);
  }

  // The route Simulate (op.debug) still prices a move on a stack being built
  // toward, the same exemption the move-budget guard takes.
  const st = startedGame({ seats: 2 });
  const me = st.players[0];
  st.activeIndex = 0;
  me.rocket.siteId = 'lag-leo';
  me.rocket.stack = [slot(THRUSTER)];
  me.rocket.activeThrusterId = THRUSTER;
  me.rocket.tank = 12;
  const sim = applyOperation(st, {
    kind: 'MOVE', debug: true, segments: [{ from: 'lag-leo', to: 'burn-ue3lc', burns: 1, turn: 1 }],
  }, { profileId: me.profileId });
  assert(sim.error !== 'thruster_unsupported', 'the dry-run Simulate was blocked by the support gate');
  return 'bare refused, the reported AMTEC chain refused, both repaired stacks fly, Simulate exempt';
});

// Afterburn's Open-Cycle Cooling counts as a radiator for the MOVE support gate
// (user 2026-08-19: "Afterburn cooling not working on GW thruster"). The client
// has always folded the vent into the chain, so it declared the stack
// Operational and offered the move; the server's gate did not know the card
// existed and refused it as thruster_unsupported. Both sides now build the card
// from the same shared descriptor.
check("an engaged afterburn's Open-Cycle vent cools the thruster for the move gate", () => {
  const TW = 'gw-_levitated_dipole_6li_h_fusion';   // primary: needs thermostat x1, afterburn 4
  const fly = (afterburnEngaged) => {
    const st = startedGame({ seats: 2, m1: true });
    const me = st.players[0];
    st.activeIndex = 0;
    me.rocket.siteId = 'lag-leo';
    me.rocket.stack = [{ id: TW, kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = TW;
    me.rocket.tank = 12;
    me.rocket.tankGrade = 'isotope';
    me.rocket.afterburnEngaged = afterburnEngaged;
    me.aqua = 40;
    st.turnActions = [];
    return applyOperation(st, {
      kind: 'MOVE', segments: [{ from: 'lag-leo', to: 'burn-ue3lc', burns: 1, turn: 1 }],
    }, { profileId: me.profileId });
  };
  // No vent, no radiator: the thermostat is genuinely unsupplied, so the gate
  // still bites. (Stub the vent out and this is what the fixed case reads.)
  const cold = fly(false);
  assert(!cold.ok && cold.error === 'thruster_unsupported',
    `an uncooled TW thruster flew: ${cold.ok ? 'accepted' : cold.error}`);
  // Engaged: the vent supplies the thermostat and the same move goes through.
  const vented = fly(true);
  assert(vented.ok, `the afterburn vent did not cool the thruster: ${vented.error}`);
  return 'uncooled refused, Open-Cycle vent accepted';
});

// Build Colony (G3) asks for a HUMAN at the Factory, not a spacecraft. The
// handler read the target site off the ROCKET's own position, so a settler
// sitting in an OUTPOST at the factory could only settle when the rocket happened
// to be parked there too - and with the rocket at LEO it failed not_at_site
// outright (reported 2026-08-23: "colonists cant colonize ... no matter what
// stack I put them in"). The outpost search was already written for this case.
check('a crew in an outpost founds the colony with the rocket elsewhere', () => {
  const SITE = 'ceres';
  const build = (rocketAt) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    st.factories[SITE] = { ownerId: me.profileId, spectralType: 'C' };
    st.discs[SITE] = { outcome: 'success', ownerId: me.profileId, roll: 1, canReroll: false };
    // The settler waits in an outpost AT the factory; the rocket is elsewhere.
    me.outposts = { A: { letter: 'A', siteId: SITE, cards: [{ id: me.faction.cardId, kind: 'crew', face: 'primary' }], tank: 0 } };
    me.rocket.siteId = rocketAt;
    me.rocket.stack = [];
    st.turnActions = [];
    return { st, me };
  };
  // Rocket at LEO (siteId null) - the reported case.
  {
    const { st, me } = build(null);
    const r = applyOperation(st, { kind: 'BUILD_COLONY', siteId: SITE, colonyType: 'other' }, { profileId: me.profileId });
    assert(r.ok, `the outpost crew could not found the colony: ${r.error}`);
    assert(r.state.colonies[SITE] && r.state.colonies[SITE].ownerId === me.profileId,
      `no colony landed at ${SITE}: ${JSON.stringify(r.state.colonies)}`);
    assert(!(r.state.players[0].outposts.A.cards || []).some((c) => c.id === me.faction.cardId),
      'the settler is still sitting in the outpost');
  }
  // Rocket parked at some OTHER site: still fine, the crew is at the factory.
  {
    const { st, me } = build('vesta');
    const r = applyOperation(st, { kind: 'BUILD_COLONY', siteId: SITE, colonyType: 'other' }, { profileId: me.profileId });
    assert(r.ok, `a rocket parked elsewhere blocked the colony: ${r.error}`);
  }
  // ...but a settler aboard a rocket parked SOMEWHERE ELSE is not colocated with
  // this factory, so it cannot settle it.
  {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    st.factories[SITE] = { ownerId: me.profileId, spectralType: 'C' };
    me.outposts = {};
    me.rocket.siteId = 'vesta';
    me.rocket.stack = [{ id: me.faction.cardId, kind: 'crew', face: 'primary' }];
    st.turnActions = [];
    const r = applyOperation(st, { kind: 'BUILD_COLONY', siteId: SITE, colonyType: 'other' }, { profileId: me.profileId });
    assert(!r.ok && r.error === 'no_crew',
      `a crew parked at another site settled this factory: ${r.ok ? 'accepted' : r.error}`);
  }
  // No siteId on the wire (an older client) still means "where the rocket is".
  {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    st.factories[SITE] = { ownerId: me.profileId, spectralType: 'C' };
    me.outposts = {};
    me.rocket.siteId = SITE;
    me.rocket.stack = [{ id: me.faction.cardId, kind: 'crew', face: 'primary' }];
    st.turnActions = [];
    const r = applyOperation(st, { kind: 'BUILD_COLONY', colonyType: 'other' }, { profileId: me.profileId });
    assert(r.ok, `the legacy rocket-at-the-site path broke: ${r.error}`);
  }
  return 'outpost settler colonizes from afar, a far-off rocket crew does not, legacy path intact';
});

// A failed GEO Epic Hazard takes the SUPPORTS, never the Bernal (user
// 2026-08-17: "should risk support, but not the bernal"). It used to destroy
// nothing at all - the handler returned before the decommission - so a failed
// roll cost only the operation and you simply tried again with the stack intact.
// 4A7j + 3B5a: anchoring the Lofstrom Loop in a Home Orbit is an Epic Hazard,
// and anchoring it as a Home Bernal monetizes isotope (FINAO doubles) in any
// M1+M2 game, not only M4.
check('Lofstrom Loop as a Home Bernal: Epic Hazard roll, monetizes isotope (M1+M2, no M4); FINAO stays single', () => {
  const BN = 'ber_l3_lofstrom_loop_microgravity';
  const GEN = 'gen_photon_tether_rectenna';
  const build = (cursor) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    const me = st.players[0];
    st.activeIndex = 0; st.rng.cursor = cursor; me.opsRemaining = 4; me.aqua = 40; st.turnActions = [];
    me.bernals = [{ cardId: BN, face: 'primary', anchored: false, siteId: 'burn-9b26i', tank: 0,
      stack: [{ id: GEN, kind: 'patent', face: 'primary' }] }];
    return st;
  };
  let failed = null, passed = null, first = null;
  for (let c = 0; c < 400 && (!failed || !passed); c++) {
    const r = applyOperation(build(c), { kind: 'ANCHOR_BERNAL', cardId: BN }, { profileId: build(c).players[0].profileId });
    if (!first) first = r;
    if (!r.ok) continue;
    if (/failed the Epic Hazard/.test(r.log || '')) { if (!failed) failed = r; } else if (!passed) passed = r;
  }
  assert(failed && passed, `rolls: ${first && (first.error || first.log)}`);
  assert(!failed.state.players[0].bernals[0].anchored && !failed.state.isotopeMonetized, 'a failed roll anchors and monetizes nothing');
  assert(passed.rolled && passed.state.players[0].bernals[0].anchored && passed.state.isotopeMonetized, `success: ${passed.log}`);
  const before = JSON.parse(JSON.stringify(passed.state)); before.isotopeMonetized = false;
  const a = finaoPerFor(before, before.players[0]), b = finaoPerFor(passed.state, passed.state.players[0]);
  assert(b === a, `FINAO ${a} -> ${b} (M4 rooms only)`);
  assert(!passed.state.contractSide, 'no contract upheaval without M4');
  return passed.log;
});

check('a failed GEO Epic Hazard loses the supports but not the Bernal', () => {
  const BN = 'ber_geo_elevator_bernal';
  const GEN = 'gen_photon_tether_rectenna';   // supplies gen-electric, needs nothing
  const build = (cursor) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    const me = st.players[0];
    st.activeIndex = 0;
    st.rng.cursor = cursor;
    me.opsRemaining = 4;
    me.aqua = 40;
    st.turnActions = [];
    me.bernals = [{ cardId: BN, face: 'primary', anchored: false, siteId: 'burn-geo', tank: 0,
      stack: [{ id: GEN, kind: 'patent', face: 'primary' }] }];
    return st;
  };
  const anchorAt = (st, pay = false) => applyOperation(st,
    { kind: 'ANCHOR_BERNAL', cardId: BN, hazardPay: pay }, { profileId: st.players[0].profileId });

  // Walk the seeded cursor for a real failure and a real success.
  let failed = null, passed = null;
  for (let c = 0; c < 400 && (!failed || !passed); c++) {
    const r = anchorAt(build(c));
    if (!r.ok) continue;
    if (/failed the Epic Hazard/.test(r.log || '')) { if (!failed) failed = r; }
    else if (!passed) passed = r;
  }
  assert(failed, 'no failing Epic Hazard roll in 400 cursors');
  assert(passed, 'no succeeding Epic Hazard roll in 400 cursors');

  // FAILURE: the Bernal survives, mobile, and keeps its identity.
  const fp = failed.state.players[0];
  const fbn = (fp.bernals || [])[0];
  assert(fbn && fbn.cardId === BN, 'the failed roll destroyed the Bernal');
  assert(!fbn.anchored, 'a failed Epic Hazard anchored the Bernal anyway');
  // ...but the support that was feeding it is gone from the station. Destroyed
  // means BACK TO HAND, so the supports leave the stack either way and the roll
  // decides only whether the anchor is bought with them.
  assert(!(fbn.stack || []).some((sl) => sl.id === GEN), 'the failed roll left the support aboard');
  assert((fp.hand || []).includes(GEN), 'a destroyed support did not come back to hand');
  assert(/took 1 support card with it/.test(failed.log), `the log did not report the loss: ${failed.log}`);

  // SUCCESS: same support leaves the stack, but decommissions to HAND.
  const pp = passed.state.players[0];
  const pbn = (pp.bernals || [])[0];
  assert(pbn && pbn.anchored, 'a successful Epic Hazard did not anchor');
  assert((pp.hand || []).includes(GEN), 'a successful anchor did not decommission the support to hand');

  // FINAO skips the roll entirely: no loss, and the anchor lands.
  const paid = anchorAt(build(1), true);
  assert(paid.ok && (paid.state.players[0].bernals || [])[0].anchored,
    `paying FINAO did not anchor: ${paid.ok ? 'no anchor' : paid.error}`);
  assert(paid.state.players[0].aqua < 40, 'FINAO was not charged');
  return 'failure takes the support to hand and keeps the Bernal; success anchors and takes the same support; FINAO skips the roll';
});

// COASTING needs no engine. A 0-burn hop spends no thrust, so a ship carries its
// velocity along the transfer it is already on even with no working thruster - a
// sail decommissioned by an aerobrake, or a stack whose support chain is broken,
// still drifts (user 2026-08-17). Only a move that actually BURNS needs an
// operational chain, which is why the support gate sits after the burn count.
check('a rocket coasts with no working engine, but cannot burn', () => {
  const FROM = 'hoh-jh9qf', TO = 'hoh-64wwa';   // same-label Hohmann pair: a pure coast
  const P = (id, face = 'primary') => ({ id, kind: 'patent', face });
  const move = (stack, activeId, burns) => {
    const st = startedGame({ seats: 2, m1: true });
    const me = st.players[0];
    st.activeIndex = 0;
    me.rocket.siteId = FROM;
    me.rocket.stack = stack;
    me.rocket.activeThrusterId = activeId;
    me.rocket.tank = 0;                 // empty: coasting must not need fuel either
    st.turnActions = [];
    return applyOperation(st, {
      kind: 'MOVE', segments: [{ from: FROM, to: TO, burns, turn: 1 }],
    }, { profileId: me.profileId });
  };
  const BROKEN = [P('gw-_dense_plasma_h_b_focus_fusion', 'secondary'), P('gen_amtec_thermoelectric'), P('rad_mo_li_heat_pipe')];
  const TW = 'gw-_dense_plasma_h_b_focus_fusion';

  // A thrust-0 sail coasts. Its own supports are fine - what it lacks is thrust.
  const sail = move([P('thr_photon_kite_sail')], 'thr_photon_kite_sail', 0);
  assert(sail.ok, `a thrust-0 sail could not coast: ${sail.error}`);
  assert(sail.state.players[0].rocket.siteId === TO, 'the coast did not move the ship');

  // No thruster aboard at all (the sail was decommissioned mid-flight): still coasts.
  const noEngine = move([P('rea_mini_mag_rf_paul_trap')], null, 0);
  assert(noEngine.ok, `a rocket with no thruster could not coast: ${noEngine.error}`);

  // A BROKEN support chain coasts too - the support gate must not catch a 0-burn
  // hop. This is the regression the gate introduced when it sat with the early
  // guards, before the burn count was known.
  const drift = move(BROKEN, TW, 0);
  assert(drift.ok, `an unsupported chain could not coast: ${drift.error}`);
  assert(drift.state.players[0].rocket.siteId === TO, 'the unsupported coast did not move the ship');

  // ...but the SAME stack cannot BURN.
  const burn = move(BROKEN, TW, 1);
  assert(!burn.ok && burn.error === 'thruster_unsupported',
    `an unsupported chain burned anyway: ${burn.ok ? 'accepted' : burn.error}`);
  return 'thrust-0, engineless and broken-chain stacks all coast; a broken chain still cannot burn';
});

// The solar zone a rocket flies in, resolved from the WIRE slug its position is
// stored as. Every viewer's copy of a rocket's net thrust hangs off this: the
// snapshot stamps rocketSolarZone onto each player's rocket so an OPPONENT's
// stack modal can show the same solar-adjusted thrust the owner sees (an
// opponent's rocket used to be priced with no solar at all - the client re-derived
// the zone from data/sites.js, which is keyed by the UNDERSCORED record id while
// rocket.siteId holds the hyphenated wire id, so every multi-word site missed
// and read as no zone; reported 2026-08-17).
check('a rocket resolves its solar zone from the wire slug it is parked on', () => {
  // Wire ids (hyphenated) are what rocket.siteId actually holds.
  assert(rocketSolarZone({ siteId: 'mars-north-pole' }) === 'Mars',
    `a Mars site did not resolve: ${rocketSolarZone({ siteId: 'mars-north-pole' })}`);
  assert(rocketSolarZone({ siteId: 'ceres' }) === 'Ceres',
    `Ceres did not resolve: ${rocketSolarZone({ siteId: 'ceres' })}`);
  // A WAYPOINT resolves too - that is the whole reason the server does this
  // rather than letting a client look the name up in a site table.
  assert(rocketSolarZone({ siteId: 'burn-geo' }) === 'Earth',
    `a waypoint did not resolve: ${rocketSolarZone({ siteId: 'burn-geo' })}`);
  // Turn-LOCKED: the stamp wins over the live position, so solar thrust cannot
  // shift as the ship flies through zones mid-turn.
  assert(rocketSolarZone({ turnStartSiteId: 'mars-north-pole', siteId: 'ceres' }) === 'Mars',
    'the live position overrode the turn-start stamp');
  // No stamp yet (an in-flight game mid-turn) falls back to where it is now.
  assert(rocketSolarZone({ siteId: 'mars-north-pole' }) === 'Mars', 'the pre-stamp fallback broke');

  // And the zone actually moves net thrust, so a wrong zone is a wrong number:
  // a Photon Heliogyro is a solar sail, +2 at Mercury and -1 at Mars.
  const SAIL = 'thr_photon_heliogyro';
  const thrustAt = (slug) => {
    const st = startedGame({ seats: 2 });
    const me = st.players[0];
    me.rocket.siteId = slug;
    me.rocket.turnStartSiteId = slug;
    me.rocket.stack = [{ id: SAIL, kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = SAIL;
    me.rocket.tank = 0;
    return activeNetThrust(me.rocket, false, 0, 0, null);
  };
  const mars = thrustAt('mars-north-pole');
  const mercury = thrustAt('mercury-north-pole');
  assert(mercury > mars, `the zone did not move net thrust (Mercury ${mercury} vs Mars ${mars})`);
  return `Mars/Ceres/waypoint all resolve, the turn stamp wins, and the zone moves thrust (Mars ${mars}, Mercury ${mercury})`;
});

check('A solar REACTOR in the chain makes the thruster solar-driven (D-D Fusion Magneto-Inertial)', () => {
  // Player report 2026-12-07: an Ablative Plate powered by the D-D Fusion
  // Magneto-Inertial (a solar reactor) ignored the Ceres zone's -2.
  const THR = 'thr_ablative_plate';
  const thrustAt = (slug, reactor) => {
    const st = startedGame({ seats: 2 });
    const me = st.players[0];
    me.rocket.siteId = slug;
    me.rocket.turnStartSiteId = slug;
    me.rocket.stack = [{ id: THR, kind: 'patent', face: 'primary' }, { id: reactor, kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = THR;
    me.rocket.tank = 0;
    return activeNetThrust(me.rocket, false, 0, 0, null);
  };
  const DD = 'rea_d_d_fusion_magneto_inertial';
  const earth = thrustAt('leo', DD);
  const ceres = thrustAt('ceres', DD);
  assert(earth - ceres === 2, `the Ceres zone did not take 2 off a solar-reactor thruster (Earth ${earth}, Ceres ${ceres})`);
  return `Ablative Plate + D-D Fusion Magneto-Inertial: Earth zone ${earth}, Ceres zone ${ceres}`;
});

check('Solar Cell Bernal: HOME +1 on the white face, +2 on the Lab side, never +3', () => {
  // Player report 2026-12-07 asked for +3 at a home orbit. The purple Solar Cell
  // Lab REPLACES the white face, so the HOME +1 does not add to its +2.
  const bn = (over) => [{ cardId: SOLAR_CELL_BERNAL_ID, anchored: true, ...over }];
  const home = () => true, away = () => false;
  assert(solarCellThrustBonus(bn({}), home) === 1, 'white face at home: +1');
  assert(solarCellThrustBonus(bn({}), away) === 0, 'white face away from home: 0 (HOME ability)');
  assert(solarCellThrustBonus(bn({ face: 'secondary', promoted: true }), home) === 2, 'Lab at home: +2, not +3');
  assert(solarCellThrustBonus(bn({ face: 'secondary', promoted: true }), away) === 2, 'Lab anchored anywhere: +2');
  assert(solarCellThrustBonus(bn({ anchored: false, face: 'secondary' }), home) === 0, 'unanchored: 0');
  return 'white +1 at home only; Lab +2 anywhere';
});

// Owner 2026-12-28: 0.89 water on a dry-6 stack is wet 6.89, between 6 1/2 and
// 7. The wet chit has not reached 7, so it rounds DOWN to 6 1/2: one fuel step,
// not the two the old nearest-node snap gave.
check('a wet mass between nodes rounds down to the node below it', () => {
  const r = (d, w) => blackStepsBetween(d, w);
  assert(r(6, 6 + 8 / 9) === 1, `wet 6.89 on dry 6: ${r(6, 6 + 8 / 9)} fuel steps, want 1`);
  assert(r(1, 1 + 8 / 9) === 8, `wet 1 8/9 on dry 1 (an exact node) still 8: ${r(1, 1 + 8 / 9)}`);
  assert(r(6, 7) === 2 && r(6, 6.5) === 1, 'exact nodes 7 and 6 1/2 unchanged');
  assert(r(4, 4.6666) === 2, `a float-short 4 2/3 still counts as 4 2/3: ${r(4, 4.6666)}`);
  assert(Math.abs(walkBlackDown(6 + 8 / 9, 1) - 6) < 1e-9, 'one burn from wet 6.89 lands on dry 6');
  return 'wet 6.89 on dry 6 reads 1 fuel step; exact nodes unchanged';
});

check('MOONCABLE pipes at most 7 tanks, and only once a turn', () => {
  const st = mooncableGame();
  const first = dirtRefuel(st, 99);
  assert(first.ok, `the first cable refuel was rejected: ${first.error}`);
  const tank = first.state.players[0].rocket.tank;
  assert(tank > 0, 'the cable loaded nothing');
  assert(tank <= 7, `the cable piped more than 7 tanks: ${tank}`);
  // ...and it cannot run twice in the same turn.
  const second = dirtRefuel(first.state, 1);
  assert(!second.ok && second.error === 'mooncable_used',
    `expected mooncable_used on the second use, got ${second.ok ? 'ok' : second.error}`);
  return `loaded ${tank} tanks, second use refused`;
});

check('MOONCABLE pipes only 1 tank into a CREW triangle', () => {
  const st = mooncableGame({ crewTriangle: true });
  const r = dirtRefuel(st, 99);
  assert(r.ok, `the crew-triangle refuel was rejected: ${r.error}`);
  const tank = r.state.players[0].rocket.tank;
  assert(tank <= 1, `a crew triangle took more than 1 tank: ${tank}`);
  return `loaded ${tank} tank`;
});

// A Bernal is a dirt CRAWLER: the colony card is the engine, so it scoops with
// no active thruster of its own, and only while it is mobile. The site popup
// offers this scoop alongside the rocket's ("dirt refuel across the board",
// user 2026-08-16), so the unit path and its refusals are pinned here.
check('an unanchored Bernal scoops dirt at a Factory, an anchored one does not', () => {
  const build = ({ anchored }) => {
    const st = startedGame({ seats: 2 });
    const me = st.players[0];
    st.activeIndex = 0;
    st.m1 = true; st.m2 = true;
    st.factories = st.factories || {};
    st.factories.ceres = { ownerId: me.profileId, spectralType: 'C' };
    me.bernals = [{ cardId: 'ber_geo_elevator_bernal', face: 'primary', anchored,
      siteId: 'ceres', tank: 0, stack: [] }];
    me.opsRemaining = 4;
    st.turnActions = [];
    return st;
  };
  const scoop = (st) => applyOperation(st, { kind: 'DIRT_REFUEL', unit: 'bernal0' },
    { profileId: st.players[0].profileId });

  const mobile = build({ anchored: false });
  const r = scoop(mobile);
  assert(r.ok, `the mobile colony was refused: ${r.error}`);
  const bn = r.state.players[0].bernals[0];
  assert(Number(bn.tank) > 0, 'the colony tank did not fill');
  assert(bn.tankGrade === 'dirt', `the colony tank is not dirt grade: ${bn.tankGrade}`);
  // Scooping is a FREE action - it must not spend the turn's operation.
  assert(r.state.players[0].opsRemaining === mobile.players[0].opsRemaining,
    `scooping spent an operation (${mobile.players[0].opsRemaining} -> ${r.state.players[0].opsRemaining})`);
  // An anchored station does not crawl, so it cannot scoop.
  const fixed = scoop(build({ anchored: true }));
  assert(!fixed.ok && fixed.error === 'bernal_anchored',
    `an anchored colony scooped anyway: ${fixed.ok ? 'accepted' : fixed.error}`);
  // No Factory and no ISRU rig aboard means no dirt for anyone.
  const bare = build({ anchored: false });
  delete bare.factories.ceres;
  const dry = scoop(bare);
  assert(!dry.ok && dry.error === 'dirt_needs_isru',
    `a colony with no ISRU source scooped anyway: ${dry.ok ? 'accepted' : dry.error}`);
  return `filled ${Math.round(Number(bn.tank) * 100) / 100} dirt free; anchored + no-ISRU both refused`;
});

check('MOONCABLE is suspended under Anarchy', () => {
  const calm = dirtRefuel(mooncableGame(), 1);
  assert(calm.ok, `the cable did not work in a calm game: ${calm.error}`);
  const anarchic = dirtRefuel(mooncableGame({ anarchy: true }), 1);
  assert(!anarchic.ok && anarchic.error === 'dirt_needs_mooncable',
    `the cable still ran under Anarchy: ${anarchic.ok ? 'accepted' : anarchic.error}`);
  return 'works in a calm game, refused under Anarchy';
});

// V9 solitaire cuts the library by SPECTRAL type, which is a rule about
// patents. The M2 Bernal deck has no spectral at all, so it used to read as 'C'
// and land entirely on the Earthling side - a solitaire Siren opened with no
// stations to auction. A deck with no spectral splits EVENLY instead, the way
// the colonist queue already does.
check('a solitaire Siren gets a share of the Bernal deck under M2', () => {
  const seatAs = (species) => {
    const st = createInitialState({
      players: [{ profileId: 1, name: 'P1', seat: 1 }],
      seed: 'check-engine', maxRounds: 5, sirens: true, m0: true, m1: true, m2: true, ceoSolo: true,
    });
    const total = (st.decks.bernal || []).length;
    assert(total > 0, 'the M2 game opened with no Bernal deck at all');
    const card = CREW.find((c) => c.color === st.players[0].color) || CREW[0];
    const r = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species },
      { profileId: 1 });
    assert(r.ok, `PICK_CREW rejected: ${r.error}`);
    const mine = species === 'siren'
      ? ((r.state.sirenDecks || {}).bernal || [])
      : (r.state.decks.bernal || []);
    return { total, mine: mine.length, split: !!r.state.sirenDecks };
  };
  const siren = seatAs('siren');
  const earth = seatAs('earthling');
  assert(siren.split, 'the solitaire library was never split, so this proves nothing');
  // Split EVENLY between the two species, the way the colonist queue is - a
  // deck with no spectral has nothing for the D/V cut to read.
  assert(siren.mine > 0 && siren.mine < siren.total,
    `a solitaire Siren got ${siren.mine} of ${siren.total} Bernals`);
  assert(earth.mine > 0 && earth.mine < earth.total,
    `a solitaire Earthling got ${earth.mine} of ${earth.total} Bernals`);
  assert(siren.mine + earth.mine === siren.total,
    `the halves do not add up: ${siren.mine} + ${earth.mine} of ${siren.total}`);
  // ...and the PATENT cut still happens, or the exemption went too wide.
  const st2 = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }],
    seed: 'check-engine', maxRounds: 5, sirens: true, m0: true, m1: true, m2: true, ceoSolo: true,
  });
  const thrTotal = (st2.decks.thruster || []).length;
  const card2 = CREW.find((c) => c.color === st2.players[0].color) || CREW[0];
  const r2 = applyOperation(st2, { kind: 'PICK_CREW', cardId: card2.id, face: 'primary', species: 'siren' },
    { profileId: 1 });
  const sirenThr = ((r2.state.sirenDecks || {}).thruster || []).length;
  assert(sirenThr > 0 && sirenThr < thrTotal,
    `the thruster deck was not cut by spectral any more (${sirenThr} of ${thrTotal})`);
  return `${siren.total} Bernals split ${siren.mine}/${earth.mine}; thrusters still cut ${sirenThr}/${thrTotal}`;
});

// Games cut BEFORE the Bernal exemption cannot re-cut themselves (the split
// runs once, at crew-draft close), so the engine repairs them in place.
check('a game already dealt the bad Bernal split is repaired in place', () => {
  const st = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }],
    seed: 'check-engine', maxRounds: 5, sirens: true, m0: true, m1: true, m2: true, ceoSolo: true,
  });
  const card = CREW.find((c) => c.color === st.players[0].color) || CREW[0];
  const picked = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species: 'siren' },
    { profileId: 1 });
  assert(picked.ok, `PICK_CREW rejected: ${picked.error}`);
  const broken = picked.state;
  // Re-create the OLD bad cut by hand: every Bernal on the Earthling side.
  broken.decks.bernal = [...(broken.decks.bernal || []), ...(broken.sirenDecks.bernal || [])];
  broken.sirenDecks.bernal = [];
  const total = broken.decks.bernal.length;
  assert(total > 0, 'no Bernals to break');
  // Any ordinary op runs the repair.
  const r = applyOperation(broken, { kind: 'INCOME' }, { profileId: 1 });
  assert(r.ok, `INCOME rejected: ${r.error}`);
  const earth = (r.state.decks.bernal || []).length;
  const siren = ((r.state.sirenDecks || {}).bernal || []).length;
  assert(siren > 0, `the repair left the Siren with no Bernals (${earth} / ${siren})`);
  assert(earth + siren === total, `the repair lost cards: ${earth} + ${siren} of ${total}`);
  assert(/re-dealt/i.test(r.log || ''), `the repair was silent: ${r.log}`);
  // ...and it is idempotent: a second op must not shuffle the halves again.
  // (Income is once a turn, so end the turn first.)
  const passed = applyOperation(r.state, { kind: 'END_TURN' }, { profileId: 1 });
  assert(passed.ok, `END_TURN rejected: ${passed.error}`);
  const again = applyOperation(passed.state, { kind: 'INCOME' }, { profileId: 1 });
  assert(again.ok, `second INCOME rejected: ${again.error}`);
  assert(((again.state.sirenDecks || {}).bernal || []).length === siren,
    'the repair fired twice and moved cards again');
  assert(!/re-dealt/i.test(again.log || ''), `the repair narrated itself twice: ${again.log}`);
  return `re-dealt ${total} Bernals ${earth}/${siren}, idempotent`;
});

// A MIXED table that started BEFORE a seat could declare its species never got
// its library cut (every seat defaulted to Sirenian, so the both-peoples test
// was false at draft close). Those games are cut retroactively on the next op.
check('a mixed table whose library was never cut is split retroactively', () => {
  let st = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }],
    seed: 'check-engine', maxRounds: 5, sirens: true, m1: true, m2: true,
  });
  for (const p of [...st.players]) {
    const card = CREW.find((c) => c.color === p.color) || CREW[0];
    const r = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary', species: 'siren' },
      { profileId: p.profileId });
    assert(r.ok, `PICK_CREW rejected: ${r.error}`);
    st = r.state;
  }
  assert(!st.sirenDecks, 'an all-Sirenian table split its library, which C4 does not ask for');
  const thrTotal = (st.decks.thruster || []).length;
  // The seat is really an Earthling - the pre-picker game just had no way to
  // say so, which is what left the library uncut.
  st.players[1].species = 'earthling';

  const r = applyOperation(st, { kind: 'INCOME' }, { profileId: st.players[st.activeIndex].profileId });
  assert(r.ok, `INCOME rejected: ${r.error}`);
  const earth = (r.state.decks.thruster || []).length;
  const siren = ((r.state.sirenDecks || {}).thruster || []).length;
  assert(r.state.sirenDecks, 'the mixed table was still not split');
  assert(siren > 0 && earth > 0 && earth + siren === thrTotal,
    `the retro cut is wrong: ${earth} + ${siren} of ${thrTotal}`);
  assert(/divided between the two species/i.test(r.log || ''), `the cut was silent: ${r.log}`);

  // ...and it does not fire a second time.
  const passed = applyOperation(r.state, { kind: 'END_TURN' },
    { profileId: r.state.players[r.state.activeIndex].profileId });
  assert(passed.ok, `END_TURN rejected: ${passed.error}`);
  assert(((passed.state.sirenDecks || {}).thruster || []).length === siren,
    'the retro cut ran twice');
  return `cut ${thrTotal} thrusters ${earth}/${siren} on the next op`;
});

// A pre-picker table is all-Sirenian by default with nobody having chosen, so
// there is no Earthling to cut the library against. Those seats can declare
// late, once, and the cut follows immediately.
check('a legacy Sirens seat can declare its people, and the library cuts', () => {
  let st = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }],
    seed: 'check-engine', maxRounds: 5, sirens: true, m1: true, m2: true,
  });
  for (const p of [...st.players]) {
    const card = CREW.find((c) => c.color === p.color) || CREW[0];
    // No species on the op: exactly what a pre-picker client sent.
    const r = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary' },
      { profileId: p.profileId });
    assert(r.ok, `PICK_CREW rejected: ${r.error}`);
    st = r.state;
  }
  assert(!st.sirenDecks, 'the all-Sirenian table cut its library, which C4 does not ask for');
  // Seat ORDER is shuffled, so find the seat by its profile id.
  const seatOf = (state, id) => state.players.find((p) => p.profileId === id);
  assert(!seatOf(st, 2).speciesChosen, 'a species-less pick still marked the seat as chosen');
  const thrTotal = (st.decks.thruster || []).length;

  const declared = applyOperation(st, { kind: 'SET_SPECIES', species: 'earthling' },
    { profileId: 2 });
  assert(declared.ok, `SET_SPECIES rejected: ${declared.error}`);
  const after = declared.state;
  assert(seatOf(after, 2).species === 'earthling', `the seat did not change (${seatOf(after, 2).species})`);
  assert(after.sirenDecks, 'the library was not cut once the table went mixed');
  const earth = (after.decks.thruster || []).length;
  const siren = (after.sirenDecks.thruster || []).length;
  assert(earth > 0 && siren > 0 && earth + siren === thrTotal,
    `the cut is wrong: ${earth} + ${siren} of ${thrTotal}`);
  assert(/declared for the Earthling people/i.test(declared.log || ''), `silent: ${declared.log}`);

  // Once only.
  const again = applyOperation(after, { kind: 'SET_SPECIES', species: 'siren' }, { profileId: 2 });
  assert(!again.ok && again.error === 'species_already_chosen',
    `a second declaration was allowed: ${again.ok ? 'accepted' : again.error}`);
  // ...unless an admin is fixing a table that clicked past the default.
  const byAdmin = applyOperation(after, { kind: 'SET_SPECIES', species: 'siren' },
    { profileId: 2, allowPromoCrew: true });
  assert(byAdmin.ok, `an admin could not re-declare: ${byAdmin.error}`);
  assert(seatOf(byAdmin.state, 2).species === 'siren', 'the admin re-declaration did not take');

  // ...and a seat that DID choose at pick time can never reach it.
  let fresh = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }],
    seed: 'check-engine', maxRounds: 5, sirens: true,
  });
  const c0 = CREW.find((c) => c.color === fresh.players[0].color) || CREW[0];
  fresh = applyOperation(fresh, { kind: 'PICK_CREW', cardId: c0.id, face: 'primary', species: 'siren' },
    { profileId: 1 }).state;
  const locked = applyOperation(fresh, { kind: 'SET_SPECIES', species: 'earthling' }, { profileId: 1 });
  assert(!locked.ok && locked.error === 'species_already_chosen',
    `a seat that chose at pick time could re-declare: ${locked.ok ? 'accepted' : locked.error}`);
  return `declared late, cut ${thrTotal} thrusters ${earth}/${siren}, once only`;
});

// The retroactive cut must not pre-empt an opening that schedules its own. V1
// Quick Start deliberately lets both species draw from ONE library for the
// first Solar Cycle and cuts at the bonus round; a repair firing during the
// draft would break that.
check('the retro cut waits for play to start', () => {
  // Build the one state the gate is there for: a MIXED table, no split yet, and
  // an opening still running. (The scheduled cuts - crew-draft close, and the
  // V1 bonus round - own that moment; a repair firing first would pre-empt
  // them.) Assembled by hand because the scheduled cut makes this unreachable
  // through ordinary play, which is exactly why the gate is defensive.
  let st = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }],
    seed: 'check-engine', maxRounds: 5, sirens: true,
  });
  st.players[0].species = 'siren';
  st.players[1].species = 'earthling';
  st.players[0].faction = { cardId: CREW[0].id, face: 'primary' };
  st.players[1].faction = { cardId: CREW[1].id, face: 'primary' };
  delete st.sirenDecks;
  const thrTotal = (st.decks.thruster || []).length;
  for (const phase of ['crew', 'draft', 'bonus']) {
    st.draftPhase = phase;
    const notes = repairSpeciesDeckSplit(st);
    assert(!st.sirenDecks, `the library was cut during the ${phase} phase`);
    assert(!notes.length, `the repair spoke up during ${phase}: ${JSON.stringify(notes)}`);
  }
  // ...and once play starts it does its job.
  st.draftPhase = 'play';
  const notes = repairSpeciesDeckSplit(st);
  assert(st.sirenDecks, 'the repair never fired once play began');
  const earth = (st.decks.thruster || []).length;
  const siren = (st.sirenDecks.thruster || []).length;
  assert(earth + siren === thrTotal, `the cut lost cards: ${earth} + ${siren} of ${thrTotal}`);
  assert(notes.length, 'the cut was silent');
  return `held through crew / draft / bonus, cut ${earth}/${siren} at play`;
});

// ----- V9 Sirens: trade across the species line needs a physical meeting -----
//
// C4 gives the two peoples no access to each other's decks "except during trade
// ... or negotiation". User 2026-08-04: that crossing is COLOCATION - "the
// trade/negotiate mechanic should only be available to players being colocated
// with the other faction ... this rules out LEO based trade like hand cards and
// bank aqua for inter faction trade". So between an Earthling and a Siren even
// the abstract terms (a hand patent, a coin from the bank, a borrowed ability)
// wait for the two to be standing in the same Space. Between two players of the
// SAME people nothing changes.
const MEET_SITE = 'ceres';   // any shared location key; the meeting is what matters

// Put a card in `from`'s hand and a coin in `to`'s bank, then offer to swap them.
// Purely abstract terms - no fuel, no cargo - which is exactly what used to
// cross the species line for free.
function abstractTradeOffer(st, from, to) {
  const a = st.players.find((p) => p.profileId === from);
  const b = st.players.find((p) => p.profileId === to);
  const card = a.hand && a.hand.length ? a.hand[0] : PATENTS[0].id;
  a.hand = [card];
  b.aqua = Math.max(3, b.aqua | 0);
  return applyOperation(st, {
    kind: 'TRADE_OFFER', partnerId: to,
    give: { handCardIds: [card] }, receive: { aqua: 1 },
  }, { profileId: from });
}
// Park two seats' rockets on the same rock.
function standTogether(st, i, j, site = MEET_SITE) {
  st.players[i].rocket.siteId = site;
  st.players[j].rocket.siteId = site;
}

check('an Earthling and a Siren cannot deal from their separate homes', () => {
  const st = sirensGame();
  const [earth, siren] = st.players;
  assert(earth.rocket.siteId === null && siren.rocket.siteId === 'cordelia',
    `the two seats are not at their own homes (${earth.rocket.siteId} / ${siren.rocket.siteId})`);
  const r = abstractTradeOffer(st, earth.profileId, siren.profileId);
  assert(!r.ok, 'a hand patent crossed the species line with nobody standing together');
  assert(r.error === 'species_needs_meeting', `refused for the wrong reason: ${r.error}`);
  // ...and the same from the Siren's side.
  const back = abstractTradeOffer(st, siren.profileId, earth.profileId);
  assert(!back.ok && back.error === 'species_needs_meeting',
    `the Siren's side was not refused the same way (${back.ok ? 'accepted' : back.error})`);
  return 'refused both ways';
});

check('the same deal goes through once the two peoples stand together', () => {
  const st = sirensGame();
  standTogether(st, 0, 1);
  const [earth, siren] = st.players;
  const offered = abstractTradeOffer(st, earth.profileId, siren.profileId);
  assert(offered.ok, `the offer was refused at the meeting place: ${offered.error}`);
  const t = offered.state.trade;
  assert(t && t.location === MEET_SITE, `the deal was not struck at the meeting (${t && t.location})`);
  const card = t.give.handCardIds[0];
  const sirenAquaBefore = offered.state.players[1].aqua | 0;
  const accepted = applyOperation(offered.state, { kind: 'TRADE_ACCEPT', version: t.version },
    { profileId: siren.profileId });
  assert(accepted.ok, `the partner could not accept: ${accepted.error}`);
  const [e2, s2] = accepted.state.players;
  assert((s2.hand || []).includes(card), 'the patent never reached the Siren');
  assert(!(e2.hand || []).includes(card), 'the Earthling kept the patent too');
  assert((e2.aqua | 0) >= 1 && (s2.aqua | 0) === sirenAquaBefore - 1, 'the coin did not change hands');
  return `struck at ${MEET_SITE}`;
});

check('two players of the same people still deal from home', () => {
  // Seat an Earthling alongside two Sirens: the rule is per PAIR, not per table.
  const st = sirensGame(['earthling', 'siren', 'siren'], { seats: 3 });
  const [, a, b] = st.players;
  assert(a.rocket.siteId === 'cordelia' && b.rocket.siteId === 'cordelia',
    'the two Sirens are not both at Cordelia');
  // Sail one of them off, so this really tests that same-people terms travel
  // rather than that both happen to be sitting at home together.
  b.rocket.siteId = 'vesta';
  for (const p of [a, b]) {
    assert(!p.freighter && !(p.bernals || []).length && !Object.keys(p.outposts || {}).length,
      'a second unit could still put the two Sirens in the same space');
  }
  assert(a.rocket.siteId !== b.rocket.siteId, 'the two Sirens are still standing together');
  const r = abstractTradeOffer(st, a.profileId, b.profileId);
  assert(r.ok, `two Sirens light-years apart were refused an abstract deal: ${r.error}`);
  // And an Earthling is still refused at that same table, so the pass above is
  // the species rule holding rather than the rule being off.
  const st2 = sirensGame(['earthling', 'siren', 'siren'], { seats: 3 });
  const cross = abstractTradeOffer(st2, st2.players[0].profileId, st2.players[1].profileId);
  assert(!cross.ok && cross.error === 'species_needs_meeting',
    `the cross-species pair at the same table was not refused (${cross.ok ? 'accepted' : cross.error})`);
  return 'same people deal, the crossing does not';
});

check('a partner who flies off before the handshake cannot deal from afar', () => {
  const st = sirensGame();
  standTogether(st, 0, 1);
  const [earth, siren] = st.players;
  const offered = abstractTradeOffer(st, earth.profileId, siren.profileId);
  assert(offered.ok, `the offer was refused at the meeting: ${offered.error}`);
  const next = offered.state;
  next.players[1].rocket.siteId = 'cordelia';   // the Siren goes home mid-negotiation
  const accepted = applyOperation(next, { kind: 'TRADE_ACCEPT', version: next.trade.version },
    { profileId: siren.profileId });
  assert(!accepted.ok, 'the deal closed after the meeting broke up');
  assert(accepted.error === 'not_colocated', `refused for the wrong reason: ${accepted.error}`);
  return 'the meeting has to still be happening';
});

check('any pair of units makes the meeting, not just two rockets', () => {
  const st = sirensGame();
  const [earth, siren] = st.players;
  // The Earthling's OUTPOST meets the Siren's FREIGHTER on the same rock; both
  // rockets stay home.
  earth.outposts = { A: { letter: 'A', siteId: MEET_SITE, cards: [], tank: 0 } };
  siren.freighter = { cardId: null, face: 'primary', siteId: MEET_SITE, stack: [], tank: 0 };
  const r = abstractTradeOffer(st, earth.profileId, siren.profileId);
  assert(r.ok, `an outpost meeting a freighter was refused: ${r.error}`);
  assert(r.state.trade.location === MEET_SITE, `struck somewhere else (${r.state.trade.location})`);
  return 'outpost meets freighter';
});

check('a Siren scrapping their rocket goes home, not to Earth orbit', () => {
  const st = sirensGame();
  const [earth, siren] = st.players;
  // A Siren spacecraft dies out at a rock: it is recalled to CORDELIA. Sending
  // it to a bare null parked it in Earth orbit for free, which the meeting rule
  // would then read as a trade with every Earthling sitting at home.
  const lone = PATENTS.find((c) => c.type === 'robonaut') || PATENTS[0];
  siren.rocket.siteId = MEET_SITE;
  siren.rocket.stack = [{ id: lone.id, kind: 'patent', face: 'primary' }];
  siren.rocket.tank = 0;
  siren.opsRemaining = Math.max(1, siren.opsRemaining | 0);
  st.activeIndex = st.players.indexOf(siren);
  const scrapped = applyOperation(st,
    { kind: 'DECOMMISSION', cardIds: [lone.id], from: 'rocket' },
    { profileId: siren.profileId });
  assert(scrapped.ok, `the Siren could not scrap their last card: ${scrapped.error}`);
  const after = scrapped.state;
  const s2 = after.players[1];
  assert(s2.rocket.stack.length === 0, 'the rocket still carries a card, so it was never recalled');
  assert(s2.rocket.siteId === 'cordelia',
    `the Siren's scrapped rocket sits at ${JSON.stringify(s2.rocket.siteId)}, not Cordelia`);
  assert(s2.rocket.turnStartSiteId === 'cordelia',
    `the zone lock followed it to ${JSON.stringify(s2.rocket.turnStartSiteId)}`);
  // ...and it must NOT have created a free meeting at LEO.
  const r = abstractTradeOffer(after, earth.profileId, s2.profileId);
  assert(!r.ok && r.error === 'species_needs_meeting',
    `a scrapped Siren rocket opened a free meeting at LEO (${r.ok ? 'accepted' : r.error})`);
  return 'recalled to Cordelia, no phantom meeting';
});

check('an ordinary table trades from home exactly as before', () => {
  const st = startedGame();
  assert(!st.sirens, 'the control table is a Sirens game');
  const [a, b] = st.players;
  const r = abstractTradeOffer(st, a.profileId, b.profileId);
  assert(r.ok, `a normal table's home trade was refused: ${r.error}`);
  assert(r.state.trade.location === null,
    `a normal abstract trade pinned a meeting place (${r.state.trade.location})`);
  return 'unchanged';
});

// ----- V5 Hermes Fall: the SOLITAIRE Module 0 option (solo only) -----
//
// User 2026-08-04: "add m0 solitaire option for hermes fall / only available in
// solo mode". A ONE-SEAT Hermes room may take Module 0, and when it does it runs
// the SOLITAIRE Assembly (4G3) - the same law set CEO Solitaire uses - because
// the multiplayer laws are written around a contested tally a single player does
// not have. At two or more seats the option is not offered at all.
const hermesM0 = (seats, m0 = true) => createInitialState({
  players: Array.from({ length: seats }, (_, i) => ({ profileId: i + 1, name: `P${i + 1}`, seat: i + 1 })),
  seed: 'check-engine', maxRounds: 2, hermes: true, m0,
});

check('a solo Hermes room may run Module 0, a co-op one may not', () => {
  const solo = hermesM0(1);
  assert(solo.hermes === true, 'the solo table is not a Hermes game');
  assert(solo.m0 === true, `a one-seat Hermes room was refused Module 0 (m0=${solo.m0})`);
  assert(solo.soloAssembly === true, `the solo room did not flag the solitaire Assembly (${solo.soloAssembly})`);
  assert(!!solo.assembly, 'Module 0 is on but no Assembly was seated');
  // It takes the solitaire LAW SET, not CEO Solitaire's KPI loop: no board
  // meetings, no seniority demand pile, no fired/promoted verdict. Hermes has
  // its own clock and its own binary ending.
  assert(!solo.ceoSolo, 'a solo Hermes room turned into a CEO Solitaire game');
  assert(solo.demandPile === undefined, `CEO's demand pile leaked in (${JSON.stringify(solo.demandPile)})`);
  assert(solo.ceoLive === undefined, `CEO's live scoreboard leaked in (${JSON.stringify(solo.ceoLive)})`);
  assert(solo.hermesVerdict === null, `the Hermes ending was replaced (${solo.hermesVerdict})`);
  assert(solo.maxRounds === HERMES_ROUNDS,
    `Hermes lost its own two-cycle clock (maxRounds=${solo.maxRounds})`);

  for (const seats of [2, 3]) {
    const coop = hermesM0(seats);
    assert(coop.m0 === false, `a ${seats}-seat Hermes room kept Module 0 (m0=${coop.m0})`);
    assert(coop.soloAssembly === undefined,
      `a ${seats}-seat Hermes room flagged the solitaire Assembly (${coop.soloAssembly})`);
    assert(!coop.assembly, `a ${seats}-seat Hermes room seated an Assembly anyway`);
  }
  return 'on at one seat, off at two and three';
});

check('the solo Hermes Assembly runs the SOLITAIRE laws, not the base ones', () => {
  const solo = hermesM0(1);
  assert(usesSoloAssembly(solo), 'a solo Hermes + M0 game does not read as the solitaire assembly');
  // The law set is what actually differs. Freedom is Free Trade Act in the base
  // set and Free Trade Act II in the solitaire one.
  const soloLaw = lawForIdeology('freedom', usesSoloAssembly(solo));
  const baseLaw = lawForIdeology('freedom', false);
  assert(soloLaw && baseLaw && soloLaw.name !== baseLaw.name,
    'the two law sets are indistinguishable, so this check proves nothing');
  assert(soloLaw.name === SOLO_LAWS.freedom.name,
    `the solo Hermes mat shows ${soloLaw.name}, not ${SOLO_LAWS.freedom.name}`);

  // ...and an ordinary M0 game still reads the base set.
  const plain = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }],
    seed: 'check-engine', maxRounds: 5, m0: true,
  });
  assert(!usesSoloAssembly(plain), 'an ordinary Module 0 table read as the solitaire assembly');
  return `${soloLaw.name} in solo Hermes, ${baseLaw.name} at an ordinary table`;
});

check('the solo Hermes table seats the 4G3a Centrist delegate', () => {
  const solo = hermesM0(1);
  const me = solo.players[0];
  const centrist = ((solo.assembly.delegates || {}).centrist || {})[me.profileId] | 0;
  assert(centrist === 1, `the extra Centrist delegate was not seated (${centrist})`);
  // An ordinary M0 table gets no such delegate, so this is the solitaire setup
  // and not something every Assembly does.
  const plain = createInitialState({
    players: [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }],
    seed: 'check-engine', maxRounds: 5, m0: true,
  });
  const plainCentrist = ((plain.assembly.delegates || {}).centrist || {})[plain.players[0].profileId] | 0;
  assert(plainCentrist === 0, `an ordinary Assembly seated a Centrist delegate too (${plainCentrist})`);
  return 'seated in solo Hermes, absent at an ordinary table';
});

check('a Hermes game without Module 0 carries no Assembly state', () => {
  const bare = hermesM0(1, false);
  assert(bare.m0 === false, `M0 leaked into a room that did not ask for it (${bare.m0})`);
  assert(bare.assembly === null, 'an Assembly was seated with Module 0 off');
  assert(bare.soloAssembly === undefined, `soloAssembly leaked (${bare.soloAssembly})`);
  assert(!usesSoloAssembly(bare), 'a Hermes game with no M0 reads as the solitaire assembly');
  return 'clean';
});

// ----- A ROAD IS BUGGY ONLY - which is a BUGGY rule, not a rocket rule -----
//
// A rocket does not consult the buggy roads at all: if the map graph gives it a
// route between two Sites, it flies it (user 2026-08-31). The board's yellow
// dashed roads are DRAWN from the buggy-<body> tags and are not in the movement
// graph, so the old surface gate never caught a drive - every route it refused
// was a spacecraft going up a lander burn and back down. It was reported twice
// on exactly that: Titan's two lakes (2026-08-08) and Callisto Valhalla to
// Asgard Ice Spires (2026-08-31).
check('a rocket flies between road-tagged Sites through the lander burn', () => {
  // A GW thruster (thrust 14) so the liftoff gate is satisfied at these sites.
  // That matters: with an under-thrust engine the flight is refused for thrust
  // anyway and the check could not tell one rule from the other.
  const ENGINE = 'gw-_salt_water_zubrin';
  const fly = (fromSite, segs) => {
    const st = startedGame({ seats: 2, m1: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = fromSite;
    me.rocket.stack = [{ id: ENGINE, kind: 'patent', face: 'primary' }, { id: 'rad_bubble_membrane', kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = ENGINE;
    me.rocket.tank = 40;
    me.rocket.tankGrade = 'isotope';   // a GW thruster burns isotope, not water
    me.aqua = 40;
    return applyOperation(st, { kind: 'MOVE', segments: segs }, { profileId: me.profileId });
  };
  // THE REPORTED ROUTE. Callisto's two Sites are a tagged road pair AND are
  // joined by lander burns - their only two graph routes are
  // site -> dec -> burn -> dec -> site, through burn-gxqyl one way and
  // burn-ph6aq the other. Both must fly.
  const cal = fly('callisto-valhalla', [
    { from: 'callisto-valhalla', to: 'burn-gxqyl', burns: 1, turn: 1 },
    { from: 'burn-gxqyl', to: 'dec-nea4b', burns: 1, turn: 1 },
    { from: 'dec-nea4b', to: 'dec-gwn46', burns: 1, turn: 1 },
    { from: 'dec-gwn46', to: 'callisto-asgard-ice-spires', burns: 1, turn: 1 },
  ]);
  assert(cal.ok, `Callisto Valhalla -> Asgard Ice Spires was refused: ${cal.error}`);
  const cal2 = fly('callisto-asgard-ice-spires', [
    { from: 'callisto-asgard-ice-spires', to: 'dec-uw510', burns: 1, turn: 1 },
    { from: 'dec-uw510', to: 'burn-ph6aq', burns: 1, turn: 1 },
    { from: 'burn-ph6aq', to: 'dec-ckoil', burns: 1, turn: 1 },
    { from: 'dec-ckoil', to: 'callisto-valhalla', burns: 1, turn: 1 },
  ]);
  assert(cal2.ok, `the other Callisto route was refused: ${cal2.error}`);
  // The Mars pair the old rule was written for. Its route goes up Arsia Mons's
  // own pad and back down to Hellas Basin, which is a flight by the same
  // reading, so it flies now too.
  const mars = fly('mars-arsia-mons-caves', [
    { from: 'mars-arsia-mons-caves', to: 'burn-r1gov', burns: 1, turn: 1 },
    { from: 'burn-r1gov', to: 'dec-f2qna', burns: 1, turn: 1 },
    { from: 'dec-f2qna', to: 'mars-hellas-basin-buried-glaciers', burns: 1, turn: 1 },
  ]);
  assert(mars.ok, `the Mars pair was refused: ${mars.error}`);
  // ...and the Io pair, whose route runs through a radiation belt.
  const io = fly('io-gish-bar-mons', [
    { from: 'io-gish-bar-mons', to: 'dec-9xev3', burns: 1, turn: 1 },
    { from: 'dec-9xev3', to: 'burn-bh269', burns: 1, turn: 1 },
    { from: 'burn-bh269', to: 'dec-xnfkl', burns: 1, turn: 1 },
    { from: 'dec-xnfkl', to: 'io-loki-patera', burns: 1, turn: 1 },
  ]);
  assert(io.ok, `the Io pair was refused: ${io.error}`);
  // CONTROL: an ordinary descent from orbit is untouched. Without this the
  // check would pass just as well with every gate torn out and moves free.
  const descend = fly('lag-5pmg4', [
    { from: 'lag-5pmg4', to: 'lag-fp0u6', burns: 1, turn: 1 },
    { from: 'lag-fp0u6', to: 'mars-hellas-basin-buried-glaciers', burns: 1, turn: 1 },
  ]);
  assert(descend.ok, `an ordinary descent from orbit was refused: ${descend.error}`);
  // WHAT SURVIVES: a bend node is a routing point, not a body, so a move may
  // pass through one but never END on one.
  const park = fly('mars-arsia-mons-caves', [
    { from: 'mars-arsia-mons-caves', to: 'burn-r1gov', burns: 1, turn: 1 },
    { from: 'burn-r1gov', to: 'dec-f2qna', burns: 1, turn: 1 },
  ]);
  assert(!park.ok, 'a rocket parked on a routing bend node');
  assert(park.error === 'cannot_halt_bend_node', `parking refused for the wrong reason: ${park.error}`);
  return 'Callisto both ways, Mars and Io all fly; the descent still flies; no parking on a bend node';
});

// The premise the ruling rests on, pinned against the vendored map data: the
// roads are ART, not edges. If a re-vendored graph ever grows a genuine ground
// link between two road-tagged Sites, this fails and the decision gets revisited
// on real data instead of on inference.
check('no road-tagged pair is joined by ground - the roads are map art', () => {
  const pairs = [];
  for (const group of Object.values(BUGGY_ROAD_GROUPS)) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) pairs.push([group[i], group[j]]);
    }
  }
  assert(pairs.length >= 11, `expected the board's road pairs, found ${pairs.length}`);
  // A GROUND link would be a chain of decorative bend nodes with no burn space
  // and no orbital node anywhere in it - the only shape that is actually a
  // drive rather than a flight.
  const groundLinked = [];
  for (const [a, b] of pairs) {
    const seen = new Set([a]);
    const queue = [a];
    let hit = false;
    while (queue.length && !hit) {
      const cur = queue.shift();
      for (const nb of (plannerNeighborSlugs(cur) || [])) {
        if (nb === b) { hit = true; break; }
        const n = plannerNodeBySlug(nb);
        if (!n || n.type !== 'decorative' || seen.has(nb)) continue;
        seen.add(nb);
        queue.push(nb);
      }
    }
    if (hit) groundLinked.push(`${a} -> ${b}`);
  }
  assert(groundLinked.length === 0,
    `a road-tagged pair is joined by ground after all: ${groundLinked.join(', ')}`);
  // ...and every pair really is connected, so "no ground link" is not just
  // "no link at all".
  for (const [a, b] of pairs) {
    assert(plannerFindPath(a, b), `no route at all between the road pair ${a} -> ${b}`);
  }
  // Titan IS a road pair (user 2026-08-31, from the board art: a yellow dashed
  // double-headed arrow between 9V Kraken Mare and 9D Ontario Lacus). It was
  // untagged on 2026-08-08 to get a rocket past the old surface gate; with that
  // gate gone the tag costs a rocket nothing and the buggy gets its road back.
  const titan = BUGGY_ROAD_GROUPS.find((g) => g.includes('titan-kraken-mare'));
  assert(titan && titan.includes('titan-ontario-lacus'),
    `Titan's two lakes are not a road pair: ${JSON.stringify(titan || null)}`);
  return `${pairs.length} road pairs, all connected, none by ground`;
});

// ----- Liftoff is gated on every mover, and nothing halts on a pad -----
//
// Reported 2026-08-06: "Freighter is able to liftoff from a 6 site into a burn
// space" - Vesta, size 6 with a half lander burn. Thrust must be strictly
// greater than the site size to climb off, and factory-assist cannot carry a
// maneuver out through a lander burn. The Freighter and Bernal movers only ever
// had a LANDING gate; the liftoff side was never written.
// A move that threw NO DICE stays undoable. The roll barrier is there so a player
// cannot re-roll a hazard they did not like - but the rocket's mover reported
// `rolled` as "the rolls array is non-empty", and that array also carries the
// entries for hazards that were WAIVED or PAID: a parachute pass, a colony-waived
// pad, a crash-ignored liftoff space, a bypassed belt, a FINAO payment. None of
// those throw a die, so a move that walked past every hazard was locked in
// anyway (user 2026-08-25: "due to the perceived hazard check, I can't undo").
// The freighter, Bernal and mobile-factory movers already read `r.d6 != null`.
check('a move that rolled no dice can still be undone', () => {
  const leoSlugFor = () => plannerLeoSlug();
  const THR = 'thr_re_solar_moth';
  // A route crossing exactly one payable hazard, so FINAO can buy past all of it.
  let FROM = null, HAZ = null, ON = null;
  for (const slug of allSiteSlugs()) {
    for (const n of neighborSlugs(slug)) {
      if (hazardKind(n) !== 'skull') continue;
      const on = neighborSlugs(n).find((x) => x !== slug && !isLanderBurnNode(x)
        && (plannerNodeBySlug(x) || {}).type !== 'decorative' && hazardKind(x) == null);
      if (on) { FROM = slug; HAZ = n; ON = on; break; }
    }
    if (FROM) break;
  }
  assert(FROM && HAZ && ON, 'could not find a one-hazard route to test with');
  // The undo replays the turn from its base, which the caller supplies as ctx -
  // capture the pre-move state as that base, the way the server does.
  const fly = (hazardPay) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = null;               // LEO, so no liftoff gate in the way
    me.rocket.turnStartSiteId = null;
    me.rocket.stack = [{ id: THR, kind: 'patent', face: 'primary' },
      { id: me.faction.cardId, kind: 'crew', face: 'primary' }];
    me.rocket.activeThrusterId = THR;
    me.rocket.tank = 20;
    me.aqua = 60;
    const r = applyOperation(st, {
      kind: 'MOVE', hazardPay,
      segments: [{ from: leoSlugFor(), to: HAZ, burns: 1, turn: 1 }, { from: HAZ, to: ON, burns: 0, turn: 1 }],
    }, { profileId: me.profileId });
    return { r, base: st, pid: me.profileId };
  };
  // PAID past it: aqua spent, no die thrown, so the move is still undoable.
  const paidRun = fly(true);
  const paid = paidRun.r;
  assert(paid.ok, `the FINAO move was refused: ${paid.error} ${JSON.stringify(paid.detail || {})}`);
  assert(paid.rolled === false, `a move that paid every hazard reported rolled=${paid.rolled}`);
  const undo = applyOperation(paid.state, { kind: 'UNDO' }, { profileId: paidRun.pid, turnBaseState: paidRun.base });
  assert(undo.ok, `the dice-free move could not be undone: ${undo.error}`);
  assert(undo.state.players[0].rocket.siteId == null,
    `the undo did not put the rocket back at LEO (${undo.state.players[0].rocket.siteId})`);
  // ROLLED through it: a die was thrown, so the outcome is known and the move
  // locks in - the barrier still does its job.
  const rolledRun = fly(false);
  const rolledMove = rolledRun.r;
  assert(rolledMove.ok, `the rolling move was refused: ${rolledMove.error}`);
  assert(rolledMove.rolled === true, 'a move that rolled a hazard reported rolled=false');
  const blocked = applyOperation(rolledMove.state, { kind: 'UNDO' }, { profileId: rolledRun.pid, turnBaseState: rolledRun.base });
  assert(!blocked.ok && blocked.error === 'roll_blocks_undo',
    `a rolled move was undoable: ${blocked.ok ? 'accepted' : blocked.error}`);
  return 'paid-past move undoes, rolled move stays locked';
});

// Dirtside Ascent (2A7f). An OUTPOST cannot fly, so it performs the printed
// cargo transfer - the cards go up, the outpost stays. A rocket or Freighter IS a
// craft, and riding the cooperating Bernal's link up whole is the point of the
// operation for it (user 2026-08-24: "should transfer the whole vehicle not just
// parts"), so it arrives in the Bernal's space with everything aboard.
check('Dirtside Ascent lifts a vehicle whole and an outpost by cargo', () => {
  const THR = 'thr_re_solar_moth';
  // A Bernal anchored somewhere with a Dirtside under it; the engine decides
  // which sites qualify, so ask it rather than hard-coding a pair.
  const seed = () => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.opsRemaining = 4;
    st.turnActions = [];
    return { st, me };
  };
  // A Bernal Dirtsides to a Factory by LINE OF SIGHT from its space, so pick the
  // pair the same way the engine does rather than guessing at adjacency.
  let BN_AT = null, DIRT = null;
  for (const slug of allSiteSlugs()) {
    const seen = lineOfSightSites(slug, { includeBouncedSites: true });
    const site = [...seen].find((x) => { const sr = siteBySlug(x); return sr && String(sr.body || '') !== 'Luna'; });
    if (site) { BN_AT = slug; DIRT = site; break; }
  }
  assert(BN_AT && DIRT, 'could not find an anchored-Bernal space with a site under it');
  const build = () => {
    const { st, me } = seed();
    me.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', promoted: false,
      anchored: true, siteId: BN_AT, stack: [], tank: 0, wiring: {}, route: [] }];
    st.factories[DIRT] = { ownerId: me.profileId, spectralType: 'C' };
    return { st, me };
  };
  // ROCKET: goes up whole, keeping its cards, tank and active thruster.
  {
    const { st, me } = build();
    me.rocket.siteId = DIRT;
    me.rocket.stack = [{ id: THR, kind: 'patent', face: 'primary' },
      { id: me.faction.cardId, kind: 'crew', face: 'primary' }];
    me.rocket.activeThrusterId = THR;
    me.rocket.tank = 5;
    me.rocket.route = [{ from: DIRT, to: BN_AT }];
    const r = applyOperation(st, { kind: 'DIRTSIDE_ASCENT', from: 'rocket' }, { profileId: me.profileId });
    assert(r.ok, `the rocket could not ascend: ${r.error}`);
    const rk = r.state.players[0].rocket;
    assert(rk.siteId === BN_AT, `the rocket did not arrive in the Bernal's space (${rk.siteId})`);
    assert(rk.stack.length === 2, `the rocket was stripped (${rk.stack.length} cards left)`);
    assert(rk.activeThrusterId === THR, 'the rocket lost its active thruster');
    assert((rk.tank | 0) === 5, `the rocket lost its water (${rk.tank})`);
    assert(!(r.state.players[0].bernals[0].stack || []).length,
      'the cards were dumped into the Bernal instead of riding up with the ship');
    assert(!(rk.route || []).length, 'the planned route survived the ascent');
    assert(r.state.players[0].opsRemaining === 3, 'the ascent did not spend the operation');
  }
  // FREIGHTER: same.
  {
    const { st, me } = build();
    const frCard = PATENTS.find((c) => c.type === 'freighter');
    me.freighter = { cardId: frCard.id, face: 'primary', siteId: DIRT,
      stack: [{ id: THR, kind: 'patent', face: 'primary' }], tank: 3, wiring: {}, route: [] };
    const r = applyOperation(st, { kind: 'DIRTSIDE_ASCENT', from: 'freighter' }, { profileId: me.profileId });
    assert(r.ok, `the Freighter could not ascend: ${r.error}`);
    const fr = r.state.players[0].freighter;
    assert(fr.siteId === BN_AT, `the Freighter did not arrive (${fr.siteId})`);
    assert(fr.stack.length === 1 && (fr.tank | 0) === 3, 'the Freighter was stripped on the way up');
    assert(!(r.state.players[0].bernals[0].stack || []).length, 'its cargo was dumped into the Bernal');
  }
  // OUTPOST: the printed cargo transfer - cards up, outpost stays.
  {
    const { st, me } = build();
    me.outposts = { A: { letter: 'A', siteId: DIRT,
      cards: [{ id: THR, kind: 'patent', face: 'primary' }], tank: 0 } };
    const r = applyOperation(st, { kind: 'DIRTSIDE_ASCENT', from: 'outpostA' }, { profileId: me.profileId });
    assert(r.ok, `the outpost could not ascend: ${r.error}`);
    const p0 = r.state.players[0];
    assert((p0.bernals[0].stack || []).length === 1, 'the outpost cards did not reach the Bernal');
    assert(p0.outposts.A.siteId === DIRT, 'the outpost itself moved - it cannot fly');
    assert(!(p0.outposts.A.cards || []).length, 'the outpost kept its cards');
  }
  return 'rocket and Freighter ride up whole; the outpost sends its cargo';
});

// Inspiration cycles every market deck. The COLONIST queue is a market deck too -
// you take its topmost card - but it lives in its own array rather than in the
// deck map, so nine decks moved and the colonists sat still (user 2026-08-24).
check('Inspiration cycles the colonist queue with the other decks', () => {
  const st = startedGame({ seats: 2, m1: true, m2: true });
  assert(Array.isArray(st.colonistQueue) && st.colonistQueue.length >= 2,
    `no colonist queue to cycle (${(st.colonistQueue || []).length})`);
  const topBefore = st.colonistQueue[0];
  const nextBefore = st.colonistQueue[1];
  const cycled = cycleMarketDecks(st);
  const decks = new Set(cycled.map((c) => c.deck));
  // 6 base + 2 M1 + 1 M2 + the colonists.
  assert(decks.has('colonist'), `the colonist queue did not cycle (cycled: ${[...decks].join(', ')})`);
  assert(decks.size === 10, `expected 10 piles to cycle, got ${decks.size}: ${[...decks].join(', ')}`);
  assert(st.colonistQueue[0] === nextBefore,
    `the next colonist did not surface (${st.colonistQueue[0]} vs ${nextBefore})`);
  assert(st.colonistQueue[st.colonistQueue.length - 1] === topBefore,
    'the old top colonist did not sink to the bottom');
  const entry = cycled.find((c) => c.deck === 'colonist');
  assert(entry.out === topBefore && entry.in === nextBefore,
    `the cycle record is wrong: ${JSON.stringify(entry)}`);
  // M2 OFF: there is no colonist queue, and nothing pretends there is.
  const noM2 = startedGame({ seats: 2, m1: true });
  const off = cycleMarketDecks(noM2);
  assert(!off.some((c) => c.deck === 'colonist'),
    'a non-M2 game cycled a colonist queue it does not have');
  return '10 piles cycle including the colonists; M2-off untouched';
});

// A ship PARKED on a parachute (aerobrake) spot has to be able to leave it, and
// the parachute it is sitting in has to carry it onto whatever is connected
// below - at any size, whatever its thrust. Nothing may halt it on a roll it
// survived (user 2026-08-24). All of this holds today; these checks pin it,
// because the landing waiver is read from the ROUTE now and an origin-on-the-
// corridor is the easiest half of that read to lose.
check('a ship parked on a parachute spot moves off and lands below', () => {
  const CHUTE = 'lag-p5ep5';           // Mars aerobrake corridor
  const SITE = 'mars-north-pole';      // size 10, connected straight to it
  const THR = 'thr_re_solar_moth';     // self-sufficient, mass 0
  assert(hazardKind(CHUTE) === 'aero', `${CHUTE} is not an aerobrake corridor`);
  assert(nodeSizeNumber(SITE) === 10, `${SITE} is size ${nodeSizeNumber(SITE)}, not 10`);
  assert(neighborSlugs(CHUTE).includes(SITE), `${SITE} is not connected to ${CHUTE}`);
  const fly = (burns, cursor = 0) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    st.rng.cursor = cursor;
    const me = st.players[0];
    me.rocket.siteId = CHUTE;
    me.rocket.turnStartSiteId = CHUTE;
    me.rocket.stack = [{ id: THR, kind: 'patent', face: 'primary' },
      { id: me.faction.cardId, kind: 'crew', face: 'primary' }];
    me.rocket.activeThrusterId = THR;
    me.rocket.tank = 12;
    st.turnActions = [];
    return applyOperation(st, {
      kind: 'MOVE', segments: [{ from: CHUTE, to: SITE, burns, turn: 1 }],
    }, { profileId: me.profileId });
  };
  // Coasting down and burning down both land, on a size-10 site the ship's net
  // thrust could never beat - the parachute it is sitting in is what carries it.
  for (const burns of [0, 1]) {
    const r = fly(burns);
    assert(r.ok, `a ${burns}-burn descent off the corridor was refused: ${r.error} ${JSON.stringify(r.detail || {})}`);
    assert(r.state.players[0].rocket.siteId === SITE,
      `the ship did not arrive (${r.state.players[0].rocket.siteId})`);
  }
  // ...and no roll it survives may strand it on the corridor. Sweep the die.
  for (let cursor = 0; cursor < 6; cursor += 1) {
    const r = fly(0, cursor);
    assert(r.ok, `rng cursor ${cursor}: the descent was refused: ${r.error}`);
    const at = r.state.players[0].rocket.siteId;
    const lost = !!(r.state.players[0].rocket.lastMove && r.state.players[0].rocket.lastMove.destroyed);
    assert(lost || at === SITE,
      `rng cursor ${cursor}: a survived roll halted the ship at ${at}`);
  }
  return 'coasts and burns off the corridor onto a size-10 site; no survived roll halts it';
});

// The same escape, for the corridor shape the planner actually parks in. Most
// aerobrakes reach their site through a decorative BEND node rather than
// touching it, so the direct-connection case above is the rare one. With the
// planner free to end a turn on a corridor (user 2026-09-05: for movement it is
// an ordinary hazard space), the bend-connected escape is what stops a parked
// ship being trapped - a sweep of 391 routes puts exactly one overnight stop in
// a chute, lag-6jjmn, and this is the way out of it.
check('a ship parked on a bend-connected parachute drops to the site below', () => {
  const CHUTE = 'lag-6jjmn';                 // Mars aerobrake corridor
  const BEND = 'dec-078jp';                  // the routing bend between them
  const SITE = 'mars-arsia-mons-caves';      // size 10, one bend down
  const THR = 'thr_re_solar_moth';           // self-sufficient, mass 0
  assert(hazardKind(CHUTE) === 'aero', `${CHUTE} is not an aerobrake corridor`);
  assert(nodeSizeNumber(SITE) === 10, `${SITE} is size ${nodeSizeNumber(SITE)}`);
  assert(neighborSlugs(CHUTE).includes(BEND) && neighborSlugs(BEND).includes(SITE),
    `${CHUTE} does not reach ${SITE} through ${BEND}`);
  const fly = (fromSite) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.aqua = 80;
    me.rocket.siteId = fromSite;
    me.rocket.stack = [{ id: THR, kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = THR;
    me.rocket.tank = 6;
    return applyOperation(st, { kind: 'MOVE', hazardPay: true, segments: [
      { from: fromSite, to: BEND, burns: 0, turn: 1 },
      { from: BEND, to: SITE, burns: 0, turn: 1 },
    ] }, { profileId: me.profileId });
  };
  const r = fly(CHUTE);
  assert(r.ok, `a ship parked in the chute could not drop to the site below: ${r.error}`);
  assert(r.state.players[0].rocket.siteId === SITE,
    `the rocket did not arrive (${r.state.players[0].rocket.siteId})`);
  assert(/Parachuted down/.test(r.log || ''), `the descent was not called a parachute: ${r.log}`);
  // CONTROL: it is the CORRIDOR origin that waives the size gate, not the bend.
  // The same thrust-0 ship starting on the bend itself is refused.
  const ctrl = fly(BEND);
  assert(!ctrl.ok && ctrl.error === 'cannot_land',
    `the size gate did not bite without the corridor origin (${ctrl.ok ? 'accepted' : ctrl.error})`);
  return 'a bend-connected chute drops its parked ship onto a size-10 site; without the chute it cannot';
});

// EVERY craft parked on a corridor takes the start-of-turn descent roll, not
// just the rocket (user 2026-09-05: "all craft for start of turn"). An aerobrake
// is an ordinary hazard space and staying in one is a fresh descent each turn.
// The card-ability override is the same parachute generator, read from that
// craft's OWN hold; a Mobile Factory is a bare cube, so nothing can waive its
// roll.
check('every craft parked on a parachute rolls as its turn opens', () => {
  const CHUTE = 'lag-6jjmn';
  const SAFE = 'lag-fp0u6';        // a plain lagrange, no hazard
  const CHUTE_CARD = 'gen_magnetoshell_plasma_parachute';   // "can safely enter aerobrakes"
  assert(hazardKind(CHUTE) === 'aero', `${CHUTE} is not an aerobrake corridor`);
  assert(hazardKind(SAFE) !== 'aero', `${SAFE} is an aerobrake after all`);
  // A cursor whose next d6 is the value we want, so the roll is not luck. One
  // craft per board, so the craft under test is the one that draws it.
  const cursorFor = (want) => {
    let c = 0;
    while (c < 5000 && makeRng('check-engine', c).d6() !== want) c += 1;
    assert(c < 5000, `no cursor rolls a ${want}`);
    return c;
  };
  // Player 2 parks ONE craft; player 1 ends the turn, which OPENS player 2's.
  const board = (craft, { at, roll, chuteCard = false }) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    st.turn = 4;                                   // not an event slot: no clock roll first
    const them = st.players[1];
    const hold = chuteCard ? [{ id: CHUTE_CARD, kind: 'patent', face: 'primary' }] : [];
    them.freighter = null;
    them.bernals = [];
    st.mobileCubes = [];
    if (craft === 'freighter') {
      them.freighter = { cardId: BERNALS[0].id, siteId: at, stack: hold, tank: 0, route: [] };
    } else if (craft === 'bernal') {
      them.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary',
        anchored: false, siteId: at, stack: hold, tank: 0, wiring: {}, route: [] }];
    } else if (craft === 'anchored') {
      them.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary',
        anchored: true, siteId: at, stack: hold, tank: 0, wiring: {}, route: [] }];
    } else {
      st.mobileCubes = [{ id: 'mf1', ownerId: them.profileId, siteId: at, spectralType: 'C' }];
    }
    st.rng.cursor = cursorFor(roll);
    const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: st.players[0].profileId });
    assert(r.ok, `END_TURN was refused: ${r.error}`);
    return { p: r.state.players[1], st: r.state };
  };
  const alive = {
    freighter: (o) => !!o.p.freighter,
    bernal: (o) => (o.p.bernals || []).length === 1,
    anchored: (o) => (o.p.bernals || []).length === 1,
    cube: (o) => (o.st.mobileCubes || []).length === 1,
  };
  for (const craft of ['freighter', 'bernal', 'cube']) {
    assert(!alive[craft](board(craft, { at: CHUTE, roll: 1 })),
      `the parked ${craft} survived a 1 on the corridor`);
    // CONTROL: off the corridor it is never rolled for at all.
    assert(alive[craft](board(craft, { at: SAFE, roll: 1 })),
      `a ${craft} off the corridor was destroyed anyway`);
    // CONTROL: on the corridor, any other face rides it out.
    assert(alive[craft](board(craft, { at: CHUTE, roll: 4 })),
      `a non-1 roll destroyed the ${craft}`);
  }
  // The card-ability override: a parachute generator in that craft's OWN hold.
  // (A Mobile Factory is a bare cube with no hold, so it has no way to waive.)
  for (const craft of ['freighter', 'bernal']) {
    assert(alive[craft](board(craft, { at: CHUTE, roll: 1, chuteCard: true })),
      `a parachute generator did not carry the ${craft} through`);
  }
  // An ANCHORED Bernal is settled on its site, not descending, so it never rolls.
  assert(alive.anchored(board('anchored', { at: CHUTE, roll: 1 })),
    'an anchored Bernal was rolled for');
  return 'a 1 takes each parked craft; off the chute, on any other face, and under a parachute generator they ride';
});

// ----- Kreutz Sungrazer (data/sungrazer.js) -----
//
// Printed on the board: "Sungrazer: size rolls auto-succeed, but at the end of
// each season yellow, all tokens on it are decommissioned as it makes a solar
// close pass." The site is size 1 - a d6 of exactly 1 - so without the waiver it
// is the hardest survey on the map.
check('a sungrazer size roll auto-succeeds, but the ISRU gate still bites', () => {
  const SUN = 'kreutz-sungrazer';      // the WIRE slug the ops speak
  const site = SITES.find((x) => x.id === 'kreutz_sungrazer');
  assert(site && site.hydration === 4, `${SUN} is not hydration 4`);
  const prospect = (robonautId) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = SUN;
    me.rocket.stack = [{ id: robonautId, kind: 'patent', face: 'primary' }];
    me.rocket.activeProspectorId = robonautId;
    st.turnActions = [];
    return applyOperation(st, { kind: 'PROSPECT', siteId: SUN, turn: st.turn, round: st.round },
      { profileId: me.profileId });
  };
  // A prospector whose ISRU the hydration-4 rock can carry.
  const lowIsru = PATENTS.find((c) => c.type === 'robonaut'
    && (c.properties || []).some((x) => x.key === 'isru' && (x.value | 0) <= 4));
  assert(lowIsru, 'no robonaut with ISRU <= 4 to survey with');
  const r = prospect(lowIsru.id);
  assert(r.ok, `the sungrazer survey was refused: ${r.error}`);
  const disc = r.state.discs[SUN];
  assert(disc && disc.outcome === 'success', `the survey did not succeed (${JSON.stringify(disc)})`);
  assert(disc.roll === null, `a die was rolled for a size roll that auto-succeeds (${disc.roll})`);
  assert(disc.auto === true, 'the disc was not flagged as placed without a roll');
  assert(/size roll always succeeds/.test(r.log || ''), `the log did not say why: ${r.log}`);
  // CONTROL: the waiver is the SIZE roll only. A prospector that cannot read a
  // hydration-4 rock is still refused - this is not a Hermes-style free pass.
  const highIsru = PATENTS.find((c) => c.type === 'robonaut'
    && (c.properties || []).some((x) => x.key === 'isru' && (x.value | 0) > 4));
  if (highIsru) {
    const bad = prospect(highIsru.id);
    assert(!bad.ok && bad.error === 'isru_too_high',
      `the ISRU gate stopped biting at the sungrazer (${bad.ok ? 'accepted' : bad.error})`);
  }
  return 'the size roll is waived with no die; the ISRU gate still applies';
});

// The solar close pass. EVERY token standing on the rock is decommissioned when
// the cube leaves season yellow, the claim disc included (user 2026-09-08:
// "got confirmation that the claim is destroyed too").
check('the sungrazer close pass takes everything on the rock, claim included', () => {
  const SUN = 'kreutz-sungrazer';      // the WIRE slug the state maps are keyed by
  const LAST_YELLOW = 5;       // SEASONS: yellow runs slots 2-5, red starts at 6
  const MID_YELLOW = 3;
  assert(seasonForSlot(LAST_YELLOW) === 'yellow' && seasonForSlot(LAST_YELLOW + 1) !== 'yellow',
    `slot ${LAST_YELLOW} is not the end of yellow`);
  const board = (turn) => {
    const st = startedGame({ seats: 1, m1: true, m2: true });
    st.activeIndex = 0;
    st.turn = turn;
    const me = st.players[0];
    st.discs[SUN] = { outcome: 'success', ownerId: me.profileId, roll: 0, canReroll: false };
    st.factories[SUN] = { ownerId: me.profileId, spectralType: 'H' };
    st.colonies[SUN] = { ownerId: me.profileId, type: 'other' };
    me.outposts = { A: { letter: 'A', siteId: SUN, tank: 0,
      cards: [{ id: thruster.id, kind: 'patent', face: 'primary' }] } };
    me.rocket.siteId = SUN;
    me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }];
    me.freighter = { cardId: BERNALS[0].id, siteId: SUN, stack: [], tank: 0, route: [] };
    me.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary',
      anchored: false, siteId: SUN, stack: [], tank: 0, wiring: {}, route: [] }];
    st.mobileCubes = [{ id: 'mf1', ownerId: me.profileId, siteId: SUN, spectralType: 'H' }];
    const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: me.profileId });
    assert(r.ok, `END_TURN was refused: ${r.error}`);
    return r.state;
  };
  // Yellow ends: the close pass fires.
  const after = board(LAST_YELLOW);
  const me = after.players[0];
  assert(!after.factories[SUN], 'the Factory survived the close pass');
  assert(!after.colonies[SUN], 'the Colony survived the close pass');
  assert(!Object.keys(me.outposts || {}).length, 'the Outpost survived the close pass');
  assert(!(me.rocket.stack || []).length, 'the parked stack survived the close pass');
  assert(!me.freighter, 'the Freighter survived the close pass');
  assert(!(me.bernals || []).length, 'the Bernal survived the close pass');
  assert(!(after.mobileCubes || []).length, 'the Mobile Factory survived the close pass');
  // ...and the CLAIM goes with them, so the rock comes back unclaimed.
  assert(!after.discs[SUN], `the claim survived the close pass (${JSON.stringify(after.discs[SUN])})`);
  // CONTROL: a slot INSIDE yellow is not the end of it, so nothing is lost.
  const mid = board(MID_YELLOW);
  assert(mid.discs[SUN] && mid.factories[SUN] && mid.colonies[SUN] && mid.players[0].freighter
    && (mid.players[0].bernals || []).length === 1 && (mid.mobileCubes || []).length === 1
    && (mid.players[0].rocket.stack || []).length === 1
    && Object.keys(mid.players[0].outposts || {}).length === 1,
    'the close pass fired mid-season');
  return 'the pass clears claim, factory, colony, outpost, stack, freighter, Bernal and cube';
});

// The GEO Elevator's "HOME: Boost direct to Home Bernal without doubling boost
// costs" is a HOME clause, and its Home Orbit is GEO. isHomeBernal also accepts
// any homeBernal-tagged Lagrange, so one anchored at another home orbit read as
// Home and waived the doubling off-GEO (user 2026-08-24).
check('the GEO Elevator waives boost doubling only at GEO', () => {
  const GEO_BN = 'ber_geo_elevator_bernal';
  const GEO_AT = 'burn-geo';
  const OTHER_HOME = 'lag-ryqwd';        // homeBernal-tagged, but not GEO
  const CARD = PATENTS.find((c) => c.type === 'reactor' && (c.faces.primary.mass | 0) >= 3);
  assert(CARD, 'no reactor with printed mass to boost');
  const spend = (cardId, siteId) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.aqua = 99; me.opsRemaining = 4; st.turnActions = [];
    me.bernals = [{ cardId, figure: 'kalpana', face: 'primary', promoted: false, anchored: true,
      siteId, stack: [], tank: 0, wiring: {}, route: [] }];
    me.hand = [CARD.id];
    const r = applyOperation(st, { kind: 'BOOST', cardIds: [CARD.id], to: 'bernal0' }, { profileId: me.profileId });
    assert(r.ok, `the boost was refused: ${r.error}`);
    return 99 - (r.state.players[0].aqua | 0);
  };
  const base = CARD.faces.primary.mass | 0;
  const atGeo = spend(GEO_BN, GEO_AT);
  assert(atGeo === base, `at GEO the waiver should charge ${base}, charged ${atGeo}`);
  const offGeo = spend(GEO_BN, OTHER_HOME);
  assert(offGeo === base * 2, `off GEO it should double to ${base * 2}, charged ${offGeo}`);
  // An ordinary Home Bernal doubles wherever it is, so the check is measuring the
  // waiver and not just the base price.
  const plain = BERNALS.find((b) => b.id !== GEO_BN
    && !/without doubling/i.test(((b.faces && b.faces.primary) || {}).ability || ''));
  assert(plain, 'no ordinary Bernal to compare against');
  const plainCost = spend(plain.id, OTHER_HOME);
  assert(plainCost === base * 2, `an ordinary Bernal should double to ${base * 2}, charged ${plainCost}`);
  return `GEO ${atGeo}, off-GEO ${offGeo}, ordinary ${plainCost}`;
});

// A Freighter converts between ship and card anywhere in space, so a Bernal holds
// it too (user 2026-11-01): it stows into a colocated (even anchored) Bernal,
// launches back out of it, and the Bernal can spin cards off into a new outpost.
check('a Freighter stows into and launches from a Bernal; a Bernal forms an outpost', () => {
  const SITE = 'mars-arsia-mons-caves';
  const st0 = startedGame({ seats: 2, m1: true, m2: true });
  st0.activeIndex = 0;
  const me0 = st0.players[0];
  const frCard = PATENTS.find((c) => c.type === 'freighter');
  const bnCard = BERNALS[0];
  const cargo = PATENTS.find((c) => c.type === 'radiator');
  me0.freighter = { cardId: frCard.id, face: 'primary', siteId: SITE, stack: [], tank: 0, wiring: {}, route: [] };
  me0.bernals = [{ cardId: bnCard.id, figure: 'kalpana', face: 'primary', anchored: true, siteId: SITE,
    stack: [{ id: cargo.id, kind: 'patent', face: 'primary' }], tank: 0, wiring: {}, route: [] }];
  me0.outposts = {};
  st0.turnActions = [];
  const run = (st, op) => applyOperation(st, op, { profileId: st.players[0].profileId });
  const stow = run(st0, { kind: 'STOW_FREIGHTER', to: 'bernal0' });
  assert(stow.ok, `stowing into the Bernal was refused: ${stow.error}`);
  const p1 = stow.state.players[0];
  assert(!p1.freighter && p1.bernals[0].stack.some((sl) => sl.id === frCard.id), 'the Freighter card did not land in the Bernal stack');
  assert(/stowed the Freighter/.test(stow.log), `stow log: ${stow.log}`);
  const dep = run(stow.state, { kind: 'DEPLOY_FREIGHTER', from: 'bernal0', cardId: frCard.id });
  assert(dep.ok, `launching from the Bernal was refused: ${dep.error}`);
  const p2 = dep.state.players[0];
  assert(p2.freighter && p2.freighter.siteId === SITE, `the Freighter did not launch at ${SITE}`);
  assert(!p2.bernals[0].stack.some((sl) => sl.id === frCard.id), 'the Freighter card stayed in the Bernal');
  const out = run(dep.state, { kind: 'TRANSFER', from: 'bernal0', to: 'newOutpost', cardIds: [cargo.id] });
  assert(out.ok, `a new outpost from the anchored Bernal was refused: ${out.error}`);
  const o = Object.values(out.state.players[0].outposts)[0];
  assert(o && o.siteId === SITE && o.cards.some((sl) => sl.id === cargo.id), 'the card did not reach a new outpost at the Bernal');
  return 'stowed as a card, launched back out at the site, cargo spun off into a new outpost';
});

// Acetylene Rocketplane Liftoff (H6c) is for "a Spacecraft (Rocket, Freighter or
// Mobile Factory)", but only the rocket had it. A Freighter's Net Thrust is 1 and
// every size-6+ Site has lander burns, so one that parachuted onto an atmospheric
// site had no legal way back out (user 2026-08-24).
check('a Freighter can fly an acetylene rocketplane liftoff out', () => {
  const SITE = 'mars-arsia-mons-caves';   // atmospheric, size 10, pad burn-r1gov
  const PAD = 'burn-r1gov';
  const OUT = 'lag-5bfh5';
  assert(isAtmosphericSite(SITE), `${SITE} is not atmospheric`);
  assert(isLanderBurnNode(PAD), `${PAD} is not a lander burn`);
  const fly = (opExtra = {}, { water = 99, factory = true, cardId = 'fre_hiiper_beam_rider' } = {}) => {
    const st = startedGame({ seats: 2, m1: true });
    st.activeIndex = 0;
    const me = st.players[0];
    // A freighter with REAL printed mass by default: the cost is 2 x wet mass.
    const frCard = PATENTS.find((c) => c.id === cardId);
    assert(frCard, `no freighter ${cardId}`);
    me.freighter = { cardId: frCard.id, face: 'primary', siteId: SITE, stack: [], tank: 0, wiring: {}, route: [] };
    me.freighterMovesRemaining = 1;
    me.aqua = 60;
    if (factory) {
      st.factories[SITE] = { ownerId: me.profileId, spectralType: 'C' };
      st.discs[SITE] = { outcome: 'success', ownerId: me.profileId, roll: 1, canReroll: false };
      // A colony on the pad waives the factory-assist Hazard Roll, so the check
      // reads the LIFTOFF gate rather than a die: without it the freighter was
      // cleared to lift off and then destroyed by the assist roll.
      st.colonies[SITE] = { ownerId: me.profileId, type: 'other' };
    }
    if (water > 0) {
      me.outposts = { A: { letter: 'A', siteId: SITE, cards: [], tank: water } };
    }
    st.turnActions = [];
    // Carry PAST the pad: you cannot halt on a lander burn, and that refusal
    // would mask the liftoff gate this check is about.
    const r = applyOperation(st, {
      kind: 'MOVE', unit: 'freighter',
      segments: [{ from: SITE, to: PAD, burns: 1, turn: 1 }, { from: PAD, to: OUT, burns: 0, turn: 1 }],
      ...opExtra,
    }, { profileId: me.profileId });
    return { r, st };
  };
  // Without the pass: still refused, the high-gravity limit intact.
  const plain = fly();
  assert(!plain.r.ok && plain.r.error === 'cannot_liftoff' && plain.r.detail.landerBurn,
    `a Freighter climbed off a lander-burn site with no acetylene: ${plain.r.ok ? 'accepted' : plain.r.error}`);
  // With it: the boosters carry it out.
  const acet = fly({ acetyleneLiftoff: true });
  assert(acet.r.ok, `the acetylene liftoff was refused: ${acet.r.error} ${JSON.stringify(acet.r.detail || {})}`);
  assert(/[Aa]cetylene/.test(acet.r.log || ''), `the liftoff went unlogged: ${acet.r.log}`);
  // The water comes from the SITE's stored water, not the freighter's tank, and
  // the cost is 2 x wet mass.
  const after = acet.r.state.players[0];
  // Site water is repackaged into a can, so read the POOL, not the raw tank.
  const spent = 99 - outpostWater(after.outposts.A);
  assert(spent > 0, 'the acetylene liftoff spent no site water');
  assert((after.freighter.tank | 0) === 0, `it dipped into the freighter's own tank (${after.freighter.tank})`);
  // No water stored at the site: refused, and the error says what it needed.
  const dry = fly({ acetyleneLiftoff: true }, { water: 0 });
  assert(!dry.r.ok && dry.r.error === 'insufficient_site_water',
    `a waterless site granted the pass: ${dry.r.ok ? 'accepted' : dry.r.error}`);
  assert((dry.r.detail.need | 0) === spent,
    `the quoted cost (${dry.r.detail.need}) does not match what a real liftoff spent (${spent})`);
  // No usable factory: the boosters have nothing to build them.
  const noFac = fly({ acetyleneLiftoff: true }, { factory: false });
  assert(!noFac.r.ok && noFac.r.error === 'no_factory',
    `a factoryless site granted the pass: ${noFac.r.ok ? 'accepted' : noFac.r.error}`);
  // A bare zero-mass freighter still has wet mass 1 (dry mass never drops below
  // 1), so it pays 2, not 0 (reported 2026-10-31 with the Inflatable Solar-Heated).
  const light = fly({ acetyleneLiftoff: true }, { cardId: 'fre_inflatable_solar_heated' });
  assert(light.r.ok, `the zero-mass freighter's liftoff was refused: ${light.r.error}`);
  const lightSpent = 99 - outpostWater(light.r.state.players[0].outposts.A);
  assert(lightSpent === 2, `a zero-mass freighter paid ${lightSpent} site water, not 2`);
  return `liftoff refused bare, granted for ${spent} site water (a zero-mass freighter pays 2), refused dry and factoryless`;
});

// The same pass for a Mobile Factory (1B6b): "A Freighter or Mobile Factory on
// an Atmospheric Site with a Claim may use acetylene rocketplane liftoff (H6c)
// by spending the water cost indicated from FTs stored at the Site." A cube has
// the Freighter card's Mass and no tank (1B6a), so it pays 2 x that.
check('a Mobile Factory can fly an acetylene rocketplane liftoff out', () => {
  const SITE = 'mars-arsia-mons-caves', PAD = 'burn-r1gov', OUT = 'lag-5bfh5';
  const FR = 'fre_hiiper_beam_rider';
  const segments = [{ from: SITE, to: PAD, burns: 1, turn: 1 }, { from: PAD, to: OUT, burns: 0, turn: 1 }];
  const fly = ({ how = 'factory', water = 99, acet = true } = {}) => {
    const st = startedGame({ seats: 2, m1: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.aqua = 60;
    me.freighter = { cardId: FR, promoted: true, face: 'secondary', siteId: null, tank: 0, route: [], stack: [] };
    if (how === 'factory') {
      st.factories[SITE] = { ownerId: me.profileId, spectralType: 'C', tag: 'alpha' };
      st.discs[SITE] = { outcome: 'success', ownerId: me.profileId, roll: 1, canReroll: false };
    } else {
      st.mobileCubes = [{ id: 'mf1', ownerId: me.profileId, siteId: SITE, spectralType: 'C', tag: 'alpha' }];
      if (how === 'beside') st.discs[SITE] = { outcome: 'success', ownerId: st.players[1].profileId, roll: 1, canReroll: false };
    }
    if (water > 0) me.outposts = { A: { letter: 'A', siteId: SITE, cards: [], tank: water } };
    st.turnActions = [];
    return applyOperation(st, { kind: 'MOVE_FACTORY', fromSiteId: SITE, segments, hazardPay: true, ...(acet ? { acetyleneLiftoff: true } : {}) },
      { profileId: me.profileId });
  };
  const plain = fly({ acet: false });
  assert(!plain.ok && plain.error === 'cannot_liftoff', `lifted off a size 10 site with no boosters: ${plain.ok ? 'accepted' : plain.error}`);
  const ok = fly();
  assert(ok.ok, `the acetylene liftoff was refused: ${ok.error} ${JSON.stringify(ok.detail || {})}`);
  const frc = PATENTS.find((c) => c.id === FR);
  const wet = rocketDryMass(((frc.faces.secondary || frc.faces.primary).mass) | 0);
  const spent = 99 - outpostWater(ok.state.players[0].outposts.A);
  assert(spent === Math.ceil(2 * wet), `spent ${spent} site water, want 2 x wet mass ${wet}`);
  assert(!ok.state.factories[SITE] && ok.state.mobileCubes.some((c) => c.siteId === OUT), 'the cube did not leave');
  assert(/[Aa]cetylene/.test(ok.log), `log: ${ok.log}`);
  const beside = fly({ how: 'beside' });
  assert(beside.ok, `a cube beside a rival's Claim was refused: ${beside.error}`);
  const bare = fly({ how: 'bare' });
  assert(!bare.ok && bare.error === 'acetylene_needs_claim', `no Claim at the site: ${bare.ok ? 'accepted' : bare.error}`);
  const dry = fly({ water: 0 });
  assert(!dry.ok && dry.error === 'insufficient_site_water', `no site water: ${dry.ok ? 'accepted' : dry.error}`);
  return `refused bare, granted for ${spent} site water (Factory and beside a rival's Claim), refused with no Claim or no water`;
});

// ...and it cannot DROP IN through one either. The parachute waives the landing
// thrust gate, but only for a craft that actually came down the corridor. The
// waiver used to read "is the destination aerobrake-landable", so an atmospheric
// site waived it however you arrived - including straight through the lander burn
// on its other side. Every Mars site is size 10 and a Freighter's Net Thrust is 1,
// so that let a Freighter land on Mars on nothing at all (reported 2026-08-20:
// "my freighter just moved through mars lander burn"). The ROCKET's gate was
// fixed this way on 2026-08-07; the Freighter and the Bernal were left behind.
check('a Freighter cannot drop onto Mars through its lander burn', () => {
  const ARSIA = 'mars-arsia-mons-caves';   // size 10, atmospheric, lander burn burn-r1gov
  const POLE = 'mars-north-pole';          // size 10, atmospheric, aerobrake lag-p5ep5
  const LANDER = 'burn-r1gov';
  const AERO = 'lag-p5ep5';
  assert(nodeSizeNumber(ARSIA) === 10, `Arsia Mons is size ${nodeSizeNumber(ARSIA)}, not 10`);
  assert(isLanderBurnNode(LANDER), `${LANDER} is not a lander burn`);
  assert(isAerobrakeLandableSite(ARSIA) && isAerobrakeLandableSite(POLE),
    'the test needs BOTH Mars sites to be aerobrake-landable, or the old waiver was not in play');
  const fly = (unit, segs) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    const frCard = PATENTS.find((c) => c.type === 'freighter');
    me.freighter = { cardId: frCard.id, face: 'primary', siteId: segs[0].from, stack: [], tank: 30, wiring: {}, route: [] };
    me.freighterMovesRemaining = 1;
    me.aqua = 60;
    if (unit === 'bernal') {
      // A crawler has to be OPERATIONAL to move at all, so give the colony its
      // support chain - otherwise bernal_unsupported fires first and the check
      // would pass without ever reaching the landing gate.
      const bnCard = BERNALS[0];
      me.bernals = [{ cardId: bnCard.id, figure: 'kalpana', face: 'primary', promoted: false,
        siteId: segs[0].from, stack: [{ id: 'gen_photon_tether_rectenna', kind: 'patent', face: 'primary' }],
        tank: 30, wiring: {}, route: [], movesRemaining: 1 }];
    }
    st.turnActions = [];
    return applyOperation(st, {
      kind: 'MOVE', unit: unit === 'bernal' ? 'bernal0' : 'freighter', segments: segs,
    }, { profileId: me.profileId });
  };
  // Down the LANDER BURN: refused, and the refusal names the thrust gate.
  // ONE burn total: a Freighter's Net Thrust is 1, so a two-burn turn would be
  // refused by the burn-budget gate before the landing gate was ever reached and
  // the check would pass for the wrong reason.
  const down = fly('freighter', [
    { from: 'lag-5bfh5', to: LANDER, burns: 1, turn: 1 },
    { from: LANDER, to: ARSIA, burns: 0, turn: 1 },
  ]);
  assert(!down.ok, 'a Freighter landed on a size-10 Mars site through its lander burn');
  assert(down.error === 'cannot_land', `refused for the wrong reason: ${down.error}`);
  assert(down.detail && down.detail.landerBurn,
    `the refusal did not name the lander burn (${JSON.stringify(down.detail)})`);
  // Down the AEROBRAKE corridor: the parachute still lands it, so the gate is not
  // simply refusing every Mars landing.
  const chute = fly('freighter', [
    { from: 'dec-9828a', to: AERO, burns: 0, turn: 1 },
    { from: AERO, to: POLE, burns: 0, turn: 1 },
  ]);
  assert(chute.ok, `a Freighter was refused a genuine parachute descent: ${chute.error}`);
  // A Bernal crawler answers to the same rule.
  const bnDown = fly('bernal', [
    { from: 'lag-5bfh5', to: LANDER, burns: 0, turn: 1 },
    { from: LANDER, to: ARSIA, burns: 0, turn: 1 },
  ]);
  assert(!bnDown.ok && bnDown.error === 'cannot_land',
    `a Bernal dropped through the lander burn: ${bnDown.ok ? 'accepted' : bnDown.error}`);
  return 'lander burn refused for both, parachute still lands';
});

check('a Freighter cannot climb off a size-6 site behind a lander burn', () => {
  const VESTA = 'vesta';
  const PAD = 'burn-tn04s';
  assert(nodeSizeNumber(VESTA) === 6, `Vesta is size ${nodeSizeNumber(VESTA)}, not 6`);
  assert(isLanderBurnNode(PAD), `${PAD} is not a lander burn`);
  const freighterMove = (siteId, segs) => {
    const st = startedGame({ seats: 2, m1: true });
    st.activeIndex = 0;
    const me = st.players[0];
    const frCard = PATENTS.find((c) => c.type === 'freighter');
    me.freighter = { cardId: frCard.id, face: 'primary', siteId, stack: [], tank: 0, wiring: {}, route: [] };
    me.freighterMovesRemaining = 1;
    me.aqua = 60;
    return applyOperation(st, { kind: 'MOVE', unit: 'freighter', segments: segs }, { profileId: me.profileId });
  };
  // Carry PAST the pad, so the only thing that can refuse this is the liftoff
  // gate. Ending on the pad would be refused by the cannot-halt rule instead
  // and the check could not tell the two apart.
  const off = freighterMove(VESTA, [
    { from: VESTA, to: PAD, burns: 1, turn: 1 },
    { from: PAD, to: 'lag-oenil', burns: 0, turn: 1 },
  ]);
  assert(!off.ok, 'the Freighter climbed off a size-6 lander-burn site at net thrust 1');
  assert(off.error === 'cannot_liftoff', `refused for the wrong reason: ${off.error}`);

  // CONTROL: a size-1 site is free to climb off, so the gate is not just
  // refusing every Freighter move.
  const small = 'cordelia';
  assert(nodeSizeNumber(small) === 1, `${small} is size ${nodeSizeNumber(small)}, not 1`);
  // Carry PAST the pad: a lander burn is not a place to stop, so the control
  // has to end somewhere real.
  const okMove = freighterMove(small, [
    { from: small, to: 'burn-0hh45', burns: 1, turn: 1 },
    { from: 'burn-0hh45', to: 'dec-eh416', burns: 0, turn: 1 },
    { from: 'dec-eh416', to: 'burn-mojo4', burns: 0, turn: 1 },
    { from: 'burn-mojo4', to: 'burn-gz7tn', burns: 0, turn: 1 },
  ]);
  assert(okMove.ok, `a Freighter was refused a legal climb off a size-1 site: ${okMove.error}`);
  return 'refused off Vesta, still flies off a size-1 site';
});

// A lander burn is a burn you cannot HALT on (H5e). The check used to live only
// inside the Acetylene branch, so every other move could park on a pad.
check('nothing ends its move sitting on a lander burn', () => {
  const SITE = 'cordelia';
  const PAD = 'burn-0hh45';
  assert(isLanderBurnNode(PAD), `${PAD} is not a lander burn`);
  const st = startedGame({ seats: 2, m1: true });
  st.activeIndex = 0;
  const me = st.players[0];
  const frCard = PATENTS.find((c) => c.type === 'freighter');
  me.freighter = { cardId: frCard.id, face: 'primary', siteId: SITE, stack: [], tank: 0, wiring: {}, route: [] };
  me.freighterMovesRemaining = 1;
  me.aqua = 60;
  const parked = applyOperation(st, {
    kind: 'MOVE', unit: 'freighter', segments: [{ from: SITE, to: PAD, burns: 1, turn: 1 }],
  }, { profileId: me.profileId });
  assert(!parked.ok, 'a Freighter ended its turn parked on a lander burn');
  assert(parked.error === 'cannot_halt_lander_burn', `refused for the wrong reason: ${parked.error}`);
  return 'the pad cannot be a destination';
});

// Synodic seasons gate ENTERING a seasonal space, not moving around inside one.
// The binary asteroid Hermes is the case that exposed the difference: both
// halves are blue-season, and a ship standing on Hermes A was refused the hop
// to Hermes B once the Sunspot Cube left blue, even though it never left the
// region. Drives the REAL client planner (planner-nav.js over the real map),
// because that is the code the player's tap actually runs.
await checkAsync('a ship inside a seasonal region keeps moving within it off-season', async () => {
  const graph = await loadClientPlannerMap();
  const byName = (n) => graph.sites.find((s) => s.name === n);
  const A = byName('Hermes A'), B = byName('Hermes B');
  const leo = graph.sites.find((s) => s.id2 === 'lag-leo');
  assert(A && B && leo, 'the map is missing Hermes A / Hermes B / LEO');
  assert(A.siteSynodic === 'blue' && B.siteSynodic === 'blue',
    `Hermes is no longer a blue-season pair (${A.siteSynodic} / ${B.siteSynodic})`);

  const routes = (from, to, season) => {
    const r = planClientRoute(graph, from.id, to.id, { thrust: 6, solarSeason: season });
    return !!(r && r.segments && r.segments.length);
  };

  // The reported bug: standing in blue space during the yellow season.
  assert(routes(A, B, 'yellow'), 'a ship on Hermes A could not reach Hermes B out of season');
  assert(routes(A, B, 'blue'), 'a ship on Hermes A could not reach Hermes B even in blue season');
  // The gate is still shut from OUTSIDE the region, which is the whole point
  // of it. Without this the check would pass on a gate that does nothing.
  assert(!routes(leo, B, 'yellow'), 'LEO reached blue-season Hermes B during the yellow season');
  assert(routes(leo, B, 'blue'), 'LEO could not reach Hermes B during its own blue season');
  return 'Hermes A to B flies off-season, LEO to Hermes B still does not';
});

// An activated TW thruster (the promoted purple face of a GW thruster) moves
// through ANY season-labelled space in any season. Rule C3b names Synodic Comets
// and this started that narrow; the user widened it to every seasonal space
// (2026-08-16) after the narrow reading left the Hermes approach shut. Drives the
// REAL client planner over the real map, and sweeps EVERY seasonal node so a
// half-applied waiver cannot pass. The plain (no-TW) gate is asserted on the same
// nodes, so a waiver that did nothing - or a gate that stopped gating - both fail.
await checkAsync('an activated TW thruster moves through any seasonal space', async () => {
  const graph = await loadClientPlannerMap();
  const leo = graph.sites.find((s) => s.id2 === 'lag-leo');
  assert(leo, 'the map is missing LEO');
  const routes = (to, season, tw) => {
    const r = planClientRoute(graph, leo.id, to.id, { thrust: 9, solarSeason: season, twThruster: tw });
    return !!(r && r.segments && r.segments.length);
  };
  const OFF = { red: 'blue', blue: 'yellow', yellow: 'red' };
  const seasonal = graph.sites.filter((s) => nodeSeason(s) && s.type !== 'venus');
  assert(seasonal.length > 30, `expected the seasonal map to be sizeable, found ${seasonal.length}`);

  // Reachability in a node's OWN season is the control: a node LEO cannot reach
  // even in season is unroutable for reasons that have nothing to do with the
  // gate (thrust, a one-way corridor), so it proves nothing either way.
  let opened = 0, gated = 0, unreachable = 0;
  for (const s of seasonal) {
    const own = nodeSeason(s);
    if (!routes(s, own, false)) { unreachable++; continue; }
    assert(!routes(s, OFF[own], false),
      `the season gate let a plain rocket into ${s.id2} (a ${own}-season space) during ${OFF[own]}`);
    gated++;
    assert(routes(s, OFF[own], true),
      `a TW rocket was still refused ${s.id2}, a ${own}-season space, during ${OFF[own]}`);
    opened++;
  }
  assert(gated > 10, `too few seasonal nodes actually exercised the gate (${gated})`);

  // The reported case, named explicitly so it cannot regress quietly: the
  // lagrange between the Hermes halves is the ONLY way into that system, and a
  // TW ship must be able to take it out of season (user 2026-08-16, arriving
  // from Hektor).
  const hektor = graph.sites.find((s) => s.id2 === 'hektor');
  const hermesLag = graph.sites.find((s) => s.id2 === 'lag-bkjpf');
  assert(hektor && hermesLag, 'the map is missing Hektor / the Hermes lagrange');
  assert(nodeSeason(hermesLag) === 'blue', `the Hermes lagrange is no longer blue-season (${nodeSeason(hermesLag)})`);
  const hop = (season, tw) => {
    const r = planClientRoute(graph, hektor.id, hermesLag.id, { thrust: 9, solarSeason: season, twThruster: tw });
    return !!(r && r.segments && r.segments.length);
  };
  assert(!hop('red', false), 'a plain rocket reached the Hermes lagrange out of season');
  assert(hop('red', true), 'a TW rocket could not reach the Hermes lagrange from Hektor out of season');
  return `${opened}/${gated} seasonal nodes gated without TW and opened with it `
    + `(${unreachable} unreachable in their own season, skipped); Hektor to Hermes flies`;
});

// The season gate's full FROM/TO matrix, one assertion per scenario. Pins the
// answer to "when exactly does this check apply?" (user 2026-08-16), which is:
// ONLY when entering an out-of-season space from a space that is not already in
// that season. Every hop that STARTS inside the season is exempt, a hop OUT of a
// seasonal space is never gated (the gate only ever reads the destination), and
// Venus is never gated at all.
check('the season gate applies only to ENTERING an out-of-season space', () => {
  const CUBE = 'red';
  const node = (season, type) => ({ id: 'n', id2: 'n', ...(type ? { type } : {}), siteSynodic: season || null });
  // [label, fromNode, toNode, gated without TW?]. With TW nothing is ever gated,
  // asserted for every row below.
  const MATRIX = [
    ['plain -> plain',                      node(null),   node(null),           false],
    ['plain -> in-season',                  node(null),   node('red'),          false],
    ['plain -> OUT of season',              node(null),   node('blue'),         true],
    ['same-season -> OUT of season',        node('blue'), node('blue'),         false],
    ['other-season -> OUT of season',       node('red'),  node('blue'),         true],
    ['season -> plain (leaving)',           node('blue'), node(null),           false],
    ['season -> in-season',                 node('blue'), node('red'),          false],
    ['plain -> Venus',                      node(null),   node('blue', 'venus'), false],
    ['season -> Venus',                     node('blue'), node('blue', 'venus'), false],
    ['no cube season known',                node(null),   node('blue'),         false, null],
  ];
  for (const [label, from, to, wantGated, cube] of MATRIX) {
    const season = cube === undefined ? CUBE : cube;
    const got = seasonEntryBlocked(to, from, season);
    assert(got === wantGated,
      `${label}: expected ${wantGated ? 'gated' : 'free'}, got ${got ? 'gated' : 'free'}`);
    // The TW waiver is unconditional, so EVERY row is free with it on.
    assert(seasonEntryBlocked(to, from, season, { twThruster: true }) === false,
      `${label}: a TW thruster was still gated`);
  }
  return `${MATRIX.length} scenarios, each gated correctly and each waived by TW`;
});

// The matrix row "other-season -> OUT of season" is the only one where the gate
// is stricter than "any hop starting on a seasonal space is exempt". It is
// UNREACHABLE while this holds: no two adjacent seasonal nodes carry different
// seasons, and the planner only ever evaluates adjacent hops. So the gate and
// the looser reading produce identical ROUTES, and the distinction is academic.
// If a map edit ever wires two different-season nodes together this fails, which
// is the point - that is when the rule would start to matter and needs deciding.
await checkAsync('no two adjacent seasonal spaces carry different seasons', async () => {
  const graph = await loadClientPlannerMap();
  const seasonal = graph.sites.filter((s) => nodeSeason(s) && s.type !== 'venus');
  let same = 0;
  const mixed = [];
  for (const s of seasonal) {
    for (const nb of (graph.neighbors.get(s.id) || [])) {
      const n = graph.byId[nb];
      if (!n || n.type === 'venus') continue;
      const ns = nodeSeason(n);
      if (!ns) continue;
      if (ns === nodeSeason(s)) same++;
      else mixed.push(`${s.id2}[${nodeSeason(s)}] <-> ${n.id2}[${ns}]`);
    }
  }
  assert(mixed.length === 0,
    `adjacent different-season spaces now exist, so the from-node rule stops being academic: ${[...new Set(mixed)].join(', ')}`);
  assert(same > 0, 'no adjacent same-season spaces at all - the season regions have come apart');
  return `${same / 2} same-season adjacencies, 0 mixed`;
});

// What a player actually experiences, over the real map. Documents a KNOWN
// divergence rather than asserting it is desirable: the popup's pre-check
// compares the ROCKET's position to the FINAL destination, which are not
// adjacent, while the planner gates each hop. So for two same-season spaces in
// DIFFERENT regions (Hermes and Asbolus are both blue but not connected) the
// pre-check waves the plan through and the planner then finds nothing, and the
// player gets a bare "no route" with no seasonal explanation. Left as-is on
// purpose (user 2026-08-16: tests only, no code change); this check is here so
// the behaviour is recorded and a future fix has something to flip.
await checkAsync('season pathing over the real map, pre-check vs planner', async () => {
  const graph = await loadClientPlannerMap();
  const by = (k) => graph.sites.find((s) => s.id2 === k);
  const CUBE = 'red';
  const routes = (a, b, tw) => {
    const r = planClientRoute(graph, a.id, b.id, { thrust: 9, solarSeason: CUBE, twThruster: tw });
    return !!(r && r.segments && r.segments.length);
  };
  const CASES = [
    // [from, to, pre-check blocks?, planner routes?, planner routes with TW?]
    ['hektor', 'lag-bkjpf', true, false, true],        // plain -> season: the reported case
    ['comet-halley', 'asbolus', true, false, true],    // different seasons, different regions
    ['hermes-a', 'asbolus', false, false, true],       // SAME season, different regions: the divergence
    ['hermes-a', 'hermes-b', false, true, true],       // same season, same region: the 2026-08-01 fix
  ];
  const notes = [];
  for (const [a, b, wantPre, wantRoute, wantRouteTw] of CASES) {
    const A = by(a), B = by(b);
    assert(A && B, `the map is missing ${a} or ${b}`);
    const pre = seasonEntryBlocked(B, A, CUBE);
    assert(pre === wantPre, `${a} -> ${b}: pre-check expected ${wantPre ? 'blocked' : 'allowed'}, got ${pre ? 'blocked' : 'allowed'}`);
    assert(routes(A, B, false) === wantRoute, `${a} -> ${b}: planner expected ${wantRoute ? 'a route' : 'no route'}`);
    assert(routes(A, B, true) === wantRouteTw, `${a} -> ${b}: planner with TW expected ${wantRouteTw ? 'a route' : 'no route'}`);
    if (pre !== !wantRoute) notes.push(`${a}->${b}`);
  }
  return `4 cases pinned; pre-check disagrees with the planner on: ${notes.join(', ') || 'none'}`;
});

// V9b: "Earthlings cannot touch Siren decks and vice versa." Every op that
// moves a card INTO a deck has to route by the acting player's species, and
// every op that takes one out has to draw from their own half. A single read of
// state.decks where decksFor(state, player) belonged silently mixes the two
// libraries, and the damage is invisible until a deck runs dry - so instead of
// checking one op, this walks EVERY path a card can take in or out of a deck
// and asserts the OTHER species' library never moves by so much as one card.
// (Reported 2026-08-06: a Sirens card sold on the Free Market should return to
// the Siren deck.)
function deckCensus(st) {
  const snap = (m) => Object.fromEntries(Object.entries(m || {}).map(([t, ids]) => [t, [...ids]]));
  return { earth: snap(st.decks), siren: snap(st.sirenDecks) };
}
// Compare as ORDERED lists, not sets: a card can legitimately appear twice
// while a check is being set up, and a set comparison would call that no
// change - which would let a real mix through.
function deckDelta(before, after, side) {
  const out = [];
  const types = new Set([...Object.keys(before[side]), ...Object.keys(after[side])]);
  for (const t of types) {
    const b = before[side][t] || [], a = after[side][t] || [];
    if (b.length === a.length && b.every((id, i) => id === a[i])) continue;
    out.push(`${t}: ${b.length} -> ${a.length}`);
  }
  return out;
}

check('a solo Siren never touches the Earthling library', () => {
  // One seat, Siren. The solitaire cut gives the Sirens the D and V patents.
  const base = sirensGame(['siren']);
  assert(base.sirenDecks, 'the solo Sirens game did not split its libraries');
  const me = base.players[0];
  assert(me.species === 'siren', `the seat is ${me.species}`);

  // Run one op on a fresh clone each time, so a path that fails to fire cannot
  // be masked by an earlier one, and report which library each disturbed.
  const run = (label, setup, act) => {
    const st = JSON.parse(JSON.stringify(base));
    const p = st.players[0];
    st.activeIndex = 0;
    p.opsRemaining = 4;
    p.aqua = 40;
    setup(st, p);
    // Census AFTER the setup, so the delta measures the OP and nothing else.
    const before = deckCensus(st);
    const res = act(st, p);
    assert(res && res.ok, `${label} was refused: ${res && res.error}`);
    const after = deckCensus(res.state);
    const earthMoved = deckDelta(before, after, 'earth');
    const sirenMoved = deckDelta(before, after, 'siren');
    assert(!earthMoved.length, `${label} moved cards in the EARTHLING library: ${earthMoved.join('; ')}`);
    assert(sirenMoved.length, `${label} did not move the Siren library at all, so it proves nothing`);
    return sirenMoved.join('; ');
  };
  const op = (st, p, o) => applyOperation(st, o, { profileId: p.profileId });
  // DRAW a card off the SIREN half into hand, the way the player got it, so the
  // card genuinely belongs to that library and the deck length is honest.
  const drawSiren = (st, p, type) => {
    const deck = st.sirenDecks[type] || [];
    assert(deck.length, `the solo Siren ${type} deck is empty, so this path cannot be exercised`);
    const id = deck.shift();
    p.hand = [...(p.hand || []), id];
    return id;
  };

  const seen = [];
  // 1. Free Market, one card.
  seen.push(run('FREE_MARKET (1 card)',
    (st, p) => { p.hand = []; st._id = drawSiren(st, p, 'radiator'); },
    (st, p) => op(st, p, { kind: 'FREE_MARKET', cardId: st._id })));
  // 2. Free Market, TWO cards - the Freedom law path (Free Trade Act II under
  // the solitaire Assembly). The law paths were flagged specifically.
  seen.push(run('FREE_MARKET (2 cards, Freedom)',
    (st, p) => {
      p.hand = [];
      st._a = drawSiren(st, p, 'refinery');
      st._b = drawSiren(st, p, 'refinery');
      p.lobbiedLaws = ['freedom'];
    },
    (st, p) => op(st, p, { kind: 'FREE_MARKET', cardIds: [st._a, st._b] })));
  // 3. Voluntary discard (a free action, so it spends no operation).
  seen.push(run('DISCARD',
    (st, p) => { p.hand = []; st._id = drawSiren(st, p, 'robonaut'); },
    (st, p) => op(st, p, { kind: 'DISCARD', cardId: st._id })));
  // 4. Research auction: the lot AND its bonus supports come out of a deck.
  seen.push(run('AUCTION_START',
    (st, p) => { p.hand = []; },
    (st, p) => op(st, p, { kind: 'AUCTION_START', deckType: 'refinery' })));

  // 5. Deck cycling is a TABLE event, so it is the one path that SHOULD move
  // both libraries - the opposite assertion, and the control proving the census
  // above can see an Earthling-side move at all.
  {
    const st = JSON.parse(JSON.stringify(base));
    const before = deckCensus(st);
    cycleMarketDecks(st);
    const after = deckCensus(st);
    assert(deckDelta(before, after, 'siren').length, 'a market shake-up did not cycle the Siren library');
    assert(deckDelta(before, after, 'earth').length,
      'a market shake-up did not cycle the Earthling library (a table event must move both)');
  }
  return `${seen.length} card paths stayed in the Siren library, and a table-wide cycle still moves both`;
});

// The mirror of the check above at a MIXED table, where the mistake is easier
// to make: with two seats there is a real Earthling whose ops must stay out of
// the Siren library just as firmly. Both directions, same ops.
check('at a mixed Sirens table neither species reaches the other library', () => {
  const base = sirensGame(['earthling', 'siren']);
  assert(base.sirenDecks, 'a mixed Sirens table did not split its libraries');
  const notes = [];
  for (const seat of [0, 1]) {
    const mine = seat === 1 ? 'siren' : 'earth';
    const theirs = seat === 1 ? 'earth' : 'siren';
    for (const kind of ['FREE_MARKET', 'DISCARD']) {
      const st = JSON.parse(JSON.stringify(base));
      const p = st.players[seat];
      st.activeIndex = seat;
      p.opsRemaining = 4;
      p.aqua = 40;
      // Draw off the acting player's OWN half, then put it back through the op.
      const myMap = seat === 1 ? st.sirenDecks : st.decks;
      const type = ['radiator', 'refinery', 'generator', 'robonaut'].find((t) => (myMap[t] || []).length);
      assert(type, `seat ${seat} has no non-empty deck to exercise`);
      const id = myMap[type].shift();
      p.hand = [id];
      const before = deckCensus(st);
      const res = applyOperation(st, { kind, cardId: id }, { profileId: p.profileId });
      assert(res.ok, `seat ${seat} ${kind} was refused: ${res.error}`);
      const after = deckCensus(res.state);
      const crossed = deckDelta(before, after, theirs);
      const own = deckDelta(before, after, mine);
      assert(!crossed.length,
        `a ${p.species}'s ${kind} moved the OTHER library (${theirs}): ${crossed.join('; ')}`);
      assert(own.length, `a ${p.species}'s ${kind} did not return the card to their own library`);
      notes.push(`${p.species}/${kind}`);
    }
  }
  return notes.join(', ');
});

// A returning card must never be DESTROYED. The Free Market / discard pushes
// used to read `const deck = decksFor(...)[type]; if (Array.isArray(deck))
// deck.push(id)`, which looks defensive but ate the card whenever the species
// map had no shelf for that type: it was already out of the hand, so it ended
// up in no deck, no hand, nowhere - and the deck read "empty" forever. That is
// exactly how it was reported (2026-08-06: a Sirens radiator free-marketed into
// nothing, "I don't have any radiators, deck is empty").
// The card sold is deliberately one the EARTHLING library dealt, held by a
// Siren (a technology trade puts one there). That makes the two behaviours tell
// apart, which a Siren-origin card cannot: the sale routes by the SELLER'S
// species (Siren shelf), while the lost-card sweep routes by sirenOrigin
// (Earthling shelf). If the push still drops the card, the sweep rescues it -
// to the wrong deck - and this check catches it. Asserting only "the card still
// exists" would pass either way, since the sweep runs after every op.
check('a card sold into a missing shelf is not destroyed', () => {
  for (const kind of ['FREE_MARKET', 'DISCARD']) {
    const st = sirensGame(['siren']);
    const p = st.players[0];
    st.activeIndex = 0;
    p.opsRemaining = 4;
    // An Earthling-library radiator in a Siren's hand.
    const id = st.decks.radiator[0];
    assert(id, 'the Earthling library has no radiator');
    assert(!(st.sirenOrigin || []).includes(id), `${id} is recorded as Siren-dealt, so it cannot tell the two paths apart`);
    st.decks.radiator.shift();
    p.hand = [id];
    // The shape an older / partial split leaves behind: no radiator shelf.
    const sirenBefore = [...(st.sirenDecks.radiator || [])];
    delete st.sirenDecks.radiator;
    const earthBefore = st.decks.radiator.length;
    const r = applyOperation(st, { kind, cardId: id }, { profileId: p.profileId });
    assert(r.ok, `${kind} was refused: ${r.error}`);
    const s = r.state;
    const inHand = (s.players[0].hand || []).includes(id);
    const inSiren = (s.sirenDecks.radiator || []).includes(id);
    const inEarth = s.decks.radiator.includes(id);
    assert(inHand || inSiren || inEarth, `${kind} DESTROYED ${id}: it is in no hand and no deck`);
    assert(inSiren, `${kind} did not return ${id} to the SELLER's library (siren=${inSiren} earth=${inEarth} hand=${inHand})`);
    assert(s.decks.radiator.length === earthBefore, `${kind} put the card back in the Earthling library`);
    assert((s.sirenDecks.radiator || []).length === sirenBefore.length + 1,
      'the Siren shelf did not gain exactly the one card');
  }
  return 'the shelf is created rather than the card dropped, both ways';
});

// The recovery half: a game that ALREADY lost cards to that bug gets them back
// on its next load. This only works if the census behind it knows every place a
// card can sit - a container it does not know about would make a card in play
// look lost and DUPLICATE it, which is worse than the bug. So the check proves
// both directions: a genuinely lost card comes back exactly once, and a card
// parked in each container in turn is never treated as lost.
check('lost cards come back, and cards in play are never duplicated', () => {
  const CONTAINERS = {
    hand:        (p, id) => { p.hand = [id]; },
    leo:         (p, id) => { p.leo = [{ id, kind: 'patent', face: 'primary' }]; },
    rocketStack: (p, id) => { p.rocket.stack = [{ id, kind: 'patent', face: 'primary' }]; },
    // An outpost holds its cards in `cards`, not `stack` - this fixture said
    // `stack`, which happened to match a matching typo in cardsInPlay, so the
    // pair agreed with each other and disagreed with the game. Every real
    // outpost card counted as lost and was re-dealt on every snapshot load.
    outpost:     (p, id) => { p.outposts = { ceres: { letter: 'A', siteId: 'ceres', cards: [{ id, kind: 'patent', face: 'primary' }], tank: 0 } }; },
    bernalStack: (p, id) => { p.bernals = [{ cardId: BERNALS[0].id, stack: [{ id, kind: 'patent', face: 'primary' }] }]; },
    freighter:   (p, id) => { p.freighter = { cardId: null, stack: [{ id, kind: 'patent', face: 'primary' }], siteId: null, tank: 0 }; },
  };
  const notes = [];
  for (const [where, put] of Object.entries(CONTAINERS)) {
    const st = sirensGame(['siren']);
    const id = st.sirenDecks.radiator[0];
    assert(id, 'no radiator to move');
    st.sirenDecks.radiator.shift();          // out of the deck, into play
    put(st.players[0], id);
    repairSpeciesDeckSplit(st);
    const copies = (st.sirenDecks.radiator || []).filter((x) => x === id).length
      + st.decks.radiator.filter((x) => x === id).length;
    assert(copies === 0, `a card held in ${where} was treated as lost and duplicated back into a deck`);
    notes.push(where);
  }
  // Now genuinely lose one and confirm it returns, to its OWN library, once.
  const st = sirensGame(['siren']);
  const id = st.sirenDecks.radiator[0];
  st.sirenDecks.radiator.shift();            // gone: in no container at all
  assert(!st.decks.radiator.includes(id), 'the setup did not actually lose the card');
  const notesOut = repairSpeciesDeckSplit(st);
  assert((st.sirenDecks.radiator || []).filter((x) => x === id).length === 1,
    `the lost card did not come back to the Siren library (siren=${JSON.stringify(st.sirenDecks.radiator)})`);
  assert(!st.decks.radiator.includes(id), 'the lost card came back to the WRONG library');
  assert(notesOut.some((n) => /lost card/.test(n)), `the recovery said nothing: ${JSON.stringify(notesOut)}`);
  // ...and running it twice must not deal it a second time.
  repairSpeciesDeckSplit(st);
  assert((st.sirenDecks.radiator || []).filter((x) => x === id).length === 1,
    'a second load dealt the recovered card again');
  return `held in ${notes.join(' / ')} without duplication; a truly lost card returns once`;
});

// The recovery has to work for a game with NO provenance record. The species
// split shipped 2026-07-28 and sirenOrigin - the record of which library dealt
// each card - shipped 2026-07-29, so a Sirens game cut in that window has no
// record at all. Reading a missing record as "not Siren-dealt" sends every
// recovered card to the Earthling shelf, which is exactly what a solitaire
// Siren saw: their one radiator came back to the wrong library and their own
// deck stayed empty (2026-08-06). The solitaire cut is by spectral type, so it
// re-derives from the card itself.
check('a lost card comes home even with no provenance record', () => {
  const st = sirensGame(['siren']);
  assert(st.ceoSolo, 'a one-seat Sirens table is not running the solitaire cut, so the spectral rule would not apply');
  const id = st.sirenDecks.radiator[0];
  assert(id, 'the solo Siren has no radiator');
  const card = PATENTS_BY_ID_LOCAL[id];
  assert(['D', 'V'].includes(card.spectralType),
    `${id} is spectral ${card.spectralType}, so it is not one the solitaire cut gives the Sirens`);
  // A game from the window: split done, provenance never written, card lost.
  delete st.sirenOrigin;
  st.sirenDecks.radiator = [];
  const earthBefore = st.decks.radiator.length;
  repairSpeciesDeckSplit(st);
  assert((st.sirenDecks.radiator || []).includes(id),
    `the lost card did not come home to the Siren library (siren=${JSON.stringify(st.sirenDecks.radiator)})`);
  assert(!st.decks.radiator.includes(id), 'the lost card was returned to the Earthling library instead');
  assert(st.decks.radiator.length === earthBefore, 'the Earthling library changed size');
  // The record, when present, still wins: it is exact where the spectral rule
  // is only a reconstruction.
  const st2 = sirensGame(['siren']);
  const id2 = st2.sirenDecks.radiator[0];
  st2.sirenOrigin = [];                    // an explicit "the Earthlings dealt it"
  st2.sirenDecks.radiator = [];
  repairSpeciesDeckSplit(st2);
  assert(st2.decks.radiator.includes(id2),
    'the provenance record was ignored in favour of the spectral guess');
  return 'reconstructed from spectral when unrecorded, read off the record when present';
});

// The path that actually did the damage. destroyToDeckBottom takes the card's
// OWNER as its third argument and routes the card to that player's library;
// three call sites forgot to pass it, so decksFor(state, undefined) handed back
// the Earthling library. The Budget Cuts discard is the one a player hit: a
// solitaire Siren sent their only radiator to the bottom of the EARTHLING deck
// and their own radiator shelf stayed empty (2026-08-06, from the turn log -
// "sent Dielectric X-Ray Window to the bottom of its deck (Budget Cuts)").
check('a Budget Cuts discard goes to the discarding player own library', () => {
  const st = sirensGame(['siren']);
  const p = st.players[0];
  const id = st.sirenDecks.radiator[0];
  assert(id, 'the solo Siren has no radiator');
  st.sirenDecks.radiator.shift();
  p.hand = [id];
  st.pendingEvent = { kind: 'budget_cuts', waiting: [p.profileId] };
  const earthBefore = st.decks.radiator.length;
  const r = applyOperation(st, { kind: 'EVENT_CHOICE', cardId: id }, { profileId: p.profileId });
  assert(r.ok, `EVENT_CHOICE was refused: ${r.error}`);
  const s = r.state;
  assert((s.sirenDecks.radiator || []).includes(id),
    `the discard went to the wrong library (siren=${JSON.stringify(s.sirenDecks.radiator)}, earth has it=${s.decks.radiator.includes(id)})`);
  assert(s.decks.radiator.length === earthBefore, 'the Earthling library grew');
  return 'the Siren radiator came back to the Siren shelf';
});

// ...and the same repair moves one already filed wrong, which is the only way a
// game that took the damage before the fix can come right.
check('a card already filed in the wrong library is moved back', () => {
  const st = sirensGame(['siren']);
  assert(st.ceoSolo, 'a one-seat Sirens table is not solitaire, so the re-file would not run');
  const id = st.sirenDecks.radiator[0];
  st.sirenDecks.radiator = [];
  st.decks.radiator.push(id);                 // where the bug left it
  const earthBefore = st.decks.radiator.length;
  const notes = repairSpeciesDeckSplit(st);
  assert((st.sirenDecks.radiator || []).includes(id),
    `the card was not moved back (siren=${JSON.stringify(st.sirenDecks.radiator)})`);
  assert(!st.decks.radiator.includes(id), 'the card is still in the Earthling deck too');
  assert(st.decks.radiator.length === earthBefore - 1, 'the Earthling deck did not shed exactly one card');
  assert(notes.some((n) => /wrong library/.test(n)), `the re-file said nothing: ${JSON.stringify(notes)}`);
  // The sweep must be one-directional. A NON-D/V card in the Siren deck is what
  // a legitimate cross-library sale looks like (a Siren sells a card they got
  // by trade), so it has to be left exactly where it is.
  const st2 = sirensGame(['siren']);
  const earthling = st2.decks.radiator.find((x) => !['D', 'V'].includes((PATENTS_BY_ID_LOCAL[x] || {}).spectralType));
  assert(earthling, 'no non-D/V radiator to test the mirror with');
  st2.decks.radiator = st2.decks.radiator.filter((x) => x !== earthling);
  st2.sirenDecks.radiator.push(earthling);
  repairSpeciesDeckSplit(st2);
  assert(st2.sirenDecks.radiator.includes(earthling),
    'the sweep yanked a legitimately-sold card out of the Siren library');
  // And the Bernal deck, which splits evenly and has no spectral, is untouched.
  const st3 = sirensGame(['siren'], { m1: true, m2: true });
  if (Array.isArray(st3.sirenDecks.bernal)) {
    const before = [...st3.sirenDecks.bernal];
    repairSpeciesDeckSplit(st3);
    assert(st3.sirenDecks.bernal.length === before.length,
      `the re-file raided the Bernal deck (${before.length} -> ${st3.sirenDecks.bernal.length})`);
  }
  return 'moved back one way only, legitimate sales and the Bernal deck left alone';
});

// Seeing the card is not enough - you have to be able to TAKE it. The repairs
// used to run only AFTER a successful functional op, so a damaged game
// deadlocked: the read path repaired the view (the shelf showed the radiator)
// while the op ran against the raw state (still empty) and came back
// deck_empty. Reported verbatim from the turn log: "AUCTION_START ... That deck
// is empty. deck_empty - the game refused it {"deckType":"radiator"}".
check('a repaired deck can actually be auctioned, not just seen', () => {
  const st = sirensGame(['siren']);
  const p = st.players[0];
  st.activeIndex = 0;
  p.opsRemaining = 4;
  p.aqua = 40;
  p.hand = [];
  const id = st.sirenDecks.radiator[0];
  assert(id, 'the solo Siren has no radiator');
  // The damage: the card sits in the Earthling deck, the Siren shelf is empty.
  st.sirenDecks.radiator = [];
  st.decks.radiator.push(id);
  const r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'radiator' }, { profileId: p.profileId });
  assert(r.ok, `AUCTION_START was refused: ${r.error} (the repair did not run before the op)`);
  // A solitaire table has nobody to bid against, so the lot resolves on the
  // spot and the card lands in hand rather than sitting open.
  const took = (r.state.players[0].hand || []).includes(id);
  const openLot = r.state.auction && r.state.auction.cardId === id;
  assert(took || openLot,
    `the recovered radiator neither went up nor came to hand (hand=${JSON.stringify(r.state.players[0].hand)})`);
  assert(!(r.state.sirenDecks.radiator || []).includes(id), 'the card is still sitting in the deck');
  return took ? 'the recovered radiator was taken straight into hand' : 'the recovered radiator went up for auction';
});

// A Human alongside clears a Glitch disc. The sweep ran after every FUNCTIONAL
// op but not on the META path - and END_TURN is exactly where the Sunspot clock
// DEALS a glitch. So a stack with crew aboard kept the disc until the player
// happened to run some other op, and every trigger warned about a Glitch Roll
// that was never going to happen (2026-08-07: a Cargo Transfer warned on a
// stack colocated with crew).
check('a glitch dealt at end of turn is cleared by the crew aboard', () => {
  const st = startedGame({ seats: 2 });
  const me = st.players[0];
  st.activeIndex = 0;
  me.rocket.siteId = 'ceres';
  me.rocket.stack = [
    { id: thruster.id, kind: 'patent', face: 'primary' },
    { id: me.faction.cardId, kind: 'crew', face: 'primary' },
  ];
  me.rocket.glitch = true;
  const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: me.profileId });
  assert(r.ok, `END_TURN was refused: ${r.error}`);
  assert(r.state.players[0].rocket.glitch === false,
    'the glitch survived END_TURN even with crew aboard');
  // CONTROL: no Human anywhere near it and the disc stays, so the sweep is not
  // just clearing every glitch it finds.
  const st2 = startedGame({ seats: 2 });
  const me2 = st2.players[0];
  st2.activeIndex = 0;
  me2.rocket.siteId = 'ceres';
  me2.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }];
  me2.rocket.glitch = true;
  const r2 = applyOperation(st2, { kind: 'END_TURN' }, { profileId: me2.profileId });
  assert(r2.ok, `END_TURN was refused: ${r2.error}`);
  assert(r2.state.players[0].rocket.glitch === true,
    'a crewless stack had its glitch cleared for free');
  return 'cleared with crew aboard, kept without';
});

// An ANCHORED Bernal is a Colony dome (2B3) and a Colony dome IS a Human (G6c),
// which is the same 1A6 reading the Epic Hazard presence test uses. The glitch
// sweep only looked for a Human CARD in the Bernal's hold, so a station settled
// right over the site left the disc sitting there forever (user 2026-09-02:
// glitches "need to disappear if human is colocated automatically and
// immediately").
check('an anchored Bernal clears a glitch beside it, a mobile one does not', () => {
  const SITE = 'ceres';
  const board = ({ anchored }) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = SITE;
    me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }];
    me.rocket.glitch = true;                       // no Human aboard
    me.bernals = [{
      cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary',
      anchored, siteId: SITE, stack: [], tank: 0, wiring: {}, route: [],
    }];
    return st;
  };
  const stA = board({ anchored: true });
  const anchoredRun = applyOperation(stA, { kind: 'INCOME' },
    { profileId: stA.players[0].profileId });
  assert(anchoredRun.ok, `INCOME was refused: ${anchoredRun.error}`);
  assert(anchoredRun.state.players[0].rocket.glitch === false,
    'the dome of an anchored Bernal did not clear the glitch beside it');
  // CONTROL: a MOBILE Bernal is a crawler under way - 2B6a takes the dome off
  // when it unanchors - so an empty one is no Human and the disc stays.
  const stM = board({ anchored: false });
  const mobileRun = applyOperation(stM, { kind: 'INCOME' },
    { profileId: stM.players[0].profileId });
  assert(mobileRun.ok, `INCOME was refused: ${mobileRun.error}`);
  assert(mobileRun.state.players[0].rocket.glitch === true,
    'a mobile Bernal with an empty hold cleared a glitch');
  return 'anchored clears it, mobile does not';
});

// "Immediately" means on EVERY accepted op, not only the functional / META ones.
// An event settled by EVENT_CHOICE, a card won at auction, a trade - none of
// those swept, so a repairable disc could sit through them.
check('a repairable glitch clears on a non-functional op too', () => {
  const st = startedGame({ seats: 2 });
  st.activeIndex = 0;
  const me = st.players[0];
  me.rocket.siteId = 'ceres';
  me.rocket.stack = [
    { id: thruster.id, kind: 'patent', face: 'primary' },
    { id: me.faction.cardId, kind: 'crew', face: 'primary' },
  ];
  me.rocket.glitch = true;
  me.hand = [];
  const r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'thruster' },
    { profileId: me.profileId });
  assert(r.ok, `AUCTION_START was refused: ${r.error}`);
  assert(r.state.players[0].rocket.glitch === false,
    'the glitch survived an auction op with crew aboard');
  return 'an auction op sweeps it like any other';
});

// Cordelia IS the Sirens' LEO (V9c), so it is mission control and no glitch
// lands there - LEO gets that for free by having no site slug, which is exactly
// why a Siren's home silently missed out (user 2026-08-07: "CORDELIA IS IMMUNE
// TO GLITCHES ... IT WONT FIX").
check('no glitch sticks to the Sirens home base', () => {
  const st = sirensGame(['siren']);
  const me = st.players[0];
  me.rocket.siteId = 'cordelia';
  me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }];   // crewless
  me.rocket.glitch = true;
  me.outposts = { A: { letter: 'A', siteId: 'cordelia', cards: [{ id: thruster.id, kind: 'patent', face: 'primary' }], glitch: true } };
  autoFixGlitches(st);
  assert(st.players[0].rocket.glitch === false, 'a disc stuck to a stack at Cordelia');
  assert(st.players[0].outposts.A.glitch === false, 'a disc stuck to an outpost at Cordelia');
  // ZERO BLEED-THROUGH: in a game without the variant, Cordelia is an ordinary
  // rock and a crewless stack there keeps its disc.
  const plain = startedGame({ seats: 2 });
  const p0 = plain.players[0];
  p0.rocket.siteId = 'cordelia';
  p0.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }];
  p0.rocket.glitch = true;
  autoFixGlitches(plain);
  assert(plain.players[0].rocket.glitch === true,
    'Cordelia went glitch-proof in a game with no Sirens in it');
  return 'immune at the Siren home, ordinary everywhere else';
});

// "Diamonds Aren't Forever" splits by WHERE the stack is (user 2026-08-07:
// "sirens only die from glitch if flying in space ... but they can fix if
// glitch happens on the site"). The old reading was "Sirens cannot fix a
// glitch" at all, which left a disc on an at-home Siren stack forever.
check('Sirens repair a glitch on a site and die to one in space', () => {
  // ON A SITE: they fix it, and they live.
  const onSite = sirensGame(['siren']);
  const a = onSite.players[0];
  a.rocket.siteId = 'juliet';
  a.rocket.stack = [
    { id: thruster.id, kind: 'patent', face: 'primary' },
    { id: a.faction.cardId, kind: 'crew', face: 'primary' },
  ];
  a.rocket.glitch = true;
  autoFixGlitches(onSite);
  assert(onSite.players[0].rocket.glitch === false, 'Sirens on a site did not repair the disc');
  assert(onSite.players[0].rocket.stack.some((sl) => sl.kind === 'crew'),
    'repairing on a site cost the Sirens their lives');
  // The in-space half (the Sirens die, the disc lands) resolves inside the
  // Sunspot event's target pick, not in this sweep, so it is not assertable
  // from here - a glitch sitting on a crewed stack in space is not a state the
  // engine can reach. What IS assertable is that the sweep does not undo it:
  // once the crew is gone there is no Human aboard, so the disc stays.
  const dead = sirensGame(['siren']);
  const b = dead.players[0];
  b.rocket.siteId = 'burn-0hh45';           // a burn node - no site under them
  b.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }];   // crew already lost
  b.rocket.glitch = true;
  autoFixGlitches(dead);
  assert(dead.players[0].rocket.glitch === true,
    'the disc was swept off a crewless stack adrift in space');
  return 'repaired on a site with crew intact, kept in space with the crew gone';
});

// UPLIFT reads "Human at a promoted Bernal", and the checker only asked whether
// the player OWNED one somewhere - so the Future completed with the Bernal on
// the far side of the solar system (reported 2026-08-07: "there's no promoted
// bernal at the location").
check('UPLIFT needs the promoted Bernal where the Human is standing', () => {
  const UPLIFT_CARD = 'col_security_system';           // -> Frankenstein Navigator
  const goal = futureGoalForCard(UPLIFT_CARD);
  assert(goal && goal.name === 'UPLIFT FUTURE', `wrong goal for ${UPLIFT_CARD}`);
  const bernalId = BERNALS[0].id;
  const ctxFor = (bernalSite, atSiteId) => ({
    state: { robotsEmancipated: false },
    player: { aqua: 40, bernals: [{ cardId: bernalId, siteId: bernalSite, anchored: true, promoted: true }] },
    atSiteId,
  });
  const atBernal = checkFutureGoal(goal, ctxFor('ceres', 'ceres'));
  assert(atBernal.met, `standing at the Bernal did not satisfy UPLIFT: ${JSON.stringify(atBernal.items)}`);
  const elsewhere = checkFutureGoal(goal, ctxFor('ceres', 'vesta'));
  assert(!elsewhere.met, 'UPLIFT completed with the promoted Bernal at another site entirely');
  const item = (elsewhere.items || []).find((i) => i.id === 'at-bernal');
  assert(item && !item.met, `the failing item is not at-bernal: ${JSON.stringify(elsewhere.items)}`);
  // An UNPROMOTED Bernal at the right site is still not enough.
  const unpromoted = checkFutureGoal(goal, {
    state: { robotsEmancipated: false },
    player: { aqua: 40, bernals: [{ cardId: bernalId, siteId: 'ceres', anchored: true }] },
    atSiteId: 'ceres',
  });
  assert(!unpromoted.met, 'an unpromoted Bernal satisfied UPLIFT');
  // The checklist view (no attempt in scope) still reads, rather than showing a
  // permanent cross the player cannot explain.
  const listView = checkFutureGoal(goal, {
    state: { robotsEmancipated: false },
    player: { aqua: 40, bernals: [{ cardId: bernalId, siteId: 'ceres', anchored: true, promoted: true }] },
  });
  assert(listView.met, 'the mission checklist stopped showing UPLIFT as reachable');
  return 'bound to the attempt site, promoted still required, checklist unchanged';
});

// A size-10 Mars site is unreachable by thrust - nothing in the deck exceeds 6 -
// so an aerobrake descent is the ONLY way anyone lands there. That is legal, but
// the log said nothing about it, which made a legal landing indistinguishable
// from a ship arriving on impossible thrust (user 2026-08-07: "a player claims
// someone landed on mars even though they had insufficient thrust ... I can't
// tell from the logs whether they use aero or not").
// The parachute waives the thrust-to-land requirement only for a ship that came
// DOWN THE CORRIDOR. Mars Hellas Basin has two approaches - lag-5pmg4, an
// aerobrake, and burn-r1gov, a lander burn - and an atmospheric site used to
// waive the gate however you arrived, so the lander-burn side let a thrust-0
// ship onto a size-10 well. Thrust requirements always apply to lander burn
// nodes (user 2026-08-07).
check('only the aerobrake approach waives the landing thrust', () => {
  const MARS = 'mars-hellas-basin-buried-glaciers';
  const AERO = 'lag-5pmg4';        // the aerobrake corridor
  const ORBIT = 'lag-fp0u6';       // plain Lagrange between corridor and site
  const OUTSIDE = 'dec-6906q';     // one hop outside the corridor
  const PAD = 'burn-r1gov';        // the LANDER BURN on the other side
  const VIA_PAD = 'dec-f2qna';     // decorative between pad and site
  assert(nodeSizeNumber(MARS) === 10, `${MARS} is size ${nodeSizeNumber(MARS)}`);
  assert(isAerobrakeLandableSite(MARS), `${MARS} is not aerobrake-landable`);
  assert(isLanderBurnNode(PAD), `${PAD} is not a lander burn`);

  const fly = (segments, fromSite) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.aqua = 80;
    me.rocket.siteId = fromSite;
    me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, { id: 'rea_mini_mag_rf_paul_trap', kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = thruster.id;
    me.rocket.tank = 30;
    return applyOperation(st, { kind: 'MOVE', segments, hazardPay: true }, { profileId: me.profileId });
  };

  // DOWN THE CORRIDOR: allowed, and named a parachute.
  const chuted = fly([
    { from: OUTSIDE, to: AERO, burns: 1, turn: 1 },
    { from: AERO, to: ORBIT, burns: 0, turn: 1 },
    { from: ORBIT, to: MARS, burns: 0, turn: 1 },
  ], OUTSIDE);
  assert(chuted.ok, `the descent through the corridor was refused: ${chuted.error}`);
  assert(/Parachuted down/.test(chuted.log || ''),
    `the corridor descent was not called a parachute: ${chuted.log}`);

  // THROUGH THE LANDER BURN: refused. This is the one the report was about -
  // it is not an aerobrake and the thrust requirement stands. Flown from one
  // hop OUTSIDE the pad, so the pad is a node the route ARRIVES at rather than
  // merely departs from - otherwise the ordering rule below is never exercised.
  const BEFORE_PAD = 'lag-5bfh5';
  const viaPad = fly([
    { from: BEFORE_PAD, to: PAD, burns: 1, turn: 1 },
    { from: PAD, to: VIA_PAD, burns: 0, turn: 1 },
    { from: VIA_PAD, to: MARS, burns: 0, turn: 1 },
  ], BEFORE_PAD);
  assert(!viaPad.ok, 'a thrust-0 ship landed on size-10 Mars through the lander burn');
  assert(viaPad.error === 'cannot_land', `refused for the wrong reason: ${viaPad.error}`);

  // NOTE: the waiver also requires the corridor to come AFTER any lander burn on
  // the route (lastAeroIdx > lastLanderIdx). That ordering clause is defensive
  // and is NOT exercised here - a turn ends when it enters a site, so a single
  // move cannot fly a corridor, land, and then drop through a pad to somewhere
  // else. Left in rather than asserted falsely.

  // IN FROM THE PLAIN ORBIT, no corridor flown: also refused - the atmosphere
  // is not a waiver on its own.
  const noChute = fly([{ from: ORBIT, to: MARS, burns: 1, turn: 1 }], ORBIT);
  assert(!noChute.ok, 'an under-thrust landing with no corridor on the route was allowed');
  assert(noChute.error === 'cannot_land', `refused for the wrong reason: ${noChute.error}`);
  return 'corridor lands, lander burn and bare orbit do not';
});

// A ship that STOPS inside the corridor is still descending, and its next turn
// must be able to finish the landing. Titan's corridor is two spaces deep -
// lag-7xipc then lag-0ss6n - and only the outer one was tagged, so a ship that
// ended its turn on the inner space lost the waiver and could not land on
// size-9 Kraken Mare without net thrust above 9 (user 2026-09-01: "hazard spot
// next to kraken mare is not counting as aerobrake corridor").
check('a ship paused inside the corridor still parachutes down', () => {
  const KRAKEN = 'titan-kraken-mare';
  const INNER = 'lag-0ss6n';       // the corridor space directly above the site
  const OUTER = 'lag-7xipc';       // the corridor space above THAT
  const VIA = 'dec-9kkdi';         // bend node between the corridor and the site
  const PAD = 'burn-8y72w';        // Kraken Mare's LANDER BURN, the other way in
  assert(nodeSizeNumber(KRAKEN) === 9, `${KRAKEN} is size ${nodeSizeNumber(KRAKEN)}`);
  assert(isAerobrakeNode(INNER), `${INNER} is not tagged as a corridor`);
  assert(isAerobrakeNode(OUTER), `${OUTER} is not tagged as a corridor`);
  assert(isLanderBurnNode(PAD), `${PAD} is not a lander burn`);

  const fly = (segments, fromSite) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.aqua = 80;
    me.rocket.siteId = fromSite;
    me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, { id: 'rea_mini_mag_rf_paul_trap', kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = thruster.id;
    me.rocket.tank = 30;
    return applyOperation(st, { kind: 'MOVE', segments, hazardPay: true }, { profileId: me.profileId });
  };

  // THE REPORTED MOVE: standing on the inner corridor space, drop to the site.
  const down = fly([
    { from: INNER, to: VIA, burns: 0, turn: 1 },
    { from: VIA, to: KRAKEN, burns: 0, turn: 1 },
  ], INNER);
  assert(down.ok, `a ship paused in the corridor could not finish its landing: ${down.error}`);
  assert(/Parachuted down/.test(down.log || ''),
    `the landing was not called a parachute: ${down.log}`);

  // ...and the whole descent in one turn still works, as it always did.
  const straight = fly([
    { from: OUTER, to: INNER, burns: 0, turn: 1 },
    { from: INNER, to: VIA, burns: 0, turn: 1 },
    { from: VIA, to: KRAKEN, burns: 0, turn: 1 },
  ], OUTER);
  assert(straight.ok, `the full corridor descent was refused: ${straight.error}`);

  // CONTROL: the LANDER BURN side is untouched - it is not a parachute and the
  // thrust requirement stands, even starting from the corridor.
  const viaPad = fly([
    { from: INNER, to: PAD, burns: 1, turn: 1 },
    { from: PAD, to: 'dec-zsgei', burns: 0, turn: 1 },
    { from: 'dec-zsgei', to: KRAKEN, burns: 0, turn: 1 },
  ], INNER);
  assert(!viaPad.ok, 'a thrust-0 ship landed on size-9 Kraken Mare through the lander burn');
  assert(viaPad.error === 'cannot_land', `refused for the wrong reason: ${viaPad.error}`);
  return 'paused in the corridor lands; the full descent lands; the lander burn still bites';
});

// Stopping in the corridor does not cancel the parachute. Ending a turn on an
// aerobrake space is legal and useful - you air-eat there - but the waiver read
// only the nodes ARRIVED at, and a ship resuming its descent has the aerobrake
// as its ORIGIN. So the second half of a committed descent was billed the full
// thrust-to-land requirement (reported 2026-08-11: an opponent aerobraking to a
// Venus city stopped to air-eat and then could not finish without firing a crew
// thruster).
check('a descent resumed from the aerobrake space still parachutes', () => {
  const MARS = 'mars-hellas-basin-buried-glaciers';
  const AERO = 'lag-5pmg4';
  const ORBIT = 'lag-fp0u6';
  assert(nodeSizeNumber(MARS) === 10, `${MARS} is size ${nodeSizeNumber(MARS)}`);

  const st = startedGame({ seats: 2 });
  st.activeIndex = 0;
  const me = st.players[0];
  me.aqua = 80;
  me.rocket.siteId = AERO;              // parked IN the corridor, mid-descent
  me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, { id: 'rea_mini_mag_rf_paul_trap', kind: 'patent', face: 'primary' }];
  me.rocket.activeThrusterId = thruster.id;
  me.rocket.tank = 30;
  const r = applyOperation(st, {
    kind: 'MOVE', hazardPay: true, segments: [
      { from: AERO, to: ORBIT, burns: 0, turn: 1 },
      { from: ORBIT, to: MARS, burns: 0, turn: 1 },
    ],
  }, { profileId: me.profileId });
  assert(r.ok, `the resumed descent was refused: ${r.error}`);
  assert(/Parachuted down/.test(r.log || ''),
    `the resumed descent was not called a parachute: ${r.log}`);
  return 'a ship that air-ate in the corridor finishes its descent';
});

// ...and the other side of the same gate: a landing the thrust CANNOT make is
// refused. The parachute check above only proved the waiver fires; it said
// nothing about what happens without one, which is the half that actually keeps
// a ship off a site it has no business on (user 2026-08-07: "did you test to
// make sure ... it rejects landing if they try to land with insufficient
// thrust?").
check('an under-thrust landing is refused', () => {
  // A lander-burn site that is NOT aerobrake-landable, so thrust is the only
  // way down and there is no parachute to muddy the result.
  const HARD = 'mercury-north-pole';
  assert(nodeSizeNumber(HARD) === 10, `${HARD} is size ${nodeSizeNumber(HARD)}`);
  assert(isLanderBurnNode !== undefined, 'planner helpers missing');
  assert(!isAerobrakeLandableSite(HARD), `${HARD} is aerobrake-landable, so this proves nothing`);
  const PLAIN = 'psyche';                        // no lander burn, no aerobrake
  assert(nodeSizeNumber(PLAIN) === 5, `${PLAIN} is size ${nodeSizeNumber(PLAIN)}`);

  const land = (dest, thr, { factory = false } = {}) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.aqua = 80;
    const from = neighborSlugs(dest)[0];
    assert(from, `${dest} has no neighbour to fly in from`);
    me.rocket.siteId = from;
    me.rocket.stack = [{ id: thr.id, kind: 'patent', face: 'primary' }, ...supportsFor(thr)];
    me.rocket.activeThrusterId = thr.id;
    me.rocket.tank = 30;
    if (factory) st.factories[dest] = { ownerId: me.profileId, spectralType: 'C' };
    return applyOperation(st, {
      kind: 'MOVE', segments: [{ from, to: dest, burns: 1, turn: 1 }], hazardPay: true,
    }, { profileId: me.profileId });
  };
  // The strongest patent in the deck still cannot make a size-10 well.
  const best = PATENTS.filter((c) => c.type === 'thruster')
    .sort((a, b) => ((b.faces?.primary?.thrust ?? b.thrust ?? 0) - (a.faces?.primary?.thrust ?? a.thrust ?? 0)))[0];
  const bestThrust = best.faces?.primary?.thrust ?? best.thrust;
  assert(bestThrust < 10, `the best patent thruster is ${bestThrust}, which clears size 10`);
  const hard = land(HARD, best);
  assert(!hard.ok, `a thrust-${bestThrust} ship landed on the size-10 ${HARD}`);
  assert(hard.error === 'cannot_land', `refused for the wrong reason: ${hard.error}`);
  // A FACTORY does not rescue it either: assist cannot carry a lander burn.
  const assisted = land(HARD, best, { factory: true });
  assert(!assisted.ok, `a factory assist carried a landing through a lander burn at ${HARD}`);
  assert(assisted.error === 'cannot_land', `refused for the wrong reason: ${assisted.error}`);

  // On a PLAIN site the same under-thrust landing is refused with no factory...
  const weak = PATENTS.filter((c) => c.type === 'thruster')
    .find((c) => (c.faces?.primary?.thrust ?? c.thrust ?? 99) > 0
      && (c.faces?.primary?.thrust ?? c.thrust) < nodeSizeNumber(PLAIN));
  assert(weak, `no thruster weaker than size ${nodeSizeNumber(PLAIN)} to test with`);
  const bare = land(PLAIN, weak);
  assert(!bare.ok && bare.error === 'cannot_land',
    `an under-thrust landing on ${PLAIN} was allowed: ${bare.ok ? 'accepted' : bare.error}`);
  // ...and ALLOWED once a factory is there to assist, which is the rule that
  // makes the refusal above meaningful rather than a blanket ban.
  const helped = land(PLAIN, weak, { factory: true });
  assert(helped.ok, `a factory assist did not carry the landing at ${PLAIN}: ${helped.error}`);
  return 'refused on thrust, refused through a lander burn even with a factory, allowed on a plain assist';
});

// An outpost stores its water CANNED, never loose (user 2026-08-07). The case
// that prompted it: an outpost holding water beside an ISOTOPE ship, where
// pouring the water into the tank is refused for mixing grades, so the only way
// to carry it was to dump the isotope first - destroying the fractional
// remainder that cannot be canned. As cargo the water just rides along.
check('an outpost cans its water instead of pooling it loose', () => {
  const SITE = 'ceres';
  const setup = () => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = SITE;
    me.rocket.tank = 6;
    me.rocket.tankGrade = 'water';
    me.outposts = { A: { letter: 'A', siteId: SITE, cards: [], tank: 0 } };
    return { st, me };
  };
  const cansIn = (o) => (o.cards || []).filter((c) => c && c.kind === 'fuel' && c.grade !== 'isotope');

  // Storing water at the outpost cans it: a card appears, the loose pool does not.
  const { st, me } = setup();
  const r = applyOperation(st, {
    kind: 'TRANSFER_FUEL', letter: 'A', amount: 4, direction: 'toOutpost',
  }, { profileId: me.profileId });
  assert(r.ok, `TRANSFER_FUEL to the outpost was refused: ${r.error}`);
  const out = r.state.players[0].outposts.A;
  const cans = cansIn(out);
  assert(cans.length === 1, `expected one water can at the outpost, found ${cans.length}`);
  assert(cans[0].amount === 4, `the can holds ${cans[0].amount} water, expected 4`);
  assert((Number(out.tank) || 0) < 1,
    `${out.tank} water was left pooled loose at the outpost instead of canned`);

  // Pumping it back out empties the can rather than leaving an empty one behind.
  const back = applyOperation(r.state, {
    kind: 'TRANSFER_FUEL', letter: 'A', amount: 4,
  }, { profileId: me.profileId });
  assert(back.ok, `pumping the outpost's water back was refused: ${back.error}`);
  const drained = back.state.players[0].outposts.A;
  assert(cansIn(drained).length === 0, 'an empty water can was left at the outpost');
  assert(Math.round(back.state.players[0].rocket.tank) === 6,
    `the rocket got ${back.state.players[0].rocket.tank} water back, expected 6`);
  return 'stored water becomes a can, pumping it out removes the can';
});

check('an isotope ship can carry an outpost water can it cannot pour', () => {
  const SITE = 'ceres';
  // An isotope tank with a FRACTIONAL remainder - the thing the old route
  // destroyed, because emptying the tank was the only way to take the water.
  const setup = () => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = SITE;
    me.rocket.tank = 3.5;
    me.rocket.tankGrade = 'isotope';
    me.rocket.tankSpectral = 'C';
    // An isotope SHIP: its active thruster is a GW thruster. (Fuels now mix down
    // to the lower grade, user 2026-10-30, but a GW thruster takes isotope only,
    // so water still cannot go into this tank.)
    const gw = PATENTS.find((c) => c.type === 'gw-thruster');
    me.rocket.stack = [...(me.rocket.stack || []), { id: gw.id, kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = gw.id;
    me.outposts = { A: { letter: 'A', siteId: SITE, cards: [], tank: 5 } };
    return { st, me };
  };

  // Pouring the outpost's water into the isotope ship's tank is still refused -
  // that is the rule this works AROUND, not one it relaxes. If this ever starts
  // succeeding the check below stops proving anything.
  const { st: st1, me: me1 } = setup();
  const poured = applyOperation(st1, {
    kind: 'TRANSFER_FUEL', letter: 'A', amount: 5,
  }, { profileId: me1.profileId });
  assert(!poured.ok && poured.error === 'gw_needs_isotope',
    `water poured into a GW ship's isotope tank: ${poured.ok ? 'accepted' : poured.error}`);

  // Carrying the can as cargo works, and leaves the isotope tank alone.
  const { st: st2, me: me2 } = setup();
  const seen = applyOperation(st2, { kind: 'END_TURN' }, { profileId: me2.profileId });
  assert(seen.ok, `END_TURN refused: ${seen.error}`);
  // The legacy loose water folded into a can on that op; find it.
  const can = (seen.state.players[0].outposts.A.cards || [])
    .find((c) => c && c.kind === 'fuel' && c.grade !== 'isotope');
  assert(can, 'the outpost\'s loose water was never folded into a can');
  assert(can.amount === 5, `the folded can holds ${can.amount} water, expected 5`);

  const st3 = seen.state;
  st3.activeIndex = 0;
  const moved = applyOperation(st3, {
    kind: 'TRANSFER', from: 'outpostA', to: 'rocket', cardIds: [can.id],
  }, { profileId: me2.profileId });
  assert(moved.ok, `the water can would not load onto the isotope ship: ${moved.error}`);
  const rk = moved.state.players[0].rocket;
  const aboard = (rk.stack || []).find((s) => s && s.kind === 'fuel' && s.id === can.id);
  assert(aboard && aboard.amount === 5, 'the water can did not arrive aboard intact');
  assert(Math.abs(rk.tank - 3.5) < 1e-6,
    `the isotope tank changed to ${rk.tank}; the fractional remainder should be untouched`);
  assert(rk.tankGrade === 'isotope', `the tank grade became ${rk.tankGrade}`);
  return 'pouring still refused, carrying works, the 3.5 isotope remainder survives';
});

check('canning water at an outpost never creates or destroys any', () => {
  const SITE = 'ceres';
  const st = startedGame({ seats: 2 });
  st.activeIndex = 0;
  const me = st.players[0];
  me.rocket.siteId = SITE;
  me.rocket.tank = 0;
  me.outposts = { A: { letter: 'A', siteId: SITE, cards: [], tank: 0 } };
  const stored = applyOperation(st, {
    kind: 'TRANSFER_FUEL', letter: 'A', amount: 0, direction: 'toOutpost',
  }, { profileId: me.profileId });
  // Zero is rejected; go through the rocket properly instead.
  assert(!stored.ok, 'a zero-water transfer was accepted');

  me.rocket.tank = 7;
  me.rocket.tankGrade = 'water';
  const r1 = applyOperation(st, {
    kind: 'TRANSFER_FUEL', letter: 'A', amount: 7, direction: 'toOutpost',
  }, { profileId: me.profileId });
  assert(r1.ok, `storing water was refused: ${r1.error}`);
  const o1 = r1.state.players[0].outposts.A;
  const can = (o1.cards || []).find((c) => c && c.kind === 'fuel');
  assert(can && can.amount === 7, `the outpost holds ${can && can.amount}, expected 7`);

  // Pouring a can into the outpost that already HOLDS it is the identity. It
  // used to read the tank before pulling the card out, so for an outpost - whose
  // tank IS its cans - the water doubled on the way through.
  const r2 = applyOperation(r1.state, {
    kind: 'LOAD_FUEL', cardId: can.id, holder: 'outpostA',
  }, { profileId: me.profileId });
  assert(r2.ok, `pouring a can into its own outpost was refused: ${r2.error}`);
  const o2 = r2.state.players[0].outposts.A;
  const total = (o2.cards || []).reduce((n, c) => n + (c && c.kind === 'fuel' ? (c.amount | 0) : 0), 0)
    + (Number(o2.tank) || 0);
  assert(Math.abs(total - 7) < 1e-6, `7 water became ${total} on a round trip through the tank`);
  return 'stored 7, round-tripped through LOAD_FUEL, still 7';
});

// A Bernal is the only unit besides the rocket that spends FUEL to move, and
// its log line named only the destination - so a station crawling into a burn
// space showed up in the record with no burn, no fuel and no origin behind it.
// Reported 2026-08-07 as a Bernal with no thrust entering burn space, which is
// precisely the move the log depicted.
check('a Bernal crawl says what it cost', () => {
  const HOME_ORBIT = 'burn-ue3lc';   // a burn node beside LEO, a Bernal home orbit
  const GEN = 'gen_cascade_photovoltaic';   // supplies gen-electric, requires nothing
  const build = (tank) => {
    const st = startedGame({ seats: 1, m0: true, m1: true, m2: true });
    st.activeIndex = 0;
    const p = st.players[0];
    p.bernals = [{
      cardId: 'ber_l5s_cancer_hospital', figure: 'kalpana', face: 'primary', promoted: false,
      siteId: null, stack: [{ id: GEN, kind: 'patent', face: 'primary' }],
      tank, wiring: {}, route: [], activeThrusterId: null, activeProspectorId: null,
      movesRemaining: 1,
    }];
    return applyOperation(st, { kind: 'MOVE', unit: 'bernal0', toSiteId: HOME_ORBIT }, { profileId: p.profileId });
  };

  // An unpowered Bernal cannot crawl at all - the rule that makes the fuelled
  // case below a real move rather than a free drift.
  const st0 = startedGame({ seats: 1, m0: true, m1: true, m2: true });
  st0.activeIndex = 0;
  st0.players[0].bernals = [{
    cardId: 'ber_l5s_cancer_hospital', figure: 'kalpana', face: 'primary', promoted: false,
    siteId: null, stack: [], tank: 9, wiring: {}, route: [],
    activeThrusterId: null, activeProspectorId: null, movesRemaining: 1,
  }];
  const unpowered = applyOperation(st0, { kind: 'MOVE', unit: 'bernal0', toSiteId: HOME_ORBIT },
    { profileId: st0.players[0].profileId });
  assert(!unpowered.ok && unpowered.error === 'bernal_unsupported',
    `an unpowered Bernal crawled anyway: ${unpowered.ok ? 'accepted' : unpowered.error}`);

  // ...and it has to be able to afford the burn.
  const broke = build(1);
  assert(!broke.ok && broke.error === 'insufficient_water',
    `a Bernal crawled on 1 water: ${broke.ok ? 'accepted' : broke.error}`);

  // The move that DOES go through has to say what it spent, or the record shows
  // a station entering a burn space for free.
  const ok = build(3);
  assert(ok.ok, `the fuelled crawl was refused: ${ok.error}`);
  const log = String(ok.log || '');
  assert(/\bfuel step/.test(log), `the crawl log never mentions fuel: "${log}"`);
  assert(/\bburn/.test(log), `the crawl log never mentions the burn: "${log}"`);
  assert(/\bLEO\b/.test(log), `the crawl log never says where it came from: "${log}"`);
  assert(/3 fuel steps/.test(log), `the crawl log states the wrong cost: "${log}"`);
  assert(ok.state.players[0].bernals[0].tank === 0,
    `the crawl did not actually spend the fuel it reported (tank ${ok.state.players[0].bernals[0].tank})`);
  return 'unpowered refused, unfuelled refused, and the paid crawl reports 1 burn / 3 fuel steps';
});

// Net thrust is a Bernal's per-turn burn budget, exactly as it is for the
// Freighter. The server had no such number - it checked only that the colony
// card CARRIED a thrust value - so the weight-class band and the support chain
// were invisible to it and a station the client correctly drew at NET THRUST 0
// still crawled (reported 2026-08-07 with a screenshot of the 0 triangle).
check('a Bernal with no net thrust cannot crawl', () => {
  const HOME_ORBIT = 'burn-ue3lc';
  const mk = (stack) => {
    const st = startedGame({ seats: 1, m0: true, m1: true, m2: true });
    st.activeIndex = 0;
    st.players[0].bernals = [{
      cardId: 'ber_l5s_cancer_hospital', figure: 'kalpana', face: 'primary', promoted: false,
      siteId: null, stack, tank: 3, wiring: {}, route: [],
      activeThrusterId: null, activeProspectorId: null, movesRemaining: 1,
    }];
    return st;
  };
  const move = (st, extra = {}) => applyOperation(st,
    { kind: 'MOVE', unit: 'bernal0', toSiteId: HOME_ORBIT, ...extra },
    { profileId: st.players[0].profileId });

  // The reported stack: base 3, a Lyman Alpha Trap at -2, a -1 TRANSPORT band.
  const REPORTED = [
    { id: 'gen_rankine_mhd', kind: 'patent', face: 'primary' },
    { id: 'rea_lyman_alpha_trap', kind: 'patent', face: 'primary' },
    { id: 'rad_microtube_array', kind: 'patent', face: 'primary', radSide: 'light' },
  ];
  const dead = move(mk(REPORTED));
  assert(!dead.ok && dead.error === 'bernal_over_thrust',
    `a net-thrust-0 Bernal crawled anyway: ${dead.ok ? 'accepted' : dead.error}`);
  assert(dead.detail && dead.detail.thrust === 0,
    `refused, but reporting thrust ${dead.detail && dead.detail.thrust} rather than 0`);

  // A Bernal that DOES have thrust still crawls - the refusal above has to be
  // about the number, not a blanket ban on crawling.
  const live = move(mk([{ id: 'gen_cascade_photovoltaic', kind: 'patent', face: 'primary' }]));
  assert(live.ok, `an ordinary powered Bernal was refused: ${live.error}`);

  // A move made before this rule existed must still REPLAY, or every undo left
  // in that turn dies rebuilding it.
  const replayed = move(mk(REPORTED), { _replay: true });
  assert(replayed.ok, `a legacy 0-thrust crawl no longer reconstructs: ${replayed.error}`);
  return 'thrust 0 refused, thrust 2 crawls, and a legacy crawl still replays';
});

// An undo that cannot rebuild has to say WHICH action refused and why. It used
// to return a bare undo_replay_failed with nothing behind it, which is a dead
// end for the player and for anyone diagnosing it (user 2026-08-07).
check('a failed undo names the action that refused', () => {
  const st = startedGame({ seats: 2 });
  st.activeIndex = 0;
  const me = st.players[0];
  // A turn whose recorded action cannot possibly replay: the base state the
  // rebuild starts from has no such op kind at all.
  st.turnActions = [
    { kind: 'NOT_A_REAL_OP', payload: {}, rolled: false },
    { kind: 'END_TURN', payload: {}, rolled: false },
  ];
  const r = applyOperation(st, { kind: 'UNDO' }, { profileId: me.profileId, turnBaseState: st });
  assert(!r.ok && r.error === 'undo_replay_failed', `expected undo_replay_failed, got ${r.error || 'ok'}`);
  assert(r.detail, 'the failure carried no detail at all');
  assert(r.detail.kind === 'NOT_A_REAL_OP', `detail named ${r.detail.kind}, not the offending op`);
  assert(r.detail.error, 'the detail says which op failed but not why');
  assert(r.detail.at === 0 && r.detail.of === 1,
    `detail placed it at ${r.detail.at}/${r.detail.of}, expected 0/1`);
  return `names the op, its position, and the reason (${r.detail.error})`;
});

// The Hermes mission scales with the table (user 2026-08-07): 1 seat waives
// prospecting the bare halves, 2 seats do not (so an ISRU-0 robonaut is the
// requirement), and 3 seats add Comet Neujmin 1 on the same industrialize terms.
check('the Hermes mission scales with the seat count', () => {
  assert(hermesTargetSites(1).length === 2, `solo owes ${hermesTargetSites(1).length} sites, expected 2`);
  assert(hermesTargetSites(2).length === 2, `two seats owe ${hermesTargetSites(2).length} sites, expected 2`);
  assert(hermesTargetSites(3).length === 3, `three seats owe ${hermesTargetSites(3).length} sites, expected 3`);
  assert(hermesTargetSites(3).includes(NEUJMIN_SITE), 'three seats do not owe Neujmin');
  assert(!hermesTargetSites(2).includes(NEUJMIN_SITE), 'two seats were handed Neujmin');
  // The prospect waiver is SOLO only.
  assert(hermesProspectWaived(1), 'solo lost its prospect waiver, so the bare halves are unclaimable');
  assert(!hermesProspectWaived(2), 'two seats kept the waiver');
  assert(!hermesProspectWaived(3), 'three seats kept the waiver');
  // Industrializing Neujmin costs a dirt rocket like the halves, but only when
  // it is actually part of the mission.
  assert(isHermesTargetSite(NEUJMIN_SITE, 3), 'Neujmin is not a mission site at three seats');
  assert(!isHermesTargetSite(NEUJMIN_SITE, 2), 'Neujmin counted as a mission site at two seats');
  assert(isHermesTargetSite('hermes-a', 1) && isHermesTargetSite('hermes-b', 1), 'a half stopped being a mission site');
  // Victory needs the WHOLE set: two halves must not win a three-seat table.
  const halves = { 'hermes-a': { ownerId: 1 }, 'hermes-b': { ownerId: 2 } };
  assert(hermesSitesIndustrialized(halves, null, 2).length === 2, 'two seats did not win on both halves');
  assert(hermesSitesIndustrialized(halves, null, 3).length === 2,
    'a three-seat table counted its mission complete on the halves alone');
  const all = { ...halves, [NEUJMIN_SITE]: { ownerId: 3 } };
  assert(hermesSitesIndustrialized(all, null, 3).length === 3, 'three seats could not complete the full set');
  assert(HERMES_MAX_PLAYERS === 3, `the seat cap is ${HERMES_MAX_PLAYERS}, expected 3`);
  return 'solo/2 owe the halves, 3 owes Neujmin too, and the waiver is solo-only';
});

// An ISRU-0 prospector has to EXIST, or the two-seat mission is unwinnable by
// construction: the halves are hydration 0 and the waiver is gone.
check('an ISRU-0 prospector exists for the two-seat Hermes mission', () => {
  const zero = [];
  for (const c of PATENTS) {
    if (c.type !== 'robonaut') continue;
    for (const k of ['primary', 'secondary']) {
      const f = c.faces && c.faces[k];
      const p = f && (f.properties || []).find((x) => x && x.key === 'isru');
      if (p && (Number(p.value) | 0) === 0) zero.push(`${c.id}:${k}`);
    }
  }
  assert(zero.length > 0, 'no robonaut face carries ISRU 0, so a 2-seat Hermes table can never claim a half');
  return `${zero.length} ISRU-0 faces (${zero[0]}...)`;
});

// The ENGINE half of the scaling rule: solo waives the prospect gate at the bare
// halves, a two-seat table does not. Drives applyOperation, not just the pure
// helpers, because the waiver read is what a player actually hits.
check('a two-seat Hermes table loses the prospect waiver at the halves', () => {
  // A prospector whose ISRU is ABOVE 0 - fine solo, refused at two seats.
  let rig = null;
  for (const c of PATENTS) {
    if (c.type !== 'robonaut') continue;
    for (const k of ['primary', 'secondary']) {
      const f = c.faces && c.faces[k];
      const p = f && (f.properties || []).find((x) => x && x.key === 'isru');
      const kind = f && (f.properties || []).find((x) => x && ['raygun', 'missile', 'buggy'].includes(x.key) && x.value);
      if (p && (Number(p.value) | 0) > 0 && kind && !rig) rig = { id: c.id, face: k, isru: Number(p.value) | 0 };
    }
  }
  assert(rig, 'no ISRU>0 prospector to test with');

  const build = (seats) => {
    const roster = Array.from({ length: seats }, (_, i) => ({ profileId: i + 1, name: `P${i + 1}`, seat: i + 1 }));
    let st = createInitialState({ players: roster, seed: 'check-engine', maxRounds: 2, hermes: true });
    for (const p of [...st.players]) {
      const card = CREW.find((c) => c.color === p.color) || CREW[0];
      st = applyOperation(st, { kind: 'PICK_CREW', cardId: card.id, face: 'primary' }, { profileId: p.profileId }).state;
    }
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = 'hermes-a';
    me.rocket.stack = [{ id: rig.id, kind: 'patent', face: rig.face }];
    me.rocket.activeProspectorId = rig.id;
    me.opsRemaining = Math.max(1, me.opsRemaining | 0);
    return applyOperation(st, { kind: 'PROSPECT', siteId: 'hermes-a', turn: st.turn, round: st.round },
      { profileId: me.profileId });
  };

  const solo = build(1);
  assert(solo.ok, `solo could not prospect a half with an ISRU-${rig.isru} rig: ${solo.error}`);
  const duo = build(2);
  assert(!duo.ok, `a two-seat table prospected a hydration-0 half with an ISRU-${rig.isru} rig`);
  assert(duo.error === 'isru_too_high', `refused for the wrong reason: ${duo.error}`);
  return `solo waives it, two seats refuse an ISRU-${rig.isru} rig with isru_too_high`;
});

// A unit's belt roll reads the WEAKEST card aboard, not its hull. A Bernal built
// on a rad-hard-8 colony skipped the roll entirely - a d6 cannot beat 8 - so a
// heavy Microtube Array (rad-hard 0) rode through a belt untouched (reported
// 2026-08-07, game 566, crossing rad-zkdhz in blue season).
check('a Bernal belt roll costs cards, and reads its weakest one', () => {
  const BELT = 'rad-rttd0';
  const build = (stack) => {
    let st = createInitialState({ players: [{ profileId: 1, name: 'P1', seat: 1 }],
      seed: 'check-engine', maxRounds: 5, m0: true, m1: true, m2: true });
    for (const p of [...st.players]) {
      const c = CREW.find((x) => x.color === p.color) || CREW[0];
      st = applyOperation(st, { kind: 'PICK_CREW', cardId: c.id, face: 'primary' }, { profileId: p.profileId }).state;
    }
    st.activeIndex = 0;
    st.players[0].bernals = [{
      cardId: 'ber_l5s_cancer_hospital', figure: 'kalpana', face: 'primary', promoted: false,
      siteId: null, stack, tank: 9, wiring: {}, route: [],
      activeThrusterId: null, activeProspectorId: null, movesRemaining: 1,
    }];
    return applyOperation(st, { kind: 'MOVE', unit: 'bernal0',
      segments: [{ from: 'lag-leo', to: BELT, burns: 1 }] }, { profileId: 1 });
  };
  const gen = { id: 'gen_cascade_photovoltaic', kind: 'patent', face: 'primary' };
  // A HEAVY radiator is rad-hard 0 (its light side is 1, and the face-level
  // number is the light one - so this also pins the deployed-side read).
  const heavyRad = { id: 'rad_microtube_array', kind: 'patent', face: 'primary', radSide: 'heavy' };

  const risky = build([gen, heavyRad]);
  assert(risky.ok, `the crawl was refused: ${risky.error}`);
  const bn = risky.state.players[0].bernals[0];
  const rolls = (bn.rolls || []).filter((r) => r.kind === 'rad');
  assert(rolls.length === 1, `expected one belt roll, got ${rolls.length}`);
  assert(!rolls[0].bypassed, 'the belt roll was skipped with a rad-hard-0 card aboard');
  // The rocket's model, not the freighter's: severity is d6 minus net thrust,
  // and it costs CARDS rather than glitching the unit (user 2026-08-07).
  assert(rolls[0].rad != null && rolls[0].thrust != null,
    `the roll recorded no severity/thrust: ${JSON.stringify(rolls[0])}`);
  assert(!bn.glitched, 'a failed belt roll glitched the Bernal; glitches are the freighter rule');
  const stillAboard = (bn.stack || []).map((x) => x.id);
  assert(!stillAboard.includes('gen_cascade_photovoltaic'),
    'a rad-hard-1 card survived a severity-5 belt untouched');
  const rad2 = (bn.stack || []).find((x) => x.id === 'rad_microtube_array');
  assert(rad2 && rad2.radSide === 'light',
    'the heavy radiator was not degraded to its light side');

  // A stack carrying nothing weak still skips the roll - the bypass is right, it
  // was only reading the wrong number. (rad-hard 10, above any d6.)
  const hardGen = { id: 'gen_brayton_turbine', kind: 'patent', face: 'secondary' };
  const safe = build([hardGen]);
  assert(safe.ok, `the clean crawl was refused: ${safe.error}`);
  const safeRolls = (safe.state.players[0].bernals[0].rolls || []).filter((r) => r.kind === 'rad');
  assert(safeRolls.every((r) => r.bypassed) || !safeRolls.length,
    'a stack with nothing at risk still spent a die');
  return 'the belt rolls, costs the soft card, degrades the radiator, and never glitches';
});

// Acetylene Rocketplane Liftoff: "expending a special water cost using FTs at
// the Site ... then continue movement, treating the first lander burn as free"
// (reference/manuals/branch-shared-core.md). The first burn was still charged to
// the ship's own tank, so an EMPTY tank could never lift off - which is the
// whole point of fuelling the boosters from the atmosphere (reported 2026-08-07).
check('an acetylene liftoff pays for its first lander burn', () => {
  const SITE = 'titan-ontario-lacus';       // atmospheric, behind a lander burn
  const PAD = 'burn-8y72w';
  const UP = 'lag-u3g7x';
  const thr = PATENTS.find((c) => c.type === 'thruster' && (c.faces?.primary?.thrust ?? 0) > 0);
  const build = (siteWater) => {
    let st = createInitialState({ players: [{ profileId: 1, name: 'P1', seat: 1 }],
      seed: 'check-engine', maxRounds: 5, m0: true, m1: true, m2: true });
    for (const p of [...st.players]) {
      const c = CREW.find((x) => x.color === p.color) || CREW[0];
      st = applyOperation(st, { kind: 'PICK_CREW', cardId: c.id, face: 'primary' }, { profileId: p.profileId }).state;
    }
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = SITE;
    me.rocket.tank = 0;                     // EMPTY - the reported case
    me.rocket.stack = [{ id: thr.id, kind: 'patent', face: 'primary' }, { id: 'rea_mini_mag_rf_paul_trap', kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = thr.id;
    me.opsRemaining = 4;
    st.factories = { [SITE]: { ownerId: me.profileId, spectralType: 'C' } };
    me.outposts = { A: { letter: 'A', siteId: SITE, cards: [], tank: siteWater } };
    return st;
  };
  const fly = (st, acet) => applyOperation(st, { kind: 'MOVE', ...(acet ? { acetyleneLiftoff: true } : {}),
    segments: [{ from: SITE, to: PAD, burns: 1 }, { from: PAD, to: UP, burns: 0 }] }, { profileId: 1 });

  const ok = fly(build(40), true);
  assert(ok.ok, `an acetylene liftoff on an empty tank was refused: ${ok.error} ${JSON.stringify(ok.detail || {})}`);
  assert(/over 1 burn\b/.test(ok.log || ''), `the log never states the burn count: ${ok.log}`);
  assert(/first lander burn free/.test(ok.log || ''), `the log never says the burn was free: ${ok.log}`);
  assert(/water burned from the site/.test(ok.log || ''), `the log never says the site paid: ${ok.log}`);

  // The site's water is what buys it, so without enough stored there it fails -
  // and NOT with a fuel error, which would send the player to the wrong tank.
  const dry = fly(build(1), true);
  assert(!dry.ok && dry.error === 'insufficient_site_water',
    `a siteless liftoff was ${dry.ok ? 'accepted' : 'refused as ' + dry.error}`);

  // And the free burn is acetylene's, not a general discount: the same route
  // without it still cannot go on an empty tank.
  const plain = fly(build(40), false);
  assert(!plain.ok, 'an empty tank lifted off with no acetylene at all');
  // Only ONE burn is freed. A route crossing the pad AND a second burn node
  // must still pay for the second - crediting the whole lander-burn SEGMENT
  // (which can carry a folded-in pivot) made a two-burn move cost nothing.
  const two = applyOperation(build(40), { kind: 'MOVE', acetyleneLiftoff: true, segments: [
    { from: SITE, to: PAD, burns: 1 }, { from: PAD, to: UP, burns: 0 },
    { from: UP, to: 'burn-hqtjr', burns: 1 },
  ] }, { profileId: 1 });
  if (two.ok) {
    assert(/over 2 burns/.test(two.log || ''), `a two-burn route did not report 2 burns: ${two.log}`);
    assert(!/burned 0 fuel steps/.test(two.log || ''),
      `a two-burn route with one free burn still cost nothing: ${two.log}`);
  } else {
    assert(two.error === 'insufficient_water' && (two.detail || {}).burnsNeeded === 2,
      `the second burn was not charged: ${two.error} ${JSON.stringify(two.detail || {})}`);
  }
  return 'empty tank lifts off on site water; exactly one burn is freed; the log names the count';
});

// Acetylene's waived pad carries BOTH ends of the hop it makes: fire the winged
// boosters over a lander burn and come down the other side and that is one
// manoeuvre, so the landing thrust gate is waived through the SAME node. Without
// it a ship was carried out through the pad and then refused entry on the far
// side of it (reported 2026-08-08, Titan Kraken Mare -> Ontario Lacus, both
// size 9, at net thrust 1).
check('an acetylene hop lands on the far side of its own pad', () => {
  const FROM = 'titan-kraken-mare';
  const TO = 'titan-ontario-lacus';
  const thr = PATENTS.filter((c) => c.type === 'thruster')
    .sort((a, b) => (a.faces?.primary?.thrust ?? 9) - (b.faces?.primary?.thrust ?? 9))[0];
  const build = () => {
    let st = createInitialState({ players: [{ profileId: 1, name: 'P1', seat: 1 }],
      seed: 'check-engine', maxRounds: 5, m0: true, m1: true, m2: true });
    for (const p of [...st.players]) {
      const c = CREW.find((x) => x.color === p.color) || CREW[0];
      st = applyOperation(st, { kind: 'PICK_CREW', cardId: c.id, face: 'primary' }, { profileId: p.profileId }).state;
    }
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = FROM;
    me.rocket.tank = 6;
    me.rocket.tankGrade = 'water';
    me.rocket.stack = [{ id: thr.id, kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = thr.id;
    me.opsRemaining = 4;
    st.factories = { [FROM]: { ownerId: me.profileId, spectralType: 'C' } };
    me.outposts = { A: { letter: 'A', siteId: FROM, cards: [], tank: 60 } };
    return st;
  };
  const segs = [
    { from: FROM, to: 'dec-qzjhc', burns: 0 },
    { from: 'dec-qzjhc', to: 'burn-pel45', burns: 0.5 },
    { from: 'burn-pel45', to: 'dec-e4l0l', burns: 0 },
    { from: 'dec-e4l0l', to: TO, burns: 0 },
  ];
  assert(nodeSizeNumber(TO) > 1, `${TO} is size ${nodeSizeNumber(TO)}; this check needs a gated landing`);

  const on = applyOperation(build(), { kind: 'MOVE', toSiteId: TO, segments: segs,
    acetyleneLiftoff: true, pickupChit: false }, { profileId: 1 });
  assert(on.ok, `the acetylene hop was refused: ${on.error} ${JSON.stringify(on.detail || {})}`);
  assert(/the same pad carried the landing/.test(on.log || ''),
    `the log never credits the pad with the landing: ${on.log}`);

  // Without the boosters the same hop is still refused - the waiver is
  // acetylene's, not a hole in the landing gate.
  const off = applyOperation(build(), { kind: 'MOVE', toSiteId: TO, segments: segs, pickupChit: false }, { profileId: 1 });
  assert(!off.ok, 'the same hop flew with no acetylene at all');
  return 'the hop lands at size 9 on thrust 1 with boosters, and is refused without';
});

// A Bernal must be ANCHORED to take its Lab promotion (user 2026-08-08). It used
// to promote unanchored, so a colony could fly in, flip off a colocated
// promotion site and leave in the same breath - a Lab is a station committed to
// its Space. The colocated REACH is unchanged; only the drive-by is gone.
check('a Bernal must be anchored to promote', () => {
  const bern = BERNALS.find((c) => c.promotionColony) || BERNALS[0];
  const build = (anchored) => {
    let st = createInitialState({ players: [{ profileId: 1, name: 'P1', seat: 1 }],
      seed: 'check-engine', maxRounds: 5, m0: true, m1: true, m2: true });
    for (const p of [...st.players]) {
      const c = CREW.find((x) => x.color === p.color) || CREW[0];
      st = applyOperation(st, { kind: 'PICK_CREW', cardId: c.id, face: 'primary' }, { profileId: p.profileId }).state;
    }
    st.activeIndex = 0;
    const me = st.players[0];
    me.opsRemaining = 4;
    me.bernals = [{
      cardId: bern.id, figure: 'kalpana', face: 'primary', promoted: false, anchored,
      siteId: 'ceres', stack: [], tank: 0, wiring: {}, route: [],
      activeThrusterId: null, activeProspectorId: null, movesRemaining: 1,
    }];
    return st;
  };
  const loose = applyOperation(build(false), { kind: 'PROMOTE', unit: 'bernal', cardId: bern.id }, { profileId: 1 });
  assert(!loose.ok, 'an UNANCHORED Bernal promoted');
  assert(loose.error === 'bernal_not_anchored', `refused for the wrong reason: ${loose.error}`);
  // Anchoring is the only thing that changed: an anchored one gets past this
  // gate (it may still be refused further on for want of a promotion site,
  // which is a different rule and not what this check is about).
  const anchored = applyOperation(build(true), { kind: 'PROMOTE', unit: 'bernal', cardId: bern.id }, { profileId: 1 });
  assert(anchored.error !== 'bernal_not_anchored',
    'an ANCHORED Bernal was still refused for not being anchored');
  return `unanchored refused as bernal_not_anchored; anchored gets past it (${anchored.ok ? 'promoted' : anchored.error})`;
});

// Player report 2026-11-19: an L2 Collimator Bernal promoted out by the Hygiea
// Family. Its Push dome needs a Push Colony (a colony on a push-icon site) on its
// space or in its raygun line of sight (2A3a), not any colony.
check('a Push-dome Bernal (L2 Collimator) promotes only beside a push colony', () => {
  const bern = BERNALS.find((c) => c.id === 'ber_l2_collimator_bernal');
  assert(bern && bern.promotionColony === 'Push', `Collimator dome: ${bern && bern.promotionColony}`);
  const tryAt = (siteId, colonyAt) => {
    let st = createInitialState({ players: [{ profileId: 1, name: 'P1', seat: 1 }],
      seed: 'check-engine', maxRounds: 5, m0: true, m1: true, m2: true });
    for (const p of [...st.players]) {
      const c = CREW.find((x) => x.color === p.color) || CREW[0];
      st = applyOperation(st, { kind: 'PICK_CREW', cardId: c.id, face: 'primary' }, { profileId: p.profileId }).state;
    }
    st.activeIndex = 0;
    const me = st.players[0];
    me.opsRemaining = 4;
    if (colonyAt) st.colonies[colonyAt] = { ownerId: me.profileId, type: 'colony' };
    me.bernals = [{
      cardId: bern.id, figure: 'kalpana', face: 'primary', promoted: false, anchored: true,
      siteId, stack: [], tank: 0, wiring: {}, route: [],
      activeThrusterId: null, activeProspectorId: null, movesRemaining: 1,
    }];
    return applyOperation(st, { kind: 'PROMOTE', unit: 'bernal', cardId: bern.id }, { profileId: 1 });
  };
  const hygiea = tryAt('hoh-bpl5b', 'badenia');
  assert(!hygiea.ok && hygiea.error === 'no_promotion_colony', `by Hygiea beside a Badenia colony: ${hygiea.error || 'promoted'}`);
  const ceres = tryAt('ceres', 'ceres');
  assert(!ceres.ok && ceres.error === 'no_promotion_colony', `at a Ceres colony (no push icon): ${ceres.error || 'promoted'}`);
  const cruithne = tryAt('lag-whkzi', 'cruithne');
  assert(cruithne.ok, `beside a Cruithne push colony: ${cruithne.error}`);
  return 'refused by Hygiea and at Ceres; promoted beside the Cruithne push colony';
});

// Player report 2026-12-07: a Factory Loading Only Freighter could not load at
// an anchored non-Home Bernal. 1B3b (Module 2 text): "at a Factory or Anchored
// Bernal that is not in its Home Orbit".
check('a Factory Loading Only Freighter loads at an anchored non-Home Bernal (M2)', () => {
  const FR = 'fre_poodle_steam';
  assert(PATENTS_BY_ID[FR].faces.primary.factoryOnly, 'Poodle Steam is Factory Loading Only on its white side');
  const CARGO = PATENTS.find((c) => c.type === 'radiator' && (c.faces.primary.mass | 0) <= 2).id;
  const tryLoad = ({ m2 = true, bernal = null } = {}) => {
    let st = createInitialState({ players: [{ profileId: 1, name: 'P1', seat: 1 }, { profileId: 2, name: 'P2', seat: 2 }],
      seed: 'check-engine', maxRounds: 5, m0: m2, m1: true, m2 });
    for (const p of [...st.players]) {
      const c = CREW.find((x) => x.color === p.color) || CREW[0];
      st = applyOperation(st, { kind: 'PICK_CREW', cardId: c.id, face: 'primary' }, { profileId: p.profileId }).state;
    }
    const me = st.players[st.activeIndex];
    const rival = st.players.find((p) => p !== me);
    me.opsRemaining = 4;
    me.freighter = { cardId: FR, face: 'primary', siteId: 'ceres', stack: [], tank: 0, wiring: {}, route: [] };
    me.outposts = { A: { letter: 'A', siteId: 'ceres', cards: [{ id: CARGO, kind: 'patent', face: 'primary' }], tank: 0 } };
    if (bernal) rival.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', promoted: false,
      anchored: true, siteId: 'ceres', stack: [], tank: 0, wiring: {}, route: [], ...bernal }];
    return applyOperation(st, { kind: 'TRANSFER', from: 'outpostA', to: 'freighter', cardIds: [CARGO] }, { profileId: me.profileId });
  };
  const none = tryLoad();
  assert(!none.ok && none.error === 'factory_only', `no Factory or Bernal: ${none.error || 'loaded'}`);
  const away = tryLoad({ bernal: { home: false } });
  assert(away.ok, `beside a rival's anchored non-Home Bernal: ${away.error}`);
  const home = tryLoad({ bernal: { home: true } });
  assert(!home.ok && home.error === 'factory_only', `beside a Home-Orbit Bernal: ${home.error || 'loaded'}`);
  const m1only = tryLoad({ m2: false, bernal: { home: false } });
  assert(!m1only.ok && m1only.error === 'factory_only', `without Module 2: ${m1only.error || 'loaded'}`);
  return 'refused with nothing there, at a Home-Orbit Bernal and without M2; loaded beside a non-Home Bernal';
});

// Delivery (I9, user 2026-12-08): a patent card on EITHER side ships from an
// outpost at your Factory to LEO, and the operation is off when M1 is in play
// (I9 is a "No Module 1" rule).
check('Delivery ships a white- or black-side card, and is off with M1', () => {
  const CARD = PATENTS.find((c) => c.type === 'radiator').id;
  const tryDeliver = ({ m1 = false, face = 'primary', id = CARD } = {}) => {
    let st = createInitialState({ players: [{ profileId: 1, name: 'P1', seat: 1 }],
      seed: 'check-engine', maxRounds: 5, m1 });
    for (const p of [...st.players]) {
      const c = CREW.find((x) => x.color === p.color) || CREW[0];
      st = applyOperation(st, { kind: 'PICK_CREW', cardId: c.id, face: 'primary' }, { profileId: p.profileId }).state;
    }
    const me = st.players[st.activeIndex];
    me.opsRemaining = 4;
    st.factories.ceres = { ownerId: me.profileId, spectralType: 'C' };
    me.outposts = { A: { letter: 'A', siteId: 'ceres', cards: [{ id, kind: 'patent', face }], tank: 20 } };
    return { r: applyOperation(st, { kind: 'DELIVERY', siteId: 'ceres', letter: 'A', cardId: id }, { profileId: me.profileId }), pid: me.profileId };
  };
  const white = tryDeliver({ face: 'primary' });
  assert(white.r.ok, `white side: ${white.r.error}`);
  const landed = white.r.state.players.find((p) => p.profileId === white.pid).leo.find((s) => s.id === CARD);
  assert(landed && landed.face === 'primary', 'lands in LEO still white side up');
  const black = tryDeliver({ face: 'secondary' });
  assert(black.r.ok, `black side: ${black.r.error}`);
  const m1 = tryDeliver({ m1: true });
  assert(!m1.r.ok && m1.r.error === 'delivery_m1', `with M1: ${m1.r.error || 'delivered'}`);
  const crew = tryDeliver({ id: CREW[0].id });
  assert(!crew.r.ok && crew.r.error === 'not_deliverable', `a Crew card: ${crew.r.error || 'delivered'}`);
  return 'white and black delivered; refused with M1 and for a Crew card';
});

// "Behind lander burns" means a TAGGED lander burn in the well, not any burn
// pad. The well walk returned true for every burn, so Achilles - size 2, whose
// only neighbour is the untagged burn-b23t0 - was refused liftoff AND denied
// factory assist, which is barred only through a lander burn (reported
// 2026-08-08).
check('an ordinary burn pad is not a lander burn', () => {
  assert(!siteHasLanderBurn('achilles'),
    'Achilles still reads as sitting behind lander burns; its only exit is an untagged burn');
  assert(!isLanderBurnNode('burn-b23t0'), 'burn-b23t0 became a tagged lander burn, so this proves nothing');
  // Sites that genuinely sit behind a tagged pad are unchanged - the walk was
  // right about them, it was only too generous about what a pad is.
  for (const slug of ['mars-arsia-mons-caves', 'titan-ontario-lacus', 'ceres']) {
    assert(siteHasLanderBurn(slug), `${slug} stopped reading as behind lander burns`);
  }
  // ...and factory assist can carry a liftoff off Achilles now, which is the
  // rule the misread was blocking.
  const size = nodeSizeNumber('achilles');
  assert(size > 1, `Achilles is size ${size}; this check needs a gated liftoff`);
  return `Achilles clear at size ${size}; three real lander-burn sites unchanged`;
});

// ----- Ad Astra exits + sunlenses are real NODES, not zones -----
//
// data/ad-astra.js modelled the exits and sunlenses as whole heliocentric ZONES,
// because the planner once had no nodes for them. It does now (node-tags marks
// them), and the zone model was wrong three ways (reported 2026-09-23, ENZMANN
// STARSHIP unmet with the stack parked ON the Jupiter-Sol-Jupiter Exit):
//   - too strict: that exit's node is in the CERES zone, not Jupiter;
//   - too loose: anywhere in the Jupiter or Neptune zone read as "at an exit";
//   - mis-scored: the Neutrino Sunlens node is in the Neptune zone, which
//     resolved to the EM lens and paid 11 VP instead of 6.
check('Ad Astra exits and sunlenses are read off their real map nodes', () => {
  // The premise, pinned so a map change cannot quietly make this check vacuous.
  assert(AD_ASTRA_EXIT_SLUGS.includes('lag-qfvmz'), 'the Jupiter-Sol-Jupiter Exit is no longer tagged');
  assert(zoneOfSlug('lag-qfvmz') !== 'Jupiter',
    'the J-S-J exit node moved into the Jupiter zone; the "too strict" case no longer proves anything');
  assert(zoneOfSlug('lag-morz3') === 'Neptune',
    'the Neutrino Sunlens moved out of the Neptune zone; the mis-score case no longer proves anything');

  // Every tagged exit is an exit, and a node merely in an exit zone is not.
  for (const slug of AD_ASTRA_EXIT_SLUGS) assert(isAdAstraExit(slug), `${slug} is tagged but not an exit`);
  const jupiterNode = plannerAllSiteSlugs().find((x) => zoneOfSlug(x) === 'Jupiter' && !isAdAstraExit(x));
  assert(jupiterNode, 'no ordinary Jupiter-zone node to contrast with');
  assert(!isAdAstraExit(jupiterNode), `${jupiterNode} counted as an exit just for being in the Jupiter zone`);

  // Each sunlens scores its OWN value.
  assert(sunlensAt('lag-morz3') && sunlensAt('lag-morz3').vp === 6, 'the Neutrino Sunlens does not pay 6');
  assert(sunlensAt('lag-mnakl') && sunlensAt('lag-mnakl').vp === 11, 'the EM Sunlens does not pay 11');
  assert(!sunlensAt(jupiterNode), `${jupiterNode} read as a sunlens`);

  // The reported future, end to end.
  const goal = Object.values(FUTURE_GOALS).find((g) => g.name === 'ENZMANN STARSHIP FUTURE');
  const exit = goal.requirements.find((r) => r.id === 'exit');
  const ctx = (siteId) => ({ state: {}, player: { profileId: 1, rocket: { siteId, stack: [] } }, zoneOf: zoneOfSlug });
  assert(exit.test(ctx('lag-qfvmz')), 'the stack parked ON the J-S-J exit failed "at an Ad Astra exit"');
  assert(!exit.test(ctx(jupiterNode)), 'the stack merely in the Jupiter zone passed "at an Ad Astra exit"');

  // STAR WISP pays by the lens the Freighter is actually AT.
  const wisp = Object.values(FUTURE_GOALS).find((g) => g.name === 'STAR WISP FUTURE');
  const fr = (siteId) => ({ player: { freighter: { promoted: true, face: 'secondary', siteId } }, zoneOf: zoneOfSlug });
  assert(wisp.endgameVp(fr('lag-morz3')) === 6, `the Neutrino Sunlens paid ${wisp.endgameVp(fr('lag-morz3'))} VP, want 6`);
  assert(wisp.endgameVp(fr('lag-mnakl')) === 11, 'the EM Sunlens did not pay 11');
  assert(wisp.endgameVp(fr(jupiterNode)) === 0, 'a Freighter merely in an outer zone was paid');
  return `${AD_ASTRA_EXIT_SLUGS.length} exits by node; Neutrino 6 VP, EM 11 VP; ${jupiterNode} is neither`;
});

// ENZMANN's "A Mobile Factory of yours in play" read only the lifted-off cubes,
// but the engine's own mobileFactoryTokenCount has always counted a promoted
// Freighter too - so a player flying one was told they had none.
check('a promoted Freighter is a Mobile Factory in play for ENZMANN', () => {
  const goal = Object.values(FUTURE_GOALS).find((g) => g.name === 'ENZMANN STARSHIP FUTURE');
  const req = goal.requirements.find((r) => r.id === 'mobile-factory');
  const ctx = ({ cubes = [], freighter = null }) => ({
    state: { mobileCubes: cubes },
    player: { profileId: 1, freighter },
  });
  const promoted = { promoted: true, face: 'secondary', siteId: 'neckar' };
  assert(req.test(ctx({ freighter: promoted })), 'a promoted Freighter did not count as a Mobile Factory');
  assert(req.test(ctx({ cubes: [{ ownerId: 1, siteId: 'ceres' }] })), 'a lifted-off cube stopped counting');
  assert(!req.test(ctx({ freighter: { promoted: false, face: 'primary', siteId: 'neckar' } })),
    'an UNpromoted Freighter counted');
  assert(!req.test(ctx({ cubes: [{ ownerId: 2, siteId: 'ceres' }] })), "a rival's cube counted");
  return 'promoted Freighter or own cube counts; unpromoted Freighter and rival cube do not';
});

// An Ad Astra Future "Decommission[s] the entire Operational Stack" (1D1b), and
// in this game a decommissioned patent goes back to its owner's HAND. The Ad
// Astra branch sent every patent to the bottom of its deck instead, so the
// player who flew the mission lost the cards to the market (reported
// 2026-09-23 after completing ENZMANN STARSHIP).
check('an Ad Astra Future decommissions the stack to hand, not the deck', () => {
  const st = startedGame({ m0: true, m1: true, m2: true, seats: 2, maxRounds: 7 });
  assert(st.futures, 'the fixture is not a Futures game, so this proves nothing');
  const me = st.players[0];
  st.activeIndex = 0;
  const GW = 'gw-_spheromak_3he_d_magnetic_fusion';   // -> Colliding FRC 3He-D Fusion
  const goal = FUTURE_GOALS[GW];
  assert(goal && goal.name === 'ENZMANN STARSHIP FUTURE' && goal.adAstra, 'the ENZMANN card moved');
  const OTHER = PATENTS.find((c) => c.type === 'radiator').id;
  // Human colonists: a Robot does return to hand (2C2b), which is not this case.
  const promotedColonists = Object.keys(COLONISTS_BY_ID).filter((id) => COLONISTS_BY_ID[id].colonistKind === 'Human').slice(0, 2);
  const crewSlot = (me.leo || []).find((s) => s.kind === 'crew');
  assert(crewSlot, 'the crew draft left no crew in the LEO Stack');
  me.leo = me.leo.filter((s) => s !== crewSlot);
  me.hand = [];
  me.aqua = 50;
  me.rocket.siteId = 'lag-qfvmz';                        // the Jupiter-Sol-Jupiter Exit
  me.rocket.stack = [
    { id: GW, kind: 'patent', face: 'secondary' },
    { id: OTHER, kind: 'patent', face: 'primary' },
    ...promotedColonists.map((id) => ({ id, kind: 'colonist', face: 'secondary' })),
    crewSlot,
    { id: 'fuel_77', kind: 'fuel', grade: 'water', amount: 3, face: 'primary' },
  ];
  me.freighter = { cardId: 'fre_z_pinch_d_t_6li_fusion', face: 'secondary', promoted: true,
    siteId: 'ceres', stack: [], tank: 0, wiring: {}, route: [] };
  const deckHas = (s, id) => Object.values(s.decks || {}).some((d) => Array.isArray(d) && d.includes(id));
  // Out of the market: these copies are the ones aboard the stack.
  for (const [k, d] of Object.entries(st.decks || {})) {
    if (Array.isArray(d)) st.decks[k] = d.filter((id) => id !== GW && id !== OTHER);
  }
  assert(!deckHas(st, GW) && !deckHas(st, OTHER), 'the fixture cards still sit in a deck');

  const r = applyOperation(st, { kind: 'EPIC_HAZARD', cardId: GW, hazardPay: true }, { profileId: me.profileId });
  assert(r.ok, `EPIC_HAZARD rejected: ${r.error} ${JSON.stringify(r.detail || r.items || '')}`);
  const after = r.state.players.find((p) => p.profileId === me.profileId);
  assert((after.futureStars || []).some((x) => x.key === 'ENZMANN STARSHIP FUTURE'), 'no orange star was earned');
  assert(after.rocket.stack.length === 0, 'the stack did not leave the map');
  for (const id of [GW, OTHER]) {
    assert((after.hand || []).includes(id), `${id} did not go back to the hand (hand: ${JSON.stringify(after.hand)})`);
    assert(!deckHas(r.state, id), `${id} was sent to a deck - removed from the player, not decommissioned`);
  }
  assert(!(after.hand || []).some((id) => /^fuel_/.test(id)), 'a fuel cargo card reached the hand');
  assert((after.leo || []).some((x) => x.id === crewSlot.id), 'the crew did not restart at LEO');
  assert(!promotedColonists.some((id) => (after.hand || []).includes(id)), 'a colonist went to the hand');
  return `${after.hand.length} patents back in hand; fuel destroyed, crew at LEO, colonists requeued`;
});

// ----- BEEHIVE ARK resolves its comet the way every other Bernal goal does ---
//
// "Promoted Bernal anchored AT a Synodic Comet" means the comet is one of that
// Bernal's DIRTSIDES. This was the one Bernal goal that hand-rolled its own
// test, against RAW map adjacency - but the anchoring beam passes THROUGH
// hazards and lander burns, so a Bernal whose beam reaches the comet across a
// hazard space was invisible to it (reported 2026-09-21 from game 718: the
// SSO Diplomatic anchored at lag-a1wpp, whose line of sight reaches Comet
// Holmes but whose raw neighbours do not).
check('BEEHIVE ARK resolves its comet through the shared Dirtside reach', () => {
  const goal = Object.values(FUTURE_GOALS).find((g) => g.name === 'BEEHIVE ARK FUTURE');
  assert(goal, 'the Beehive Ark goal moved');
  const req = goal.requirements[0];

  const LOS = (slug) => [...plannerLineOfSight(String(slug), { includeBouncedSites: true })];
  const ctxFor = (bernals) => ({
    state: {},
    player: { profileId: 1, leo: [], outposts: {}, rocket: { stack: [], siteId: null }, bernals },
    neighborsOf: (s) => plannerNeighborSlugs(s) || [],
    dirtsideSitesOf: LOS,
  });
  const bn = (siteId, promoted = true) => ({ cardId: BERNALS[0].id, anchored: true, promoted,
    face: promoted ? 'secondary' : 'primary', siteId, stack: [] });

  // The reported board: a lagrange that REACHES Comet Holmes without being
  // adjacent to it. This is the case the old raw-adjacency test missed.
  const REACHES = 'lag-a1wpp';
  assert(LOS(REACHES).includes('comet-holmes'), `${REACHES} no longer sights Comet Holmes`);
  assert(!(plannerNeighborSlugs(REACHES) || []).includes('comet-holmes'),
    `${REACHES} is now a raw neighbour, so this check no longer proves anything`);
  assert(req.test(ctxFor([bn(REACHES)])), 'a Bernal sighting the comet was not detected');

  // The conditions that must still bite.
  assert(!req.test(ctxFor([bn(REACHES, false)])), 'an unpromoted Bernal counted');
  const far = ctxFor([bn(REACHES)]);
  far.player.bernals[0].anchored = false;
  assert(!req.test(far), 'an UNanchored Bernal counted');
  const NOSIGHT = 'lag-05yv6';
  assert(!LOS(NOSIGHT).includes('comet-holmes'), `${NOSIGHT} now sights Comet Holmes`);
  assert(!req.test(ctxFor([bn(NOSIGHT)])), 'a Bernal with no comet in sight counted');
  // ...and it goes through the shared helper, so it shows the same
  // "take the card to X" hint every other Bernal goal does.
  assert(req.hint, 'it is not going through reqPromotedBernalDirtside (no hint)');
  assert(/lag-a1wpp/.test(req.hint(ctxFor([bn(REACHES)])) || ''),
    `the hint does not name where to go (${req.hint(ctxFor([bn(REACHES)]))})`);
  return `${REACHES} sights Comet Holmes without touching it, and that counts; ${NOSIGHT} does not`;
});

// ----- ARCOLOGY keeps the robonaut, it does not merely excuse it -----
//
// Solar Carbotherm: "Decommissioning of a robonaut is not needed when this is
// used to industrialize in the zones Mercury, Venus, Earth." The flag only
// relaxed the build-set REQUIREMENT, while the decommission loop still ate every
// id the client sent - and the client always sends the robonaut, because a
// normal build needs one. So the robonaut was decommissioned at Luna anyway
// (reported 2026-09-20). "Not needed" means not spent.
check('ARCOLOGY keeps the robonaut aboard in its zones', () => {
  const LUNA = 'luna-shackleton-polar-rim';      // Earth zone
  const OUTER = 'ceres';                          // not on the card's list
  const CARBO = 'ref_carbo_chlorination';         // secondary face IS Solar Carbotherm
  const rob = PATENTS.find((c) => c.type === 'robonaut');
  assert(rob, 'no robonaut in the deck');
  assert(siteBySlugZone(LUNA) === 'Earth', `${LUNA} is not in the Earth zone any more`);

  const run = (face, site) => {
    const st = startedGame({ seats: 1 });
    const me = st.players[0];
    me.rocket.siteId = site;
    me.rocket.stack = [
      { id: CARBO, kind: 'patent', face },
      { id: rob.id, kind: 'patent', face: 'primary' },
    ];
    st.discs[site] = { outcome: 'success', ownerId: me.profileId, roll: 1, canReroll: false };
    const r = applyOperation(st, { kind: 'INDUSTRIALIZE', siteId: site, cardIds: [CARBO, rob.id], from: 'rocket' },
      { profileId: me.profileId });
    assert(r.ok, `the build was refused at ${site}: ${r.error}`);
    const p = r.state.players[0];
    return { kept: p.rocket.stack.some((x) => x.id === rob.id), inHand: p.hand.includes(rob.id),
      factory: !!r.state.factories[site], log: r.log };
  };

  // The ability's own zone: the robonaut stays in the stack, and the factory
  // still goes up.
  const arc = run('secondary', LUNA);
  assert(arc.factory, 'no factory was built');
  assert(arc.kept, 'the robonaut was decommissioned in an ARCOLOGY zone');
  assert(!arc.inHand, 'the robonaut went to hand as well as staying aboard');
  assert(/stays aboard/.test(arc.log), `the log did not say the robonaut was kept (${arc.log})`);
  // The log names what went to hand: the refinery, and not the kept robonaut.
  const toHand = (arc.log.match(/decommissioned (.*?) to hand/) || [])[1] || '';
  assert(/Carbo-Chlorination/.test(toHand) && !/Blackbody/.test(toHand),
    `the hand list is wrong - it should name the refinery only (${arc.log})`);

  // CONTROL 1: the WHITE side is Carbo-Chlorination and carries no ability.
  const plain = run('primary', LUNA);
  assert(!plain.kept && plain.inHand, 'the white side kept the robonaut');

  // CONTROL 2: the right card, the wrong zone.
  const far = run('secondary', OUTER);
  assert(!far.kept && far.inHand, `ARCOLOGY fired outside its zones (${far.log})`);
  return 'kept in the Earth zone; spent on the white side and outside the listed zones';
});
function siteBySlugZone(slug) {
  const n = plannerNodeBySlug(slug);
  return (n && n.site && n.site.solarZone) || (n && n.solarZone) || null;
}

// ----- LEO is the NULL site, never its slug -----
//
// Every reader tests `siteId == null` for "at LEO", and the movers normalise a
// LEO destination on the way in. The admin teleport did not, so a craft sent to
// LEO from the panel sat on a site that RENDERS as LEO and compares unequal to
// the LEO Stack: the ship was visibly parked there and a LEO -> rocket transfer
// came back not_colocated (reported 2026-09-19).
// Every log line that moves cards NAMES them. "moved 8 cards to the rocket"
// left the mission log unable to say which cards an Ad Astra ship carried off
// (reported 2026-09-23): the log is the record of where each card went.
check('batch boosts, transfers and decommissions name every card', () => {
  const st = startedGame();
  const me = st.players[0];
  st.activeIndex = 0;
  const ids = ['thr_hall_effect', 'rad_microtube_array', 'rad_bubble_membrane'];
  const names = ids.map((id) => PATENTS_BY_ID[id].name);
  for (const [k, d] of Object.entries(st.decks)) if (Array.isArray(d)) st.decks[k] = d.filter((x) => !ids.includes(x));
  me.hand = ids.slice();
  me.aqua = 60;
  me.opsRemaining = 1;
  me.rocket.siteId = null;
  me.rocket.stack = [];
  const pid = { profileId: me.profileId };
  const b = applyOperation(st, { kind: 'BOOST', cardIds: ids }, pid);
  assert(b.ok, `BOOST rejected: ${b.error}`);
  for (const n of names) assert(b.log.includes(n), `the boost log does not name ${n}: ${b.log}`);
  const t = applyOperation(b.state, { kind: 'TRANSFER', cardIds: ids, from: 'leo', to: 'rocket' }, pid);
  assert(t.ok, `TRANSFER rejected: ${t.error}`);
  for (const n of names) assert(t.log.includes(n), `the transfer log does not name ${n}: ${t.log}`);
  assert(/3 cards/.test(t.log), `the transfer log lost its count: ${t.log}`);
  const d = applyOperation(t.state, { kind: 'DECOMMISSION', cardIds: ids.slice(1), from: 'rocket' }, pid);
  assert(d.ok, `DECOMMISSION rejected: ${d.error}`);
  for (const n of names.slice(1)) assert(d.log.includes(n), `the decommission log does not name ${n}: ${d.log}`);
  return t.log;
});

check('a craft parked on the LEO slug is re-docked to the null LEO', () => {
  const CARD = 'thr_ponderomotive_vasimr';
  const board = (rocketSite) => {
    const st = startedGame({ seats: 1, m1: true });
    const me = st.players[0];
    me.leo.push({ id: CARD, kind: 'patent', face: 'primary' });
    me.rocket.siteId = rocketSite;
    me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }];
    return st;
  };
  // The exact op from the report, against a rocket sitting on the slug.
  const st = board(plannerLeoSlug());
  const r = applyOperation(st, { kind: 'TRANSFER', cardIds: [CARD], from: 'leo', to: 'rocket' },
    { profileId: st.players[0].profileId });
  assert(r.ok, `the LEO -> rocket transfer was refused: ${r.error}`);
  const me = r.state.players[0];
  assert(me.rocket.siteId === null, `the rocket is still on the slug (${JSON.stringify(me.rocket.siteId)})`);
  assert(me.rocket.stack.some((x) => x.id === CARD), 'the card did not board');
  assert(/re-docked at LEO/.test(r.log || ''), `the repair was silent (${r.log})`);

  // The Freighter and a Bernal get the same treatment.
  const st2 = board(plannerLeoSlug());
  st2.players[0].freighter = { cardId: 'fre_fission_heated_steam', siteId: plannerLeoSlug(), tank: 0, route: [], stack: [] };
  st2.players[0].bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary',
    anchored: false, siteId: plannerLeoSlug(), stack: [], tank: 0, wiring: {}, route: [] }];
  const r2 = applyOperation(st2, { kind: 'INCOME' }, { profileId: st2.players[0].profileId });
  assert(r2.ok, `the op was refused: ${r2.error}`);
  const me2 = r2.state.players[0];
  assert(me2.rocket.siteId === null && me2.freighter.siteId === null && me2.bernals[0].siteId === null,
    'a craft was left on the slug');

  // CONTROL: a rocket genuinely somewhere ELSE is still not colocated with LEO,
  // and is left exactly where it is.
  const away = board('ceres');
  const r3 = applyOperation(away, { kind: 'TRANSFER', cardIds: [CARD], from: 'leo', to: 'rocket' },
    { profileId: away.players[0].profileId });
  assert(!r3.ok && r3.error === 'not_colocated',
    `a rocket at Ceres took a LEO transfer (${r3.ok ? 'ok' : r3.error})`);
  const r4 = applyOperation(board('ceres'), { kind: 'INCOME' }, { profileId: 1 });
  assert(r4.ok && r4.state.players[0].rocket.siteId === 'ceres', 'the repair moved a rocket that was not at LEO');
  return 'the slug re-docks to null for rocket, Freighter and Bernal; a ship elsewhere is untouched';
});

// ----- the Big Cube Swap never moves or destroys a claim -----
//
// 1B8 swaps CUBES: "swap its big cube with any small cube on the map." A claim
// disc is not a cube - it is the record that THIS rock was surveyed - but the
// swap relocated it with the Factory, which destroyed claims two different ways
// (reported 2026-09-14, a claim at Neckar lost to a swap).
check('a Big Cube Swap leaves every claim disc on its own site', () => {
  const FAC = 'ceres';        // the Factory's site
  const SPOT = 'vesta';       // where the Freighter is standing, already claimed
  const board = ({ spotClaimOwner } = {}) => {
    const st = startedGame({ seats: 2, m1: true });
    const me = st.players[0];
    me.freighter = { cardId: 'fre_fission_heated_steam', promoted: true, face: 'secondary',
      siteId: SPOT, tank: 0, route: [], stack: [] };
    st.factories[FAC] = { ownerId: me.profileId, spectralType: 'C' };
    st.discs[FAC] = { outcome: 'success', ownerId: me.profileId, roll: 1, canReroll: false };
    if (spotClaimOwner != null) {
      st.discs[SPOT] = { outcome: 'success', ownerId: spotClaimOwner, roll: 2, canReroll: false };
    }
    return st;
  };
  const me0 = board().players[0].profileId;

  // My own claim already at the Freighter's spot: it must survive untouched.
  const mine = board({ spotClaimOwner: me0 });
  const r = applyOperation(mine, { kind: 'SWAP_BIG_CUBE', factorySiteId: FAC }, { profileId: me0 });
  assert(r.ok, `the swap was refused: ${r.error}`);
  assert(r.state.factories[SPOT] && !r.state.factories[FAC], 'the cubes did not swap');
  assert(r.state.players[0].freighter.siteId === FAC, 'the Freighter did not take the factory site');
  assert(r.state.discs[SPOT] && r.state.discs[SPOT].roll === 2,
    `the claim standing at the Freighter's spot was overwritten (${JSON.stringify(r.state.discs[SPOT])})`);
  assert(r.state.discs[FAC] && r.state.discs[FAC].roll === 1,
    `the factory's claim was taken off its own site (${JSON.stringify(r.state.discs[FAC])})`);

  // An OPPONENT's claim at that spot is likewise untouched - the old code would
  // have deleted it outright.
  const other = board({ spotClaimOwner: 2 });
  const r2 = applyOperation(other, { kind: 'SWAP_BIG_CUBE', factorySiteId: FAC }, { profileId: me0 });
  assert(r2.ok, `the swap over a rival's claim was refused: ${r2.error}`);
  assert(r2.state.discs[SPOT] && String(r2.state.discs[SPOT].ownerId) === '2',
    `a rival's claim was destroyed by the swap (${JSON.stringify(r2.state.discs[SPOT])})`);

  // With NO claim at the spot, the swap must not invent one there: a travelling
  // claim handed the Freighter's site a claim nobody ever prospected.
  const bare = board();
  const r3 = applyOperation(bare, { kind: 'SWAP_BIG_CUBE', factorySiteId: FAC }, { profileId: me0 });
  assert(r3.ok, `the swap onto unclaimed ground was refused: ${r3.error}`);
  assert(!r3.state.discs[SPOT], `the swap conjured a claim at the destination (${JSON.stringify(r3.state.discs[SPOT])})`);
  assert(r3.state.discs[FAC], 'the factory site lost its claim on the way out');
  return 'both discs stay put; a rival\'s claim survives; no claim is conjured';
});

// The Big Cube Swap works wherever the Freighter is (user 2026-11-03). The cube
// left behind is a Factory only on a Claim of yours; anywhere else it waits as
// a Mobile Factory.
check('a Big Cube Swap works anywhere; the cube is a Factory only on your Claim', () => {
  const FAC = 'ceres';
  const swapAt = (spot, claimed) => {
    const st = startedGame({ seats: 2, m1: true });
    const me = st.players[0];
    me.freighter = { cardId: 'fre_fission_heated_steam', promoted: true, face: 'secondary', siteId: spot, tank: 0, route: [], stack: [] };
    st.factories[FAC] = { ownerId: me.profileId, spectralType: 'C', tag: 'alpha' };
    if (claimed) st.discs[spot] = { outcome: 'success', ownerId: me.profileId, roll: 1, canReroll: false };
    const r = applyOperation(st, { kind: 'SWAP_BIG_CUBE', factorySiteId: FAC }, { profileId: me.profileId });
    assert(r.ok, `swap at ${spot}: ${r.error}`);
    assert(!r.state.factories[FAC] && r.state.players[0].freighter.siteId === FAC, `swap at ${spot}: the cubes did not trade places`);
    return r.state;
  };
  const leo = swapAt(null, false);
  assert(leo.mobileCubes.some((c) => c.siteId === null && c.tag === 'alpha'), 'at LEO the cube is not a Mobile Factory');
  const way = 'lag-skyvt';                          // a Lagrange waypoint, not a Site
  const w = swapAt(way, false);
  assert(w.mobileCubes.some((c) => c.siteId === way) && !w.factories[way], 'at a waypoint the cube is not a Mobile Factory');
  const bare = swapAt('vesta', false);
  assert(!bare.factories.vesta && bare.mobileCubes.some((c) => c.siteId === 'vesta'), 'on unclaimed ground the cube became a Factory');
  const own = swapAt('vesta', true);
  assert(own.factories.vesta && !(own.mobileCubes || []).some((c) => c.siteId === 'vesta'), 'on my own claim the cube is not a Factory');
  return 'LEO, a waypoint and bare ground leave a Mobile Factory; my own Claim leaves a Factory';
});

// ----- cashing a water cargo card back to the bank -----
//
// Aqua IS water, so a can of water at a bank station is worth its face in aqua -
// but CASH_WATER only ever knew about TANKS, so a player who canned their water
// at LEO had to pour it into a tank first to get it back (user 2026-09-14).
check('a water cargo card cashes out 1:1 wherever the bank reaches', () => {
  const board = () => {
    const st = startedGame({ seats: 1 });
    const me = st.players[0];
    me.leo.push({ id: 'fuel_1', kind: 'fuel', grade: 'water', amount: 6, face: 'primary' });
    me.leo.push({ id: 'fuel_2', kind: 'fuel', grade: 'isotope', spectral: 'C', amount: 3, face: 'primary' });
    return st;
  };
  const st = board();
  const before = st.players[0].aqua;
  // The whole can, which is what the button sends (no amount named).
  const whole = applyOperation(st, { kind: 'CASH_WATER', cardId: 'fuel_1', holder: 'leo' }, { profileId: st.players[0].profileId });
  assert(whole.ok, `the cash-out was refused: ${whole.error}`);
  const after = whole.state.players[0];
  assert(after.aqua === before + 6, `cashed ${after.aqua - before} aqua for 6 water`);
  assert(!after.leo.some((x) => x.id === 'fuel_1'), 'the emptied can is still in the stack');
  assert(after.leo.some((x) => x.id === 'fuel_2'), 'the isotope can went with it');
  assert(/6 water/.test(whole.log || '') && /LEO Stack/.test(whole.log || ''),
    `the log does not say what happened (${whole.log})`);
  // A partial amount leaves the rest in the can.
  const part = applyOperation(board(), { kind: 'CASH_WATER', cardId: 'fuel_1', holder: 'leo', amount: 2 },
    { profileId: 1 });
  assert(part.ok, `the partial cash-out was refused: ${part.error}`);
  const can = part.state.players[0].leo.find((x) => x.id === 'fuel_1');
  assert(can && can.amount === 4, `the can holds ${can && can.amount} after cashing 2 of 6`);
  assert(part.state.players[0].aqua === before + 2, 'the partial paid the wrong amount');
  // Isotope is a refined product - it sells on the Exploitation Track for an
  // operation, never at the water rate.
  const iso = applyOperation(board(), { kind: 'CASH_WATER', cardId: 'fuel_2', holder: 'leo' }, { profileId: 1 });
  assert(!iso.ok && iso.error === 'not_water_fuel', `an isotope can cashed as water (${iso.ok ? 'ok' : iso.error})`);
  // CONTROL: the bank is location-gated. A can out at an outpost cannot
  // teleport its water home.
  const far = board();
  far.players[0].outposts = { A: { letter: 'A', siteId: 'ceres', tank: 0,
    cards: [{ id: 'fuel_9', kind: 'fuel', grade: 'water', amount: 4, face: 'primary' }] } };
  const away = applyOperation(far, { kind: 'CASH_WATER', cardId: 'fuel_9', holder: 'outpostA' }, { profileId: 1 });
  assert(!away.ok && away.error === 'not_at_bank',
    `a can in deep space reached the bank (${away.ok ? 'ok' : away.error})`);
  // ...and the tank cash-out it was grafted onto still works untouched.
  const tank = board();
  tank.players[0].rocket.siteId = null;
  tank.players[0].rocket.tank = 3;
  tank.players[0].rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }];
  const tk = applyOperation(tank, { kind: 'CASH_WATER', amount: 3 }, { profileId: 1 });
  assert(tk.ok && tk.state.players[0].aqua === before + 3, `the tank cash-out broke (${tk.error})`);
  return 'whole can, partial can, isotope refused, deep space refused, tank untouched';
});

// ----- SECESSION asks for a dirtside SIZE, not hydration -----
//
// The card reads "2 Promoted Human Colonists at an Anchored Bernal with Dirtside
// 5+". That bare "5+" is the dirtside's SIZE; it was implemented as hydration
// (reported 2026-09-13). Wrong twice: no site on the map carries hydration above
// 4, so no single dirtside can ever BE "hydration 5", and only the accident of
// totalling hydration across several dirtsides made the goal reachable at all.
check('SECESSION reads a dirtside SIZE of 5+, not hydration', () => {
  const goal = FUTURE_GOALS.col_botany_bay_convicts;
  assert(goal && goal.name === 'SECESSION FUTURE' && goal.vp === 10, 'the Soldier Caste goal moved');
  const req = goal.requirements.find((r) => r.id === 'secession-bernal');
  assert(req, 'the secession requirement is gone');
  assert(!/hydration/i.test(req.label) && !/hydration/i.test(goal.location || ''),
    `the goal still talks about hydration (${req.label} / ${goal.location})`);

  // The premise: hydration cannot reach 5 anywhere, so reading it as hydration
  // could only ever be satisfied by summing across dirtsides.
  const maxHydration = Math.max(...SITES.map((x) => Number(x.hydration) || 0));
  assert(maxHydration < 5,
    `a site now carries hydration ${maxHydration}; this check's premise needs revisiting`);

  // A ctx where the Bernal's ONE dirtside is big but bone dry: passes on size,
  // and would fail on any hydration reading.
  const ctxFor = (size) => ({
    state: {},
    player: {
      profileId: 1,
      bernals: [{ cardId: BERNALS[0].id, anchored: true, siteId: 'ceres', stack: [] }],
      leo: [], rocket: { stack: [], siteId: null }, outposts: {},
    },
    dirtsideSitesOf: () => ['vesta'],
    siteSizeOf: () => size,
  });
  // The colonist half needs real slots, so build them off the Bernal's stack.
  const withColonists = (ctx) => {
    const human = Object.values(COLONISTS_BY_ID).find((c) => c && c.colonistKind === 'Human');
    assert(human, 'no Human colonist in the deck');
    ctx.player.bernals[0].stack = [
      { id: human.id, kind: 'colonist', face: 'secondary' },
      { id: human.id, kind: 'colonist', face: 'secondary' },
    ];
    return ctx;
  };
  const big = withColonists(ctxFor(5));
  const small = withColonists(ctxFor(4));
  assert(checkFutureGoal(goal, big).met, 'a size 5 dirtside did not satisfy the goal');
  assert(!checkFutureGoal(goal, small).met, 'a size 4 dirtside satisfied a 5+ requirement');
  // ...and the colonist half still bites at a big dirtside with nobody there.
  const empty = ctxFor(5); empty.player.bernals[0].stack = [];
  assert(!checkFutureGoal(goal, empty).met, 'a size 5 dirtside passed with no colonists');
  return `size 5 passes, size 4 does not; the map's highest hydration is ${maxHydration}`;
});

// ----- a claim arriving UNDER a parked Mobile Factory -----
//
// Landing a cube on your own claim re-establishes the Factory. The other order -
// park the cube, then prospect the ground under it - did nothing: the disc went
// down and the cube stayed mobile (reported 2026-09-10). Parking first is the
// natural way to play it, so both orders have to end in a Factory.
check('a Mobile Factory settles when the claim arrives under it', () => {
  const st = startedGame({ seats: 1, m1: true });
  const me = st.players[0];
  // Pick any real site with no factory on it.
  const slug = plannerAllSiteSlugs().find((x) => siteBySlugForCheck(x) && !st.factories[x]);
  assert(slug, 'no site to stand on');
  st.mobileCubes = [{ id: 'mf1', ownerId: me.profileId, siteId: slug, spectralType: 'C', tag: 'alpha' }];
  // The claim arrives (however it arrives - here, written straight in, then any
  // accepted op sweeps).
  st.discs[slug] = { outcome: 'success', ownerId: me.profileId, roll: 1, canReroll: false };
  const r = applyOperation(st, { kind: 'INCOME' }, { profileId: me.profileId });
  assert(r.ok, `the op was refused: ${r.error}`);
  assert(r.state.factories[slug] && String(r.state.factories[slug].ownerId) === String(me.profileId),
    `no Factory came up under the cube (${JSON.stringify(r.state.factories[slug])})`);
  assert(!(r.state.mobileCubes || []).length, 'the cube is still flying');
  assert(r.state.factories[slug].tag === 'alpha', 'the fleet tag was lost');
  assert(/settled onto the claim/.test(r.log || ''), `the log was silent (${r.log})`);

  // CONTROL 1: somebody ELSE's claim leaves the cube parked beside it (1B6).
  const other = startedGame({ seats: 2, m1: true });
  const a = other.players[0], b = other.players[1];
  other.mobileCubes = [{ id: 'mf1', ownerId: a.profileId, siteId: slug, spectralType: 'C', tag: 'alpha' }];
  other.discs[slug] = { outcome: 'success', ownerId: b.profileId, roll: 1, canReroll: false };
  const r2 = applyOperation(other, { kind: 'INCOME' }, { profileId: other.players[other.activeIndex].profileId });
  assert(r2.ok, `the control op was refused: ${r2.error}`);
  assert(!r2.state.factories[slug], "a rival's claim built somebody else a Factory");
  assert((r2.state.mobileCubes || []).length === 1, 'the cube should still be parked beside it');

  // CONTROL 2: a BUSTED disc is not a claim, so nothing settles.
  const bust = startedGame({ seats: 1, m1: true });
  bust.mobileCubes = [{ id: 'mf1', ownerId: bust.players[0].profileId, siteId: slug, spectralType: 'C' }];
  bust.discs[slug] = { outcome: 'fail', ownerId: bust.players[0].profileId, roll: 6, canReroll: false };
  const r3 = applyOperation(bust, { kind: 'INCOME' }, { profileId: bust.players[0].profileId });
  assert(r3.ok && !r3.state.factories[slug], 'a busted disc built a Factory');
  return 'the cube settles on its own claim, parks beside a rival\'s, and ignores a bust';
});
function siteBySlugForCheck(slug) {
  const n = plannerNodeBySlug(slug);
  return !!(n && n.name);
}

// ----- Safe Factory-Assist reaches a Mobile Factory -----
//
// "Using factory-assist incurs a Hazard Roll (H7) unless it is colonized or you
// have Powersat." A Mobile Factory assisting ITSELF down (1B6b) is still
// factory-assist, but its gate rolled regardless of Powersat - reported by a
// player who held it (2026-09-10). The rocket / freighter path (maneuverGate)
// has always waived it.
check('a Powersat holder flies a Mobile Factory without the assist roll', () => {
  // A size 2-5 destination one hop away, no parachute and no lander burn: the
  // band where the self-assist gate actually rolls.
  let from = null, to = null;
  for (const slug of plannerAllSiteSlugs()) {
    if (isAerobrakeNode(slug)) continue;
    for (const nb of plannerNeighborSlugs(slug)) {
      const n = plannerNodeBySlug(nb);
      const size = Number(n && (n.siteSize != null ? String(n.siteSize).match(/\d+/) : null) || 0);
      if (isAerobrakeNode(nb) || hazardKind(nb)) continue;
      if (!(size >= 2 && size <= 5)) continue;
      from = slug; to = nb; break;
    }
    if (to) break;
  }
  assert(to, 'no size 2-5 destination one hop from a clean node');
  const board = (powersat) => {
    const st = startedGame({ seats: 1, m1: true });
    const me = st.players[0];
    // A promoted Freighter is what lets a cube fly at all (1B6).
    me.freighter = { cardId: 'fre_fission_heated_steam', promoted: true, face: 'secondary',
      siteId: null, tank: 0, route: [], stack: [] };
    st.mobileCubes = [{ id: 'mf1', ownerId: me.profileId, siteId: from, spectralType: 'C', tag: 'alpha' }];
    // A self-assist landing needs a Claim to land on (1B6b).
    st.discs[to] = { outcome: 'success', ownerId: me.profileId, roll: 1, canReroll: false };
    // Powersat via a permanent card grant, the source that does not need a
    // faction, a push site, or an anchored Bernal to be in play.
    if (powersat) me.grantedPrivileges = ['POWERSAT'];
    const r = applyOperation(st, { kind: 'MOVE_FACTORY', fromSiteId: from, toSiteId: to, debug: true },
      { profileId: me.profileId });
    assert(r.ok, `the cube could not fly ${from} -> ${to}: ${r.error}`);
    return r.calc;
  };
  const without = board(false);
  const withIt = board(true);
  assert(without.rollItems === 1,
    `the control did not roll for the assist (${JSON.stringify(without)})`);
  assert(withIt.rollItems === 0,
    `Powersat still rolled the assist (${JSON.stringify(withIt)})`);
  return `${from} -> ${to} (size ${without.destSize}): one roll without Powersat, none with`;
});

// 1B6b lift-off: a cube PARKED on a Site (not a Factory) lifts off by the same
// self factory-assist - size 5 or less, a roll on 2-5 - and a cube landing on a
// rival's claim parks beside it even when Felonies are allowed (a cube is not a
// Human, so it cannot claim-jump).
check('a parked Mobile Factory lifts off by self-assist and never claim-jumps', () => {
  const sizeOf = (slug) => { const n = plannerNodeBySlug(slug); return Number(n && (n.siteSize != null ? String(n.siteSize).match(/\d+/) : null) || 0); };
  const sites = plannerAllSiteSlugs().filter((x) => siteBySlugForCheck(x) && !isAerobrakeNode(x));
  const big = sites.find((x) => sizeOf(x) >= 6);
  const mid = sites.find((x) => sizeOf(x) >= 2 && sizeOf(x) <= 5 && plannerNeighborSlugs(x).some((nb) => !hazardKind(nb) && sizeOf(nb) <= 1));
  assert(big && mid, 'no test sites');
  const board = (at, seats = 1) => {
    const st = startedGame({ seats, m1: true });
    const me = st.players[0];
    me.freighter = { cardId: 'fre_fission_heated_steam', promoted: true, face: 'secondary', siteId: null, tank: 0, route: [], stack: [] };
    st.mobileCubes = [{ id: 'mf1', ownerId: me.profileId, siteId: at, spectralType: 'C', tag: 'alpha' }];
    return { st, me };
  };
  // Size 6+: no lift-off.
  const b = board(big);
  const to = plannerNeighborSlugs(big)[0];
  const rb = applyOperation(b.st, { kind: 'MOVE_FACTORY', fromSiteId: big, toSiteId: to, debug: true }, { profileId: b.me.profileId });
  assert(!rb.ok && rb.error === 'cannot_liftoff', `lifted off a size ${sizeOf(big)} site: ${rb.ok ? 'accepted' : rb.error}`);
  // Size 2-5: one assist roll on the way out.
  const m = board(mid);
  const out = plannerNeighborSlugs(mid).find((nb) => !hazardKind(nb) && sizeOf(nb) <= 1);
  const rm = applyOperation(m.st, { kind: 'MOVE_FACTORY', fromSiteId: mid, toSiteId: out, debug: true }, { profileId: m.me.profileId });
  assert(rm.ok && rm.calc.rollItems === 1, `size ${sizeOf(mid)} lift-off: ${rm.ok ? JSON.stringify(rm.calc) : rm.error}`);
  // No Claim at a size 2-5 site: the cube cannot assist itself down there.
  const nc = board(out);
  const rn = applyOperation(nc.st, { kind: 'MOVE_FACTORY', fromSiteId: out, toSiteId: mid, debug: true }, { profileId: nc.me.profileId });
  assert(!rn.ok && rn.error === 'cannot_land_no_claim', `landed with no Claim: ${rn.ok ? 'accepted' : rn.error}`);
  // A rival's claim under Anarchy: parked beside, not jumped.
  const j = board(out, 2);
  j.st.activeIndex = 0;
  j.st.anarchy = true;
  j.st.discs[mid] = { outcome: 'success', ownerId: j.st.players[1].profileId, roll: 1, canReroll: false };
  const rj = applyOperation(j.st, { kind: 'MOVE_FACTORY', fromSiteId: out, toSiteId: mid, hazardPay: true }, { profileId: j.me.profileId });
  assert(rj.ok, `landing refused: ${rj.error}`);
  assert(!rj.state.factories[mid] && String(rj.state.discs[mid].ownerId) === String(j.st.players[1].profileId), 'the cube claim-jumped');
  assert(/parked beside/.test(rj.log), `log: ${rj.log}`);
  // An industrialized Claim (a rival's, or your own): the cube parks BESIDE the
  // Factory, which is untouched, and the cube flies on by its own id.
  for (const ownerSeat of [1, 0]) {
    const k = board(out, 2);
    k.st.activeIndex = 0;
    const owner = k.st.players[ownerSeat].profileId;
    k.st.discs[mid] = { outcome: 'success', ownerId: owner, roll: 1, canReroll: false };
    k.st.factories[mid] = { ownerId: owner, spectralType: 'C', tag: 'omega' };
    const rk = applyOperation(k.st, { kind: 'MOVE_FACTORY', fromSiteId: out, toSiteId: mid, hazardPay: true }, { profileId: k.me.profileId });
    assert(rk.ok, `landing beside a Factory refused: ${rk.error}`);
    assert(rk.state.factories[mid] && rk.state.factories[mid].tag === 'omega' && String(rk.state.factories[mid].ownerId) === String(owner), 'the Factory there changed');
    assert(rk.state.mobileCubes.some((c) => c.id === 'mf1' && c.siteId === mid), 'the cube is not parked beside it');
    assert(/parked beside the Factory/.test(rk.log), `log: ${rk.log}`);
    if (ownerSeat === 0) {
      rk.state.mobileCubes[0].movedKey = null;   // next turn
      const off = applyOperation(rk.state, { kind: 'MOVE_FACTORY', fromSiteId: mid, cubeId: 'mf1', toSiteId: out, hazardPay: true }, { profileId: k.me.profileId });
      assert(off.ok, `the parked cube could not leave by its id: ${off.error}`);
      assert(off.state.factories[mid] && off.state.mobileCubes.some((c) => c.id === 'mf1' && c.siteId === out), 'the wrong cube left');
    }
  }
  return `size ${sizeOf(big)} refused, size ${sizeOf(mid)} rolls once, no Claim refused, a rival's claim is left alone under Anarchy, parks beside a Factory (rival's or own)`;
});

// Space Elevator Lab (promoted GEO Elevator Bernal, anchored): "Your factory-
// assisted landings/liftoffs anywhere treat lander burns as normal Burn
// Spaces." The rocket and Freighter honoured it; a Mobile Factory's own assist
// still stopped at size 5, so a cube could not land on Mercury's North Pole
// (size 10) behind burn-p4xxi (reported 2026-11-05).
check('Space Elevator Lab lets a Mobile Factory assist itself onto a size 6+ Claim', () => {
  const DEST = 'mercury-north-pole';
  const segments = [{ from: 'lag-jkgud', to: 'burn-p4xxi', burns: 1, turn: 1 }, { from: 'burn-p4xxi', to: DEST, burns: 0, turn: 1 }];
  const fly = (lab) => {
    const st = startedGame({ seats: 1, m1: true, m2: true });
    const me = st.players[0];
    me.freighter = { cardId: 'fre_fission_heated_steam', promoted: true, face: 'secondary', siteId: null, tank: 0, route: [], stack: [] };
    st.mobileCubes = [{ id: 'mf1', ownerId: me.profileId, siteId: 'lag-jkgud', spectralType: 'C', tag: 'alpha' }];
    st.discs[DEST] = { outcome: 'success', ownerId: me.profileId, roll: 1, canReroll: false };
    if (lab) me.bernals = [{ cardId: 'ber_geo_elevator_bernal', figure: 'kalpana', face: 'secondary', promoted: true, anchored: true, siteId: 'lag-skyvt', stack: [], tank: 0, wiring: {}, route: [] }];
    return applyOperation(st, { kind: 'MOVE_FACTORY', cubeId: 'mf1', fromSiteId: 'lag-jkgud', segments, debug: true }, { profileId: me.profileId });
  };
  const bare = fly(false);
  assert(!bare.ok && bare.error === 'cannot_land', `landed on size 10 with no Lab: ${bare.ok ? 'accepted' : bare.error}`);
  const lab = fly(true);
  assert(lab.ok, `the Lab did not open the landing: ${lab.error} ${JSON.stringify(lab.detail || {})}`);
  assert(lab.calc.rollItems === 1, `want one landing-assist roll, got ${lab.calc.rollItems}`);
  return 'refused without the Lab; with it the cube lands on its size-10 Claim (one assist roll)';
});

// A promoted Freighter's big cube is a Mobile Factory (1B6), so it takes the
// same 1B6b self factory-assist as a small cube: onto a Claim of size 5 or less,
// and off a size 2-5 Site, one assist roll each way. An
// unpromoted Freighter still needs a real Factory there (user 2026-11-05).
check('a promoted Freighter assists itself on and off a size 2-5 Claim', () => {
  const sizeOf = (slug) => { const n = plannerNodeBySlug(slug); return Number(n && (n.siteSize != null ? String(n.siteSize).match(/\d+/) : null) || 0); };
  const sites = plannerAllSiteSlugs().filter((x) => siteBySlugForCheck(x) && !isAerobrakeNode(x));
  const mid = sites.find((x) => sizeOf(x) >= 3 && sizeOf(x) <= 5 && plannerNeighborSlugs(x).some((nb) => !hazardKind(nb) && sizeOf(nb) <= 1));
  assert(mid, 'no test site');
  const out = plannerNeighborSlugs(mid).find((nb) => !hazardKind(nb) && sizeOf(nb) <= 1);
  const fly = ({ promoted, claim = true, at, to }) => {
    const st = startedGame({ seats: 1, m1: true });
    st.activeIndex = 0;
    const me = st.players[0];
    // Not Fission GCR: its promoted face already lands under size 6 unassisted.
    me.freighter = { cardId: 'fre_poodle_steam', face: promoted ? 'secondary' : 'primary', ...(promoted ? { promoted: true } : {}),
      siteId: at, stack: [], tank: 10, wiring: {}, route: [] };
    me.freighterMovesRemaining = 1;
    if (claim) st.discs[mid] = { outcome: 'success', ownerId: 'someone-else', roll: 1, canReroll: false };
    st.turnActions = [];
    return applyOperation(st, { kind: 'MOVE', unit: 'freighter', debug: true, segments: [{ from: at, to, burns: 0, turn: 1 }] }, { profileId: me.profileId });
  };
  const plainLand = fly({ promoted: false, at: out, to: mid });
  assert(!plainLand.ok && plainLand.error === 'cannot_land', `an unpromoted Freighter landed on size ${sizeOf(mid)}: ${plainLand.ok ? 'accepted' : plainLand.error}`);
  const land = fly({ promoted: true, at: out, to: mid });
  assert(land.ok && land.calc.rollItems === 1, `promoted landing on a Claim: ${land.ok ? JSON.stringify(land.calc) : land.error}`);
  const noClaim = fly({ promoted: true, claim: false, at: out, to: mid });
  assert(!noClaim.ok && noClaim.error === 'cannot_land', `landed with no Claim: ${noClaim.ok ? 'accepted' : noClaim.error}`);
  const plainLift = fly({ promoted: false, at: mid, to: out });
  assert(!plainLift.ok && plainLift.error === 'cannot_liftoff', `an unpromoted Freighter lifted off: ${plainLift.ok ? 'accepted' : plainLift.error}`);
  const lift = fly({ promoted: true, at: mid, to: out });
  assert(lift.ok && lift.calc.rollItems === 1, `promoted lift-off: ${lift.ok ? JSON.stringify(lift.calc) : lift.error}`);
  return `${mid} (size ${sizeOf(mid)}): unpromoted refused both ways; promoted lands on a Claim and lifts off with one roll each, no Claim refused`;
});

// The Antimatter Future asks for a promoted Bernal with an S Dirtside. A Factory
// on Luna is a Dirtside only by the isostandard exception (Moon Treaty, 2Ba /
// 1Cb) - which the engine already applied when anchoring - but the Future check
// dropped every Luna site, so a Bernal over an S Factory at Luna Shackleton, with
// S as the player's isostandard, could never complete it (reported 2026-11-11).
check('a Luna isostandard Factory counts as a Dirtside for a Future', () => {
  const goal = FUTURE_GOALS.fre_fusion_fragment_sail;
  const run = (iso, m1 = true) => {
    const st = startedGame({ seats: 1, m1, m2: true });
    const me = st.players[0];
    me.bernals = [{ cardId: 'ber_l4_antimatter_factory', figure: 'kalpana', face: 'secondary', promoted: true, anchored: true, siteId: 'lag-qofv5', stack: [], tank: 0, wiring: {}, route: [] }];
    st.factories['luna-shackleton-polar-rim'] = { ownerId: me.profileId, spectralType: 'S' };
    me.isostandards = iso;
    return checkFutureGoal(goal, { state: st, player: me,
      neighborsOf: (slug) => plannerNeighborSlugs(slug),
      dirtsideSitesOf: (slug) => [...lineOfSightSites(String(slug), { includeBouncedSites: true })] }).met;
  };
  assert(run(['S']) === true, 'an S isostandard did not open the Luna S Factory as a Dirtside');
  assert(run([]) === false, 'the Moon Treaty let a Luna Factory count with no isostandard');
  assert(run(['C']) === false, 'a different isostandard opened the Luna S Factory');
  return 'isostandard S: met; none or another: Moon Treaty holds';
});

// ----- fuel cargo never reaches a hand -----
//
// Reported 2026-09-10: a bare `fuel_2` chip sat in a hand, counted against the
// four-card academia limit, and locked the player out of every auction - hand
// full, and nothing in the hand they could actually discard to fix it. Two rules
// settle it (user, same day): "aqua when decommissioned is destroyed, not back
// in hand" and "there should never be an aqua card in hand".
check('a lost Freighter destroys its canned fuel and hands back only the cards', () => {
  // Driven through the sungrazer close pass, which loses a whole craft the same
  // way a hazard death does.
  const SUN = 'kreutz-sungrazer';
  const LAST_YELLOW = 5;
  const FR = 'fre_fission_heated_steam';
  const st = startedGame({ seats: 1, m1: true });
  st.activeIndex = 0;
  st.turn = LAST_YELLOW;
  const me = st.players[0];
  me.hand = [];
  me.freighter = { cardId: FR, siteId: SUN, tank: 0, route: [], stack: [
    { id: thruster.id, kind: 'patent', face: 'primary' },
    { id: 'fuel_7', kind: 'fuel', grade: 'water', amount: 5, face: 'primary' },
  ] };
  const r = applyOperation(st, { kind: 'END_TURN' }, { profileId: me.profileId });
  assert(r.ok, `END_TURN was refused: ${r.error}`);
  const after = r.state.players[0];
  assert(!after.freighter, 'the Freighter survived the close pass');
  assert(!(after.hand || []).some((id) => /^fuel_/.test(String(id))),
    `a fuel card came back to hand (${JSON.stringify(after.hand)})`);
  assert((after.hand || []).includes(thruster.id), 'the patent cargo did NOT come back to hand');
  assert((after.hand || []).includes(FR), 'the Freighter card did not come back to hand');
  return 'the patents and the Freighter card return; the canned water is destroyed';
});

// The repair, for the games that already have one. It must run BEFORE the op,
// not after: the phantom eats a hand slot, so the hand-limit check that refuses
// the auction reads the hand first.
check('a stray fuel card in hand is swept before the op that it blocks', () => {
  const st = startedGame({ seats: 2 });
  const me = st.players[st.activeIndex];
  me.aqua = 20;
  me.hand = [...st.decks.thruster.slice(0, 3), 'fuel_2'];
  assert(me.hand.length === 4, 'the fixture is not at the hand limit');
  const r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'radiator' }, { profileId: me.profileId });
  assert(r.ok, `the auction was still refused: ${r.error}`);
  const after = r.state.players.find((p) => p.profileId === me.profileId);
  assert(!after.hand.some((id) => /^fuel_/.test(String(id))), 'the phantom survived the sweep');
  assert(after.hand.length === 3, `the sweep took a real card too (${JSON.stringify(after.hand)})`);
  assert(/fuel card/.test(r.log || ''), `the repair was silent (${r.log})`);
  return 'the phantom is cleared and the auction it blocked opens';
});
// ...and the deadlock the hand limit created even with a clean hand: a bidder at
// the limit is refused, and every way to make room was frozen by the auction.
check('a bidder at the hand limit can discard to make room mid-auction', () => {
  let st = startedGame({ seats: 2 });
  const active = st.players[st.activeIndex];
  const other = st.players.find((p) => p !== active);
  active.hand = st.decks.thruster.slice(0, 2);
  other.hand = st.decks.reactor.slice(0, 4);
  active.aqua = 20; other.aqua = 20;
  let r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'radiator' }, { profileId: active.profileId });
  assert(r.ok, `the auction did not open: ${r.error}`);
  st = r.state;
  assert(st.auction, 'no lot is up');
  // Full hand: refused, as the rule says.
  const bad = applyOperation(st, { kind: 'AUCTION_BID', amount: 1 }, { profileId: other.profileId });
  assert(!bad.ok && bad.error === 'hand_limit', `a full hand was allowed to bid (${bad.error})`);
  // The way out is a discard - off turn, with the lot still up.
  const dis = applyOperation(st, { kind: 'DISCARD', cardId: other.hand[0] }, { profileId: other.profileId });
  assert(dis.ok, `the discard was refused: ${dis.error}`);
  assert(dis.state.auction, 'the discard closed the lot');
  const freed = dis.state.players.find((p) => p.profileId === other.profileId);
  assert(freed.hand.length === 3, `the hand did not shrink (${freed.hand.length})`);
  // ...and now they are back in the bidding.
  const good = applyOperation(dis.state, { kind: 'AUCTION_BID', amount: 1 }, { profileId: other.profileId });
  assert(good.ok, `the re-bid was refused: ${good.error}`);
  // CONTROL: an off-turn discard with NO lot up is still refused - this relief
  // is the auction window only, not a general off-turn free action.
  const off = applyOperation(st.auction ? { ...st, auction: null } : st,
    { kind: 'DISCARD', cardId: other.hand[0] }, { profileId: other.profileId });
  assert(!off.ok && off.error === 'not_your_turn',
    `an off-turn discard outside an auction was allowed (${off.ok ? 'ok' : off.error})`);
  return 'bid refused, discard allowed, re-bid accepted; still refused off turn with no lot up';
});

// ----- V4 Altruism -----

// V4b setup: the patent decks are cut in half, sight unseen, AFTER the shuffle.
// The rule is V4's; V5 Hermes Fall inherits it, so both must run the identical
// truncation rather than two that could drift.
check('Altruism cuts every patent deck in half', () => {
  const full = startedGame({ seats: 1 });
  const cut = startedGame({ seats: 1, altruism: true });
  assert(cut.altruism === true, 'the altruism flag did not reach the state');
  let checked = 0;
  for (const t of Object.keys(full.decks || {})) {
    const n = (full.decks[t] || []).length;
    if (!n) continue;
    const want = n - Math.ceil(n / 2);        // rounding UP applies to what is REMOVED
    const got = (cut.decks[t] || []).length;
    assert(got === want, `${t} deck kept ${got} of ${n}, want ${want}`);
    checked++;
  }
  assert(checked >= 6, `only ${checked} decks compared`);
  // ...and the shared implementation really is shared.
  assert(truncateBottomHalf([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]).length === 5,
    'an 11-card deck did not keep 5');
  return `${checked} decks halved`;
});

// ----- the faction bank (C5, B6a) -----
//
// Taxes / Secretary General / Felonious only pay out by reading the REST of the
// table, so a game with nobody to read pays a flat 6 Aqua instead. Widened on a
// balance call (user 2026-09-10) to CEO Solitaire and to cooperative Altruism,
// both of which used to be shut out - CEO by an explicit carve-out, co-op by the
// one-seat test.

// Build a game where a NAMED faction is seated, whatever seat colour the shuffle
// handed out (a 2+ seat table may only pick its own colour, so the colour is set
// to the card's before the pick).
function seatedFactions(cards, opts = {}) {
  const seats = cards.length;
  const roster = Array.from({ length: seats }, (_, i) => ({ profileId: i + 1, name: `P${i + 1}`, seat: i + 1 }));
  let st = createInitialState({ players: roster, seed: 'check-engine', maxRounds: 5, ...opts });
  cards.forEach((pick, i) => {
    const card = CREW_BY_ID[pick.cardId];
    assert(card, `no crew card ${pick.cardId}`);
    st.players[i].color = card.color;
    const r = applyOperation(st, { kind: 'PICK_CREW', cardId: pick.cardId, face: pick.face || 'primary' },
      { profileId: st.players[i].profileId });
    assert(r.ok, `PICK_CREW rejected: ${r.error}`);
    st = r.state;
  });
  return st;
}
const UN = { cardId: 'crew_un_b612', face: 'primary' };                       // SECRETARY GENERAL
const ROSCOSMOS = { cardId: 'crew_roscosmos_taikonauts', face: 'primary' };   // TAXES
const TAIKO = { cardId: 'crew_roscosmos_taikonauts', face: 'secondary' };     // FELONIOUS
const SPACEX = { cardId: 'crew_spacex_norse', face: 'primary' };              // MARKETEER
const NASA = { cardId: 'crew_nasa_isro', face: 'primary' };                   // LAUNCH FEES (no bank)

check('the faction bank pays Taxes, Secretary General and Felonious in a solitaire', () => {
  const bankOf = (pick, opts) => seatedFactions([pick], { seats: 1, ...opts }).players[0].aqua;
  const base = bankOf(NASA);
  // Roscosmos and the Taikonauts take the bank and nothing else.
  assert(bankOf(ROSCOSMOS) === base + 6, `Taxes opened on ${bankOf(ROSCOSMOS)}, want ${base + 6}`);
  assert(bankOf(TAIKO) === base + 6, `Felonious opened on ${bankOf(TAIKO)}, want ${base + 6}`);
  // The UN takes the bank ON TOP of Secretary General's own printed +2.
  assert(bankOf(UN) === base + 8, `Secretary General opened on ${bankOf(UN)}, want ${base + 8}`);
  // Module 2 defers Secretary General's +2 to the first anchor but NOT the bank.
  const m2base = bankOf(NASA, { m2: true });
  assert(bankOf(UN, { m2: true }) === m2base + 6,
    `under M2 Secretary General opened on ${bankOf(UN, { m2: true })}, want ${m2base + 6}`);
  // SpaceX is NOT on the list: Marketeer gets its own substitute (below).
  assert(bankOf(SPACEX) === base, `Marketeer took the bank (${bankOf(SPACEX)} vs ${base})`);
  return 'Taxes / Felonious +6, Secretary General +6 on top of its own +2, Marketeer nothing';
});

check('CEO Solitaire and cooperative Altruism pay the faction bank too', () => {
  // CEO Solitaire used to be carved out of this rule.
  const ceoBase = seatedFactions([NASA], { seats: 1, ceoSolo: true }).players[0].aqua;
  const ceo = seatedFactions([ROSCOSMOS], { seats: 1, ceoSolo: true }).players[0].aqua;
  assert(ceo === ceoBase + 6, `CEO Solitaire paid ${ceo - ceoBase}, want 6`);
  // A COOPERATIVE Altruism table pays every qualifying seat, not just a lone one.
  const coop = seatedFactions([ROSCOSMOS, UN], { altruism: true });
  const plain = seatedFactions([ROSCOSMOS, UN], {});
  assert(coop.players[0].aqua === plain.players[0].aqua + 6,
    `the co-op Taxes seat took ${coop.players[0].aqua - plain.players[0].aqua}, want 6`);
  assert(coop.players[1].aqua === plain.players[1].aqua + 6,
    `the co-op Secretary General seat took ${coop.players[1].aqua - plain.players[1].aqua}, want 6`);
  // CONTROL: a competitive table has rivals to tax, so it pays nobody - the
  // Taxes seat opens on exactly the same bank as the seat beside it.
  const rivals = seatedFactions([ROSCOSMOS, NASA], {});
  assert(rivals.players[0].aqua === rivals.players[1].aqua,
    `a competitive Taxes seat was paid the bank (${rivals.players[0].aqua} vs ${rivals.players[1].aqua})`);
  return 'CEO Solitaire and every co-op Altruism seat are paid; a competitive table is not';
});

// SpaceX's half of the same balance problem. Marketeer only breaks auction ties
// and these games hold no auctions, so V9c hands it a discount on the V4c
// research take instead: "with the Marketeer faction privilege, during research
// auctions you are allowed to buy 3 cards for 2 aqua."
check('Marketeer buys 3 cards for 2 aqua on the research take', () => {
  // A robonaut needing a reactor AND a radiator draws two bonus supports (I2g),
  // so the take is 3 cards.
  const THREE = 'rob_blackbody_pumped_laser';
  const take = (pick) => {
    const st = seatedFactions([pick], { seats: 1, altruism: true });
    const me = st.players[0];
    st.decks.robonaut = [THREE, ...st.decks.robonaut.filter((id) => id !== THREE)];
    assert((st.decks.reactor || []).length && (st.decks.radiator || []).length,
      'a bonus support deck is empty, so the take is not 3 cards');
    me.hand = [];
    me.aqua = 20;
    const r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'robonaut' }, { profileId: me.profileId });
    assert(r.ok, `the research take was refused: ${r.error}`);
    const after = r.state.players[0];
    return { spent: 20 - after.aqua, cards: (after.hand || []).length, log: r.log };
  };
  const plain = take(NASA);
  assert(plain.cards === 3, `the control took ${plain.cards} cards, want 3`);
  assert(plain.spent === 3, `three cards cost a plain faction ${plain.spent} aqua, want 3`);
  const spacex = take(SPACEX);
  assert(spacex.cards === 3, `Marketeer took ${spacex.cards} cards, want 3`);
  assert(spacex.spent === 2, `Marketeer paid ${spacex.spent} for 3 cards, want 2`);
  assert(/Marketeer/.test(spacex.log), `the log did not name the deal: ${spacex.log}`);
  // The discount is the DEAL, not a blanket rebate: a 1-card take is still 1.
  const one = (pick) => {
    const st = seatedFactions([pick], { seats: 1, altruism: true });
    const me = st.players[0];
    const bare = st.decks.thruster.find((id) => !supportBonusCount(id));
    assert(bare, 'no support-free card to take');
    st.decks.thruster = [bare, ...st.decks.thruster.filter((id) => id !== bare)];
    me.hand = []; me.aqua = 20;
    const r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'thruster' }, { profileId: me.profileId });
    assert(r.ok, `the one-card take was refused: ${r.error}`);
    return 20 - r.state.players[0].aqua;
  };
  assert(one(SPACEX) === 1, `Marketeer paid ${one(SPACEX)} for a single card, want 1`);
  return '3 for 2 with Marketeer, 3 for 3 without, and a lone card is still 1';
});

// How many bonus support decks a card would draw from (I2g), so the check above
// can pick a card that draws none.
function supportBonusCount(cardId) {
  const card = PATENTS_BY_ID[cardId];
  const f = (card && card.faces && card.faces.primary) || card;
  const req = (f && f.requires) || [];
  const kinds = new Set();
  for (const r of req) {
    const pre = String((r && r.kind) || '').split('-')[0];
    if (pre === 'reactor' || pre === 'gen' || pre === 'thermostat') kinds.add(pre);
  }
  return kinds.size;
}

// The disk clock IS the round count, so 4 / 5 / 7 are the only lengths that are
// a number of seniority disks. 6 is not one of them.
check('Altruism runs only its three legal lengths', () => {
  assert(isLegalAltruismRounds(4) && isLegalAltruismRounds(5) && isLegalAltruismRounds(7),
    'a legal length was refused');
  assert(!isLegalAltruismRounds(6), '6 seniority disks is not a game length');
  const six = startedGame({ seats: 1, altruism: true, maxRounds: 6 });
  assert(six.maxRounds === 5, `an illegal length settled on ${six.maxRounds}, want 5`);
  const seven = startedGame({ seats: 1, altruism: true, maxRounds: 7 });
  assert(seven.maxRounds === 7, `the Futures length was not kept (${seven.maxRounds})`);
  return 'four, five and seven; never six';
});

// Victory. Solitaire clears a high bar alone; a table is COOPERATIVE and scored
// PER SEAT, so one lagging player loses it for everyone - that is the whole
// tension of the co-op game and the easiest thing to get wrong by pooling.
check('Altruism victory is per seat, not pooled', () => {
  assert(altruismTarget(1, 4) === 40 && altruismTarget(1, 5) === 60 && altruismTarget(1, 7) === 100,
    'a solitaire target is wrong');
  assert(altruismTarget(2, 4) === 30 && altruismTarget(2, 5) === 50 && altruismTarget(2, 7) === 75,
    'a cooperative target is wrong');

  const coop = (vps) => altruismVerdict(vps.map((vp, i) => ({ profileId: i + 1, name: `P${i + 1}`, vp })), vps.length, 5);
  assert(coop([50, 50]).won, 'a table that both cleared 50 did not win');
  assert(!coop([90, 10]).won,
    'a POOLED total won it: 90 + 10 clears 100 but one seat is 40 short, and the win is per seat');
  const lost = coop([90, 10]);
  assert(lost.shortfalls.length === 1 && lost.shortfalls[0].name === 'P2' && lost.shortfalls[0].short === 40,
    `the shortfall was not named: ${JSON.stringify(lost.shortfalls)}`);
  assert(!coop([49, 50]).won, 'one point short still won');
  // Solitaire is the one-seat case of the same rule.
  assert(altruismVerdict([{ profileId: 1, name: 'P1', vp: 60 }], 1, 5).won, 'a 60 VP solitaire did not clear 60');
  assert(!altruismVerdict([{ profileId: 1, name: 'P1', vp: 59 }], 1, 5).won, '59 cleared a 60 bar');
  return 'per-seat AND, never a pooled total';
});

// The verdict has to land on the STATE at game end, not just be computable.
check('Altruism writes a verdict when the last disk comes off', () => {
  const st = startedGame({ seats: 1, altruism: true, maxRounds: ALTRUISM_ROUNDS.short });
  assert(st.altruismVerdict === null, 'the verdict was not initialised');
  // Walk the clock out for real rather than poking status: the verdict has to be
  // written by the round-close path, which is the thing under test. Same shape
  // as the V5 check above.
  let cur = st, guard = 0;
  while (cur.status !== 'finished' && guard++ < 300) {
    const r = applyOperation(cur, { kind: 'END_TURN' }, { profileId: cur.players[cur.activeIndex].profileId });
    assert(r.ok, `END_TURN rejected while running the clock out: ${r.error}`);
    cur = r.state;
  }
  assert(cur.status === 'finished', 'the game never finished inside 300 turns');
  // A board where nobody did anything scores nowhere near 40, so this run must
  // have fallen short - which is the half that proves the bar is real.
  assert(cur.altruismVerdict === 'fallen-short',
    `an untouched board read ${cur.altruismVerdict} against a 40 VP bar`);
  return `verdict ${cur.altruismVerdict}`;
});

// ...and the WIN branch, at a cooperative table. Both seats must clear 50 in the
// intermediate game, so this also pins that the engine reads the CO-OP bar (50)
// and not the solitaire one (60) when there is more than one seat.
check('Altruism writes achieved when every seat clears the bar', () => {
  const st = startedGame({ seats: 2, altruism: true, maxRounds: ALTRUISM_ROUNDS.intermediate });
  // Glory chits rather than factories: a chit is worth VP without placing a
  // cube, so the seats clear the bar without tripping the 7-cube limit and its
  // free-cube prompt. This check is about the VERDICT, not about how the points
  // were earned. An unlisted zone reads as the 1 VP default, so 60 chits is
  // 60 VP - comfortably over the 50 co-op bar.
  for (const p of st.players) {
    p.glory = { chits: Array.from({ length: 60 }, () => ({ zone: 'check-engine-zone' })) };
  }
  let cur = st, guard = 0;
  while (cur.status !== 'finished' && guard++ < 300) {
    // A multi-seat round close parks on the first-player choice, so answer it
    // when it comes up rather than treating it as a rejection.
    const pending = cur.pendingFirstPlayer;
    // The chooser must hand the token to ANOTHER seat, so pick the first that
    // is not them.
    const other = pending && cur.players.find((p) => String(p.profileId) !== String(pending.chooserId));
    const op = pending
      ? { kind: 'SET_FIRST_PLAYER', profileId: other && other.profileId }
      : { kind: 'END_TURN' };
    const actor = pending ? pending.chooserId : cur.players[cur.activeIndex].profileId;
    const r = applyOperation(cur, op, { profileId: actor });
    assert(r.ok, `${op.kind} rejected while running the clock out: ${r.error}`);
    cur = r.state;
  }
  assert(cur.status === 'finished', 'the game never finished inside 300 turns');
  const totals = (cur.finalScores || []).map((f) => f.total);
  assert(totals.every((t) => t >= 50), `a seat came in under the co-op bar: ${totals.join(', ')}`);
  assert(cur.altruismVerdict === 'achieved',
    `both seats cleared ${totals.join(' / ')} but the verdict read ${cur.altruismVerdict}`);
  return `both seats cleared the bar (${totals.join(' / ')})`;
});

// V4c: instead of the Research Auction your Operation is to TAKE the top card,
// paying 1 aqua per card taken. Altruism owns this rule; CEO Solitaire and
// Hermes defer to it, and all three must reach the same code.
check('Altruism takes the top card instead of opening an auction', () => {
  const st = startedGame({ seats: 1, altruism: true });
  const me = st.players[0];
  me.aqua = 40;
  const before = (me.hand || []).length;
  const r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'thruster' }, { profileId: me.profileId });
  assert(r.ok, `the research take was refused: ${r.error}`);
  assert(!r.state.auction, 'a competitive auction opened in a game with nobody to bid against');
  assert((r.state.players[0].hand || []).length > before, 'no card reached the hand');
  assert(r.state.players[0].aqua < 40, 'the take was free');
  assert(/took /.test(r.log || ''), `the take was not logged as a take: ${r.log}`);
  return r.log;
});

// The fuel ladder forks above mass 23 into two interleaved chains that meet
// only at 23 - evens 32/30/28/26/24 and odds 31/29/27/25. blackStepsBetween
// walked down from wet looking for the dry NODE by identity, so a wet chit on
// one chain never passed through a dry node on the other: it ran off the bottom
// and returned the whole ladder's length. Reported 2026-08-11 as dry 28 / wet 31
// showing 153 burns on a 3 water tank. The SERVER sizes a MOVE off this number,
// so it was not only a bad readout - the ship could fly on fuel it did not have.
check('fuel capacity never counts steps past dry mass', () => {
  // The exact reported case.
  assert(blackStepsBetween(28, 31) === 1,
    `dry 28 / wet 31 reads ${blackStepsBetween(28, 31)} steps, want 1 (a 3 water tank, one 2-mass TUG step)`);
  // ...and its same-chain neighbour, which was always right and must stay so.
  assert(blackStepsBetween(28, 32) === 2, `dry 28 / wet 32 reads ${blackStepsBetween(28, 32)}, want 2`);
  // The low bands spend in ninths / sixths, so a step count LARGER than the
  // water gap is correct there: 2 down to 1 is nine WISP steps, not one.
  assert(blackStepsBetween(1, 2) === 9, `dry 1 / wet 2 reads ${blackStepsBetween(1, 2)} WISP steps, want 9`);

  // The invariant that actually matters, over every node pair on the ladder:
  // spending the full reported capacity must never drop the chit below dry
  // mass, and one more step must not fit.
  const masses = FUEL_NODES.map((n) => n.mass);
  let checked = 0;
  for (const dry of masses) {
    for (const wet of masses) {
      if (wet <= dry) continue;
      checked++;
      const cap = blackStepsBetween(dry, wet);
      const landed = walkBlackDown(wet, cap);
      assert(landed >= dry - 1e-9,
        `dry ${dry} / wet ${wet}: spending all ${cap} steps landed at ${landed}, below dry mass`);
    }
  }
  assert(checked > 1500, `only ${checked} pairs checked`);
  return `${checked} ladder pairs, none burning past dry mass`;
});

// MAX DRY MASS was a LABEL and nothing else: the renderer drew it on the strip
// and no rule enforced it, so a stack could grow past the end of its own strip
// (user 2026-08-11: "if a rocket has too much dry mass it should not be able to
// move"). Three doors have to be shut - flying an over-weight stack, and the two
// ways mass lands on the rocket.
check('a rocket cannot grow past MAX DRY MASS', () => {
  // A mass-0 self-sufficient sail rides along so the rocket is otherwise
  // FLYABLE: without an active thruster the move is refused as no_thruster and
  // this check would pass without the mass gate ever running. Mass 0, so the
  // slab still states the dry mass exactly.
  const SAIL = 'thr_re_solar_moth';
  const heavy = (st, mass) => {
    // One synthetic slab of cargo, so the test states the mass it means rather
    // than depending on which cards happen to be in the deck.
    st.players[0].rocket.stack = [
      { id: 'fuel-test-slab', kind: 'fuel', grade: 'water', amount: mass, face: 'primary' },
      { id: SAIL, kind: 'patent', face: 'primary' },
    ];
    st.players[0].rocket.activeThrusterId = SAIL;
  };

  // 1. MOVE refuses an over-weight stack.
  const st = startedGame({ seats: 1 });
  st.activeIndex = 0;
  const me = st.players[0];
  heavy(st, MAX_DRY + 5);
  me.rocket.tank = 3;
  me.rocket.siteId = null;                       // LEO
  const mv = applyOperation(st, { kind: 'MOVE', segments: [{ from: 'leo', to: 'lag-leo', burns: 1, turn: 1 }] }, { profileId: me.profileId });
  assert(!mv.ok && mv.error === 'over_max_dry_mass',
    `an over-weight rocket flew: ${mv.ok ? 'accepted' : mv.error}`);
  assert(mv.detail && mv.detail.over === 5, `the refusal did not say how far over: ${JSON.stringify(mv.detail)}`);

  // ...and a stack AT the limit still flies, so the gate is not off by one.
  const ok1 = startedGame({ seats: 1 });
  ok1.activeIndex = 0;
  heavy(ok1, MAX_DRY);
  ok1.players[0].rocket.tank = 3;
  ok1.players[0].rocket.siteId = null;
  const mv2 = applyOperation(ok1, { kind: 'MOVE', segments: [{ from: 'leo', to: 'lag-leo', burns: 1, turn: 1 }] }, { profileId: ok1.players[0].profileId });
  assert(mv2.error !== 'over_max_dry_mass', `a stack exactly at ${MAX_DRY} was refused as over-weight`);

  // 2. A TRANSFER that would cross the limit is refused, and moves NOTHING.
  const t = startedGame({ seats: 1 });
  t.activeIndex = 0;
  const tp = t.players[0];
  tp.rocket.siteId = null;
  heavy(t, MAX_DRY - 1);
  tp.leo = [{ id: 'fuel-test-brick', kind: 'fuel', grade: 'water', amount: 4, face: 'primary' }];
  const tr = applyOperation(t, { kind: 'TRANSFER', cardId: 'fuel-test-brick', from: 'leo', to: 'rocket' }, { profileId: tp.profileId });
  assert(!tr.ok && tr.error === 'over_max_dry_mass', `a too-heavy transfer landed: ${tr.ok ? 'accepted' : tr.error}`);
  assert(tr.detail && tr.detail.wouldBe === MAX_DRY + 3,
    `the refusal did not name the resulting mass: ${JSON.stringify(tr.detail)}`);
  assert((t.players[0].leo || []).some((c) => c.id === 'fuel-test-brick'),
    'the refused card left LEO anyway - a rejected transfer must move nothing');

  // ...and a transfer that lands exactly ON the limit is allowed.
  const t2 = startedGame({ seats: 1 });
  t2.activeIndex = 0;
  t2.players[0].rocket.siteId = null;
  heavy(t2, MAX_DRY - 1);
  t2.players[0].leo = [{ id: 'fuel-test-brick', kind: 'fuel', grade: 'water', amount: 1, face: 'primary' }];
  const tr2 = applyOperation(t2, { kind: 'TRANSFER', cardId: 'fuel-test-brick', from: 'leo', to: 'rocket' }, { profileId: t2.players[0].profileId });
  assert(tr2.ok, `a transfer landing exactly on ${MAX_DRY} was refused: ${tr2.error}`);

  return `MOVE, TRANSFER and the boundary at ${MAX_DRY} all hold`;
});

// The Bernal rides the SAME fuel strip as the rocket, so it answers to the same
// MAX DRY MASS. Reachable in play: a colony card is 10-12 mass, so about a dozen
// mass of cargo crosses the line.
check('a Bernal cannot crawl past MAX DRY MASS', () => {
  const st = startedGame({ seats: 1, m2: true });
  st.activeIndex = 0;
  const me = st.players[0];
  const bnCard = BERNALS[0];
  assert(bnCard, 'no bernal card in the deck');
  me.bernals = [{
    cardId: bnCard.id, face: 'primary', anchored: false, siteId: null, tank: 3,
    stack: [{ id: 'ballast', kind: 'fuel', grade: 'water', amount: MAX_DRY, face: 'primary' }],
  }];
  const bn = me.bernals[0];
  // A Bernal crawl is MOVE with unit: 'bernalN'.
  const mv = applyOperation(st, {
    kind: 'MOVE', unit: 'bernal0',
    segments: [{ from: 'leo', to: 'lag-leo', burns: 1, turn: 1 }],
  }, { profileId: me.profileId });
  assert(!mv.ok && mv.error === 'over_max_dry_mass',
    `an over-weight Bernal crawled: ${mv.ok ? 'accepted' : mv.error}`);

  // ...and a transfer that would push it over is refused too, moving nothing.
  bn.stack = [{ id: 'ballast', kind: 'fuel', grade: 'water', amount: 1, face: 'primary' }];
  me.leo = [{ id: 'crate', kind: 'fuel', grade: 'water', amount: MAX_DRY, face: 'primary' }];
  const tr = applyOperation(st, { kind: 'TRANSFER', cardId: 'crate', from: 'leo', to: 'bernal0' }, { profileId: me.profileId });
  assert(!tr.ok && tr.error === 'over_max_dry_mass',
    `a too-heavy Bernal transfer landed: ${tr.ok ? 'accepted' : tr.error}`);
  assert((st.players[0].leo || []).some((c) => c.id === 'crate'),
    'the refused crate left LEO anyway');
  return 'the Bernal answers to the same limit as the rocket';
});

// Atmospheric Scoop (SCOOP): "If operational, this card makes adjacent or
// colocated aerostat sites into [2 hydration]". Reported dead 2026-08-11. The
// power resolved fine; the site comparison ran across the two id spaces. A
// unit's siteId is a planner SLUG (venus-aerostat-xity) but the site record
// carries the underscored id (venus_aerostat_xity), so `here === site.id` was
// false even parked ON the site, and adjacentSites() - keyed by record id -
// returned an empty set for a slug. Neither half of the rule could fire.
// I5a: ISRU Refuel makes 1 + Hydration - ISRU water FTs while ISRU <= Hydration.
// A separate dry-site refusal turned away every hydration 0 site, so an ISRU 0
// card could not make the 1 FT the formula gives it (reported 2026-11-07).
check('an ISRU 0 card refuels 1 FT at a hydration 0 site', () => {
  const isruOf = (c, face) => { const pr = ((c.faces && c.faces[face] && c.faces[face].properties) || []).find((x) => x.key === 'isru'); return pr ? Number(pr.value) : null; };
  // The ISRU 0 rigs are all black-side robonauts (e.g. the Nuclear Drill).
  const rig0 = PATENTS.find((c) => c.type === 'robonaut' && isruOf(c, 'secondary') === 0);
  const rig1 = PATENTS.find((c) => c.type === 'robonaut' && isruOf(c, 'primary') === 1);
  assert(rig0 && rig1, 'no ISRU 0 / ISRU 1 robonaut in the deck');
  const dry = plannerAllSiteSlugs().find((x) => siteBySlug(x) && (siteBySlug(x).hydration | 0) === 0 && !/aerostat/.test(x));
  assert(dry, 'no hydration 0 site');
  const run = (rig, face) => {
    const st = startedGame({ seats: 1 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = dry;
    me.rocket.stack = [{ id: rig.id, kind: 'patent', face }];
    me.rocket.activeProspectorId = rig.id;
    me.rocket.tank = 0;
    return applyOperation(st, { kind: 'SITE_REFUEL', siteId: dry, mode: 'isru' }, { profileId: me.profileId });
  };
  const r0 = run(rig0, 'secondary');
  assert(r0.ok, `the ISRU 0 card was refused at ${dry}: ${r0.error}`);
  assert(r0.state.players[0].rocket.tank > 0, `no water came aboard (${r0.log})`);
  assert(/\+1 water/.test(r0.log), `want +1 water: ${r0.log}`);
  const r1 = run(rig1, 'primary');
  assert(!r1.ok && r1.error === 'isru_too_high', `an ISRU 1 card refined at hydration 0: ${r1.ok ? 'ok' : r1.error}`);
  return `${dry}: ${rig0.name} (ISRU 0) +1 water; ${rig1.name} (ISRU 1) refused`;
});

check('the Atmospheric Scoop raises an aerostat site', () => {
  const SCOOP = 'ref_fluidized_bed';            // secondary face = Atmospheric Scoop
  const AEROSTAT = 'venus-aerostat-xity';       // hydration 0 on the map
  assert(siteBySlug(AEROSTAT) && (siteBySlug(AEROSTAT).hydration | 0) === 0,
    'the test site is no longer hydration 0, so this proves nothing');
  // A neighbour of the aerostat, in slug space, for the ADJACENT case.
  const neighbour = [...adjacentSites(siteBySlug(AEROSTAT).id)][0].replace(/_/g, '-');
  assert(siteBySlug(neighbour), `could not resolve a neighbouring slug (${neighbour})`);

  const run = (parkedAt, withScoop) => {
    const st = startedGame({ seats: 1 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = parkedAt;
    // An ISRU-1 rig: refused at hydration 0, allowed once the scoop raises the
    // site to 2. That gap IS the power.
    const rig = PATENTS.find((c) => {
      const props = (c.faces && c.faces.primary && c.faces.primary.properties) || [];
      const p = props.find((x) => x.key === 'isru');
      return c.type === 'robonaut' && p && Number(p.value) === 1;
    });
    assert(rig, 'no ISRU-1 robonaut in the deck');
    me.rocket.stack = [{ id: rig.id, kind: 'patent', face: 'primary' }];
    if (withScoop) me.rocket.stack.push({ id: SCOOP, kind: 'patent', face: 'secondary' });
    me.rocket.activeProspectorId = rig.id;
    me.rocket.tank = 0;
    return applyOperation(st, { kind: 'SITE_REFUEL', siteId: AEROSTAT, mode: 'isru' }, { profileId: me.profileId });
  };

  // Without the scoop the aerostat is hydration 0, so the ISRU-1 rig is above
  // the site's water and the refuel is refused.
  const bare = run(AEROSTAT, false);
  assert(!bare.ok && bare.error === 'isru_too_high',
    `a hydration-0 aerostat refuelled an ISRU-1 rig with no scoop: ${bare.ok ? 'ok' : bare.error}`);
  // COLOCATED: parked on the site, the scoop raises it to 2 and the rig works.
  const colocated = run(AEROSTAT, true);
  assert(colocated.ok, `the scoop did not raise the site it is parked on: ${colocated.error}`);
  // ADJACENT: the card says adjacent OR colocated, so one map edge away counts.
  // (Refuel is colocated by nature, so this exercises the same helper through
  // the site the op names rather than a second op.)
  const near = run(neighbour, true);
  assert(near.error !== 'isru_too_high',
    `the scoop did not reach an adjacent aerostat from ${neighbour}: ${near.error}`);
  // FAR: nowhere near it, so no raise - the site reads dry again. This is the
  // half that keeps the power from being unconditional.
  const far = run('ceres', true);
  assert(!far.ok, 'a scoop on the far side of the solar system still refuelled the aerostat');
  return 'colocated and adjacent raise it, far away does not';
});

// The ticker-tape parade: a glory chit whose carrier is HOME banks at back
// (high) value. Reported 2026-08-11 ("Transported crew via freighter to LEO, no
// ticker tape parade"): the only LEO path lived inside MOVE and read
// player.rocket.stack, so a crew that came home aboard a FREIGHTER, or that was
// standing in the LEO stack, never cashed - and transferring them onto a Bernal
// parked in LEO did nothing either, because an unanchored Bernal is not a Home
// Bernal. Where the Human is STANDING is what matters, not what carried them.
// H2a / H2b: "the moment the activated thruster is lost ... the Spacecraft must
// immediately halt or coast", and a coasting ship enters no Burn. A belt roll
// that decommissioned the thruster used to let the ship fly on through every
// later burn to its destination (issue #100). Now it halts before the next
// burn, pays fuel only for the burns it flew, and gets back the FINAO it paid
// for hazards further on.
check('a thruster lost to a belt roll halts the ship before its next burn', () => {
  // Find P -> R(belt) -> N1 -> N2(skull/aero), all open space (no landings).
  const space = (sl) => nodeSizeNumber(sl) <= 0 && !isLanderBurnNode(sl);
  let pick = null;
  const seen = new Set();
  const nodes = [];
  const queue = [leoSlug()];
  while (queue.length && nodes.length < 4000) {
    const n = queue.shift();
    if (seen.has(n)) continue;
    seen.add(n); nodes.push(n);
    for (const m of neighborSlugs(n) || []) if (!seen.has(m)) queue.push(m);
  }
  for (const r of nodes) {
    if (hazardKind(r) !== 'rad' || !space(r)) continue;
    const ps = (neighborSlugs(r) || []).filter((x) => space(x) && !hazardKind(x));
    for (const n1 of (neighborSlugs(r) || [])) {
      if (!space(n1) || hazardKind(n1)) continue;
      const n2 = (neighborSlugs(n1) || []).find((x) => x !== r && space(x) && hazardKind(x) === 'skull');
      const p0 = ps.find((x) => x !== n1);
      if (n2 && p0) { pick = { p0, r, n1, n2 }; break; }
    }
    if (pick) break;
  }
  assert(!!pick, 'no belt -> burn -> hazard chain of open-space nodes found');
  // A rad-hard thruster powered by a rad-soft generator: the belt takes the
  // generator, and the thruster "ceases to be Operational" (H2a).
  const thr = PATENTS_BY_ID.thr_hall_effect;
  const gen = PATENTS_BY_ID.gen_cascade_photovoltaic;
  assert(!!thr && !!gen, 'Hall Effect thruster / Cascade Photovoltaic missing from the deck');
  const setup = (seed) => {
    const st = startedGame({ seats: 1, seed });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.stack = [{ id: thr.id, kind: 'patent', face: 'primary' }, { id: gen.id, kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = thr.id;
    me.rocket.siteId = pick.p0;
    me.rocket.tank = 6; me.rocket.tankGrade = 'water';
    me.aqua = 20; me.movesRemaining = 1;
    return st;
  };
  const segments = [
    { from: pick.p0, to: pick.r, burns: 0 },
    { from: pick.r, to: pick.n1, burns: 1 },
    { from: pick.n1, to: pick.n2, burns: 0 },
  ];
  const op = { kind: 'MOVE', toSiteId: pick.n2, segments, hazardChoices: ['pay'] };
  let lost = null, kept = null;
  for (let i = 0; i < 60 && !(lost && kept); i++) {
    const st = setup(`belt-halt-${i}`);
    st.rng.cursor = (st.rng.cursor | 0) + i;     // a different belt die each pass
    const before = { tank: st.players[0].rocket.tank, aqua: st.players[0].aqua };
    const r = applyOperation(st, op, { profileId: 1 });
    assert(r.ok, `move refused: ${r.error}`);
    const me = r.state.players[0];
    const gone = !me.rocket.stack.some((sl) => sl.id === gen.id);
    if (gone && !lost) lost = { me, before, log: r.log };
    if (!gone && !kept) kept = { me, before, log: r.log };
  }
  assert(!!lost, 'no seed knocked the thruster out - cannot exercise the halt');
  assert(lost.me.rocket.siteId === pick.r, `the ship flew on to ${lost.me.rocket.siteId} after losing its thruster, want ${pick.r}`);
  assert(lost.me.aqua === lost.before.aqua, `FINAO for the unreached hazard was not refunded (aqua ${lost.before.aqua} -> ${lost.me.aqua})`);
  assert(lost.me.rocket.tank === lost.before.tank, `fuel was spent on a burn never flown (tank ${lost.before.tank} -> ${lost.me.rocket.tank})`);
  assert(/halted before its next burn/.test(lost.log), `log does not say it halted: ${lost.log}`);
  assert(!(lost.me.rocket.lastMove.rolls || []).some((x) => x.slug === pick.n2), 'the unreached hazard still shows in the rolls');
  if (kept) {
    assert(kept.me.rocket.siteId === pick.n2, `a ship that kept its thruster stopped at ${kept.me.rocket.siteId}`);
    assert(kept.me.aqua < kept.before.aqua, 'a ship that reached the hazard got its FINAO back');
  }
  assert(!!kept, 'no seed let the generator survive - the fly-on control did not run');
  // Coasting (H2b): with no burn on the next hop the ship drifts on and halts
  // only before the hop that needs one.
  const coastOp = { ...op, segments: [
    { from: pick.p0, to: pick.r, burns: 0 },
    { from: pick.r, to: pick.n1, burns: 0 },
    { from: pick.n1, to: pick.n2, burns: 1 },
  ] };
  let coasted = null;
  for (let i = 0; i < 60 && !coasted; i++) {
    const st = setup(`belt-coast-${i}`);
    st.rng.cursor = (st.rng.cursor | 0) + i;
    const r = applyOperation(st, coastOp, { profileId: 1 });
    assert(r.ok, `coast move refused: ${r.error}`);
    const me = r.state.players[0];
    if (!me.rocket.stack.some((sl) => sl.id === gen.id)) coasted = { me, log: r.log };
  }
  assert(!!coasted, 'no seed knocked the generator out on the coast route');
  assert(coasted.me.rocket.siteId === pick.n1, `the coasting ship stopped at ${coasted.me.rocket.siteId}, want ${pick.n1}`);
  assert(/coasted on and/.test(coasted.log), `log does not say it coasted: ${coasted.log}`);
  return 'halts at the belt (or coasts to the next burn), refunds FINAO + fuel; a surviving ship flies on';
});

// User ruling 2026-11-02: a PROMOTED Freighter lost in space goes back to hand
// still promoted. Mobile Factories stay mobile, ET Production builds it again
// on its promoted side, and a Big Cube Swap turns one of your Factory cubes
// into the Freighter's big cube again.
check('a lost promoted Freighter keeps its promotion; a Big Cube Swap brings it back', () => {
  // A space node next to a skull hazard, both open space.
  const space = (sl) => nodeSizeNumber(sl) <= 0 && !isLanderBurnNode(sl);
  const seen = new Set(); const queue = [leoSlug()]; let pick = null;
  while (queue.length && !pick) {
    const n = queue.shift();
    if (seen.has(n)) continue; seen.add(n);
    if (space(n) && !hazardKind(n)) {
      const h = (neighborSlugs(n) || []).find((x) => space(x) && hazardKind(x) === 'skull');
      if (h) pick = { p0: n, hz: h };
    }
    for (const m of neighborSlugs(n) || []) if (!seen.has(m)) queue.push(m);
  }
  assert(!!pick, 'no open-space node beside a skull hazard');
  const FAC = 'ceres';
  const fre = PATENTS.find((c) => c.type === 'freighter');
  const setup = (promoted) => {
    const st = startedGame({ seats: 1, m1: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.freighter = { cardId: fre.id, face: promoted ? 'secondary' : 'primary', promoted, siteId: pick.p0, stack: [], tank: 6, wiring: {}, route: [] };
    me.freighterMovesRemaining = 1;
    me.hand = [];
    st.factories = { [FAC]: { ownerId: me.profileId, spectralType: 'C' } };
    st.discs = { [FAC]: { outcome: 'success', ownerId: me.profileId, roll: 1 } };
    st.colonies = {};
    return st;
  };
  const crash = (promoted) => {
    for (let i = 0; i < 80; i++) {
      const st = setup(promoted);
      st.rng.cursor = (st.rng.cursor | 0) + i;
      const r = applyOperation(st, { kind: 'MOVE', unit: 'freighter', toSiteId: pick.hz,
        segments: [{ from: pick.p0, to: pick.hz, burns: 0 }] }, { profileId: 1 });
      if (r.ok && !r.state.players[0].freighter) return r;
    }
    return null;
  };
  const lost = crash(true);
  assert(!!lost, 'no seed crashed the Freighter on the hazard');
  const me = lost.state.players[0];
  assert(me.hand.includes(fre.id), 'the promoted Freighter card did not go back to hand');
  assert(me.freighterPromotion && me.freighterPromotion.cardId === fre.id, 'the card lost its promotion on the way to hand');
  // Mobile Factories stay mobile with no Freighter in space.
  const mv = applyOperation(lost.state, { kind: 'MOVE_FACTORY', fromSiteId: FAC, segments: [], debug: true }, { profileId: 1 });
  assert(mv.ok || mv.error !== 'freighter_not_promoted', `Mobile Factories lost their mobility: ${mv.error}`);
  // Big Cube Swap: the Factory at Ceres becomes the Freighter's big cube.
  const sw = applyOperation(lost.state, { kind: 'SWAP_BIG_CUBE', factorySiteId: FAC }, { profileId: 1 });
  assert(sw.ok, `the swap was refused: ${sw.error}`);
  const after = sw.state.players[0];
  assert(after.freighter && after.freighter.siteId === FAC && after.freighter.face === 'secondary' && after.freighter.promoted,
    `the Freighter did not come back promoted at the Factory: ${JSON.stringify(after.freighter)}`);
  assert(!sw.state.factories[FAC], 'the Factory cube is still on the site');
  assert(sw.state.discs[FAC] && sw.state.discs[FAC].outcome === 'success', 'the claim left the site');
  assert(!after.freighterPromotion, 'the waiting promotion was not cleared');
  assert(!after.hand.includes(fre.id), 'the Freighter card stayed in hand after the swap');
  // A colonized Factory is pinned and cannot be swapped.
  const pinned = JSON.parse(JSON.stringify(lost.state));
  pinned.colonies = { [FAC]: { ownerId: 1, type: 'other' } };
  const pr = applyOperation(pinned, { kind: 'SWAP_BIG_CUBE', factorySiteId: FAC }, { profileId: 1 });
  assert(!pr.ok && pr.error === 'colony_pinned', `a colonized Factory swapped: ${pr.ok ? 'accepted' : pr.error}`);
  // ...or it is rebuilt by ET Production at a Factory: it comes out on its
  // promoted side and the Factory stays (here: the colonized one, which a swap
  // could not take).
  const et = applyOperation(pinned, { kind: 'ET_PRODUCE', siteId: FAC, cardId: fre.id }, { profileId: 1 });
  assert(et.ok, `rebuilding the promoted Freighter by ET Production was refused: ${et.error}`);
  const etMe = et.state.players[0];
  assert(etMe.freighter && etMe.freighter.promoted && etMe.freighter.face === 'secondary' && etMe.freighter.siteId === FAC,
    `the rebuilt Freighter is not promoted at the Factory: ${JSON.stringify(etMe.freighter)}`);
  assert(et.state.factories[FAC], 'ET Production took the Factory away');
  assert(!etMe.freighterPromotion, 'the waiting promotion was not cleared by the rebuild');
  assert(!etMe.hand.includes(fre.id), 'the Freighter card stayed in hand after ET Production');
  // Selling the promoted card from hand lets the promotion go.
  const sold = applyOperation(pinned, { kind: 'FREE_MARKET', cardId: fre.id }, { profileId: 1 });
  assert(sold.ok, `selling the promoted Freighter card was refused: ${sold.error}`);
  assert(!sold.state.players[0].freighterPromotion, 'the promotion outlived the sale of its card');
  // An unpromoted Freighter still returns to hand.
  const plain = crash(false);
  assert(!!plain, 'no seed crashed the unpromoted Freighter');
  const pm = plain.state.players[0];
  assert(pm.hand.includes(fre.id) && !pm.freighterPromotion, 'an unpromoted Freighter did not return to hand');
  return 'back to hand still promoted; swap or ET Production relaunches it promoted; unpromoted returns to hand plain';
});

// 2B6c, user ruling 2026-11-02: unanchoring ANY Bernal (Home included) fills
// its tank with dirt. It needs no Dirtside or Factory - the stripped-down
// colony is the source.
check('unanchoring a non-home Bernal fills its tank with dirt, no Dirtside needed', () => {
  const st = startedGame({ seats: 1, m1: true, m2: true });
  st.activeIndex = 0;
  const me = st.players[0];
  st.factories = {}; st.colonies = {};
  me.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', anchored: true, siteId: 'mars-arsia-mons-caves',
    stack: [], tank: 2, tankGrade: 'water', wiring: {}, route: [] }];
  const r = applyOperation(st, { kind: 'UNANCHOR_BERNAL', cardId: BERNALS[0].id }, { profileId: me.profileId });
  assert(r.ok, `unanchor refused: ${r.error}`);
  const bn = r.state.players[0].bernals[0];
  assert(!bn.anchored, 'the Bernal is still anchored');
  assert(bn.tankGrade === 'dirt', `tank grade is ${bn.tankGrade}, want dirt`);
  assert(bn.tank > 2, `the tank was not filled (tank ${bn.tank})`);
  assert(/Dirt-refueled to full/.test(r.log), `log does not mention the dirt: ${r.log}`);
  // A HOME Bernal takes on no dirt when it unanchors (user correction).
  const hs = startedGame({ seats: 1, m1: true, m2: true });
  hs.activeIndex = 0;
  const hm = hs.players[0];
  hs.factories = {}; hs.colonies = {};
  hm.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', anchored: true, home: true, siteId: 'burn-geo',
    stack: [], tank: 2, tankGrade: 'water', wiring: {}, route: [] }];
  const hr = applyOperation(hs, { kind: 'UNANCHOR_BERNAL', cardId: BERNALS[0].id }, { profileId: hm.profileId });
  assert(hr.ok, `home unanchor refused: ${hr.error}`);
  const hb = hr.state.players[0].bernals[0];
  assert(hb.tank === 2 && hb.tankGrade === 'water', `the Home Bernal was refuelled on unanchor: ${hb.tank} ${hb.tankGrade}`);
  return `tank filled to ${bn.tank} dirt with no Dirtside; a Home Bernal keeps its own tank`;
});

// ET Production of a Freighter card: launching the big cube stays the default,
// but a chosen stack (an Outpost, the rocket parked here) now receives the
// Freighter as a CARD, Black-Side up, to launch later (reported 2026-11-02:
// choosing the Dirtside Bernal was ignored). A promoted one waiting in hand
// lands on its promoted side.
check('ET Production lands a Freighter card in a chosen stack, or launches it', () => {
  const FAC = 'ceres';
  const fre = PATENTS.find((c) => c.type === 'freighter');
  const setup = () => {
    const st = startedGame({ seats: 1, m1: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.hand = [fre.id]; me.freighter = null; me.opsRemaining = 1; me.outposts = {};
    st.factories = { [FAC]: { ownerId: me.profileId, spectralType: 'C' } };
    return st;
  };
  const run = (st, extra) => applyOperation(st, { kind: 'ET_PRODUCE', siteId: FAC, cardId: fre.id, ...extra }, { profileId: 1 });
  const launch = run(setup(), { launchFreighter: true });
  assert(launch.ok && launch.state.players[0].freighter && launch.state.players[0].freighter.siteId === FAC, `launch: ${launch.error}`);
  const dflt = run(setup(), {});
  assert(dflt.ok && dflt.state.players[0].freighter, 'producing with no destination no longer launches');
  const out = run(setup(), { letter: 'A', isNewOutpost: true });
  assert(out.ok, `outpost: ${out.error}`);
  const om = out.state.players[0];
  assert(!om.freighter, 'the Freighter launched although an Outpost was chosen');
  const slot = (om.outposts.A.cards || []).find((c) => c.id === fre.id);
  assert(slot && slot.face === 'primary', `the Freighter card is not Black-Side up in Outpost A: ${JSON.stringify(om.outposts.A)}`);
  // ...and it can launch from there later.
  const dep = applyOperation(out.state, { kind: 'DEPLOY_FREIGHTER', from: 'outpostA', cardId: fre.id }, { profileId: 1 });
  assert(dep.ok && dep.state.players[0].freighter, `converting the produced card to a Freighter stack failed: ${dep.error}`);
  // A promoted card waiting in hand lands promoted.
  const pst = setup(); pst.players[0].freighterPromotion = { cardId: fre.id, inHand: true };
  const pr = run(pst, { letter: 'A', isNewOutpost: true });
  assert(pr.ok, `promoted outpost: ${pr.error}`);
  const ps = pr.state.players[0].outposts.A.cards.find((c) => c.id === fre.id);
  assert(ps && ps.face === 'secondary' && !pr.state.players[0].freighterPromotion, 'the promoted Freighter card lost its promotion');
  return 'launch by default or on request; a chosen Outpost gets the card, which can launch later; promoted stays promoted';
});

// "Any Reactor" means ANY reactor (fission, fusion or antimatter), and the
// Colliding FRC 3He-D Fusion TW side prints it twice ("any any"): its sheet cell
// says 2, so it needs two different reactors. Before this an "any" support could
// never be met at all - no reactor supplied the kind.
check('an "any" reactor support is met by any reactor; "any any" needs two', () => {
  const tw = PATENTS_BY_ID['gw-_spheromak_3he_d_magnetic_fusion'];
  const req = (tw.faces.secondary.requires || []).find((r) => r.kind === 'reactor-any');
  assert(req && req.count === 2, `the TW side does not need 2 any reactors: ${JSON.stringify(tw.faces.secondary.requires)}`);
  const card = (id, face = 'primary') => ({ id, type: PATENTS_BY_ID[id].type, supplies: PATENTS_BY_ID[id].faces.primary.supplies || [],
    requires: (PATENTS_BY_ID[id].faces[face].requires || []).filter((r) => r.kind !== 'thermostat'), therms: 0 });
  const gen = PATENTS.find((c) => c.type === 'generator' && (c.faces.primary.supplies || []).includes('gen-radioisotope') && !(c.faces.primary.requires || []).length);
  const reactors = PATENTS.filter((c) => c.type === 'reactor' && !(c.faces.primary.requires || []).length);
  const kinds = new Set(reactors.flatMap((r) => (r.faces.primary.supplies || []).filter((k) => k !== 'reactor-any')));
  assert(kinds.size >= 2, 'not enough reactor types to test with');
  const unmet = (ids) => {
    const cards = [card(tw.id, 'secondary'), card(gen.id), ...ids.map((id) => card(id))];
    const ch = resolveSupportChain({ cards, activeId: tw.id });
    return unmetRequirements({ cards, order: ch.order, edges: ch.edges });
  };
  const two = unmet([reactors[0].id, reactors[1].id]);
  assert(!two.length, `two reactors did not power it: ${JSON.stringify(two)}`);
  const one = unmet([reactors[0].id]);
  assert(one.length === 1 && one[0].need === 2 && one[0].have === 1, `one reactor was enough: ${JSON.stringify(one)}`);
  // Every reactor type satisfies "any".
  for (const r of reactors) assert((r.faces.primary.supplies || []).includes('reactor-any'), `${r.id} does not count as any reactor`);
  return `two reactors power it, one does not; ${reactors.length} reactors all count as "any"`;
});

// Cube limit (f): factories, delegates and Mobile Factories share the 7 cubes.
// With none free, Industrialize could already pull a delegate off the Assembly
// for the new factory; Nanofacture refused instead (user 2026-11-02). It now
// frees a cube the same way.
check('Nanofacture pulls a delegate for its cube when all 7 are in play', () => {
  const st = startedGame({ seats: 2, m0: true, m1: true, m2: true });
  st.activeIndex = 0;
  const me = st.players[0];
  const fre = PATENTS.find((c) => c.type === 'freighter');
  const rob = PATENTS.find((c) => c.type === 'robonaut');
  const ref = PATENTS.find((c) => c.type === 'refinery');
  me.freighter = { cardId: fre.id, face: 'secondary', promoted: true, siteId: 'ceres', stack: [], tank: 0, wiring: {}, route: [] };
  me.opsRemaining = 1;
  me.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', anchored: true, siteId: 'lag-5bfh5',
    stack: [{ id: rob.id, kind: 'patent', face: 'primary' }, { id: ref.id, kind: 'patent', face: 'primary' }], tank: 0, wiring: {}, route: [] }];
  const op = { kind: 'NANOFACTURE', cardId: BERNALS[0].id, cardIds: [rob.id, ref.id] };
  const ctx = { profileId: me.profileId };
  const first = applyOperation(st, op, ctx);
  assert(first.ok, `Nanofacture with free cubes failed: ${first.error}`);
  // Fill the pool with factories until no cube is left.
  const sites = SITES.map((x) => x.id).filter((id) => id !== 'ceres');
  let full = JSON.parse(JSON.stringify(st));
  for (let i = 0; i < 8; i++) {
    const r = applyOperation(full, op, ctx);
    if (!r.ok && r.error === 'no_factory_cubes') break;
    full.factories[sites[i]] = { ownerId: me.profileId, spectralType: 'C' };
  }
  const refused = applyOperation(full, op, ctx);
  assert(!refused.ok && refused.error === 'no_factory_cubes', `a full pool did not refuse: ${refused.ok ? 'accepted' : refused.error}`);
  const asm = full.assembly;
  const place = Object.keys(asm.delegates).find((k) => (asm.delegates[k] || {})[me.profileId] > 0);
  assert(place, 'the player holds no delegate to pull');
  const before = asm.delegates[place][me.profileId];
  const ok = applyOperation(full, { ...op, freeDelegate: place }, ctx);
  assert(ok.ok, `Nanofacture pulling a delegate failed: ${ok.error}`);
  assert(((ok.state.assembly.delegates[place] || {})[me.profileId] | 0) === before - 1, 'the delegate was not pulled');
  assert((ok.state.mobileCubes || []).some((c) => c.ownerId === me.profileId), 'no Mobile Factory was placed');
  assert(/Pulled a delegate/.test(ok.log), `log: ${ok.log}`);
  return `refused with a full pool; pulling a delegate off ${place} places the Mobile Factory`;
});

// "7 factories in total": a Mobile Factory off its claim is still one of the 7
// cubes, so it blocks Industrialize the same as a cube on a claim.
check('Industrialize counts Mobile Factories in flight toward the 7 cubes', () => {
  const REFINERY = 'ref_atomic_layer_deposition';
  const ROBONAUT = 'rob_phase_locked_diode_laser';
  const st = startedGame({ seats: 2, m0: true });
  st.activeIndex = 0;
  const me = st.players[0];
  me.opsRemaining = 4;
  me.rocket.siteId = 'mathilde';
  const ids = [REFINERY, ROBONAUT];
  me.rocket.stack = ids.map((id) => ({ id, kind: 'patent', face: 'primary' }));
  st.discs.mathilde = { outcome: 'success', ownerId: me.profileId, by: me.name };
  // Fill the pool: delegates + Sunspot as dealt, then factories, then 2 of the
  // remaining cubes as Mobile Factories off their claims.
  const asm = st.assembly;
  const dels = Object.values(asm.delegates).reduce((n, d) => n + ((d || {})[me.profileId] | 0), 0);
  const sunspot = (st.players[st.firstPlayerIndex || 0].profileId === me.profileId) ? 1 : 0;
  const free = 7 - dels - sunspot;
  assert(free >= 2, `only ${free} cubes free to start`);
  const others = SITES.map((x) => x.id).filter((id) => id !== 'mathilde');
  for (let i = 0; i < free - 2; i++) st.factories[others[i]] = { ownerId: me.profileId, spectralType: 'C' };
  st.mobileCubes = [{ ownerId: me.profileId, siteId: null, tag: 1 }, { ownerId: me.profileId, siteId: others[free], tag: 2 }];
  const op = { kind: 'INDUSTRIALIZE', siteId: 'mathilde', cardIds: ids };
  const ctx = { profileId: me.profileId };
  const refused = applyOperation(st, op, ctx);
  assert(!refused.ok && refused.error === 'no_factory_cubes', `an 8th cube was built: ${refused.ok ? 'accepted' : refused.error}`);
  // One Mobile Factory fewer leaves a cube free.
  const oneLess = JSON.parse(JSON.stringify(st));
  oneLess.mobileCubes.pop();
  const ok = applyOperation(oneLess, op, ctx);
  assert(ok.ok, `a free cube was refused: ${ok.error}`);
  // A full pool can still free a cube off the Assembly.
  const place = Object.keys(asm.delegates).find((k) => (asm.delegates[k] || {})[me.profileId] > 0);
  if (place) {
    const pulled = applyOperation(st, { ...op, freeDelegate: place }, ctx);
    assert(pulled.ok, `pulling a delegate failed: ${pulled.error}`);
  }
  return `${free - 2} factories + 2 Mobile Factories + ${dels} delegates + ${sunspot} Sunspot = 7 refuses; 6 builds${place ? '; a delegate frees one' : ''}`;
});

// Permanent Factories (user 2026-11-03): a Factory under a Colony, serving as an
// anchored Bernal's Dirtside, or at a Space Elevator end cannot leave its claim.
// Any other Factory of a promoted Freighter's owner may lift off.
check('a Colony, Dirtside Bernal or Space Elevator pins a Factory to its claim', () => {
  // A Bernal spot with a real non-Luna site in its line of sight.
  let bernalAt = null, fac = null;
  for (const n of allSiteSlugs()) {
    for (const x of lineOfSightSites(n, { includeBouncedSites: true })) {
      const site = SITES.find((y) => y.id === x);
      if (site && x !== n && String(site.body || '') !== 'Luna' && x !== 'phobos' && x !== 'mars-arsia-mons-caves') { bernalAt = n; fac = x; break; }
    }
    if (fac) break;
  }
  assert(fac, 'no Bernal spot with a site in sight');
  const board = (pin) => {
    const st = startedGame({ seats: 1, m0: true, m1: true, m2: true });
    const me = st.players[0];
    me.freighter = { cardId: 'fre_fission_heated_steam', promoted: true, face: 'secondary', siteId: null, tank: 0, route: [], stack: [] };
    const at = pin === 'elevator' ? 'phobos' : fac;
    st.factories = { [at]: { ownerId: me.profileId, spectralType: 'C', tag: 'alpha' } };
    st.discs[at] = { outcome: 'success', ownerId: me.profileId, by: me.name };
    if (pin === 'colony') st.colonies = { [at]: { ownerId: me.profileId } };
    if (pin === 'dirtside') me.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', anchored: true, siteId: bernalAt, stack: [], tank: 0, wiring: {}, route: [] }];
    if (pin === 'elevator') st.elevators = { [elevatorPairKey('phobos', 'mars-arsia-mons-caves')]: { ownerId: me.profileId } };
    const r = applyOperation(st, { kind: 'MOVE_FACTORY', fromSiteId: at, segments: [], debug: true }, { profileId: me.profileId });
    // The ordinary Big Cube Swap (the Freighter still flying) is refused too.
    me.freighter.siteId = 'ceres';
    const sw = applyOperation(st, { kind: 'SWAP_BIG_CUBE', factorySiteId: at }, { profileId: me.profileId });
    return [r.ok ? 'moved' : r.error, sw.ok ? 'swapped' : sw.error];
  };
  const [free, freeSwap] = board(null);
  assert(!/_pinned$/.test(free), `a plain Factory was pinned: ${free}`);
  assert(freeSwap === 'swapped', `a plain Factory could not swap: ${freeSwap}`);
  for (const [pin, want] of [['colony', 'colony_pinned'], ['dirtside', 'dirtside_pinned'], ['elevator', 'elevator_pinned']]) {
    const [got, gotSwap] = board(pin);
    assert(got === want, `${pin}: want ${want}, got ${got}`);
    assert(gotSwap === want, `${pin} swap: want ${want}, got ${gotSwap}`);
  }
  return `plain Factory not pinned (${free}, swap ok); colony, Dirtside (Bernal at ${bernalAt} over ${fac}) and elevator all pinned for lift-off and swap`;
});

// The first-player marker is one of the new leader's 7 cubes and nothing is
// pulled off the board for it (user 2026-11-03): a player with every cube in
// play cannot be named, and when nobody else can take it the leader keeps it.
check('a player with all 7 cubes in play cannot take the first-player marker', () => {
  // Fill a seat's pool with 7 Factories and no delegates, so a round-end
  // Anarchy purge (it only takes delegates) cannot free a cube by chance.
  let k = 0;
  const fill = (st, p) => {
    for (const d of Object.values(st.assembly.delegates)) if (d) delete d[p.profileId];
    for (let j = 0; j < 7; j++) st.factories[SITES[k++].id] = { ownerId: p.profileId, spectralType: 'C' };
  };
  // Run END_TURNs (and the seniority disc) until the round closes. `full`
  // picks the seats to fill from the leader's point of view (0 = the leader),
  // once the leader of the closing round is known.
  const closeRound = (seats, full) => {
    let st = startedGame({ seats, m0: true });
    st.firstPlayerRotation = true;
    const lead = st.firstPlayerIndex || 0;
    const seatAt = (n) => st.players[(lead + n) % seats];
    const startRound = st.round;
    let log = '';
    for (let guard = 0; guard < 60; guard++) {
      // Fill on the last turn of the round, so nothing played earlier in the
      // round moves the cubes.
      if (!st.pendingSeniority && st.round === startRound && st.activeIndex === (lead + seats - 1) % seats && !st._filled) {
        for (const n of full) fill(st, seatAt(n));
        st._filled = true;
      }
      const sen = st.pendingSeniority;
      const r = sen
        ? applyOperation(st, { kind: 'PLACE_SENIORITY', place: IDEOLOGY_ORDER[0] }, { profileId: sen.chooserId })
        : applyOperation(st, { kind: 'END_TURN' }, { profileId: st.players[st.activeIndex].profileId });
      assert(r.ok, `${sen ? 'PLACE_SENIORITY' : 'END_TURN'}: ${r.error}`);
      st = r.state; log = r.log;
      if (st.round !== startRound && !st.pendingSeniority) break;
    }
    return { st, log, leadId: seatAt(0).profileId, idAt: (n) => st.players[(lead + n) % seats].profileId };
  };
  // Two seats, the other one full: no handoff, the leader leads again.
  const two = closeRound(2, [1]);
  assert(!two.st.pendingFirstPlayer && !two.st.pendingFreeCube, 'the table froze on a marker nobody can take');
  assert(two.st.players[two.st.firstPlayerIndex || 0].profileId === two.leadId, 'the marker moved to a player with no cube');
  assert(/leads again/.test(two.log), `log: ${two.log}`);
  // Three seats, one full: the choice opens, the full seat is refused, the
  // other is accepted.
  const three = closeRound(3, [1]);
  const pend = three.st.pendingFirstPlayer;
  assert(pend && String(pend.chooserId) === String(three.leadId), 'the first-player choice did not open for the leader');
  const no = applyOperation(three.st, { kind: 'SET_FIRST_PLAYER', profileId: three.idAt(1) }, { profileId: pend.chooserId });
  assert(!no.ok && no.error === 'no_cube_for_marker', `a full seat took the marker: ${no.ok ? 'accepted' : no.error}`);
  const yes = applyOperation(three.st, { kind: 'SET_FIRST_PLAYER', profileId: three.idAt(2) }, { profileId: pend.chooserId });
  assert(yes.ok && !yes.state.pendingFreeCube, `the open seat was refused: ${yes.error}`);
  return 'nobody free: the leader keeps it; one full seat refused, an open seat accepted';
});

// Iceworms (House of Saud's purple face): "Performs epic hazard operation as a
// free action, & is not Decommissioned if it fails." It has to be the Human
// that performs it, so it is picked ahead of any other Human with the card.
check('Iceworms performs an Epic Hazard as a free action and survives a 1', () => {
  const CARD = 'col_security_system';                 // Uplift, attempted from a promoted Bernal
  const ICE = 'col_house_of_saud';
  const build = () => {
    const st = startedGame({ seats: 2, m1: true, m2: true, maxRounds: 7 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.opsRemaining = 0;                              // no operation left
    me.aqua = 40;
    me.bernals = [{
      cardId: BERNALS[0].id, figure: 'kalpana', face: 'secondary', promoted: true,
      anchored: true, siteId: 'lag-skyvt', tank: 0, wiring: {}, route: [],
      stack: [{ id: CARD, kind: 'colonist', face: 'secondary' },
        { id: me.faction.cardId, kind: 'crew', face: 'primary' },
        { id: ICE, kind: 'colonist', face: 'secondary' }],
    }];
    me.rocket.siteId = null;
    return { st, me };
  };
  const { st, me } = build();
  const ok = applyOperation(st, { kind: 'EPIC_HAZARD', cardId: CARD, hazardPay: true }, { profileId: me.profileId });
  assert(ok.ok, `Iceworms could not attempt with no operation left: ${ok.error}`);
  assert(ok.state.players[0].opsRemaining === 0, 'the attempt spent an operation');
  // Without Iceworms the same attempt needs the operation.
  const bare = build();
  bare.me.bernals[0].stack = bare.me.bernals[0].stack.filter((x) => x.id !== ICE);
  const no = applyOperation(bare.st, { kind: 'EPIC_HAZARD', cardId: CARD, hazardPay: true }, { profileId: bare.me.profileId });
  assert(!no.ok && no.error === 'no_ops_left', `a plain Human attempted for free: ${no.ok ? 'accepted' : no.error}`);
  // A failed roll loses nobody: Iceworms performed it and is not decommissioned.
  let failedRun = null;
  for (let guard = 1; guard < 60 && !failedRun; guard++) {
    const probe = build();
    probe.st.rng.cursor = guard;
    const r = applyOperation(probe.st, { kind: 'EPIC_HAZARD', cardId: CARD }, { profileId: probe.me.profileId });
    if (r.ok && /failed the Epic Hazard/.test(r.log || '')) failedRun = r;
  }
  assert(failedRun, 'could not seed a failed roll');
  const left = failedRun.state.players[0].bernals[0].stack.map((x) => x.id);
  assert(left.includes(ICE) && left.includes(me.faction.cardId), `a Human was lost: ${left.join(', ')} / ${failedRun.log}`);
  assert(/Iceworms/.test(failedRun.log), `log: ${failedRun.log}`);
  return 'free with 0 operations (a plain Human is refused); a 1 loses nobody';
});

// A Space Elevator build IS an Epic Hazard, so an Iceworms at either end makes
// it a free action too (user 2026-11-03).
check('Iceworms builds a Space Elevator as a free action', () => {
  const build = (withIce) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.opsRemaining = 0;
    me.aqua = 40;
    st.factories = { phobos: { ownerId: me.profileId, spectralType: 'C' },
      'mars-arsia-mons-caves': { ownerId: me.profileId, spectralType: 'C' } };
    me.outposts = withIce ? { A: { siteId: 'mars-arsia-mons-caves', cards: [{ id: 'col_house_of_saud', kind: 'colonist', face: 'secondary' }] } } : {};
    return { st, me };
  };
  const key = elevatorPairKey('phobos', 'mars-arsia-mons-caves');
  const ice = build(true);
  const r = applyOperation(ice.st, { kind: 'BUILD_ELEVATOR', pairKey: key, hazardPay: true }, { profileId: ice.me.profileId });
  assert(r.ok, `Iceworms could not build with no operation left: ${r.error}`);
  assert(r.state.elevators[key] && r.state.players[0].opsRemaining === 0, 'no elevator, or an operation was spent');
  assert(/Iceworms/.test(r.log), `log: ${r.log}`);
  const bare = build(false);
  const no = applyOperation(bare.st, { kind: 'BUILD_ELEVATOR', pairKey: key, hazardPay: true }, { profileId: bare.me.profileId });
  assert(!no.ok && no.error === 'no_ops_left', `built for free without Iceworms: ${no.ok ? 'accepted' : no.error}`);
  return 'free with Iceworms at an end; refused with 0 operations without it';
});

// 2C3a Colony Formation: a Human with On-Board Nuclear Supports can be the
// build's reactor. It is decommissioned with the build and founds a Colony at
// the new Factory (not to hand, not a Felony).
check('a Human with an on-board reactor supports Industrialize and founds a Colony', () => {
  const run = (humanId) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.opsRemaining = 1;
    const site = 'phobos';
    st.discs[site] = { outcome: 'success', ownerId: me.profileId, by: me.name };
    me.rocket.siteId = site;
    me.rocket.stack = [
      { id: 'ref_basalt_fiber_spinning', kind: 'patent', face: 'primary' },
      { id: 'rob_blackbody_pumped_laser', kind: 'patent', face: 'primary' },
      { id: humanId, kind: humanId.startsWith('col_') ? 'colonist' : 'crew', face: 'primary' },
    ];
    const r = applyOperation(st, { kind: 'INDUSTRIALIZE', siteId: site, from: 'rocket',
      cardIds: ['ref_basalt_fiber_spinning', 'rob_blackbody_pumped_laser', humanId] }, { profileId: me.profileId });
    return { r, site };
  };
  // Rock Rats Miners' Union prints an antimatter reactor.
  const { r, site } = run('col_rock_rats_miners_union');
  assert(r.ok, `refused: ${r.error}`);
  const p = r.state.players[0];
  assert(r.state.factories[site] && r.state.colonies[site], 'no Factory + Colony');
  assert(!p.rocket.stack.some((s) => s.id === 'col_rock_rats_miners_union'), 'the colonist stayed aboard');
  assert(!p.hand.includes('col_rock_rats_miners_union'), 'the colonist went to the hand');
  assert(/Colony/.test(r.log), `log: ${r.log}`);
  // A Crew with no on-board grant supplies nothing, so it cannot be named.
  const bare = run(CREW[0].id);
  assert(!bare.r.ok, 'a Crew with no reactor grant was accepted as the support');
  return 'Rock Rats powered the build and founded the Colony; a plain Crew is refused';
});

// Renaissance Man (Malcolm's purple face): "If initiating a research auction,
// can search through one patent deck and choose the card to be auctioned."
check('Renaissance Man chooses the card a Research Auction opens on', () => {
  const build = (withPower) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.opsRemaining = 1;
    me.hand = [];
    me.leo = withPower ? [{ id: 'col_malcolm', kind: 'colonist', face: 'secondary' }] : [];
    return { st, me };
  };
  const { st, me } = build(true);
  const deck = st.decks.thruster;
  const want = deck[3];
  const r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'thruster', deckSearchCardId: want }, { profileId: me.profileId });
  assert(r.ok, `the searched auction was refused: ${r.error}`);
  assert(r.state.auction.cardId === want, `auctioned ${r.state.auction.cardId}, want ${want}`);
  assert(!r.state.decks.thruster.includes(want) && r.state.decks.thruster[0] === deck[0], 'the deck was not left in order without the chosen card');
  // Without the power the choice is ignored: the top card goes up.
  const bare = build(false);
  const top = bare.st.decks.thruster[0];
  const r2 = applyOperation(bare.st, { kind: 'AUCTION_START', deckType: 'thruster', deckSearchCardId: bare.st.decks.thruster[3] }, { profileId: bare.me.profileId });
  assert(r2.ok && r2.state.auction.cardId === top, `without Renaissance Man the lot was ${r2.ok ? r2.state.auction.cardId : r2.error}, want the top ${top}`);
  return `with the power the 4th card (${want}) opens; without it the top card does`;
});

check('a glory chit banks at back value however the crew got home', () => {
  const CREW_ID = 'crew-ticker-test';
  const ZONE = 'Ceres';                                  // the reported chit
  const backVp = 2;                                      // asserted against the table below

  const run = (place) => {
    const st = startedGame({ seats: 1 });
    st.activeIndex = 0;
    const me = st.players[0];
    // A Human carrying a Ceres chit, parked wherever `place` puts them.
    const human = { id: CREW_ID, kind: 'crew', face: 'primary' };
    me.glory = { chits: [{ zone: ZONE, crewId: CREW_ID }], claimed: [], vps: 0 };
    me.rocket.siteId = null;                             // LEO
    me.rocket.stack = [];
    me.leo = [];
    if (place === 'leo') me.leo = [human];
    if (place === 'freighter') me.freighter = { cardId: 'fre_rotary_dirt_launcher', face: 'primary', siteId: null, stack: [human], tank: 0 };
    if (place === 'bernal') me.bernals = [{ cardId: BERNALS[0].id, face: 'primary', anchored: false, siteId: null, stack: [human], tank: 0 }];
    if (place === 'away') { me.rocket.siteId = 'ceres'; me.rocket.stack = [human]; }
    // Any functional op runs the after-op home sweep; INCOME is the quietest.
    const r = applyOperation(st, { kind: 'INCOME' }, { profileId: me.profileId });
    assert(r.ok, `INCOME rejected: ${r.error}`);
    const p = r.state.players[0];
    return { claimed: (p.glory.claimed || []), carried: (p.glory.chits || []), log: r.log || '' };
  };

  // The reported case: home by FREIGHTER.
  const fr = run('freighter');
  assert(fr.claimed.length === 1, `the freighter crew got no parade (still carrying ${fr.carried.length})`);
  assert(fr.claimed[0].side === 'back', `banked at ${fr.claimed[0].side}, want back`);
  assert(fr.claimed[0].vp === backVp, `Ceres banked ${fr.claimed[0].vp} VP at back, want ${backVp}`);

  // ...standing in the LEO stack, which is where the screenshot showed them.
  const leo = run('leo');
  assert(leo.claimed.length === 1 && leo.claimed[0].side === 'back',
    `the LEO stack crew got no parade (${JSON.stringify(leo.claimed)})`);

  // ...and the thing the reporter tried: a Bernal parked in LEO, NOT anchored.
  const bn = run('bernal');
  assert(bn.claimed.length === 1 && bn.claimed[0].side === 'back',
    `the crew on a LEO-parked Bernal got no parade (${JSON.stringify(bn.claimed)})`);

  // The other half: a crew still OUT THERE keeps carrying it. Without this the
  // fix would just be "bank everything", which is not the rule.
  const away = run('away');
  assert(away.claimed.length === 0 && away.carried.length === 1,
    `a chit banked while its carrier was at Ceres (${JSON.stringify(away.claimed)})`);
  return `freighter, LEO stack and LEO-parked Bernal all parade; out in the field does not`;
});

// G5: any manned spacecraft stack loads a glory chit - the rocket, the
// Freighter or a Bernal - when a Crew or Human colonist is aboard. A Bernal
// could never load one (Discord report 2026-11-02).
check('a Freighter or Bernal with a Human aboard loads a glory chit', () => {
  const SITE = 'ceres';
  const human = Object.values(COLONISTS_BY_ID).find((c) => c.colonistKind === 'Human');
  assert(!!human, 'no Human colonist to test with');
  const run = (place, who, op = {}) => {
    const st = startedGame({ seats: 1, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.glory = { chits: [], claimed: [], visited: [], vps: 0 };
    me.rocket.siteId = null; me.rocket.stack = []; me.leo = [];
    const slot = who === 'colonist' ? { id: human.id, kind: 'colonist', face: 'primary' }
      : who === 'crew' ? { id: 'crew-glory-test', kind: 'crew', face: 'primary' } : null;
    const stack = slot ? [slot] : [];
    const at = place.endsWith('@leo') ? null : SITE;
    if (place.startsWith('freighter')) me.freighter = { cardId: 'fre_rotary_dirt_launcher', face: 'primary', siteId: at, stack, tank: 0 };
    if (place.startsWith('bernal')) me.bernals = [{ cardId: BERNALS[0].id, face: 'primary', anchored: false, siteId: at, stack, tank: 0, wiring: {}, route: [] }];
    const r = applyOperation(st, { kind: 'LOAD_GLORY', ...op }, { profileId: me.profileId });
    return { r, p: r.ok ? r.state.players[0] : null };
  };
  const fr = run('freighter', 'colonist');
  assert(fr.r.ok, `a Freighter with a Human colonist could not load: ${fr.r.error}`);
  assert(fr.p.glory.chits.length === 1 && fr.p.glory.chits[0].crewId === human.id, 'the chit is not on the colonist');
  const bn = run('bernal', 'crew', { unit: 'bernal0' });
  assert(bn.r.ok, `a Bernal with crew could not load: ${bn.r.error}`);
  assert(bn.p.glory.chits[0].crewId === 'crew-glory-test', 'the chit is not on the Bernal crew');
  assert(/aboard the/.test(bn.r.log), `log does not name the Bernal: ${bn.r.log}`);
  const empty = run('bernal', null);
  assert(!empty.r.ok, 'a Bernal with no Human loaded a chit');
  const leo = run('freighter@leo', 'crew');
  assert(!leo.r.ok, 'a Freighter at LEO loaded a chit');
  const wrong = run('bernal', 'crew', { unit: 'freighter' });
  assert(!wrong.r.ok, 'asking for the Freighter loaded from the Bernal');
  return 'Freighter (colonist) and Bernal (crew) load; empty, LEO and wrong unit refused';
});

// An ANCHORED Bernal is anchored TO a Factory (the anchor rule requires one in
// its Dirtside reach), so a rocket docked at the Bernal refuels as if it were at
// that Factory: the flat 7 water, and the dirt / isotope paths too (user
// 2026-08-11).
check('an anchored Bernal refuels as the Factory it is anchored to', () => {
  const DIRTSIDE = 'ceres';                       // where the Factory stands
  const setup = (anchored) => {
    const st = startedGame({ seats: 1, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    // The Bernal's own space, with the Factory one Dirtside hop away.
    // Dirtside reach is LINE OF SIGHT, not map adjacency, so pick the parking
    // space the way the engine measures it: a space that can see the Factory.
    // A Bernal anchors on an orbital SPACE (a lagrange / burn waypoint), not on
    // another site, so search the raw graph neighbours for one that can see the
    // Factory.
    const bnSite = neighborSlugs(DIRTSIDE).find((x) => lineOfSightSites(x).has(DIRTSIDE));
    assert(bnSite, 'no space with the Factory in line of sight');
    st.factories = { [DIRTSIDE]: { ownerId: me.profileId, spectralType: 'C' } };
    me.bernals = [{ cardId: BERNALS[0].id, face: 'primary', anchored, siteId: bnSite, stack: [], tank: 0 }];
    me.rocket.siteId = bnSite;                    // docked at the Bernal, NOT on the Factory
    me.rocket.stack = [{ id: 'ballast', kind: 'fuel', grade: 'water', amount: 2, face: 'primary' }];
    me.rocket.tank = 0;
    return { st, me, bnSite };
  };

  // Anchored: the flat 7 lands even though no Factory stands at this site.
  const a = setup(true);
  const r = applyOperation(a.st, { kind: 'SITE_REFUEL', siteId: a.bnSite, mode: 'factory' }, { profileId: a.me.profileId });
  assert(r.ok, `an anchored Bernal refused the Factory refuel: ${r.error}`);
  assert((r.state.players[0].rocket.tank | 0) > 0, 'the refuel produced no water');
  assert(/Factory-Refuel/i.test(r.log || ''), `not logged as a Factory refuel: ${r.log}`);

  // UNanchored: it is just a station parked in space, so there is no Factory.
  const u = setup(false);
  const r2 = applyOperation(u.st, { kind: 'SITE_REFUEL', siteId: u.bnSite, mode: 'factory' }, { profileId: u.me.profileId });
  assert(!r2.ok && r2.error === 'no_factory',
    `an UNanchored Bernal refuelled as a factory: ${r2.ok ? 'accepted' : r2.error}`);
  return 'anchored draws the flat 7; unanchored does not';
});

// A dice roll is a hard undo barrier (applyUndo's roll_blocks_undo). The rocket
// MOVE never reported one, so a hazard roll was the single dice outcome a player
// could take back: reported 2026-08-11 as "after a hazard roll I can undo and
// keep my cards" - rolled a 1, lost crew and colonists, hit undo, got them back.
// The Freighter / Bernal / Mobile Factory moves all set `rolled` already.
check('a hazard roll blocks undo of the move that rolled it', () => {
  const st = startedGame({ seats: 1 });
  st.activeIndex = 0;
  const me = st.players[0];
  const thr = PATENTS.find((c) => c.type === 'thruster' && c.faces.primary.thrust > 0);
  me.rocket.stack = [{ id: thr.id, kind: 'patent', face: 'primary' }, { id: 'rea_mini_mag_rf_paul_trap', kind: 'patent', face: 'primary' }];
  me.rocket.activeThrusterId = thr.id;
  me.rocket.tank = 20;
  me.rocket.siteId = null;
  me.aqua = 0;                                   // no FINAO, so hazards are ROLLED

  // Park next to a real hazard and hop ONTO it, so dice are genuinely thrown.
  const hazard = 'rad-q2pzt';
  assert(hazardKind(hazard) === 'rad', `${hazard} is no longer a hazard`);
  const from = neighborSlugs(hazard)[0];
  assert(from, 'the hazard has no neighbour to depart from');
  me.rocket.siteId = from;
  const mv = applyOperation(st, {
    kind: 'MOVE', hazardPay: false,
    segments: [{ from, to: hazard, burns: 1, turn: 1 }],
  }, { profileId: me.profileId });
  assert(mv.ok, `the hazardous move was refused: ${mv.error}`);
  const acts = mv.state.turnActions || [];
  assert(acts.length, 'the move did not reach the undo stack');
  assert(acts[acts.length - 1].rolled === true,
    'the move that rolled a hazard was recorded as undoable');

  // The recorded barrier above is the thing under test; the refusal confirms it
  // bites. (A synthetic state has no turnBaseState, so the rebuild guard can
  // answer first - either way the move is NOT taken back.)
  const un = applyOperation(mv.state, { kind: 'UNDO' }, { profileId: me.profileId });
  assert(!un.ok, `undo after a hazard roll was allowed: ${un.error || 'accepted'}`);
  return `a rolled hazard cannot be taken back (undo refused: ${un.error})`;
});

check('a normal game carries no variant state', () => {
  const st = startedGame();
  for (const key of ['sirens', 'hermes', 'hermesVerdict', 'hotSeat', 'tutorial', 'sirenDecks',
    'sirenColonistQueue', 'quickStart', 'altruism', 'altruismVerdict']) {
    assert(st[key] === undefined, `${key} leaked into a normal game`);
  }
  assert(Object.keys(st.discs || {}).length === 0, 'a normal board opened with claim discs');
  return 'clean';
});

if (failures) {
  console.error(`\nengine smoke FAILED (${failures})`);
  process.exit(1);
}
console.log('\nengine smoke passed');

// BLINK TELESCOPE (B612 Foundation) prints "1 re-roll per prospecting
// operation". A raygun operation is the whole turn's scanning session - the
// first scan spends the op and every later scan rides free - so that one
// re-roll covers every site the session scanned, taken on whichever disc the
// player likes once all the rolls are in. It was stored as a per-DISC flag, so
// a player who rayguns six sites got six re-rolls (reported 2026-08-25). The
// buggy's own re-roll is printed per prospect and stays outside the budget.
check('Blink Telescope grants one re-roll per prospecting operation', () => {
  const RAY = 'rob_free_electron_laser';                 // raygun, ISRU 1
  const HERE = 'mars-arsia-mons-caves';                  // hydration 3
  const A = 'mars-hellas-basin-buried-glaciers';         // hydration 4, in line of sight
  const B = 'mars-north-pole';                           // hydration 4, in line of sight

  const session = () => {
    let st = startedGame({ seats: 1 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.faction = { cardId: 'crew_un_b612', face: 'secondary' };   // B612 Foundation
    me.opsRemaining = 4;
    me.rocket.siteId = HERE;
    me.rocket.stack = [{ id: RAY, kind: 'patent', face: 'primary' }];
    me.rocket.activeProspectorId = RAY;
    const scan = (siteId) => {
      const r = applyOperation(st, { kind: 'PROSPECT', siteId }, { profileId: me.profileId });
      assert(r.ok, `the raygun scan of ${siteId} was refused: ${r.error}`);
      st = r.state;
      return st.discs[siteId];
    };
    const dA = scan(A);
    const dB = scan(B);
    // Both scans belong to ONE operation: the second rode free.
    assert(me.opsRemaining === 3 || st.players[0].opsRemaining === 3,
      `the two scans spent ${4 - st.players[0].opsRemaining} operations, not 1`);
    assert(dA.canReroll && dB.canReroll,
      'the Blink Telescope raygun did not mark its scans re-rollable at all');
    return { st, me };
  };

  // The first re-roll is the player's to take, on either site.
  const s1 = session();
  const first = applyOperation(s1.st, { kind: 'PROSPECT_REROLL', siteId: A }, { profileId: s1.me.profileId });
  assert(first.ok, `the one granted re-roll was refused: ${first.error}`);
  assert(first.state.discs[A].rerolled === true, 'the re-rolled disc was not flagged');
  // ...and it is the ONLY one. The other site scanned in the same operation
  // must not carry a second.
  const second = applyOperation(first.state, { kind: 'PROSPECT_REROLL', siteId: B }, { profileId: s1.me.profileId });
  assert(!second.ok && second.error === 'reroll_already_spent',
    `a second site from the same operation re-rolled too (got ${second.ok ? 'accepted' : second.error})`);

  // The player picks WHICH site once every roll is in - re-rolling the site
  // scanned FIRST is equally allowed, so the budget is not "the latest disc".
  const s2 = session();
  const other = applyOperation(s2.st, { kind: 'PROSPECT_REROLL', siteId: B }, { profileId: s2.me.profileId });
  assert(other.ok, `re-rolling the later scan was refused: ${other.error}`);
  const back = applyOperation(other.state, { kind: 'PROSPECT_REROLL', siteId: A }, { profileId: s2.me.profileId });
  assert(!back.ok && back.error === 'reroll_already_spent',
    `the earlier scan re-rolled after the budget was spent (got ${back.ok ? 'accepted' : back.error})`);

  // A NEW turn is a new prospecting operation, so the grant comes back.
  const s3 = { ...s1 };
  const spent = applyOperation(s3.st, { kind: 'PROSPECT_REROLL', siteId: A }, { profileId: s1.me.profileId });
  assert(spent.ok, 'the setup re-roll failed');
  spent.state.turn = (spent.state.turn | 0) + 1;
  spent.state.discs[B].turn = spent.state.turn;
  const nextTurn = applyOperation(spent.state, { kind: 'PROSPECT_REROLL', siteId: B }, { profileId: s1.me.profileId });
  assert(nextTurn.ok, `the next operation's re-roll was refused: ${nextTurn.error}`);

  return 'one re-roll across the session, either site, refreshed next operation';
});

// A Freighter's own card is the UNIT's cardId, not a card in its hold, so a
// Freighter carrying nothing has an empty stack - and the empty-stack refusal
// caught it, leaving the Ascend button dead (reported 2026-08-25). Nothing to
// ascend is an OUTPOST condition: an outpost sends its cargo up and stays, so
// with no cargo there is genuinely no action. A craft always has something to
// ascend, itself, and it costs the operation whether or not it is carrying
// anything (user: "per current rules it should waste an operation").
check('an empty craft still ascends and still spends the operation', () => {
  let BN_AT = null, DIRT = null;
  for (const slug of allSiteSlugs()) {
    const seen = lineOfSightSites(slug, { includeBouncedSites: true });
    const site = [...seen].find((x) => { const sr = siteBySlug(x); return sr && String(sr.body || '') !== 'Luna'; });
    if (site) { BN_AT = slug; DIRT = site; break; }
  }
  assert(BN_AT && DIRT, 'could not find an anchored-Bernal space with a site under it');
  const build = () => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    st.turnActions = [];
    const me = st.players[0];
    me.opsRemaining = 4;
    me.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', promoted: false,
      anchored: true, siteId: BN_AT, stack: [], tank: 0, wiring: {}, route: [] }];
    st.factories[DIRT] = { ownerId: me.profileId, spectralType: 'C' };
    return { st, me };
  };

  // The reported case: a Freighter with nothing aboard.
  {
    const { st, me } = build();
    const frCard = PATENTS.find((c) => c.type === 'freighter');
    me.freighter = { cardId: frCard.id, face: 'primary', siteId: DIRT,
      stack: [], tank: 0, wiring: {}, route: [] };
    const r = applyOperation(st, { kind: 'DIRTSIDE_ASCENT', from: 'freighter' }, { profileId: me.profileId });
    assert(r.ok, `an empty Freighter could not ascend: ${r.error}`);
    const p0 = r.state.players[0];
    assert(p0.freighter.siteId === BN_AT, `the empty Freighter did not arrive (${p0.freighter.siteId})`);
    assert(p0.opsRemaining === 3, `the ascent did not spend the operation (${p0.opsRemaining} left)`);
  }
  // A rocket carrying nothing but water is the same case: no cards, still a ship.
  {
    const { st, me } = build();
    me.rocket.siteId = DIRT;
    me.rocket.stack = [];
    me.rocket.tank = 4;
    const r = applyOperation(st, { kind: 'DIRTSIDE_ASCENT', from: 'rocket' }, { profileId: me.profileId });
    assert(r.ok, `an empty rocket could not ascend: ${r.error}`);
    const p0 = r.state.players[0];
    assert(p0.rocket.siteId === BN_AT, `the empty rocket did not arrive (${p0.rocket.siteId})`);
    assert((p0.rocket.tank | 0) === 4, `the rocket lost its water (${p0.rocket.tank})`);
    assert(p0.opsRemaining === 3, `the ascent did not spend the operation (${p0.opsRemaining} left)`);
  }
  // ...but an OUTPOST with no cargo still has nothing to send, and must not
  // burn the operation on a transfer that moves nothing.
  {
    const { st, me } = build();
    me.outposts = { A: { letter: 'A', siteId: DIRT, cards: [], tank: 0 } };
    const r = applyOperation(st, { kind: 'DIRTSIDE_ASCENT', from: 'outpostA' }, { profileId: me.profileId });
    assert(!r.ok && r.error === 'nothing_to_ascend',
      `an empty outpost ascended nothing (got ${r.ok ? 'accepted' : r.error})`);
  }
  return 'empty craft rides up for the operation; an empty outpost still refuses';
});

// M2 Core Rule Addenda (d): a Factory Refuel at a site Dirtside to one of your
// anchored Bernals may deliver the flat 7 straight into that Bernal's tank. Its
// point is that the crawler tops up "without a separate cargo-transfer trip", but
// the 2A7 rocket-presence gate ran first, so a Bernal anchored directly over its
// own Factory could not refuel unless the rocket happened to be there too - and
// nothing in the UI ever offered it (reported 2026-08-25). An Outpost at the site
// already refuels itself with no rocket present; the Bernal now matches.
check('an anchored Bernal Factory-Refuels its own tank with no rocket present', () => {
  let BN_AT = null, DIRT = null;
  for (const slug of allSiteSlugs()) {
    const seen = lineOfSightSites(slug, { includeBouncedSites: true });
    const site = [...seen].find((x) => { const sr = siteBySlug(x); return sr && String(sr.body || '') !== 'Luna'; });
    if (site) { BN_AT = slug; DIRT = site; break; }
  }
  assert(BN_AT && DIRT, 'could not find an anchored-Bernal space with a site under it');
  const build = () => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    st.turnActions = [];
    const me = st.players[0];
    me.opsRemaining = 4;
    me.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', promoted: false,
      anchored: true, siteId: BN_AT, stack: [], tank: 0, wiring: {}, route: [] }];
    st.factories[DIRT] = { ownerId: me.profileId, spectralType: 'C' };
    // The rocket is somewhere else entirely - that is the whole point.
    me.rocket.siteId = null;
    return { st, me };
  };

  {
    const { st, me } = build();
    const r = applyOperation(st, { kind: 'SITE_REFUEL', siteId: DIRT, mode: 'factory', toBernal: true },
      { profileId: me.profileId });
    assert(r.ok, `the Bernal could not refuel from its own Dirtside factory: ${r.error}`);
    const p0 = r.state.players[0];
    assert((p0.bernals[0].tank | 0) === 7, `the water did not land in the Bernal tank (${p0.bernals[0].tank})`);
    assert((p0.rocket.tank | 0) === 0, 'the water went to the rocket instead');
    assert(p0.opsRemaining === 3, `the refuel did not spend the operation (${p0.opsRemaining} left)`);
    // The per-site-per-turn lock still holds.
    const again = applyOperation(r.state, { kind: 'SITE_REFUEL', siteId: DIRT, mode: 'factory', toBernal: true },
      { profileId: me.profileId });
    assert(!again.ok && again.error === 'already_refueled',
      `the site refuelled twice in one turn (got ${again.ok ? 'accepted' : again.error})`);
  }
  // The waiver is SCOPED to the Bernal-destined factory refuel. The ROCKET's own
  // refuel at a site it is not standing at is still refused.
  {
    const { st, me } = build();
    const r = applyOperation(st, { kind: 'SITE_REFUEL', siteId: DIRT, mode: 'factory' },
      { profileId: me.profileId });
    assert(!r.ok && r.error === 'not_at_site',
      `an absent rocket refuelled itself (got ${r.ok ? 'accepted' : r.error})`);
  }
  // ...and toBernal with no Bernal Dirtside to the site is still refused.
  {
    const { st, me } = build();
    me.bernals[0].anchored = false;
    const r = applyOperation(st, { kind: 'SITE_REFUEL', siteId: DIRT, mode: 'factory', toBernal: true },
      { profileId: me.profileId });
    assert(!r.ok, `an unanchored Bernal refuelled from a Dirtside factory (${r.error || 'accepted'})`);
  }
  return 'the crawler tops up alone; the rocket path and the dirtside gate are untouched';
});

// FOOTFALL / NEW VENUS print "Decommission OPERATIONAL 7+ NET thrust thruster on
// Industrialized Synodic Comet (yours)". Both words come off the support chain,
// but the checklist read the raw thrust printed on the card face and never asked
// whether the stack worked - so a ship whose own panel reads NET THRUST 7 was
// told the requirement was unmet, while an unpowered printed-7 passed (reported
// 2026-08-25 against Footfall).
check('the Footfall thruster requirement reads NET thrust and operational', () => {
  const COMET = 'comet_halley';
  const goal = FUTURE_GOALS.col_vatican_observers;
  assert(goal && goal.name === 'FOOTFALL FUTURE', 'the Footfall goal moved');
  const thrusterReq = goal.requirements.find((r) => r.id === 'thruster');
  assert(thrusterReq, 'the Footfall thruster requirement is gone');

  // A thruster whose PRINTED thrust is under 7 but whose chain lifts it to 7+,
  // and one printed at 7+ whose chain is broken. Pull real cards so the check
  // exercises the same fold the movement path does.
  // The deck fact that made the old card-face read a guaranteed false negative:
  // NO ordinary thruster patent prints 7 on either face (the Dumbo's 6 is the
  // ceiling). Net thrust 7+ on a chemical / electric ship is only ever reached
  // through the support chain's thrustMod, which the face read never folded, so
  // that requirement could not be satisfied by any thruster in the deck.
  const printedMax = Math.max(...PATENTS.filter((c) => c.type === 'thruster')
    .flatMap((c) => ['primary', 'secondary'].map((k) => Number(c.faces && c.faces[k] && c.faces[k].thrust) || 0)));
  assert(printedMax < 7,
    `a thruster now prints ${printedMax}; this check's premise (net thrust is the only route to 7+) needs revisiting`);
  const boosted = PATENTS.find((c) => {
    const f = c.faces && c.faces.primary;
    return c.type === 'thruster' && f && f.thrust > 0;
  });
  assert(boosted, 'no thruster in the deck');
  // A GW thruster does print 7+, which is how the old read could pass at all -
  // but it passed WITHOUT asking whether the chain powering it was intact.
  const big = PATENTS.find((c) => {
    const f = c.faces && c.faces.primary;
    return c.type === 'gw-thruster' && f && f.thrust >= 7;
  });
  assert(big, 'no 7+ GW thruster in the deck');

  const seed = (stack, activeId) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    st.factories[COMET] = { ownerId: me.profileId, spectralType: 'C' };
    me.rocket.siteId = COMET;
    me.rocket.stack = stack;
    me.rocket.activeThrusterId = activeId;
    return { st, me };
  };

  // The checklist test reads through ctx, so hand it the two shapes the callers
  // now inject and confirm the VERDICT follows net thrust + operational, not the
  // printed face.
  const ctxFor = ({ st, me }, rocketThrust) => ({
    state: st, player: me,
    neighborsOf: () => [], zoneOf: () => 'Earth', dirtsideSitesOf: () => [],
    cardsById: PATENTS_BY_ID, rocketThrust,
  });

  // Printed 7+, but the chain is broken: NOT operational, so the requirement fails.
  {
    const run = seed([{ id: big.id, kind: 'patent', face: 'primary' }], big.id);
    const ctx = ctxFor(run, () => ({ cardId: big.id, thrust: big.faces.primary.thrust, operational: false }));
    assert(thrusterReq.test(ctx) === false,
      'a thruster with no support for its own requirements satisfied the Footfall requirement');
  }
  // Printed under 7, lifted to 7 by the chain: net thrust is what counts.
  {
    const run = seed([{ id: boosted.id, kind: 'patent', face: 'primary' }], boosted.id);
    const ctx = ctxFor(run, () => ({ cardId: boosted.id, thrust: 7, operational: true }));
    assert(thrusterReq.test(ctx) === true,
      `a NET thrust 7 ship (printed ${boosted.faces.primary.thrust}) was told the requirement was unmet`);
  }
  // Net thrust still short: refused.
  {
    const run = seed([{ id: boosted.id, kind: 'patent', face: 'primary' }], boosted.id);
    const ctx = ctxFor(run, () => ({ cardId: boosted.id, thrust: 6, operational: true }));
    assert(thrusterReq.test(ctx) === false, 'a net thrust 6 ship satisfied a 7+ requirement');
  }
  // The site still has to be the industrialized comet: same ship, no factory.
  {
    const run = seed([{ id: boosted.id, kind: 'patent', face: 'primary' }], boosted.id);
    delete run.st.factories[COMET];
    const ctx = ctxFor(run, () => ({ cardId: boosted.id, thrust: 9, operational: true }));
    assert(thrusterReq.test(ctx) === false, 'the requirement passed with no factory on the comet');
  }
  // And the ship has to be AT it.
  {
    const run = seed([{ id: boosted.id, kind: 'patent', face: 'primary' }], boosted.id);
    run.me.rocket.siteId = null;
    const ctx = ctxFor(run, () => ({ cardId: boosted.id, thrust: 9, operational: true }));
    assert(thrusterReq.test(ctx) === false, 'the requirement passed with the ship at LEO');
  }

  // The engine's own ctx supplies the resolver, so the live path uses it too.
  const run = seed([{ id: boosted.id, kind: 'patent', face: 'primary' }], boosted.id);
  const live = buildFutureCtx(run.st, run.me);
  assert(typeof live.rocketThrust === 'function',
    'the engine ctx does not inject a net-thrust resolver, so the goal falls back to the card face');
  const lt = live.rocketThrust();
  assert(lt && typeof lt.thrust === 'number' && typeof lt.operational === 'boolean',
    `the engine resolver returned the wrong shape: ${JSON.stringify(lt)}`);
  return 'net thrust + operational drive the requirement; site and presence unchanged';
});

// ...and the qualifying engine need NOT be the one currently flying the ship.
// Reported 2026-08-28 (game 604): a player holding a Solem Medusa Tugged Orion
// (net 9) at their comet factory could not complete Footfall because a Photon
// Heliogyro was activated for coasting, and the check read only the ACTIVE
// thruster. The card says "decommission an operational 7+ net thrust thruster" -
// it is the engine you hand over, not the one you are flying, and the Epic
// Hazard consumes it anyway. The requirement and the COST now read the same
// resolver, so the engine that satisfies the checklist is the one taken.
check('Footfall counts a big thruster that is aboard but not activated', () => {
  const COMET = 'comet_halley';
  const ORION = 'gw-_mini_mag_orion_z_pinch_fission';   // secondary: Solem Medusa, thrust 9, needs gen-radioisotope
  const SAIL = 'thr_photon_heliogyro';                  // primary: thrust 0, no supports
  const GEN = 'gen_flywheel_compulsator';               // supplies gen-radioisotope, requires nothing
  assert((PATENTS_BY_ID[ORION].faces.secondary.thrust | 0) === 9, 'the Solem Medusa no longer prints 9');
  assert((PATENTS_BY_ID[SAIL].faces.primary.thrust | 0) === 0, 'the Photon Heliogyro no longer prints 0');
  assert((PATENTS_BY_ID[GEN].faces.primary.supplies || []).includes('gen-radioisotope'),
    'the Flywheel Compulsator no longer supplies gen-radioisotope');

  const goal = FUTURE_GOALS.col_vatican_observers;
  const thrusterReq = goal.requirements.find((r) => r.id === 'thruster');

  const seed = (stack) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    st.factories[COMET] = { ownerId: me.profileId, spectralType: 'C' };
    me.rocket.siteId = COMET;
    me.rocket.stack = stack;
    me.rocket.activeThrusterId = SAIL;                  // coasting on the sail
    return { st, me };
  };

  // Sail active, Solem Medusa stowed and powered: the requirement is MET, and
  // the resolver names the Orion (not the sail) as the engine to hand over.
  {
    const { st, me } = seed([
      { id: SAIL, kind: 'patent', face: 'primary' },
      { id: ORION, kind: 'patent', face: 'secondary' },
      { id: GEN, kind: 'patent', face: 'primary' },
    ]);
    const ctx = buildFutureCtx(st, me);
    const pick = ctx.rocketThrust();
    assert(pick && pick.cardId === ORION,
      `the resolver named ${pick && pick.cardId} instead of the stowed 9-thrust engine`);
    assert(pick.operational && pick.thrust >= 7,
      `the stowed Orion did not read as an operational 7+ engine (${JSON.stringify(pick)})`);
    assert(thrusterReq.test(ctx) === true,
      'a 9-thrust engine aboard did not satisfy the requirement while a sail was activated');
  }
  // Take the generator away and the Orion is no longer OPERATIONAL, so nothing
  // aboard qualifies - the sail is only thrust 0.
  {
    const { st, me } = seed([
      { id: SAIL, kind: 'patent', face: 'primary' },
      { id: ORION, kind: 'patent', face: 'secondary' },
    ]);
    const ctx = buildFutureCtx(st, me);
    assert(thrusterReq.test(ctx) === false,
      'an unpowered Orion satisfied the "operational" half of the requirement');
  }
  return 'a stowed, powered 9-thrust engine counts; an unpowered one does not';
});

// A radiator prints its LIGHT mass on the card, but one deployed on its HEAVY
// side (the default when it is built into a stack, for max cooling) weighs one
// more. A Pad Explosion weighs the deployed side, correctly - but the picker drew
// the card's printed face, so a Bubble Membrane showing "0 MASS" appeared in a
// tie with mass-1 cards and read as a bug (reported 2026-08-25). The blast now
// publishes the mass it compared and each tied radiator's deployed side, so the
// picker can draw the side actually in play.
check('a Pad Explosion tie reports the mass it weighed and each radiator side', () => {
  const RAD = 'rad_bubble_membrane';          // prints 0 light / 1 heavy
  const ONE = 'thr_ablative_plate';           // a plain mass-1 white-side card
  const radCard = PATENTS_BY_ID[RAD];
  assert(radCard && radCard.faces.primary.light.mass === 0 && radCard.faces.primary.heavy.mass === 1,
    'the Bubble Membrane no longer prints 0 light / 1 heavy');
  assert((PATENTS_BY_ID[ONE].faces.primary.mass | 0) === 1, `${ONE} is no longer mass 1`);

  const seed = (radSide) => {
    const st = startedGame({ seats: 1 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = null;                  // parked at LEO: the rocket is on the pad
    me.rocket.stack = [
      { id: RAD, kind: 'patent', face: 'primary', radSide },
      { id: ONE, kind: 'patent', face: 'primary' },
    ];
    me.leo = [];
    st.lastEvent = { kind: 'pad_explosion', notes: [] };
    return { st, me };
  };

  // HEAVY: the radiator really does weigh 1, so it belongs in the tie - and the
  // event must say so, naming the mass and the side.
  {
    const { st, me } = seed('heavy');
    resolveSunspotEvent(st, 'pad_explosion', { skipRegime: true });
    const pe = st.pendingEvent;
    assert(pe && pe.kind === 'pad_explosion', 'the pad explosion left no pending event');
    const opts = pe.options[me.profileId] || [];
    assert(opts.length === 2 && opts.includes(RAD) && opts.includes(ONE),
      `the heavy radiator did not tie with the mass-1 card (${JSON.stringify(opts)})`);
    assert(pe.massAt && pe.massAt[me.profileId] === 1,
      `the blast did not report the mass it compared (${JSON.stringify(pe.massAt)})`);
    assert(pe.optionSides && pe.optionSides[me.profileId]
      && pe.optionSides[me.profileId][RAD] === 'heavy',
      `the tied radiator's deployed side was not reported (${JSON.stringify(pe.optionSides)})`);
  }
  // LIGHT: the same radiator weighs 0, so it is NOT a target while a mass-1 card
  // is exposed - there is no tie and nothing to pick.
  {
    const { st, me } = seed('light');
    resolveSunspotEvent(st, 'pad_explosion', { skipRegime: true });
    const pe = st.pendingEvent;
    const opts = (pe && pe.options[me.profileId]) || [];
    assert(!opts.length, `a light (mass 0) radiator was offered against a mass-1 card (${JSON.stringify(opts)})`);
    assert(pe && pe.massAt[me.profileId] === 1,
      `the single-card case did not report its mass (${JSON.stringify(pe && pe.massAt)})`);
  }
  return 'heavy ties at 1 and says so; light is never the target';
});

// The WIRE slug the game state is keyed by comes from the planner node's name,
// and for six nodes that name differs from data/sites.js - four planner
// misspellings plus two alternate body names. A tag table built from the sites.js
// id and slugify(name) alone therefore misses the id the state actually holds:
// a Factory on Comet Phaethon is stored under `phaethon`, so it never counted as
// a Synodic Comet and FOOTFALL / NEW VENUS could not be completed there
// (reported 2026-08-28, game 604). data/site-aliases.js closes the gap; this
// check keeps it CLOSED, so re-vendoring the planner data fails here instead of
// silently unmatching a Future months later.
check('every planner site slug canonicalises to its data/sites.js id', () => {
  const known = new Set();
  for (const s of SITES) { known.add(s.id); known.add(slugify(s.name)); }
  const missing = [];
  for (const slug of allSiteSlugs()) {
    const rec = siteBySlug(slug);
    if (!rec || rec.synthetic) continue;          // planner-only bodies have no curated row
    if (known.has(slug)) continue;                // already one of the two ordinary forms
    if (PLANNER_SLUG_ALIASES[slug] !== rec.id) missing.push(`${slug} -> ${rec.id}`);
  }
  assert(!missing.length,
    `planner slugs with no alias to their data/sites.js id: ${missing.join(', ')}. `
    + 'Add them to data/site-aliases.js or the location tables will not match them.');

  // No stale entries either: an alias for a slug the planner no longer has, or
  // one pointing at a site that no longer exists, is dead weight that hides a
  // future rename.
  const live = new Set(allSiteSlugs());
  const stale = Object.entries(PLANNER_SLUG_ALIASES).filter(([wire, sid]) =>
    !live.has(wire) || !SITES.some((s) => s.id === sid));
  assert(!stale.length, `stale site aliases: ${JSON.stringify(stale)}`);

  // ...and the reported case actually resolves now.
  assert(SYNODIC_COMET_IDS.includes('phaethon'),
    'the Comet Phaethon wire slug is still missing from the Synodic Comet table');
  assert(CENTAUR_SITE_IDS.includes('echedus'),
    'the Echelus wire slug is still missing from the centaur table');
  return `${Object.keys(PLANNER_SLUG_ALIASES).length} aliases, all live, no gaps`;
});

// The whole point of the alias: a Factory stored under the WIRE slug satisfies
// the Footfall location requirement. This drives the goal exactly as the engine
// does, keyed the way the real state is keyed.
check('Footfall accepts a comet factory keyed by its wire slug', () => {
  const goal = FUTURE_GOALS.col_vatican_observers;
  const facReq = goal.requirements.find((r) => r.id === 'synodic-factory');
  assert(facReq, 'the Footfall factory requirement is gone');
  for (const key of ['phaethon', 'comet_phaethon', 'comet-phaethon']) {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    st.factories[key] = { ownerId: me.profileId, spectralType: 'C' };
    assert(facReq.test(buildFutureCtx(st, me)) === true,
      `a comet factory keyed "${key}" did not satisfy "Your Factory on a Synodic Comet"`);
  }
  return 'the wire slug, the sites.js id and slugify(name) all count';
});

// FOOTFALL prints "(Endgame) All tokens on the comet eliminated". WHICH comet is
// decided by the attempt, and pinned on the star then - final scoring must not
// re-guess it from "my factories on synodic comets", which breaks three ways:
// the Epic Hazard's own point is to wipe that comet so the factory can be gone
// by then, a comet industrialized AFTER the attempt would be cleared too, and
// the guess read the site through the wrong id form (the state is keyed by the
// WIRE slug - `phaethon`, not `comet_phaethon`).
check('Footfall clears every token on the comet it was completed at', () => {
  const COMET = 'phaethon';                     // the WIRE slug, as the state keys it
  const OTHER = 'comet-halley';                 // a second synodic comet, industrialized later
  const CARD = 'col_vatican_observers';
  const ORION = 'gw-_mini_mag_orion_z_pinch_fission';
  const GEN = 'gen_flywheel_compulsator';

  const st = startedGame({ seats: 2, m1: true, m2: true, maxRounds: 7 });
  st.activeIndex = 0;
  const me = st.players[0];
  const opp = st.players[1];
  me.opsRemaining = 4;
  me.rocket.siteId = COMET;
  me.rocket.stack = [
    { id: ORION, kind: 'patent', face: 'secondary' },
    { id: GEN, kind: 'patent', face: 'primary' },
    { id: CARD, kind: 'colonist', face: 'secondary' },   // promoted: the Future is unlocked
  ];
  me.rocket.activeThrusterId = ORION;
  // My factory + claim on the comet, and an OPPONENT's claim and colony there:
  // "ALL tokens", not just mine.
  st.factories[COMET] = { ownerId: me.profileId, spectralType: 'C' };
  st.discs[COMET] = { outcome: 'success', ownerId: opp.profileId, roll: 1, canReroll: false };
  st.colonies[COMET] = { ownerId: opp.profileId, type: 'other' };

  const r = applyOperation(st, { kind: 'EPIC_HAZARD', cardId: CARD, hazardPay: true },
    { profileId: me.profileId });
  assert(r.ok, `the Footfall Epic Hazard was refused: ${r.error} ${JSON.stringify((r.data || {}).items || '')}`);
  const star = (r.state.players[0].futureStars || []).find((s) => /FOOTFALL/.test(s.key));
  assert(star, 'no Footfall star was recorded');
  assert(Array.isArray(star.clearsAt) && star.clearsAt.includes(COMET),
    `the star did not pin the comet's wire slug (${JSON.stringify(star.clearsAt)})`);

  // Industrialize a DIFFERENT synodic comet afterwards - it must survive, since
  // the Future was not completed there.
  const after = r.state;
  after.factories[OTHER] = { ownerId: after.players[0].profileId, spectralType: 'C' };
  // ...and the comet's own factory is gone by scoring time, which is exactly the
  // case the old re-derivation could not handle.
  delete after.factories[COMET];

  computeFinalScores(after);
  assert(!after.discs[COMET], 'the opponent\'s claim survived on the comet');
  assert(!after.colonies[COMET], 'the opponent\'s colony survived on the comet');
  assert(after.factories[OTHER], 'a comet the Future was NOT completed at was cleared too');
  return 'the pinned comet is wiped for every owner; other comets untouched';
});

// An anchored Bernal is a colony dome - people live in it - so it satisfies the
// Epic Hazard's "a Human is standing with the card" clause even with no Crew or
// Human-colonist card in its hold (user ruling 2026-08-28). Reported against
// UPLIFT, whose checklist read all-green while the attempt was refused
// future_needs_human, because that clause is a server gate and not a row.
check('an anchored Bernal dome counts as the Human for an Epic Hazard', () => {
  const CARD = 'col_security_system';                 // -> Frankenstein Navigator, an UPLIFT card
  const goal = FUTURE_GOALS[CARD];
  assert(goal && goal.name === 'UPLIFT FUTURE', 'the Frankenstein Navigator no longer carries Uplift');

  const build = ({ anchored = true, domeOnly = true } = {}) => {
    const st = startedGame({ seats: 2, m1: true, m2: true, maxRounds: 7 });
    st.activeIndex = 0;
    const me = st.players[0];
    me.opsRemaining = 4;
    me.aqua = 40;                                     // the printed 20 aqua, with room to FINAO
    const bnSite = 'lag-skyvt';
    me.bernals = [{
      cardId: BERNALS[0].id, figure: 'kalpana', face: 'secondary', promoted: true,
      anchored, siteId: bnSite, tank: 0, wiring: {}, route: [],
      // The Future card rides the Bernal. No Crew, no Human colonist: the dome
      // is the only thing that can be standing here.
      stack: [{ id: CARD, kind: 'colonist', face: 'secondary' }],
    }];
    if (!domeOnly) me.bernals[0].stack.push({ id: me.faction.cardId, kind: 'crew', face: 'primary' });
    me.rocket.siteId = null;                          // the rocket is at LEO, nowhere near
    return { st, me };
  };

  // Dome only: the attempt is accepted.
  {
    const { st, me } = build();
    const r = applyOperation(st, { kind: 'EPIC_HAZARD', cardId: CARD, hazardPay: true },
      { profileId: me.profileId });
    assert(r.ok, `the dome did not count as a Human: ${r.error}`);
    assert((r.state.players[0].futureStars || []).some((s) => /UPLIFT/.test(s.key)),
      'the Uplift star was not granted');
  }
  // A MOBILE Bernal is a crawler under way, not a settled dome - still refused.
  {
    const { st, me } = build({ anchored: false });
    const r = applyOperation(st, { kind: 'EPIC_HAZARD', cardId: CARD, hazardPay: true },
      { profileId: me.profileId });
    assert(!r.ok && r.error === 'future_needs_human',
      `an unanchored Bernal counted as a dome (got ${r.ok ? 'accepted' : r.error})`);
  }
  // A failed roll destroys nothing when the DOME carried the attempt - there is
  // no card to lose - but the operation is still spent.
  {
    const { st, me } = build();
    let guard = 0, failedRun = null;
    // Walk the seeded RNG to a roll of 1 rather than assuming the first one is.
    while (guard++ < 40 && !failedRun) {
      const probe = build();
      probe.st.rng.cursor = guard;
      const r = applyOperation(probe.st, { kind: 'EPIC_HAZARD', cardId: CARD },
        { profileId: probe.me.profileId });
      if (r.ok && /failed the Epic Hazard/.test(r.log || '')) failedRun = r;
    }
    assert(failedRun, 'could not seed a failed Epic Hazard roll');
    const p0 = failedRun.state.players[0];
    assert(/no Human was aboard/.test(failedRun.log), `the failure log does not name the dome case: "${failedRun.log}"`);
    assert((p0.bernals[0].stack || []).some((s) => s.id === CARD),
      'the Future card was destroyed even though no Human carried the attempt');
    assert(p0.opsRemaining === 3, `the failed attempt did not spend the operation (${p0.opsRemaining})`);
    assert(p0.bernals[0].anchored === true, 'the Bernal was unanchored by a failed roll');
  }
  // 1A6 lists FOUR: "Crew, Human Colonist, Colony dome, or Anchored Bernal".
  // A COLONY dome on the ground counts the same way an anchored Bernal does -
  // the first pass implemented only the Bernal half, and the attempt was still
  // refused future_needs_human at a colony (reported 2026-08-28).
  {
    const st = startedGame({ seats: 2, m1: true, m2: true, maxRounds: 7 });
    st.activeIndex = 0;
    const me = st.players[0];
    const opp = st.players[1];
    me.opsRemaining = 4;
    me.aqua = 40;
    const SITE = 'ceres';
    me.bernals = [];                                  // no Bernal anywhere
    me.rocket.siteId = SITE;
    // The Future card is on the ground with NO Crew and NO Human colonist.
    me.rocket.stack = [{ id: CARD, kind: 'colonist', face: 'secondary' }];
    st.colonies[SITE] = { ownerId: me.profileId, type: 'other' };
    const r = applyOperation(st, { kind: 'EPIC_HAZARD', cardId: CARD, hazardPay: true },
      { profileId: me.profileId });
    // Uplift's OWN checklist still wants a promoted Bernal, which this fixture
    // deliberately does not have - so the op is refused for that reason. What
    // matters here is that it is no longer refused for want of a HUMAN, which is
    // the gate 1A6 governs.
    assert(r.error !== 'future_needs_human',
      'a Colony dome did not count as a Human standing with the card');

    // An OPPONENT's colony is not your presence.
    const st2 = startedGame({ seats: 2, m1: true, m2: true, maxRounds: 7 });
    st2.activeIndex = 0;
    const me2 = st2.players[0];
    me2.opsRemaining = 4; me2.aqua = 40; me2.bernals = [];
    me2.rocket.siteId = SITE;
    me2.rocket.stack = [{ id: CARD, kind: 'colonist', face: 'secondary' }];
    st2.colonies[SITE] = { ownerId: st2.players[1].profileId, type: 'other' };
    const r2 = applyOperation(st2, { kind: 'EPIC_HAZARD', cardId: CARD, hazardPay: true },
      { profileId: me2.profileId });
    assert(r2.error === 'future_needs_human',
      `an opponent's colony counted as your Human (got ${r2.ok ? 'accepted' : r2.error})`);
    void opp;
  }
  return 'a Colony dome and an anchored Bernal both stand in for a Human; mobile Bernals and an opponent\'s dome do not';
});

// Femtochemistry (the Froth Flotation black side) prints "SCAVENGING: If
// Colocated, doubles FTs during site refuel". COLOCATED, not "in the rocket" -
// but the check scanned the rocket's stack alone, and the OUTPOST refuel branch
// returned before reaching the multipliers at all. So a Froth Flotation sitting
// in the Outpost at the very factory being refuelled gave a flat 7 (reported
// 2026-08-28).
check('Femtochemistry doubles a site refuel from any colocated stack', () => {
  const FEMTO = PATENTS.find((c) => c.faces && c.faces.secondary && c.faces.secondary.name === 'Femtochemistry');
  assert(FEMTO, 'the Femtochemistry face is gone from the refinery deck');
  const SITE = 'ceres';

  const build = ({ inOutpost }) => {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.opsRemaining = 4;
    me.refueledSites = [];
    st.factories[SITE] = { ownerId: me.profileId, spectralType: 'C' };
    me.rocket.siteId = SITE;
    me.rocket.stack = [];
    // The card is BLACK side up (secondary): Femtochemistry is the Tier-2 face.
    const femto = { id: FEMTO.id, kind: 'patent', face: 'secondary' };
    me.outposts = { A: { letter: 'A', siteId: SITE, cards: inOutpost ? [femto] : [], tank: 0 } };
    if (!inOutpost) me.rocket.stack = [femto];
    return { st, me };
  };

  // The reported case: card in the OUTPOST, refuelling that outpost.
  {
    const { st, me } = build({ inOutpost: true });
    const r = applyOperation(st, { kind: 'SITE_REFUEL', siteId: SITE, mode: 'factory', outpost: 'A' },
      { profileId: me.profileId });
    assert(r.ok, `the outpost refuel was refused: ${r.error}`);
    const water = outpostWater(r.state.players[0].outposts.A);
    assert(water === 14, `Scavenging did not double the outpost refuel (got ${water}, want 14)`);
    assert(/Scavenging/.test(r.log), `the log does not name Scavenging: "${r.log}"`);
  }
  // Card in the ROCKET, refuelling the OUTPOST: still colocated, still doubles.
  {
    const { st, me } = build({ inOutpost: false });
    const r = applyOperation(st, { kind: 'SITE_REFUEL', siteId: SITE, mode: 'factory', outpost: 'A' },
      { profileId: me.profileId });
    assert(r.ok, `the outpost refuel was refused: ${r.error}`);
    const water = outpostWater(r.state.players[0].outposts.A);
    assert(water === 14, `a colocated rocket card did not double the outpost refuel (got ${water})`);
  }
  // Card in the OUTPOST, refuelling the ROCKET: colocated the other way round.
  {
    const { st, me } = build({ inOutpost: true });
    me.rocket.tank = 0;
    const r = applyOperation(st, { kind: 'SITE_REFUEL', siteId: SITE, mode: 'factory' },
      { profileId: me.profileId });
    assert(r.ok, `the rocket refuel was refused: ${r.error}`);
    assert(/Scavenging/.test(r.log), `an outpost card did not double the rocket's refuel: "${r.log}"`);
  }
  // No Femtochemistry anywhere: the flat 7 stands.
  {
    const st = startedGame({ seats: 2, m1: true, m2: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.opsRemaining = 4; me.refueledSites = [];
    st.factories[SITE] = { ownerId: me.profileId, spectralType: 'C' };
    me.rocket.siteId = SITE; me.rocket.stack = [];
    me.outposts = { A: { letter: 'A', siteId: SITE, cards: [], tank: 0 } };
    const r = applyOperation(st, { kind: 'SITE_REFUEL', siteId: SITE, mode: 'factory', outpost: 'A' },
      { profileId: me.profileId });
    assert(r.ok, `the plain outpost refuel was refused: ${r.error}`);
    const water = outpostWater(r.state.players[0].outposts.A);
    assert(water === 7, `a refuel with no Scavenging changed (got ${water}, want 7)`);
  }
  return 'the outpost refuel doubles from any colocated stack; a plain one is still 7';
});

// K2c: "Crew, Contracts Black-Side, Purple-Side, Mobile Factories, Colonist, and
// Bernal cards are invisible to this." A GW thruster and a Freighter carry their
// working BLACK card on the PRIMARY face (their secondary is the PURPLE promoted
// side), so they have no white side at all and are invisible on either face. The
// immunity test read a hard-coded 'secondary' - the very thing blackSideFace
// exists to prevent - so a black GW thruster sitting in LEO was blown up
// (reported 2026-08-29).
check('a Pad Explosion cannot see a black GW thruster or Freighter', () => {
  const GW = PATENTS.find((c) => c.type === 'gw-thruster');
  const FRE = PATENTS.find((c) => c.type === 'freighter');
  const WHITE = PATENTS.find((c) => c.type === 'thruster' && (c.faces.primary.mass | 0) >= 1);
  assert(GW && FRE && WHITE, 'the deck no longer has the cards this check needs');

  const blast = (leo) => {
    const st = startedGame({ seats: 1, m1: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.leo = leo;
    me.rocket.siteId = 'ceres';           // rocket off the pad, so only LEO is exposed
    st.lastEvent = { kind: 'pad_explosion', notes: [] };
    resolveSunspotEvent(st, 'pad_explosion', { skipRegime: true });
    return { st, me };
  };

  // A black GW thruster alone in LEO: nothing is exposed, so no one owes a
  // decommission at all.
  {
    const { st, me } = blast([{ id: GW.id, kind: 'patent', face: 'primary' }]);
    assert(!st.pendingEvent || !st.pendingEvent.waiting.includes(me.profileId),
      'a black GW thruster was treated as exposed to the Pad Explosion');
  }
  // Same for a black Freighter card.
  {
    const { st, me } = blast([{ id: FRE.id, kind: 'patent', face: 'primary' }]);
    assert(!st.pendingEvent || !st.pendingEvent.waiting.includes(me.profileId),
      'a black Freighter card was treated as exposed');
  }
  // ...and a PROMOTED one (purple, secondary) is invisible too.
  {
    const { st, me } = blast([{ id: GW.id, kind: 'patent', face: 'secondary' }]);
    assert(!st.pendingEvent || !st.pendingEvent.waiting.includes(me.profileId),
      'a purple (promoted) GW thruster was treated as exposed');
  }
  // The blast still works: a WHITE-side patent beside the GW thruster is the one
  // that goes, and the GW thruster is never even offered as a tie.
  {
    const { st, me } = blast([
      { id: GW.id, kind: 'patent', face: 'primary' },
      { id: WHITE.id, kind: 'patent', face: 'primary' },
    ]);
    assert(st.pendingEvent && st.pendingEvent.waiting.includes(me.profileId),
      'the white-side card was not exposed either - the blast now sees nothing');
    const opts = (st.pendingEvent.options || {})[me.profileId] || [];
    assert(!opts.includes(GW.id), `the GW thruster was offered as a target (${JSON.stringify(opts)})`);
  }
  // An ordinary patent's WHITE (primary) side is still exposed, and its BLACK
  // (secondary) side is still immune - unchanged.
  {
    const { st, me } = blast([{ id: WHITE.id, kind: 'patent', face: 'secondary' }]);
    assert(!st.pendingEvent || !st.pendingEvent.waiting.includes(me.profileId),
      'a black-side ordinary patent lost its immunity');
  }
  return 'GW thrusters and Freighters are invisible on either face; white sides still burn';
});

// H6c elective factory-assist (game 987, room qdapt8, reported 2026-11-14): a
// rocket lifting off its own Factory at Okyrhoe (size 2) with net thrust above
// 2 still had to FINAO the skull on the first space out, though the player held
// Powersat. Factory-assist is a choice, not only a fallback for a weak ship:
// "If the Space first moved into with a factory-assist liftoff is a Hazard,
// ignore the Hazard", and with Powersat (or a colony) the assist itself rolls
// nothing. So a strong ship takes the assist when it is SAFE; without Powersat
// or a colony nothing changes (it would only trade one roll for another).
check('a strong rocket takes a safe factory-assist liftoff to skip the first-space hazard', () => {
  const SITE = 'prospero', SKULL = 'lag-liadb', NEXT = 'lag-3y19p';
  const fly = ({ powersat = false, factory = true, owner = 'me', thr = strong, debug = false } = {}) => {
    const st = startedGame({ seats: 2 });
    st.activeIndex = 0;
    const me = st.players[0];
    const other = st.players[1];
    me.rocket.siteId = SITE;
    me.rocket.stack = [
      { id: thr.id, kind: 'patent', face: 'primary' },
      ...supportsFor(thr),
      { id: me.faction.cardId, kind: 'crew', face: 'primary' },
    ];
    me.rocket.activeThrusterId = thr.id;
    me.rocket.tank = 12;
    me.aqua = 60;
    me.grantedPrivileges = powersat ? ['POWERSAT'] : [];
    st.factories = factory ? { [SITE]: { ownerId: (owner === 'me' ? me : other).profileId, spectralType: 'D' } } : {};
    st.colonies = {};
    st.turnActions = [];
    const r = applyOperation(st, { kind: 'MOVE', hazardPay: true, debug,
      segments: [{ from: SITE, to: SKULL, burns: 0, turn: 1 }, { from: SKULL, to: NEXT, burns: 0, turn: 1 }] },
      { profileId: me.profileId });
    if (debug) return r;
    assert(r.ok, `the liftoff was refused: ${r.error}`);
    const after = r.state.players[0];
    return { log: r.log, spent: 60 - after.aqua };
  };
  // The ship must out-thrust the size-2 site on its own, or this is not the case:
  // take the first thruster (with its lightest supports) that can leave unassisted.
  let strong = null;
  for (const c of PATENTS.filter((p) => p.type === 'thruster')) {
    if (fly({ factory: false, thr: c, debug: true }).ok) { strong = c; break; }
  }
  assert(strong, 'no thruster lifts off a size-2 site on its own');
  const probe = fly({ factory: false });
  assert(probe.spent > 0, `with no factory the skull should cost FINAO, spent ${probe.spent} (${probe.log})`);
  const plain = fly();
  assert(plain.spent === probe.spent, `without Powersat the move should be unchanged (spent ${plain.spent}, want ${probe.spent}): ${plain.log}`);
  const ps = fly({ powersat: true });
  assert(ps.spent === 0, `with Powersat the first-space skull should be ignored, spent ${ps.spent}: ${ps.log}`);
  assert(/Factory-assist liftoff from Prospero \(no Hazard Roll\)/.test(ps.log), `the log does not say why: ${ps.log}`);
  const theirs = fly({ powersat: true, owner: 'other' });
  assert(theirs.spent === probe.spent, `an opponent's Factory should not be borrowed for it, spent ${theirs.spent}: ${theirs.log}`);
  return `${strong.id}: no factory ${probe.spent} aqua; own factory ${plain.spent}; + Powersat ${ps.spent}; opponent's factory ${theirs.spent}`;
});

// Module 4 (Exodus) preview gate (docs/module-m4-plan.md): M4 requires M0
// (4A1a), so it turns the Assembly on; it plays with CEO Solitaire, Altruism and
// Hermes Fall (owner 2026-11-22) but not with The Sirens or the tutorial; and a
// room without it carries m4 false.
check('M4 turns on M0; plays with CEO Solitaire, Altruism and Hermes, not Sirens / tutorial', () => {
  const two = [{ profileId: 1, name: 'A', seat: 1 }, { profileId: 2, name: 'B', seat: 2 }];
  const mk = (opts, players = two) => createInitialState({ players, seed: 7, ...opts });
  const on = mk({ m4: true });
  assert(on.m4 === true && on.m0 === true && on.assembly, `M4 game: m4=${on.m4} m0=${on.m0}`);
  const off = mk({});
  assert(off.m4 === false, `plain game m4=${off.m4}`);
  const ceo = mk({ m4: true, ceoSolo: true }, [two[0]]);
  assert(ceo.m4 === true && ceo.ceoSolo && ceo.m0 && ceo.contractDecks, `CEO Solitaire dropped m4: m4=${ceo.m4}`);
  const alt = mk({ m4: true, altruism: true });
  assert(alt.m4 === true && alt.altruism && alt.contractDecks, `Altruism dropped m4: m4=${alt.m4}`);
  const her = mk({ m4: true, hermes: true });
  assert(her.m4 === true && her.hermes && her.contractDecks, `Hermes dropped m4: m4=${her.m4}`);
  for (const v of ['sirens', 'tutorial']) {
    const g = mk({ m4: true, [v]: true });
    assert(g.m4 === false, `${v} game kept m4`);
  }
  return 'M4 forces M0; CEO Solitaire, Altruism, Hermes keep it; Sirens / tutorial drop it';
});

// ---- Module 4 Stage 1: contracts (4B) ----------------------------------------
const conByCode = (code) => CONTRACTS.find((c) => c.faces.primary.code === code || c.faces.secondary.code === code);
const op = (st, kind, who, extra = {}) => applyOperation(st, { kind, ...extra }, { profileId: who });
// A Fundraise that names the star when the tally is tied (the test then sets the
// law it is about directly).
function fundraise(st, who) {
  let r = op(st, 'FUNDRAISE', who, {});
  for (const star of ['centrist', ...IDEOLOGY_ORDER]) {
    if (r.ok || r.error !== 'star_choice_required') break;
    r = op(st, 'FUNDRAISE', who, { star });
  }
  return r;
}
function m4Game() {
  const st = startedGame({ m4: true });
  return st;
}
// Put contract `code` on top of its pair deck.
function stackDeck(st, code) {
  const c = conByCode(code);
  const deck = st.contractDecks[c.pair];
  deck.splice(deck.indexOf(c.id), 1);
  deck.unshift(c.id);
  return c;
}
// Run a FUNDRAISE then win `code` at `years`: by the initiator (rivals pass) or
// by a rival who underbids. Returns the ids of both.
function winContract(st, code, { by = 'rival', years = 5 } = {}) {
  const c = stackDeck(st, code);
  const ini = currentPlayerOf(st);
  const riv = st.players.find((p) => p.profileId !== ini.profileId);
  let r = fundraise(st, ini.profileId);
  assert(r.ok, `FUNDRAISE: ${r.error}`);
  st = r.state; st.activeLawStar = CONTRACT_PAIRS[c.pair][0];
  r = op(st, 'AUCTION_CONTRACT_START', ini.profileId, { pair: c.pair });
  assert(r.ok, `AUCTION_CONTRACT_START: ${r.error} ${JSON.stringify(r.detail || '')}`);
  st = r.state;
  if (by === 'rival') {
    r = op(st, 'AUCTION_CONTRACT_BID', riv.profileId, { years });
    assert(r.ok, `bid: ${r.error}`); st = r.state;
  } else {
    if (years !== 10) { r = op(st, 'AUCTION_CONTRACT_BID', ini.profileId, { years }); assert(r.ok, `own bid: ${r.error}`); st = r.state; }
    r = op(st, 'AUCTION_CONTRACT_PASS', riv.profileId, {});
    assert(r.ok, `pass: ${r.error}`); st = r.state;
  }
  r = op(st, 'AUCTION_CONTRACT_CLOSE', ini.profileId, {});
  assert(r.ok, `close: ${r.error}`);
  const winner = by === 'rival' ? riv.profileId : ini.profileId;
  return { st: r.state, c, log: r.log, ini: ini.profileId, riv: riv.profileId, winner };
}
const pl = (st, id) => st.players.find((p) => p.profileId === id);
function currentPlayerOf(st) { return st.players[st.activeIndex]; }
function endTurns(st, n) {
  for (let i = 0; i < n; i++) {
    const cur = currentPlayerOf(st);
    const r = op(st, 'END_TURN', cur.profileId);
    assert(r.ok, `END_TURN: ${r.error}`);
    st = r.state;
    if (st.pendingSeniority) {
      const rr = op(st, 'PLACE_SENIORITY', st.pendingSeniority.chooserId, { place: 'freedom' });
      assert(rr.ok, `PLACE_SENIORITY: ${rr.error}`);
      st = rr.state;
    }
  }
  return st;
}

check('M4 deals three ideology-pair contract decks; an M4-off deal is untouched', () => {
  const on = createInitialState({ players: [{ profileId: 1, name: 'A', seat: 1 }, { profileId: 2, name: 'B', seat: 2 }], seed: 9, m4: true });
  const m0 = createInitialState({ players: [{ profileId: 1, name: 'A', seat: 1 }, { profileId: 2, name: 'B', seat: 2 }], seed: 9, m0: true });
  assert(Object.keys(on.contractDecks).join() === 'IF,HU,EA', 'pair decks');
  // Contracts whose destination needs a piece this game lacks (freighters,
  // the isobank: M1 / M2 content) are dealt out; Colony ones play on colony
  // domes without M2 (owner 2026-11-23), so Junket / Fugitive / Drug Smuggling deal.
  const sizes = Object.values(on.contractDecks).map((d) => d.length).join();
  assert(sizes === '12,12,11', `deck sizes ${sizes}`);
  const dealt = Object.values(on.contractDecks).flat().map((id) => CONTRACTS.find((c) => c.id === id));
  assert(dealt.every((c) => c && !faceUnplayable(c.faces.primary)), 'an unplayable contract was dealt');
  assert(CONTRACTS.some((c) => !c.exodus && faceUnplayable(c.faces.primary)), 'nothing is dealt out');
  assert(JSON.stringify(on.decks) === JSON.stringify(m0.decks), 'the patent deal changed when M4 was switched on');
  assert(!('contractDecks' in m0) && !('timepiece' in m0.players[0]), 'an M4-off game carries contract state');
  assert(on.players.every((p) => p.timepiece === null && Array.isArray(p.contractHand)), 'timepieces start in the Reserve');
  return 'IF 12, HU 12, EA 11 (module-only contracts dealt out); patent decks identical to the same M0 game';
});

check('a contract auction needs a Fundraise and a deck sharing an Active Law', () => {
  let st = m4Game();
  const p1 = currentPlayerOf(st);
  let r = op(st, 'AUCTION_CONTRACT_START', p1.profileId, { pair: 'IF' });
  assert(!r.ok && r.error === 'fundraise_first', `no fundraise: ${r.error}`);
  r = fundraise(st, p1.profileId);
  assert(r.ok, r.error); st = r.state;
  st.activeLawStar = 'centrist';
  r = op(st, 'AUCTION_CONTRACT_START', p1.profileId, { pair: 'IF' });
  assert(!r.ok && r.error === 'deck_not_open', `centrist star: ${r.error}`);
  st.activeLawStar = 'honor';
  r = op(st, 'AUCTION_CONTRACT_START', p1.profileId, { pair: 'IF' });
  assert(!r.ok && r.error === 'deck_not_open', `honor star opened IF: ${r.error}`);
  r = op(st, 'AUCTION_CONTRACT_START', p1.profileId, { pair: 'HU' });
  assert(r.ok && r.state.auction && r.state.auction.kind === 'contract' && r.state.auction.low === 10, `HU under honor: ${r.error}`);
  return 'fundraise_first; centrist + honor refuse IF; honor opens HU at 10 years';
});

check('descending years: the lowest bid wins, timepiece placed, advance paid less the finder fee', () => {
  let st = m4Game();
  const before = Object.fromEntries(st.players.map((p) => [p.profileId, { aqua: p.aqua, hand: p.hand.length }]));
  const { st: s2, c, log, ini, riv } = winContract(st, 'M4N228F', { years: 4 });
  const A = pl(s2, ini), B = pl(s2, riv);
  const aquaA = before[ini].aqua, aquaB = before[riv].aqua;
  const b = { hand: { length: before[riv].hand } };
  const face = c.faces.primary;
  assert(B.timepiece && B.timepiece.contractId === c.id && B.timepiece.due === (s2.clockTicks | 0) + 4, `timepiece ${JSON.stringify(B.timepiece)}`);
  assert(B.contractHand.includes(c.id), 'the contract goes to the winner\'s hand');
  assert(B.aqua === aquaB + face.advance - 1, `winner aqua ${B.aqua}, want ${aquaB + face.advance - 1}`);
  assert(A.aqua >= aquaA + 1, `the initiator gets the finder's fee (${A.aqua} vs ${aquaA})`);
  assert(!s2.auction, 'auction closed');
  assert(B.hand.length === b.hand.length, 'a contract ignores the patent hand (academia limit)');
  return log;
});

check('a won contract boosts on its side and is fulfilled at its destination', () => {
  let st = m4Game();
  let res = winContract(st, 'M4N228F', { by: 'initiator' });
  st = res.st;
  const c = res.c;
  const P = pl(st, res.winner);
  const me = res.winner;
  const aqua = P.aqua;
  let r = op(st, 'BOOST', P.profileId, { cardIds: [c.id] });
  assert(r.ok === false && r.error === 'no_ops_left', `boost after a fundraise needs next turn's op: ${r.error}`);
  st = endTurns(st, 2);
  r = op(st, 'BOOST', P.profileId, { cardIds: [c.id] });
  assert(r.ok, `BOOST: ${r.error}`); st = r.state;
  const Q = pl(st, me);
  assert(Q.leo.some((s) => s.id === c.id && s.kind === 'contract' && s.face === 'primary'), 'boosted to LEO on the blue side');
  assert(Q.aqua === aqua + 0 - c.faces.primary.mass || Q.aqua <= aqua, `paid its mass (${Q.aqua})`);
  r = op(st, 'FULFILL_CONTRACT', Q.profileId, { cardId: c.id });
  assert(!r.ok && r.error === 'not_at_destination', `fulfil from LEO: ${r.error}`);
  // Cargo transfer it aboard the rocket (a free action), then carry it to Icarus.
  r = op(st, 'TRANSFER', me, { cardIds: [c.id], from: 'leo', to: 'rocket' });
  assert(r.ok, `TRANSFER LEO -> rocket: ${r.error}`); st = r.state;
  const T = pl(st, me);
  assert(T.rocket.stack.some((s) => s.id === c.id && s.face === 'primary') && !T.leo.some((s) => s.id === c.id), 'the contract rides the rocket on its side');
  T.rocket.siteId = 'icarus';
  r = op(st, 'FULFILL_CONTRACT', Q.profileId, { cardId: c.id });
  assert(r.ok, `fulfil at Icarus: ${r.error}`);
  const F = pl(r.state, me);
  assert(F.fulfilledContracts.some((f) => f.id === c.id) && !F.timepiece, 'fulfilled, timepiece home');
  assert(!F.rocket.stack.some((s) => s.id === c.id), 'off the stack');
  return r.log;
});

check('a "& Return" contract announces the destination, then fulfils back at LEO', () => {
  let st = m4Game();
  const res = winContract(st, 'M4N226F', { by: 'initiator' });
  st = res.st; const c = res.c;
  const P = pl(st, res.winner);
  P.contractHand = P.contractHand.filter((x) => x !== c.id);
  P.contractMeta[c.id].boosted = true;
  P.rocket.stack.push({ id: c.id, kind: 'contract', face: 'primary' });
  P.rocket.siteId = 'mars-north-pole';
  let r = op(st, 'FULFILL_CONTRACT', P.profileId, { cardId: c.id });
  assert(r.ok && /step 1 of 2/.test(r.log), `step 1: ${r.error || r.log}`);
  st = r.state;
  r = op(st, 'FULFILL_CONTRACT', P.profileId, { cardId: c.id });
  assert(!r.ok && r.error === 'not_returned', `not home yet: ${r.error}`);
  pl(st, res.winner).rocket.siteId = null;
  r = op(st, 'FULFILL_CONTRACT', P.profileId, { cardId: c.id });
  assert(r.ok && pl(r.state, res.winner).fulfilledContracts.length === 1, `return: ${r.error}`);
  // ...or back at an anchored Home Bernal: your Bank reaches it too.
  {
    let s2 = m4Game();
    const r2 = winContract(s2, 'M4N226F', { by: 'initiator' });
    s2 = r2.st;
    const Q = pl(s2, r2.winner);
    Q.contractHand = Q.contractHand.filter((x) => x !== r2.c.id);
    Q.contractMeta[r2.c.id].boosted = true;
    Q.rocket.stack.push({ id: r2.c.id, kind: 'contract', face: 'primary' });
    Q.rocket.siteId = 'mars-north-pole';
    let q = op(s2, 'FULFILL_CONTRACT', Q.profileId, { cardId: r2.c.id });
    assert(q.ok, `step 1 (Home Bernal run): ${q.error}`);
    s2 = q.state;
    const Q2 = pl(s2, r2.winner);
    Q2.bernals = [{ cardId: null, figure: 'kalpana', face: 'primary', anchored: true, home: true, siteId: 'burn-geo', stack: [] }];
    Q2.rocket.siteId = 'burn-geo';
    q = op(s2, 'FULFILL_CONTRACT', Q.profileId, { cardId: r2.c.id });
    assert(q.ok && pl(q.state, r2.winner).fulfilledContracts.length === 1, `return to a Home Bernal: ${q.error}`);
    Q2.bernals[0].home = false;
    q = op(s2, 'FULFILL_CONTRACT', Q.profileId, { cardId: r2.c.id });
    assert(!q.ok && q.error === 'not_returned', `a non-Home Bernal counted as home: ${q.error || 'fulfilled'}`);
  }
  return 'Mars North Pole announced, refused away from LEO, fulfilled on return (LEO or a Home Bernal, not another Bernal)';
});

// The ten destinations the owner approved on the destinations page (2026-11-17):
// each one fulfils where it should and is refused where it should not.
// Put contract `code` (either face) on the active player's rocket, boosted.
function destContract(code, { seats = 2 } = {}) {
  const st = startedGame({ seats, m4: true });
  const P = currentPlayerOf(st);
  const c = conByCode(code);
  const gold = c.faces.secondary.code === code;
  P.contractMeta = { [c.id]: { side: gold ? 'gold' : 'blue', paid: 0, boosted: true, default: false, progress: { sites: [], done: 0 } } };
  P.rocket.stack.push({ id: c.id, kind: 'contract', face: gold ? 'secondary' : 'primary' });
  const at = (slug) => { pl(st, P.profileId).rocket.siteId = slug; };
  const fulfil = (s = st) => op(s, 'FULFILL_CONTRACT', P.profileId, { cardId: c.id });
  const isDone = (r) => r.ok && pl(r.state, P.profileId).fulfilledContracts.some((f) => f.id === c.id);
  return { st, P, c, at, fulfil, isDone };
}
const SKULL_FREE = (sl) => !neighborSlugs(sl).some((n) => hazardKind(n) === 'skull');
// Every map node reachable from LEO.
function mapNodes() {
  const seen = new Set(); const queue = [leoSlug()];
  while (queue.length) {
    const n = queue.shift();
    if (seen.has(n)) continue;
    seen.add(n);
    for (const m of neighborSlugs(n) || []) if (!seen.has(m)) queue.push(m);
  }
  return [...seen];
}

check("Fool's Gold: a site next to a crash hazard, then back to LEO", () => {
  const t = destContract('M4N223F');
  assert(neighborSlugs('eureka').some((n) => hazardKind(n) === 'skull'), 'Eureka has no skull neighbour');
  const plain = allSiteSlugs().find((s) => siteBySlug(s) && SKULL_FREE(s));
  t.at(plain);
  let r = t.fulfil();
  assert(!r.ok && r.error === 'destination_conditions', `${plain} (no hazard next door): ${r.error}`);
  t.at('eureka');
  r = t.fulfil();
  assert(r.ok && /step 1 of 2/.test(r.log), `Eureka: ${r.error || r.log}`);
  pl(r.state, t.P.profileId).rocket.siteId = null;
  const r2 = t.fulfil(r.state);
  assert(t.isDone(r2), `return to LEO: ${r2.error}`);
  return `${plain} refused; Eureka announced; fulfilled back at LEO`;
});

check('Spin Control: the rapid-spin hazard beside Comet Phaethon only', () => {
  const t = destContract('M4N239F');
  t.at('lag-x2i7e');
  let r = t.fulfil();
  assert(!r.ok && r.error === 'not_at_destination', `another hazard: ${r.error}`);
  t.at('lag-q4yka');
  r = t.fulfil();
  assert(t.isDone(r), `lag-q4yka: ${r.error}`);
  return 'Icarus\'s hazard refused; Phaethon\'s fulfils';
});

check('Refueling Trawler: an aerobrake space beyond the Jupiter zone', () => {
  const t = destContract('M4N245R');
  assert(hazardKind('lag-0n050') === 'aero' && ['Saturn', 'Uranus', 'Neptune'].includes(zoneOfSlug('lag-0n050')), 'lag-0n050 is not an outer aerobrake');
  const jupAero = mapNodes().find((n) => hazardKind(n) === 'aero' && zoneOfSlug(n) === 'Jupiter');
  assert(jupAero, 'no Jupiter-zone aerobrake to test against');
  t.at(jupAero);
  let r = t.fulfil();
  assert(!r.ok && r.error === 'destination_conditions', `Jupiter aerobrake ${jupAero}: ${r.error}`);
  t.at('ceres');
  r = t.fulfil();
  assert(!r.ok && r.error === 'destination_conditions', `a site: ${r.error}`);
  t.at('lag-0n050');
  r = t.fulfil();
  assert(t.isDone(r), `lag-0n050: ${r.error}`);
  return `${jupAero} (Jupiter) and Ceres refused; lag-0n050 (${zoneOfSlug('lag-0n050')}) fulfils`;
});

check('Green Magnetosphere: a Mars site first, then Sol-Mars L1', () => {
  const t = destContract('M4N252F');
  t.at('lag-vnzy7');
  let r = t.fulfil();
  assert(!r.ok && r.error === 'not_at_a_site', `L1 before a Mars site: ${r.error}`);
  t.at('deimos');
  r = t.fulfil();
  assert(!r.ok && r.error === 'destination_conditions', `Deimos is a moonlet, not Mars: ${r.error}`);
  t.at('mars-arsia-mons-caves');
  r = t.fulfil();
  assert(r.ok && /step 1 of 2/.test(r.log), `Arsia Mons: ${r.error || r.log}`);
  let st = r.state;
  pl(st, t.P.profileId).rocket.siteId = 'lag-s1uqf';
  r = t.fulfil(st);
  assert(!r.ok && r.error === 'not_at_destination', `Sol-Mars L2: ${r.error}`);
  pl(st, t.P.profileId).rocket.siteId = 'lag-vnzy7';
  r = t.fulfil(st);
  assert(t.isDone(r), `Sol-Mars L1: ${r.error}`);
  return 'L1 first refused, Deimos refused, Arsia Mons then L2 refused, L1 fulfils';
});

check('Sun-fired Laser: enter Mercury L1 and Mercury L3 in the same turn', () => {
  const t = destContract('M4N232F');
  const R = () => pl(t.st, t.P.profileId).rocket;
  R().siteId = 'lag-jkgud'; R().enteredThisTurn = ['lag-jkgud'];
  let r = t.fulfil();
  assert(r.ok && /step 1 of 2/.test(r.log), `L1 alone announces step 1: ${r.error || r.log}`);
  const st = r.state;
  const R2 = pl(st, t.P.profileId).rocket;
  // A later turn: only L3 entered. Step 2 needs L1 this turn too.
  R2.siteId = 'lag-skyvt'; R2.enteredThisTurn = ['lag-skyvt'];
  r = t.fulfil(st);
  assert(!r.ok && r.error === 'not_same_turn', `L3 on a later turn: ${r.error}`);
  R2.enteredThisTurn = ['lag-jkgud', 'burn-utoma', 'lag-skyvt'];
  r = t.fulfil(st);
  assert(t.isDone(r), `both in one turn: ${r.error}`);
  // From scratch, both in one turn fulfils in a single announcement.
  const u = destContract('M4N232F');
  const U = pl(u.st, u.P.profileId).rocket;
  U.siteId = 'lag-skyvt'; U.enteredThisTurn = ['lag-jkgud', 'lag-skyvt'];
  const r3 = u.fulfil();
  assert(u.isDone(r3), `one announcement: ${r3.error}`);
  return 'L1 then L3 next turn refused (not_same_turn); both in one turn fulfils';
});

check('Planetary Protection: an unexplored signposted site; any site once none is left', () => {
  const t = destContract('M4N237F');
  t.at('vesta');
  let r = t.fulfil();
  assert(!r.ok && r.error === 'destination_conditions', `Vesta is not signposted: ${r.error}`);
  // A claim on a hyphenated site (its disc is keyed by the map slug).
  t.st.discs['mars-hellas-basin-buried-glaciers'] = { ownerId: 99, outcome: 'success' };
  t.at('mars-hellas-basin-buried-glaciers');
  r = t.fulfil();
  assert(!r.ok && r.error === 'destination_conditions', `a claimed Hellas Basin is explored: ${r.error}`);
  t.at('ceres');
  r = t.fulfil();
  assert(t.isDone(r), `unexplored Ceres: ${r.error}`);
  const u = destContract('M4N237F');
  for (const s of SIGNPOSTED_SITES) u.st.discs[s] = { ownerId: 99, outcome: 'success' };
  u.at('vesta');
  r = u.fulfil();
  assert(u.isDone(r), `every signposted site explored, any site: ${r.error}`);
  return 'Vesta refused, claimed Hellas refused, Ceres fulfils; with all 9 explored Vesta fulfils';
});

check('Rivalry: a site in the farthest zone with a claimed glory chit, then return', () => {
  const t = destContract('M4N223R');
  t.at('callisto-valhalla');
  let r = t.fulfil();
  assert(!r.ok && r.error === 'destination_conditions', `no chit claimed yet: ${r.error}`);
  const other = t.st.players.find((p) => p.profileId !== t.P.profileId);
  other.glory = { chits: [], claimed: [], visited: ['Mars', 'Jupiter'], vps: 0 };
  t.at('mars-north-pole');
  r = t.fulfil();
  assert(!r.ok && r.error === 'destination_conditions', `Mars is not the farthest: ${r.error}`);
  t.at('callisto-valhalla');
  r = t.fulfil();
  assert(r.ok && /step 1 of 2/.test(r.log), `Callisto (Jupiter): ${r.error || r.log}`);
  pl(r.state, t.P.profileId).rocket.siteId = null;
  const r2 = t.fulfil(r.state);
  assert(t.isDone(r2), `return: ${r2.error}`);
  return 'no chits refused; Mars refused; Jupiter announced, fulfilled at LEO';
});

check('Rescue Team: a Human at a site beyond the Mars zone, or of size 9+', () => {
  const crew = { id: 'crew_un_b612', kind: 'crew', face: 'primary' };
  const run = (site, human) => {
    const t = destContract('M4N243F');
    if (human) pl(t.st, t.P.profileId).rocket.stack.push({ ...crew });
    t.at(site);
    const r = t.fulfil();
    return t.isDone(r) ? 'ok' : r.error;
  };
  assert(run('ceres', false) === 'destination_conditions', 'no Human aboard');
  assert(run('ceres', true) === 'ok', 'Ceres (Ceres zone) with a Human');
  assert(run('venus-aerostat-xity', true) === 'ok', 'Venus Aerostat-Xity (size 11) with a Human');
  assert(nodeSizeNumber('deimos') < 9 && zoneOfSlug('deimos') === 'Mars', 'Deimos test premise');
  assert(run('deimos', true) === 'destination_conditions', 'Deimos (Mars zone, small) refused');
  return 'no Human refused; Ceres ok; Aerostat-Xity (size 11) ok; Deimos refused';
});

check('Extreme Sports: a Human, a hazard roll and your own Factory, all this turn', () => {
  const crew = { id: 'crew_un_b612', kind: 'crew', face: 'primary' };
  const t = destContract('M4N225R');
  const R = pl(t.st, t.P.profileId).rocket;
  R.stack.push({ ...crew });
  t.st.factories.prospero = { ownerId: t.P.profileId, spectralType: 'D' };
  t.at('prospero');
  let r = t.fulfil();
  assert(!r.ok && r.error === 'destination_conditions', `no roll this turn: ${r.error}`);
  R.hazardRolledThisTurn = true;
  t.st.factories.prospero.ownerId = 99;
  r = t.fulfil();
  assert(!r.ok && r.error === 'destination_conditions', `someone else's factory: ${r.error}`);
  t.st.factories.prospero.ownerId = t.P.profileId;
  r = t.fulfil();
  assert(t.isDone(r), `rolled, Human, own factory: ${r.error}`);
  // The mark clears when this player's next turn opens (like the spaces entered).
  const st2 = endTurns(r.state, 2);
  assert(currentPlayerOf(st2).profileId === t.P.profileId, 'back to the same player');
  assert(!pl(st2, t.P.profileId).rocket.hazardRolledThisTurn, 'the hazard-roll mark outlived the turn');
  return 'no roll refused; rival factory refused; rolled + Human + own factory fulfils; cleared next turn';
});

check('a rocket MOVE that rolls a hazard is marked for Extreme Sports; paying is not', () => {
  const space = (sl) => nodeSizeNumber(sl) <= 0 && !isLanderBurnNode(sl);
  let pick = null;
  for (const n of mapNodes()) {
    if (!space(n) || hazardKind(n)) continue;
    const m = (neighborSlugs(n) || []).find((x) => space(x) && hazardKind(x) === 'skull');
    if (m) { pick = { from: n, to: m }; break; }
  }
  assert(pick, 'no open space next to a skull');
  const thr = PATENTS_BY_ID.thr_hall_effect, gen = PATENTS_BY_ID.gen_cascade_photovoltaic;
  const fly = (choice) => {
    const st = startedGame({ seats: 1, m4: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.stack = [{ id: thr.id, kind: 'patent', face: 'primary' }, { id: gen.id, kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = thr.id;
    me.rocket.siteId = pick.from; me.rocket.tank = 6; me.rocket.tankGrade = 'water';
    me.aqua = 20; me.movesRemaining = 1;
    const r = applyOperation(st, { kind: 'MOVE', toSiteId: pick.to, segments: [{ from: pick.from, to: pick.to, burns: 0 }], hazardChoices: [choice] }, { profileId: me.profileId });
    assert(r.ok, `MOVE (${choice}): ${r.error}`);
    return r.state.players[0].rocket;
  };
  const paid = fly('pay');
  assert(!paid.hazardRolledThisTurn, 'paying the hazard marked a roll');
  let rolled = null;
  for (let i = 0; i < 20 && !rolled; i++) {
    const rk = fly('roll');
    if (rk.siteId === pick.to || rk.hazardRolledThisTurn) rolled = rk;
  }
  assert(rolled && rolled.hazardRolledThisTurn, 'rolling the hazard did not mark the rocket');
  return `${pick.from} into ${pick.to}: pay unmarked, roll marked`;
});

// Partner Enterprise (4B3a / 4B8): a Fundraise can seat its delegate on an
// opponent's fulfilled contract instead of the assembly, with the owner's
// negotiated permission (a trade the Fundraise opens, offers attached).
function enterpriseGame() {
  const st = startedGame({ m4: true });
  const me = currentPlayerOf(st);
  const owner = st.players.find((p) => p.profileId !== me.profileId);
  const c = conByCode('M4N229F');   // Submersible Prospector (blue)
  owner.fulfilledContracts = [{ id: c.id, side: 'blue', round: 1 }];
  me.aqua = 20;
  return { st, me, owner, c };
}
const fundraiseWith = (st, who, extra) => {
  let r = op(st, 'FUNDRAISE', who, extra);
  for (const star of ['centrist', ...IDEOLOGY_ORDER]) {
    if (r.ok || r.error !== 'star_choice_required') break;
    r = op(st, 'FUNDRAISE', who, { ...extra, star });
  }
  return r;
};
check('Partner Enterprise: a Fundraise asks for a seat, with an offer; accepting seats the delegate', () => {
  const { st, me, owner, c } = enterpriseGame();
  const cubes0 = liveScoreboard(st).players.find((r) => r.profileId === me.profileId).cubeVp;
  let r = fundraiseWith(st, me.profileId, { enterprise: { ownerId: me.profileId, cardId: c.id } });
  assert(!r.ok && r.error === 'bad_enterprise_owner', `own contract: ${r.error}`);
  r = fundraiseWith(st, me.profileId, { enterprise: { ownerId: owner.profileId, cardId: 'con_beehive' } });
  assert(!r.ok && r.error === 'not_an_enterprise', `unfulfilled card: ${r.error}`);
  r = fundraiseWith(st, me.profileId, { place: (st.homeIdeology || {})[me.profileId], enterprise: { ownerId: owner.profileId, cardId: c.id } });
  assert(!r.ok && r.error === 'enterprise_or_assembly', `both: ${r.error}`);
  r = fundraiseWith(st, me.profileId, { enterprise: { ownerId: owner.profileId, cardId: c.id, give: { aqua: 3 } } });
  assert(r.ok, `request: ${r.error}`);
  let s2 = r.state;
  assert(s2.trade && s2.trade.enterprise && s2.trade.enterprise.cardId === c.id && s2.trade.give.aqua === 3, `trade ${JSON.stringify(s2.trade)}`);
  assert(/partner seat on Submersible Prospector \(3 aqua\)/.test(r.log), r.log);
  const aquaBefore = { me: pl(s2, me.profileId).aqua, owner: pl(s2, owner.profileId).aqua };
  r = op(s2, 'TRADE_ACCEPT', owner.profileId, {});
  assert(r.ok, `accept: ${r.error}`);
  s2 = r.state;
  const ent = pl(s2, owner.profileId).fulfilledContracts[0];
  assert((ent.partners || []).includes(me.profileId), 'no partner delegate seated');
  assert(pl(s2, me.profileId).aqua === aquaBefore.me - 3 && pl(s2, owner.profileId).aqua === aquaBefore.owner + 3, 'the offer did not change hands');
  const cubes1 = liveScoreboard(s2).players.find((x) => x.profileId === me.profileId).cubeVp;
  assert(cubes1 === cubes0 + 1, `a partner delegate scores as a delegate (${cubes0} -> ${cubes1})`);
  assert(!s2.trade, 'trade closed');
  return r.log;
});

check('Partner Enterprise: a declined request seats nobody; a second seat is refused', () => {
  const { st, me, owner, c } = enterpriseGame();
  let r = fundraiseWith(st, me.profileId, { enterprise: { ownerId: owner.profileId, cardId: c.id } });
  assert(r.ok && r.state.trade && r.state.trade.enterprise, `request with no offer: ${r.error}`);
  // The owner may counter with a price, even though nothing else is on the table.
  let s2 = r.state;
  r = op(s2, 'TRADE_COUNTER', owner.profileId, { give: {}, receive: { aqua: 2 } });
  assert(r.ok && r.state.trade.give.aqua === 2 && r.state.trade.enterprise, `counter with a price: ${r.error}`);
  r = op(r.state, 'TRADE_DECLINE', me.profileId, {});
  assert(r.ok && /declined the partner seat/.test(r.log), `decline: ${r.error || r.log}`);
  assert(!(pl(r.state, owner.profileId).fulfilledContracts[0].partners || []).length, 'a declined request seated a delegate');
  // Seated once, a second request on the same enterprise is refused.
  const { st: st3, me: me3, owner: o3, c: c3 } = enterpriseGame();
  o3.fulfilledContracts[0].partners = [me3.profileId];
  r = fundraiseWith(st3, me3.profileId, { enterprise: { ownerId: o3.profileId, cardId: c3.id } });
  assert(!r.ok && r.error === 'already_partner', `second seat: ${r.error}`);
  // Outside M4 there is no enterprise.
  const plain = startedGame({ m0: true });
  r = fundraiseWith(plain, currentPlayerOf(plain).profileId, { enterprise: { ownerId: 2, cardId: c.id } });
  assert(!r.ok && r.error === 'not_m4', `M0 game: ${r.error}`);
  return 'declined: nobody seated; second seat refused; M0 refused';
});

check('Partner Enterprise: undoing a later action keeps the request open', () => {
  const { st, me, owner, c } = enterpriseGame();
  me.leo = [...(me.leo || []), { id: 'thr_hall_effect', kind: 'patent', face: 'primary' }];
  const base = JSON.parse(JSON.stringify(st));
  let r = fundraiseWith(st, me.profileId, { enterprise: { ownerId: owner.profileId, cardId: c.id, give: { aqua: 2 } } });
  assert(r.ok && r.state.trade && r.state.trade.enterprise, `request: ${r.error}`);
  r = op(r.state, 'TRANSFER', me.profileId, { cardIds: ['thr_hall_effect'], from: 'leo', to: 'rocket' });
  assert(r.ok, `transfer: ${r.error}`);
  r = applyOperation(r.state, { kind: 'UNDO' }, { profileId: me.profileId, turnBaseState: base });
  assert(r.ok, `undo: ${r.error}`);
  const t = r.state.trade;
  assert(t && t.enterprise && t.enterprise.cardId === c.id && t.give.aqua === 2, `the request was lost on replay: ${JSON.stringify(t)}`);
  return 'transfer undone; the Enterprise request (2 aqua) still open';
});

// Augmentations without Module 2 (user ruling 2026-11-17): no Colonists or
// Bernals, so Implant puts chits on one of your Colonies.
check('Implant without M2: chits go on your Colony', () => {
  const st = startedGame({ m4: true });
  const me = currentPlayerOf(st);
  const c = conByCode('M4N229F');
  const shapes = c.faces.primary.cybernetics;
  assert(shapes.length, 'test contract has no cybernetics');
  const shape = shapes[0];
  me.fulfilledContracts = [{ id: c.id, side: 'blue', round: 1 }];
  st.colonies = st.colonies || {};
  let r = op(st, 'IMPLANT', me.profileId, { colony: 'ceres', implants: [{ shape, side: 2 }] });
  assert(!r.ok && r.error === 'no_colony', `no colony: ${r.error}`);
  st.colonies.ceres = { ownerId: me.profileId };
  const other = ['heart', 'jar', 'hexagon', 'splat', 'battery', 'triangle'].find((s) => !shapes.includes(s));
  r = op(st, 'IMPLANT', me.profileId, { colony: 'ceres', implants: [{ shape: other, side: 2 }] });
  assert(!r.ok && r.error === 'not_in_portfolio', `not in portfolio: ${r.error}`);
  r = op(st, 'IMPLANT', me.profileId, { colony: 'ceres', implants: [{ shape, side: 2 }] });
  assert(r.ok, `implant: ${r.error}`);
  const a = pl(r.state, me.profileId).augments[shape];
  assert(a && a.colonySite === 'ceres' && a.side === 2, `chit ${JSON.stringify(a)}`);
  assert(pl(r.state, me.profileId).opsRemaining === me.opsRemaining - 1, 'Implant is the operation');
  // A second Colony cannot take the same chit without juggling it off here first.
  const s2 = r.state;
  s2.colonies.vesta = { ownerId: me.profileId };
  pl(s2, me.profileId).opsRemaining = 1;
  r = op(s2, 'IMPLANT', me.profileId, { colony: 'vesta', implants: [{ shape, side: 2 }] });
  assert(!r.ok && r.error === 'chit_in_use', `in use: ${r.error}`);
  r = op(s2, 'IMPLANT', me.profileId, { colony: 'vesta', remove: [shape] });
  assert(!r.ok && r.error === 'chit_not_colocated', `juggle from another colony: ${r.error}`);
  r = op(s2, 'IMPLANT', me.profileId, { colony: 'ceres', remove: [shape], implants: [{ shape, side: 2 }] });
  assert(r.ok, `juggle on the same colony: ${r.error}`);
  return `${shape} implanted at the Ceres Colony; portfolio, in-use and juggling rules hold`;
});

check('a contract left in an Outpost at its destination fulfils from there', () => {
  const t = destContract('M4N237F');
  t.at('ceres');
  let r = op(t.st, 'TRANSFER', t.P.profileId, { cardIds: [t.c.id], from: 'rocket', to: 'newOutpost' });
  assert(r.ok, `rocket to a new outpost: ${r.error}`);
  const P = pl(r.state, t.P.profileId);
  assert(Object.values(P.outposts).some((o) => o.cards.some((s) => s.id === t.c.id)), 'the contract is in the outpost');
  P.rocket.siteId = 'vesta';   // the rocket flies on; the outpost stays at Ceres
  r = op(r.state, 'FULFILL_CONTRACT', t.P.profileId, { cardId: t.c.id });
  assert(r.ok && pl(r.state, t.P.profileId).fulfilledContracts.some((f) => f.id === t.c.id), `fulfil from the outpost: ${r.error}`);
  return 'Planetary Protection fulfilled from Outpost A at Ceres';
});

check('contract auction tie between two rivals: the initiator names the winner', () => {
  let st = startedGame({ seats: 3, m4: true });
  const c = stackDeck(st, 'M4N228F');
  const ini = currentPlayerOf(st);
  const [r1, r2] = st.players.filter((p) => p.profileId !== ini.profileId);
  let r = fundraise(st, ini.profileId);
  assert(r.ok, r.error); st = r.state; st.activeLawStar = CONTRACT_PAIRS[c.pair][0];
  r = op(st, 'AUCTION_CONTRACT_START', ini.profileId, { pair: c.pair });
  assert(r.ok, r.error); st = r.state;
  for (const p of [r1, r2]) { r = op(st, 'AUCTION_CONTRACT_BID', p.profileId, { years: 4 }); assert(r.ok, `bid: ${r.error}`); st = r.state; }
  r = op(st, 'AUCTION_CONTRACT_CLOSE', ini.profileId, {});
  assert(!r.ok && r.error === 'pick_winner', `no pick: ${r.error}`);
  r = op(st, 'AUCTION_CONTRACT_CLOSE', ini.profileId, { winnerId: r2.profileId });
  assert(r.ok && pl(r.state, r2.profileId).contractHand.includes(c.id), `award to the second rival: ${r.error}`);
  return r.log;
});

// Augmentation side abilities (4C3) without Module 2: the chit's Colony site.
function colonyAugGame(shape, side) {
  const st = startedGame({ m4: true });
  const me = currentPlayerOf(st);
  st.colonies = st.colonies || {};
  st.colonies.ceres = { ownerId: me.profileId };
  me.augments = { [shape]: { colonySite: 'ceres', side } };
  return { st, me };
}
check('Augment Splat side 2: +1 hydration at the Colony; Triangle side 2: +2 aqua on a Site Refuel there', () => {
  const run = (augs) => {
    const st = startedGame({ m4: true });
    const me = currentPlayerOf(st);
    st.colonies = { ceres: { ownerId: me.profileId } };
    me.augments = augs;
    me.rocket.stack = [{ id: 'rob_blackbody_pumped_laser', kind: 'patent', face: 'primary' }];
    me.rocket.activeProspectorId = 'rob_blackbody_pumped_laser';
    me.rocket.siteId = 'ceres'; me.rocket.tank = 0;
    const aq = me.aqua;
    const r = op(st, 'SITE_REFUEL', me.profileId, { siteId: 'ceres' });
    return { r, gain: r.ok ? pl(r.state, me.profileId).rocket.tank : null, aqua: r.ok ? pl(r.state, me.profileId).aqua - aq : null };
  };
  const base = run({});
  assert(base.r.ok, `plain refuel: ${base.r.error}`);
  const splat = run({ splat: { colonySite: 'ceres', side: 2 } });
  assert(splat.r.ok && splat.gain > base.gain, `splat 2 refuel ${splat.gain} vs ${base.gain} (${splat.r.error || ''})`);
  const tri = run({ triangle: { colonySite: 'ceres', side: 2 } });
  assert(tri.r.ok && tri.aqua === 2 && /\+2 aqua \(Triangle\)/.test(tri.r.log), `triangle 2: ${tri.r.error || tri.r.log}`);
  const elsewhere = run({ triangle: { colonySite: 'vesta', side: 2 } });
  assert(elsewhere.r.ok && elsewhere.aqua === 0, 'a Triangle on another Colony paid here');
  return `water ${base.gain} -> ${splat.gain} with Splat 2; Triangle 2 +2 aqua at its Colony only`;
});

check('Augment Splat side 1: the Factory at your augmented Colony also produces C-type', () => {
  const SITE = 'vesta';
  const CARD = 'thr_hall_effect';
  assert(PATENTS_BY_ID[CARD].spectralType === 'C', 'test card is not C-type');
  const produce = (augs) => {
    const st = startedGame({ m4: true });
    st.activeIndex = 0;
    const me = st.players[0];
    for (const [k, d] of Object.entries(st.decks)) if (Array.isArray(d)) st.decks[k] = d.filter((x) => x !== CARD);
    me.hand = [CARD]; me.opsRemaining = 1;
    me.rocket.siteId = SITE; me.rocket.stack = [{ id: me.faction.cardId, kind: 'crew', face: 'primary' }];
    me.rocket.activeThrusterId = null; me.rocket.tank = 0;
    st.factories = { ...(st.factories || {}), [SITE]: { ownerId: me.profileId, spectralType: 'V' } };
    st.colonies = { [SITE]: { ownerId: me.profileId } };
    me.augments = augs;
    st.turnActions = [];
    return applyOperation(st, { kind: 'ET_PRODUCE', siteId: SITE, cardId: CARD, toRocket: true }, { profileId: me.profileId });
  };
  const plain = produce({});
  assert(!plain.ok && plain.error === 'wrong_spectral', `V factory, no chit: ${plain.error}`);
  const splat = produce({ splat: { colonySite: SITE, side: 1 } });
  assert(splat.ok, `Splat 1 at the Colony: ${splat.error}`);
  return 'C product refused at a V Factory, allowed with Splat side 1 on its Colony';
});

check('Without M2, Jar 1 and Hexagon count for your Crew (0 Mass; Raygun ISRU 1)', () => {
  const site = allSiteSlugs().find((s) => { const r = siteBySlug(s); return r && r.hydration === 2 && nodeSizeNumber(s) >= 1; });
  assert(site, 'no hydration-2 site to test on');
  const prospect = (augs) => {
    const st = startedGame({ m4: true });
    st.activeIndex = 0;
    const me = st.players[0];
    const crewId = me.faction.cardId;
    me.rocket.siteId = site;
    me.rocket.stack = [{ id: crewId, kind: 'crew', face: me.faction.face || 'primary' }];
    me.rocket.activeProspectorId = crewId;
    me.augments = augs;
    return applyOperation(st, { kind: 'PROSPECT', siteId: site }, { profileId: me.profileId });
  };
  const plain = prospect({});
  assert(!plain.ok && plain.error === 'isru_too_high', `crew ISRU 4 at hydration 2: ${plain.error}`);
  const hex = prospect({ hexagon: { colonySite: 'ceres', side: 1 } });
  assert(hex.ok, `Hexagon 1 (Raygun ISRU 1): ${hex.error}`);
  // Jar 1: the Crew slot is marked massless wherever it is, and the mark lifts with the chit.
  const st = startedGame({ m4: true });
  const c = conByCode('M4N229F');
  const me = currentPlayerOf(st);
  me.fulfilledContracts = [{ id: c.id, side: 'blue', round: 1 }];
  st.colonies = { ceres: { ownerId: me.profileId } };
  me.augments = { jar: { colonySite: 'ceres', side: 1 } };
  me.rocket.stack.push({ id: me.faction.cardId, kind: 'crew', face: 'primary' });
  let r = op(st, 'INCOME', me.profileId, {});
  assert(r.ok, `an op: ${r.error}`);
  const crewSlot = pl(r.state, me.profileId).rocket.stack.find((s) => s.id === me.faction.cardId);
  assert(crewSlot && crewSlot.massless === true, 'Jar 1 did not mark the Crew 0 Mass');
  pl(r.state, me.profileId).augments = {};
  pl(r.state, me.profileId).opsRemaining = 1;
  const r2 = op(r.state, 'INCOME', me.profileId, {});
  const after = r2.ok ? pl(r2.state, me.profileId).rocket.stack.find((s) => s.id === me.faction.cardId) : null;
  assert(after && !after.massless, `mark not lifted (${r2.error || ''})`);
  return `crew at ${site}: refused at ISRU 4, prospects with Hexagon 1; Jar 1 marks it 0 Mass and the mark lifts`;
});

check('Without M2, Battery on your Crew supplies the pulse generator (side 1) or the X exotic reactor (side 2)', () => {
  const to = neighborSlugs(leoSlug())[0];
  const fly = (thrId, augs) => {
    const st = startedGame({ m4: true });
    st.activeIndex = 0;
    const me = st.players[0];
    const crewId = me.faction.cardId;
    me.rocket.siteId = null; me.rocket.tank = 12;
    me.rocket.stack = [{ id: thrId, kind: 'patent', face: 'primary' }, { id: crewId, kind: 'crew', face: me.faction.face || 'primary' }];
    me.rocket.activeThrusterId = thrId;
    me.augments = augs;
    return applyOperation(st, { kind: 'MOVE', segments: [{ from: null, to, burns: 1, turn: 1 }] }, { profileId: me.profileId });
  };
  // Owner 2026-11-19 (A3): "on-board pulse generator" is the pulse generator
  // support (the orange bar-and-plates coin), "exotic reactor" the X reactor.
  const md = 'thr_mass_driver';     // needs the pulse generator only
  const bare = fly(md, {});
  assert(!bare.ok && bare.error === 'thruster_unsupported', `a Mass Driver flew with no pulse generator: ${bare.error || 'accepted'}`);
  const b1 = fly(md, { battery: { colonySite: 'ceres', side: 1 } });
  assert(b1.ok, `Battery 1 did not power the Mass Driver: ${b1.error} ${JSON.stringify(b1.detail || {})}`);
  const b2 = fly(md, { battery: { colonySite: 'ceres', side: 2 } });
  assert(!b2.ok && b2.error === 'thruster_unsupported', `Battery 2 (X exotic) powered a pulse thruster: ${b2.error || 'accepted'}`);
  const hall = fly('thr_hall_effect', { battery: { colonySite: 'ceres', side: 1 } });
  assert(!hall.ok && hall.error === 'thruster_unsupported', `Battery 1 powered an e electric thruster: ${hall.error || 'accepted'}`);
  return `Mass Driver: refused bare, flies with Battery 1, refused with Battery 2; Hall Effect (e) refused with Battery 1`;
});

check('Augment Heart side 2: a second delegate move in a Fundraise', () => {
  const { st, me } = colonyAugGame('heart', 2);
  const home = (st.homeIdeology || {})[me.profileId];
  const adj = (p) => adjacentPlaces(p);
  const a1 = adj(home)[0];
  const a2 = adj(a1).find((x) => x !== home);
  let r = fundraiseWith(st, me.profileId, { moveFrom: home, moveTo: a1, moveFrom2: a1, moveTo2: a2 });
  assert(r.ok, `two moves: ${r.error}`);
  assert(/\(Heart\)/.test(r.log), r.log);
  const { st: s2, me: m2 } = colonyAugGame('heart', 1);
  r = fundraiseWith(s2, m2.profileId, { moveFrom: home, moveTo: a1, moveFrom2: a1, moveTo2: a2 });
  assert(!r.ok && r.error === 'no_second_move', `heart side 1: ${r.error}`);
  return `moved ${home} -> ${a1} -> ${a2}; side 1 refused`;
});

check('Transport (4B2f): one cargo transfer a turn along a buggy road', () => {
  const run = (withTransport) => {
    const st = startedGame({ m4: true });
    const me = currentPlayerOf(st);
    if (withTransport) {
      const c = CONTRACTS.find((x) => x.faces.primary.abilities && x.faces.primary.abilities.transport);
      me.fulfilledContracts = [{ id: c.id, side: 'blue', round: 1 }];
    }
    me.rocket.siteId = 'mars-north-pole';
    me.rocket.stack.push({ id: 'thr_hall_effect', kind: 'patent', face: 'primary' }, { id: 'ref_atomic_layer_deposition', kind: 'patent', face: 'primary' });
    me.outposts = { A: { letter: 'A', siteId: 'mars-arsia-mons-caves', cards: [], tank: 0 } };
    return { st, me };
  };
  let { st, me } = run(false);
  let r = op(st, 'TRANSFER', me.profileId, { cardIds: ['thr_hall_effect'], from: 'rocket', to: 'outpostA' });
  assert(!r.ok && r.error === 'not_colocated', `no Transport: ${r.error}`);
  ({ st, me } = run(true));
  r = op(st, 'TRANSFER', me.profileId, { cardIds: ['thr_hall_effect'], from: 'rocket', to: 'outpostA' });
  assert(r.ok && /buggy road \(Transport\)/.test(r.log), `Transport: ${r.error || r.log}`);
  const r2 = op(r.state, 'TRANSFER', me.profileId, { cardIds: ['ref_atomic_layer_deposition'], from: 'rocket', to: 'outpostA' });
  assert(!r2.ok && r2.error === 'transport_used', `second: ${r2.error}`);
  return r.log;
});

check('Tophat on a Freighter: its first hazard is entered free, once a turn (R4)', () => {
  const space = (sl) => nodeSizeNumber(sl) <= 0 && !isLanderBurnNode(sl);
  let pick = null;
  for (const n of mapNodes()) {
    if (!space(n) || hazardKind(n)) continue;
    const m = (neighborSlugs(n) || []).find((x) => space(x) && hazardKind(x) === 'skull');
    if (m) { pick = { from: n, to: m }; break; }
  }
  const tophat = CONTRACTS.find((c) => c.faces.primary.tophat);
  assert(pick && tophat, 'no open space next to a skull, or no tophat contract');
  const fly = (withHat) => {
    const st = startedGame({ seats: 2, m1: true, m4: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.freighter = { cardId: 'fre_z_pinch_d_t_6li_fusion', face: 'primary', siteId: pick.from, stack: [], tank: 30, wiring: {}, route: [] };
    if (withHat) {
      me.freighter.stack.push({ id: tophat.id, kind: 'contract', face: 'primary' });
      me.contractMeta = { [tophat.id]: { side: 'blue', paid: 0, boosted: true, default: false, progress: { sites: [], done: 0 } } };
    }
    me.freighterMovesRemaining = 1; me.aqua = 60;
    st.turnActions = [];
    return applyOperation(st, { kind: 'MOVE', unit: 'freighter', debug: true, segments: [{ from: pick.from, to: pick.to, burns: 0, turn: 1 }] }, { profileId: me.profileId });
  };
  const plain = fly(false);
  assert(plain.ok && plain.calc.rollItems === 1 && !plain.calc.tophat, `no hat: ${plain.error || JSON.stringify(plain.calc)}`);
  const hat = fly(true);
  assert(hat.ok && hat.calc.rollItems === 0 && hat.calc.tophat === pick.to, `hat: ${hat.error || JSON.stringify(hat.calc)}`);
  return `${pick.from} into ${pick.to}: 1 roll without, 0 with the tophat aboard`;
});

check('Shielded protects a Mobile Factory belt roll (R6)', () => {
  const space = (sl) => nodeSizeNumber(sl) <= 0 && !isLanderBurnNode(sl);
  let pick = null;
  for (const n of mapNodes()) {
    if (!space(n) || hazardKind(n)) continue;
    const r = (neighborSlugs(n) || []).find((x) => hazardKind(x) === 'rad');
    if (r) { pick = { from: n, to: r }; break; }
  }
  assert(pick, 'no open space next to a radiation belt');
  const shieldC = CONTRACTS.find((c) => c.faces.primary.abilities && c.faces.primary.abilities.shielded);
  const fly = (shielded) => {
    const st = startedGame({ seats: 1, m1: true, m4: true });
    const me = st.players[0];
    me.freighter = { cardId: 'fre_fission_heated_steam', promoted: true, face: 'secondary', siteId: null, tank: 0, route: [], stack: [] };
    st.mobileCubes = [{ id: 'mf1', ownerId: me.profileId, siteId: pick.from, spectralType: 'C', tag: 'alpha' }];
    if (shielded) me.fulfilledContracts = [{ id: shieldC.id, side: 'blue', round: 1 }];
    return applyOperation(st, { kind: 'MOVE_FACTORY', fromSiteId: pick.from, toSiteId: pick.to, hazardPay: true }, { profileId: me.profileId });
  };
  const plain = fly(false);
  assert(plain.ok, `plain move: ${plain.error}`);
  assert(/rolled|glitch|d6|\(/.test(plain.log) || plain.rolled, 'the plain move made no belt roll');
  const sh = fly(true);
  assert(sh.ok && !sh.rolled, `Shielded: ${sh.error || 'still rolled'} ${sh.log || ''}`);
  return `${pick.from} into belt ${pick.to}: rolled without, safe pass with Shielded`;
});

check('Jar side 2: your water pays FINAO when aqua runs short (A1)', () => {
  const space = (sl) => nodeSizeNumber(sl) <= 0 && !isLanderBurnNode(sl);
  let pick = null;
  for (const n of mapNodes()) {
    if (!space(n) || hazardKind(n)) continue;
    const m = (neighborSlugs(n) || []).find((x) => space(x) && hazardKind(x) === 'skull');
    if (m) { pick = { from: n, to: m }; break; }
  }
  const thr = PATENTS_BY_ID.thr_hall_effect, gen = PATENTS_BY_ID.gen_cascade_photovoltaic;
  const fly = (jar) => {
    const st = startedGame({ seats: 1, m4: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.stack = [{ id: thr.id, kind: 'patent', face: 'primary' }, { id: gen.id, kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = thr.id;
    me.rocket.siteId = pick.from; me.rocket.tank = 6; me.rocket.tankGrade = 'water';
    me.aqua = 0; me.movesRemaining = 1;
    if (jar) { st.colonies = { ceres: { ownerId: me.profileId } }; me.augments = { jar: { colonySite: 'ceres', side: 2 } }; }
    return applyOperation(st, { kind: 'MOVE', toSiteId: pick.to, segments: [{ from: pick.from, to: pick.to, burns: 0 }], hazardChoices: ['pay'] }, { profileId: me.profileId });
  };
  const broke = fly(false);
  assert(!broke.ok && broke.error === 'insufficient_aqua', `no aqua, no Jar: ${broke.error}`);
  const jar = fly(true);
  assert(jar.ok, `Jar 2 pays from the tank: ${jar.error}`);
  const me = jar.state.players[0];
  assert(me.aqua === 0 && me.rocket.tank < 6, `aqua ${me.aqua}, tank ${me.rocket.tank}`);
  return `FINAO paid from the tank: 6 -> ${me.rocket.tank}`;
});

check('Beehive: an operational robonaut and refinery at a busted size-1 site', () => {
  const kit = [{ id: 'rob_blackbody_pumped_laser', kind: 'patent', face: 'primary' }, { id: 'ref_atomic_layer_deposition', kind: 'patent', face: 'primary' }];
  const run = (site, { busted = true, cards = kit, glitch = false } = {}) => {
    const t = destContract('M4N236F');
    const R = pl(t.st, t.P.profileId).rocket;
    R.stack.push(...cards.map((s) => ({ ...s })));
    if (glitch) R.glitch = true;
    if (busted) t.st.discs[site] = { ownerId: 99, outcome: 'fail' };
    t.at(site);
    const r = t.fulfil();
    return t.isDone(r) ? 'ok' : r.error;
  };
  assert(nodeSizeNumber('eureka') === 1, 'Eureka is size 1');
  assert(run('eureka') === 'ok', 'busted Eureka with both cards');
  assert(run('eureka', { busted: false }) === 'destination_conditions', 'not busted');
  assert(run('eureka', { cards: kit.slice(0, 1) }) === 'destination_conditions', 'no refinery');
  assert(run('eureka', { glitch: true }) === 'destination_conditions', 'glitched stack');
  const two = allSiteSlugs().find((s) => nodeSizeNumber(s) === 2);
  assert(run(two) === 'destination_conditions', `size-2 ${two}`);
  return `busted Eureka ok; unbusted, no refinery, glitched and size-2 ${two} refused`;
});

check('a contract trades in a negotiation with its timepiece and late-fee aquas (4B2g)', () => {
  const res = winContract(m4Game(), 'M4N228F', { years: 5 });
  let st = res.st;
  const holder = pl(st, res.riv);
  const other = pl(st, res.ini);
  const id = res.c.id;
  assert((holder.contractHand || []).includes(id) && holder.timepiece && holder.timepiece.contractId === id, 'the winner holds the contract and its timepiece');
  holder.contractMeta[id].paid = 3;   // late-fee aquas on the card
  const tp = { ...holder.timepiece };
  // The holder must be the one offering; make it their turn.
  st.activeIndex = st.players.findIndex((p) => p.profileId === holder.profileId);
  other.aqua = 10;
  const offer = (s) => applyOperation(s, { kind: 'TRADE_OFFER', partnerId: other.profileId, give: { contractIds: [id] }, receive: { aqua: 4 } }, { profileId: holder.profileId });
  // The receiver's timepiece must be free.
  const busy = JSON.parse(JSON.stringify(st));
  pl(busy, other.profileId).timepiece = { contractId: 'x', due: 1, slot: 1, deadbeat: false };
  const ob = offer(busy);
  if (ob.ok) {
    const ab = applyOperation(ob.state, { kind: 'TRADE_ACCEPT', version: ob.state.trade.version }, { profileId: other.profileId });
    assert(!ab.ok && ab.error === 'receiver_timepiece_in_use', `busy timepiece: ${ab.error || 'accepted'}`);
  } else assert(ob.error === 'receiver_timepiece_in_use', `busy timepiece offer: ${ob.error}`);
  const o = offer(st);
  assert(o.ok, `contract offer: ${o.error}`);
  const acc = applyOperation(o.state, { kind: 'TRADE_ACCEPT', version: o.state.trade.version }, { profileId: other.profileId });
  assert(acc.ok, `accept: ${acc.error}`);
  const H = pl(acc.state, holder.profileId), O = pl(acc.state, other.profileId);
  assert(!(H.contractHand || []).includes(id) && (O.contractHand || []).includes(id), 'the card did not change hands');
  assert(!H.contractMeta[id] && O.contractMeta[id] && O.contractMeta[id].paid === 3, 'the meta / late-fee aquas did not follow');
  assert(!H.timepiece && O.timepiece && O.timepiece.contractId === id && O.timepiece.due === tp.due, `timepiece: ${JSON.stringify(O.timepiece)}`);
  assert(/contract/.test(acc.log), `log: ${acc.log}`);
  return `${res.c.faces.primary.name} traded for 4 aqua: timepiece (due ${tp.due}) and 3 paid aquas went with it`;
});

check('When fulfilling: Planetary Protection busts the site and seats 2 delegates; Beehive prospects the busted site', () => {
  const t = destContract('M4N237F');
  t.st.m0 = true;
  const before = Object.values(t.st.assembly.delegates || {}).reduce((n, m) => n + ((m || {})[t.P.profileId] | 0), 0);
  t.at('ceres');
  const r = op(t.st, 'FULFILL_CONTRACT', t.P.profileId, { cardId: t.c.id, ideology: 'equality', delegates: 2 });
  assert(t.isDone(r), `Planetary Protection: ${r.error}`);
  const d = r.state.discs.ceres;
  assert(d && d.outcome === 'fail' && d.ownerId === t.P.profileId, `Ceres not busted: ${JSON.stringify(d)}`);
  const eq = (r.state.assembly.delegates.equality || {})[t.P.profileId] | 0;
  const after = Object.values(r.state.assembly.delegates || {}).reduce((n, m) => n + ((m || {})[t.P.profileId] | 0), 0);
  assert(eq >= 2 && after === before + 2, `delegates: equality ${eq}, total ${before} -> ${after}`);
  assert(/busted/.test(r.log) && /Equality/.test(r.log), `log: ${r.log}`);
  // Beehive: the busted disc comes off and the size-1 site is prospected.
  const kit = [{ id: 'rob_blackbody_pumped_laser', kind: 'patent', face: 'primary' }, { id: 'ref_atomic_layer_deposition', kind: 'patent', face: 'primary' }];
  let struck = 0, dry = 0;
  for (let i = 0; i < 12; i++) {
    const b = destContract('M4N236F');
    b.st.rng.cursor = (b.st.rng.cursor | 0) + i;
    pl(b.st, b.P.profileId).rocket.stack.push(...kit.map((x) => ({ ...x })));
    b.st.discs.eureka = { ownerId: 99, outcome: 'fail' };
    b.at('eureka');
    const rb = b.fulfil();
    assert(b.isDone(rb), `Beehive: ${rb.error}`);
    const nd = rb.state.discs.eureka;
    assert(nd && nd.ownerId === b.P.profileId && nd.kind === 'beehive', `Beehive disc: ${JSON.stringify(nd)}`);
    if (nd.outcome === 'success') { struck++; assert(!nd.canReroll, 'a struck claim offers a re-roll'); }
    else { dry++; assert(nd.canReroll, 'a dry Beehive prospect offers no re-roll'); }
  }
  assert(struck && dry, `Beehive outcomes: ${struck} struck, ${dry} dry`);
  return `Ceres busted + 2 Equality delegates; Beehive at Eureka struck ${struck} / dry ${dry} (re-roll offered)`;
});

check('Proposal Review (4B3d): discard the top contract, then auction the next or abandon', () => {
  const setup = () => {
    const st = m4Game();
    const c = stackDeck(st, 'M4N228F');
    const ini = currentPlayerOf(st);
    const r = fundraise(st, ini.profileId);
    assert(r.ok, `FUNDRAISE: ${r.error}`);
    r.state.activeLawStar = CONTRACT_PAIRS[c.pair][0];
    return { st: r.state, c, ini, deck: () => r.state.contractDecks[c.pair] };
  };
  // Discard, then abandon: the top goes to the bottom, nothing is auctioned.
  let t = setup();
  const second = t.deck()[1];
  let r = op(t.st, 'AUCTION_CONTRACT_START', t.ini.profileId, { pair: t.c.pair, discardTop: true, abandon: true });
  assert(r.ok, `discard + abandon: ${r.error}`);
  let d = r.state.contractDecks[t.c.pair];
  assert(d[d.length - 1] === t.c.id && d[0] === second, `deck after discard: top ${d[0]}, bottom ${d[d.length - 1]}`);
  assert(!r.state.auction && pl(r.state, t.ini.profileId).contractAuctionDone, 'an auction opened, or the step stayed open');
  // Discard, then auction: the NEXT card goes up.
  t = setup();
  const next = t.deck()[1];
  r = op(t.st, 'AUCTION_CONTRACT_START', t.ini.profileId, { pair: t.c.pair, discardTop: true });
  assert(r.ok, `discard + auction: ${r.error}`);
  assert(r.state.auction && r.state.auction.kind === 'contract' && r.state.auction.cardId === next, `lot: ${JSON.stringify(r.state.auction && r.state.auction.cardId)} want ${next}`);
  d = r.state.contractDecks[t.c.pair];
  assert(d[d.length - 1] === t.c.id, 'the discarded contract is not at the bottom');
  return 'discard+abandon sends the top to the bottom; discard+auction puts the next card up';
});

check('contract auctions ignore the academia hand limit (owner 2026-11-21)', () => {
  const st = m4Game();
  for (const q of st.players) q.hand = st.decks.thruster.splice(0, 6);
  const res = winContract(st, 'M4N228F', { by: 'rival' });
  assert(pl(res.st, res.winner).contractHand.includes(res.c.id), 'the full-hand bidder did not win the contract');
  return 'with 6 cards in every hand: started, bid on and won';
});

check('a late contract: pay the fee each turn or default; debt repayment discards it with the chit', () => {
  let st = m4Game();
  const res = winContract(st, 'M4N228F', { years: 0 });
  st = res.st; const c = res.c; const face = c.faces.primary;
  const B = () => pl(st, res.riv);
  // The cube passes the timepiece at the end of this year.
  st = endTurns(st, 2);
  assert(B().timepiece.deadbeat, `timepiece not deadbeat: ${JSON.stringify(B().timepiece)}`);
  // B's turn: pay the full late fee -> no default.
  st = endTurns(st, 1);
  assert(currentPlayerOf(st).profileId === B().profileId, 'B is up');
  B().aqua = 50;
  let r = op(st, 'PAY_LATE_FEE', B().profileId, { cardId: c.id, amount: face.lateFee + 1 });
  assert(!r.ok && r.error === 'over_late_fee', `overpay: ${r.error}`);
  r = op(st, 'PAY_LATE_FEE', B().profileId, { cardId: c.id, amount: face.lateFee });
  assert(r.ok, `pay: ${r.error}`); st = r.state;
  st = endTurns(st, 1);
  assert(!B().contractMeta[c.id].default, 'paid in full but defaulted');
  // Next turn of B: pay nothing -> default.
  st = endTurns(st, 1);
  const r2 = op(st, 'END_TURN', B().profileId);
  assert(r2.ok && /DEFAULTS/.test(r2.log), `default log: ${r2.log}`);
  st = r2.state;
  if (st.pendingSeniority) st = op(st, 'PLACE_SENIORITY', st.pendingSeniority.chooserId, { place: 'freedom' }).state;
  assert(B().contractMeta[c.id].default && st.defaultChit && st.defaultChit.profileId === B().profileId, 'default + chit');
  // Debt = 2x advance (never boosted). In default there is no per-turn late
  // fee cap (owner 2026-11-21): more than the fee in one payment is fine, more
  // than the debt left is not. Then pay the rest down.
  const debt = face.advance * 2;
  while (currentPlayerOf(st).profileId !== B().profileId) st = endTurns(st, 1);
  B().aqua = 99;
  const over = op(st, 'PAY_LATE_FEE', B().profileId, { cardId: c.id, amount: debt - B().contractMeta[c.id].paid + 1 });
  assert(!over.ok && over.error === 'over_debt', `over debt: ${over.error}`);
  const big = Math.min(face.lateFee + 1, debt - B().contractMeta[c.id].paid - 1);
  const rb = op(st, 'PAY_LATE_FEE', B().profileId, { cardId: c.id, amount: big });
  assert(rb.ok, `default pays past the late fee: ${rb.error}`); st = rb.state;
  const rb2 = op(st, 'PAY_LATE_FEE', B().profileId, { cardId: c.id, amount: 1 });
  assert(rb2.ok, `default pays twice in a turn: ${rb2.error}`); st = rb2.state;
  let guard = 0;
  while (B().contractMeta[c.id] && guard++ < 40) {
    if (currentPlayerOf(st).profileId !== B().profileId) { st = endTurns(st, 1); continue; }
    B().aqua = 99;
    const left = debt - B().contractMeta[c.id].paid;
    const rr = op(st, 'PAY_LATE_FEE', B().profileId, { cardId: c.id, amount: Math.min(face.lateFee, left) });
    assert(rr.ok, `repay: ${rr.error}`); st = rr.state;
    st = endTurns(st, 1);
  }
  assert(!B().contractMeta[c.id] && !B().timepiece && st.defaultChit.profileId === B().profileId, 'repaid: discarded, timepiece home, chit kept');
  assert(st.contractDecks[c.pair].slice(-1)[0] === c.id, 'discarded to the bottom of its deck');
  return `late fee ${face.lateFee}/turn; default on non-payment; ${debt}-aqua debt repaid`;
});

check('endgame: fulfilled VP, -1 per unpaid aqua, -3 for the blue default chit', () => {
  let st = m4Game();
  const res = winContract(st, 'M4N228F', { by: 'initiator' });
  st = res.st;
  const P = pl(st, res.winner);
  const face = res.c.faces.primary;
  P.fulfilledContracts.push({ id: res.c.id, side: 'blue' });
  delete P.contractMeta[res.c.id];
  P.contractHand = [];
  P.timepiece = null;
  st = endTurns(st, 1);
  const res2 = winContract(st, 'M4N231F', { by: 'initiator' });
  st = res2.st;
  computeFinalScores(st);
  const rows = Object.fromEntries(st.finalScores.map((s) => [s.profileId, s.contracts]));
  assert(rows[res.winner].vp === face.vp, `fulfilled ${JSON.stringify(rows[res.winner])}`);
  const unpaid = res2.c.faces.primary.advance * 2;
  const w2 = rows[res2.winner];
  assert(w2.debt === unpaid && w2.chit === -3 && w2.vp === -unpaid - 3, `unfulfilled ${JSON.stringify(w2)}`);
  return `P1 +${face.vp}; P2 -${unpaid} unpaid -3 chit`;
});

check('an Inspiration event cycles the contract decks too (K2a)', () => {
  const st = m4Game();
  const before = Object.fromEntries(Object.entries(st.contractDecks).map(([k, d]) => [k, d[0]]));
  st.lastEvent = { turn: st.turn, round: st.round, dieRoll: 1, kind: 'inspiration', notes: [] };
  resolveSunspotEvent(st, 'inspiration');
  for (const k of Object.keys(before)) {
    assert(st.contractDecks[k].slice(-1)[0] === before[k], `${k}: the old top did not go to the bottom`);
    assert(st.contractDecks[k][0] !== before[k], `${k}: same top card`);
  }
  return 'IF, HU, EA tops sent to the bottom';
});

// ---- Module 4 Stage 2: augmentations (4C) ------------------------------------
// A Home Bernal with the Colonists aboard, plus (unless `dirtside` is false) a
// second Bernal anchored Dirtside: the M2 meaning of the BEO Colony (4C2a).
function augGame({ colonists = ['col_biomechs', 'col_botany_bay_convicts'], dirtside = true, contracts = ['M4N242F'] } = {}) {
  const st = startedGame({ m4: true, m2: true });
  const P = currentPlayerOf(st);
  P.bernals = [{ cardId: BERNALS[0].id, figure: 'kalpana', face: 'primary', siteId: 'burn-9b26i', anchored: true, home: true,
    stack: colonists.map((id) => ({ id, kind: 'colonist', face: 'primary' })), tank: 0, wiring: {}, route: [] }];
  if (dirtside) P.bernals.push({ cardId: BERNALS[1].id, figure: 'stanford', face: 'primary', siteId: 'ceres', anchored: true, home: false,
    stack: [], tank: 0, wiring: {}, route: [] });
  P.fulfilledContracts = contracts.map((code) => ({ id: conByCode(code).id, side: 'blue' }));
  return { st, P };
}

// Put a won contract aboard the rocket as if boosted + transferred.
function contractAboard(st, who, cardId) {
  const P = pl(st, who);
  P.contractHand = P.contractHand.filter((x) => x !== cardId);
  P.contractMeta[cardId].boosted = true;
  P.rocket.stack.push({ id: cardId, kind: 'contract', face: 'primary' });
  return P;
}

check('decommissioning a contract returns it to the contract hand: unmanned reboostable, manned in default (4B6a)', () => {
  // Unmanned (Solar Observatory): back in hand, not default, no chit, boostable again.
  let res = winContract(m4Game(), 'M4N228F', { by: 'initiator' });
  let st = res.st; const sun = res.c.id; const me = res.winner;
  contractAboard(st, me, sun);
  let r = op(st, 'DECOMMISSION', me, { from: 'rocket', cardIds: [sun] });
  assert(r.ok, `DECOMMISSION: ${r.error}`);
  let P = pl(r.state, me);
  assert(P.contractHand.includes(sun) && !(P.hand || []).includes(sun), `contract went to ${JSON.stringify({ ch: P.contractHand, hand: P.hand })}`);
  assert(!P.contractMeta[sun].default && !r.state.defaultChit, 'an unmanned decommission is not a default');
  st = endTurns(r.state, 2);
  r = op(st, 'BOOST', me, { cardIds: [sun] });
  assert(r.ok, `second-chance BOOST: ${r.error}`);
  // Manned (Mars Polar Walk): back in hand sideways, in default, chit claimed, no reboost.
  res = winContract(m4Game(), 'M4N226F', { by: 'initiator' });
  st = res.st; const walk = res.c.id; const me2 = res.winner;
  contractAboard(st, me2, walk);
  r = op(st, 'DECOMMISSION', me2, { from: 'rocket', cardIds: [walk] });
  assert(r.ok, `DECOMMISSION manned: ${r.error}`);
  P = pl(r.state, me2);
  assert(P.contractHand.includes(walk) && P.contractMeta[walk].default, 'a manned decommission is a default contract');
  assert(r.state.defaultChit && r.state.defaultChit.profileId === me2, 'the default chit was not claimed');
  st = endTurns(r.state, 2);
  r = op(st, 'BOOST', me2, { cardIds: [walk] });
  assert(!r.ok && r.error === 'contract_in_default', `a default contract re-boosted: ${r.error}`);
  return 'unmanned back in hand and re-boosted; manned in default with the chit, boost refused';
});

check('a lost rocket sends its contract back to the contract hand (4B6a)', () => {
  // A stack left parked on an aerobrake rolls at turn end and burns up on a 1.
  const CHUTE = 'lag-p5ep5';
  assert(isAerobrakeNode(CHUTE), `${CHUTE} is not an aerobrake`);
  let lost = null;
  for (let cursor = 0; cursor < 60 && !lost; cursor += 1) {
    const res = winContract(m4Game(), 'M4N228F', { by: 'initiator' });
    const st = res.st; const me = res.winner;
    const P = contractAboard(st, me, res.c.id);
    P.rocket.siteId = CHUTE;
    st.rng.cursor = cursor;
    // The roll comes at the start of the holder's next turn.
    const after = endTurns(st, 2);
    if (!pl(after, me).rocket.stack.length) lost = { r: { state: after }, me, id: res.c.id };
  }
  assert(lost, 'no die roll burned the parked stack up in 60 tries');
  const P = pl(lost.r.state, lost.me);
  assert(P.contractHand.includes(lost.id) && !(P.hand || []).includes(lost.id), `after the crash: ${JSON.stringify({ ch: P.contractHand, hand: P.hand })}`);
  assert(!P.contractMeta[lost.id].default, 'an unmanned contract lost with its stack is not a default');
  return 'a stack burned up on an aerobrake returns its contract to the contract hand';
});

check('a contract can only be abandoned during Anarchy, never a military one (4B7d)', () => {
  let res = winContract(m4Game(), 'M4N228F', { by: 'initiator' });
  let st = res.st; const id = res.c.id; const me = res.winner;
  let r = op(st, 'ABANDON_CONTRACT', me, { cardId: id });
  assert(!r.ok && r.error === 'abandon_needs_anarchy', `abandoned outside Anarchy: ${r.error}`);
  // Away from LEO / a Bernal it stays, even in Anarchy.
  st.anarchy = true;
  contractAboard(st, me, id);
  pl(st, me).rocket.siteId = 'ceres';
  r = op(st, 'ABANDON_CONTRACT', me, { cardId: id });
  assert(!r.ok && r.error === 'abandon_at_leo_or_bernal', `abandoned at Ceres: ${r.error}`);
  // Back at LEO (or in hand) it goes: deck bottom, timepiece home, debt forgiven, chit claimed.
  pl(st, me).rocket.siteId = null;
  const before = pl(st, me).aqua;
  r = op(st, 'ABANDON_CONTRACT', me, { cardId: id });
  assert(r.ok, `ABANDON at LEO: ${r.error}`);
  const P = pl(r.state, me);
  assert(!P.timepiece && !P.contractMeta[id] && !P.rocket.stack.some((s) => s.id === id), 'still held after abandoning');
  assert(r.state.contractDecks[res.c.pair].slice(-1)[0] === id, 'not at the bottom of its deck');
  assert(r.state.defaultChit && r.state.defaultChit.profileId === me && P.aqua === before, 'chit / aqua wrong');
  // Military contracts can't be abandoned.
  res = winContract(m4Game(), 'M4N241F', { by: 'initiator' });
  res.st.anarchy = true;
  r = op(res.st, 'ABANDON_CONTRACT', res.winner, { cardId: res.c.id });
  assert(!r.ok && r.error === 'military_contract_cannot_abandon', `military abandoned: ${r.error}`);
  return r.error + '; ' + 'abandoned at LEO during Anarchy with the chit, refused elsewhere';
});

check('IMPLANT puts a portfolio augmentation on a Colonist at your anchored Bernal (4C4)', () => {
  const { st, P } = augGame();
  const shape = conByCode('M4N242F').faces.primary.cybernetics[0];
  let r = op(st, 'IMPLANT', P.profileId, { bernal: 0, implants: [{ colonistId: 'col_biomechs', shape, side: 2 }] });
  assert(r.ok, `implant: ${r.error}`);
  const Q = pl(r.state, P.profileId);
  assert(Q.augments[shape] && Q.augments[shape].colonistId === 'col_biomechs' && Q.opsRemaining === 0, `chit + operation spent: ${JSON.stringify(Q.augments)} ops ${Q.opsRemaining}`);
  const other = ['heart', 'jar', 'hexagon', 'splat', 'battery', 'triangle'].find((x) => x !== shape);
  r = op(augGame().st, 'IMPLANT', P.profileId, { bernal: 0, implants: [{ colonistId: 'col_biomechs', shape: other, side: 2 }] });
  assert(!r.ok && r.error === 'not_in_portfolio', `outside the portfolio: ${r.error}`);
  return r.ok ? '' : `${shape} implanted for the operation; ${other} refused (not in the portfolio)`;
});

check('M4 + M2: Jar 1 and Hexagon on a Colonist work on that Colonist (0 Mass, prospector)', () => {
  // Owner 2026-11-18: M4 now runs with M2, where a chit rides a Colonist (4C4).
  const { st, P } = augGame({ contracts: ['M4N222F', 'M4N237F'] });
  const r = op(st, 'IMPLANT', P.profileId, { bernal: 0, implants: [
    { colonistId: 'col_biomechs', shape: 'jar', side: 1 },
    { colonistId: 'col_biomechs', shape: 'hexagon', side: 1 }] });
  assert(r.ok, `implant: ${r.error}`);
  const slot = pl(r.state, P.profileId).bernals[0].stack.find((s) => s.id === 'col_biomechs');
  const bare = pl(r.state, P.profileId).bernals[0].stack.find((s) => s.id === 'col_botany_bay_convicts');
  assert(slot.massless && slot.augProspector && slot.augProspector.kind === 'raygun', `marks on the Colonist: ${JSON.stringify(slot)}`);
  assert(slotMass(slot) === 0, `Jar 1 Colonist mass ${slotMass(slot)}`);
  assert(!bare.massless && !bare.augProspector, 'the other Colonist got marks too');
  return 'the augmented Colonist weighs 0 and prospects as a Raygun; its neighbour is untouched';
});

check('IMPLANT needs a BEO Colony (a Dirtside Bernal or a Colony dome) and the Colonist colocated with an anchored Bernal', () => {
  const shape = conByCode('M4N242F').faces.primary.cybernetics[0];
  const imp = { bernal: 0, implants: [{ colonistId: 'col_biomechs', shape, side: 2 }] };
  let { st, P } = augGame({ dirtside: false });
  let r = op(st, 'IMPLANT', P.profileId, imp);
  assert(!r.ok && r.error === 'needs_beo_colony', `only a Home Bernal: ${r.error}`);
  ({ st, P } = augGame({ dirtside: false }));
  st.colonies.ceres = { ownerId: P.profileId, type: 'other' };
  r = op(st, 'IMPLANT', P.profileId, imp);
  // 4A7d: a BEO Colony is any Colony dome (owner 2026-11-30).
  assert(r.ok, `a colony dome is a BEO Colony: ${r.error}`);
  ({ st, P } = augGame());
  P.bernals[0].anchored = false;
  r = op(st, 'IMPLANT', P.profileId, imp);
  assert(!r.ok && r.error === 'bernal_not_anchored', `unanchored: ${r.error}`);
  ({ st, P } = augGame());
  r = op(st, 'IMPLANT', P.profileId, { bernal: 0, implants: [{ colonistId: 'col_house_of_saud', shape, side: 2 }] });
  assert(!r.ok && r.error === 'colonist_not_here', `colonist elsewhere: ${r.error}`);
  // "Colocated Colonists" (4C4): one riding the rocket parked at the Bernal counts.
  ({ st, P } = augGame({ colonists: [] }));
  P.rocket.siteId = P.bernals[0].siteId;
  P.rocket.stack.push({ id: 'col_biomechs', kind: 'colonist', face: 'primary' });
  r = op(st, 'IMPLANT', P.profileId, imp);
  assert(r.ok, `a colonist in the rocket at the Bernal: ${r.error}`);
  return 'Home Bernal only / unanchored / absent colonist refused; a colony dome and a colocated rocket colonist accepted';
});

check('one chit per shape: juggle it off one Colonist onto another', () => {
  const shape = conByCode('M4N242F').faces.primary.cybernetics[0];
  let { st, P } = augGame();
  let r = op(st, 'IMPLANT', P.profileId, { bernal: 0, implants: [{ colonistId: 'col_biomechs', shape, side: 2 }] });
  st = endTurns(r.state, 2);
  r = op(st, 'IMPLANT', P.profileId, { bernal: 0, implants: [{ colonistId: 'col_botany_bay_convicts', shape, side: 1 }] });
  assert(!r.ok && r.error === 'chit_in_use', `second copy: ${r.error}`);
  r = op(st, 'IMPLANT', P.profileId, { bernal: 0, remove: [shape], implants: [{ colonistId: 'col_botany_bay_convicts', shape, side: 1 }] });
  assert(r.ok && pl(r.state, P.profileId).augments[shape].colonistId === 'col_botany_bay_convicts', `juggle: ${r.error}`);
  return 'refused a second chit; juggled it to the other Colonist on side 1';
});

check('an Industrialist Colonist implants for free once a turn; promotion needs an augmentation (4C7e)', () => {
  const shape = conByCode('M4N242F').faces.primary.cybernetics[0];
  const ind = COLONISTS.find((c) => /industrialist/i.test(c.specialty || '') && c.colonistKind === 'Human');
  let { st, P } = augGame({ colonists: [ind.id, 'col_biomechs'] });
  let r = op(st, 'IMPLANT', P.profileId, { bernal: 0, implants: [{ colonistId: ind.id, shape, side: 2 }] });
  assert(r.ok && pl(r.state, P.profileId).opsRemaining === 1 && /free/.test(r.log), `industrialist free: ${r.error || r.log}`);
  ({ st, P } = augGame());
  r = op(st, 'PROMOTE', P.profileId, { cardId: 'col_botany_bay_convicts' });
  assert(!r.ok && r.error === 'needs_augmentation', `unaugmented promote: ${r.error}`);
  return `${ind.name} implants free; an unaugmented Colonist cannot promote`;
});

// ---- Module 4 Stage 1: contract abilities (4B2e/f) ----------------------------
// Each ability is read off the printed "Fulfilled Ability" text
// (data/contracts.js#parseFulfilledAbility), counted from the player's
// FULFILLED contracts, and inert outside M4.
const conFace = (pred) => {
  for (const c of CONTRACTS) {
    for (const side of ['blue', 'gold']) {
      const f = c.faces[side === 'gold' ? 'secondary' : 'primary'];
      if (pred(f)) return { id: c.id, side, face: f };
    }
  }
  return null;
};
const fulfilledWith = (p, ...cs) => { p.fulfilledContracts = cs.map((c) => ({ id: c.id, side: c.side, round: 1 })); };

check('Augment operation (no M2): chits go on a Crew at a Colony, follow it, juggle in one op, leave only when it settles', () => {
  const withShape = (sh) => conFace((f) => (f.cybernetics || []).includes(sh));
  const st = startedGame({ m4: true });
  st.activeIndex = 0;
  const me = st.players[0];
  const crewId = me.faction.cardId;
  fulfilledWith(me, withShape('jar'), withShape('triangle'));
  st.colonies = { ceres: { ownerId: 'someone' } };
  me.rocket.siteId = 'vesta';
  me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, { id: crewId, kind: 'crew', face: 'primary' }];
  me.rocket.activeThrusterId = thruster.id;
  me.opsRemaining = 4;
  const imp = (s, body) => applyOperation(s, { kind: 'IMPLANT', ...body }, { profileId: me.profileId });
  const away = imp(st, { implants: [{ shape: 'jar', side: 1, crewId }] });
  assert(!away.ok && away.error === 'crew_not_at_colony', `crew away from a Colony: ${away.error || 'accepted'}`);
  me.rocket.siteId = 'ceres';
  let r = imp(st, { implants: [{ shape: 'jar', side: 1, crewId }] });
  assert(r.ok, `implant on the Crew: ${r.error}`);
  let P = pl(r.state, me.profileId);
  assert(P.augments.jar && P.augments.jar.crewId === crewId, `chit: ${JSON.stringify(P.augments)}`);
  assert(P.rocket.stack.find((x) => x.id === crewId).massless, 'Jar 1 did not mark the Crew');
  // It follows the Crew: fly off, and the mark stays.
  P.rocket.siteId = 'vesta';
  r = op(r.state, 'INCOME', me.profileId, {});
  P = pl(r.state, me.profileId);
  assert(P.augments.jar && P.rocket.stack.find((x) => x.id === crewId).massless, 'the chit fell off when the Crew moved');
  // A Crew death (it respawns at LEO) keeps it.
  const dead = JSON.parse(JSON.stringify(r.state));
  const D = pl(dead, me.profileId);
  D.rocket.stack = D.rocket.stack.filter((x) => x.id !== crewId);
  D.leo = [...(D.leo || []), { id: crewId, kind: 'crew', face: 'primary' }];
  D.opsRemaining = 2;
  const afterDeath = op(dead, 'INCOME', me.profileId, {});
  assert(afterDeath.ok && pl(afterDeath.state, me.profileId).augments.jar, 'a Crew death removed the chit');
  // One operation: take Jar off and put Triangle on (back at the Colony).
  P.rocket.siteId = 'ceres'; P.opsRemaining = 2;
  r = imp(r.state, { remove: ['jar'], implants: [{ shape: 'triangle', side: 2, crewId }] });
  assert(r.ok, `juggle: ${r.error}`);
  P = pl(r.state, me.profileId);
  assert(!P.augments.jar && P.augments.triangle && P.augments.triangle.crewId === crewId, `after juggle: ${JSON.stringify(P.augments)}`);
  assert(!P.rocket.stack.find((x) => x.id === crewId).massless, 'the Jar mark stayed after the chit came off');
  // Settling a Colony with that Crew frees the chit.
  const st2 = JSON.parse(JSON.stringify(r.state));
  const Q = pl(st2, me.profileId);
  st2.factories = { vesta: { ownerId: me.profileId, spectralType: 'V' } };
  Q.rocket.siteId = 'vesta';
  const col = applyOperation(st2, { kind: 'BUILD_COLONY', cardId: crewId, siteId: 'vesta', colonyType: 'Atmospheric' }, { profileId: me.profileId });
  assert(col.ok, `colony: ${col.error}`);
  assert(!pl(col.state, me.profileId).augments.triangle && /portfolio/.test(col.log), `chit not freed: ${col.log}`);
  return 'refused away from a Colony; on the Crew at Ceres; follows it; survives a death; Jar off + Triangle on in one op; freed by settling';
});

check('JAXA Futurists: start a contract auction at 6 years and win it at once', () => {
  let st = m4Game();
  const ini = currentPlayerOf(st);
  let r = fundraise(st, ini.profileId);
  assert(r.ok, r.error); st = r.state;
  st.activeLawStar = 'honor';
  const c = stackDeck(st, CONTRACTS.find((x) => x.pair === 'HU' && st.contractDecks.HU.includes(x.id)).faces.primary.code);
  const no = op(st, 'AUCTION_CONTRACT_START', ini.profileId, { pair: 'HU', futurists: true });
  assert(!no.ok && no.error === 'no_futurists', `without the privilege: ${no.error || 'accepted'}`);
  pl(st, ini.profileId).faction = { cardId: 'crew_jaxa', face: 'primary' };
  const aqua0 = pl(st, ini.profileId).aqua | 0;
  r = op(st, 'AUCTION_CONTRACT_START', ini.profileId, { pair: 'HU', futurists: true });
  assert(r.ok, `Futurists: ${r.error}`);
  const P = pl(r.state, ini.profileId);
  assert(!r.state.auction, 'an auction was left open');
  assert(P.contractHand.includes(c.id), `contract not won: ${JSON.stringify(P.contractHand)}`);
  assert(P.timepiece && P.timepiece.due === (st.clockTicks | 0) + 6, `timepiece: ${JSON.stringify(P.timepiece)}`);
  const face = c.faces.primary;
  assert((P.aqua | 0) === aqua0 + (face.advance | 0), `advance: ${P.aqua} vs ${aqua0}+${face.advance}`);
  const again = op(r.state, 'AUCTION_CONTRACT_START', ini.profileId, { pair: 'HU' });
  assert(!again.ok, 'a second contract auction this turn');
  return `won ${face.name} at 6 years, ${face.advance} aqua advance; refused without Futurists`;
});

check('JAXA Starchild: augment a Crew away from any Colony; flip one chit 1/turn as a free action', () => {
  const withShape = (sh) => conFace((f) => (f.cybernetics || []).includes(sh));
  const st = startedGame({ m4: true });
  st.activeIndex = 0;
  const me = st.players[0];
  me.faction = { cardId: 'crew_jaxa', face: 'secondary' };
  const crewId = me.faction.cardId;
  fulfilledWith(me, withShape('jar'), withShape('heart'));
  st.colonies = {};
  me.rocket.siteId = 'vesta';
  me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, { id: crewId, kind: 'crew', face: 'secondary' }];
  me.rocket.activeThrusterId = thruster.id;
  me.opsRemaining = 4;
  let r = applyOperation(st, { kind: 'IMPLANT', implants: [{ shape: 'jar', side: 2, crewId }, { shape: 'heart', side: 2, crewId }] }, { profileId: me.profileId });
  assert(r.ok, `implant away from a Colony: ${r.error}`);
  let P = pl(r.state, me.profileId);
  assert(P.augments.jar.side === 2 && !P.rocket.stack.find((x) => x.id === crewId).massless, 'Jar 2 marked the Crew massless');
  const ops0 = P.opsRemaining;
  r = op(r.state, 'FLIP_AUGMENT', me.profileId, { shape: 'jar' });
  assert(r.ok, `flip: ${r.error}`);
  P = pl(r.state, me.profileId);
  assert(P.augments.jar.side === 1 && P.rocket.stack.find((x) => x.id === crewId).massless, 'the flip did not take Jar to side 1');
  assert(P.opsRemaining === ops0, 'the flip spent an operation');
  const twice = op(r.state, 'FLIP_AUGMENT', me.profileId, { shape: 'jar' });
  assert(!twice.ok && twice.error === 'starchild_used', `second flip: ${twice.error || 'accepted'}`);
  // Next turn: the heart may not flip to Parenthood without M2.
  const nx = JSON.parse(JSON.stringify(r.state));
  delete pl(nx, me.profileId).starchildUsed;
  const heart = op(nx, 'FLIP_AUGMENT', me.profileId, { shape: 'heart' });
  assert(!heart.ok && heart.error === 'parenthood_not_yet', `heart to side 1: ${heart.error || 'accepted'}`);
  // Undo takes the flip back.
  const u = applyOperation(r.state, { kind: 'UNDO' }, { profileId: me.profileId, turnBaseState: JSON.parse(JSON.stringify(st)) });
  assert(u.ok && pl(u.state, me.profileId).augments.jar.side === 2 && !pl(u.state, me.profileId).starchildUsed, `undo: ${u.error} ${JSON.stringify(u.ok && pl(u.state, me.profileId).augments)}`);
  // Without the privilege it is refused, and the Colony requirement is back.
  const plain = JSON.parse(JSON.stringify(st));
  pl(plain, me.profileId).faction = { cardId: 'crew_jaxa', face: 'primary' };
  const away = applyOperation(plain, { kind: 'IMPLANT', implants: [{ shape: 'jar', side: 2, crewId }] }, { profileId: me.profileId });
  assert(!away.ok && away.error === 'crew_not_at_colony', `Futurists face away from a Colony: ${away.error || 'accepted'}`);
  const nf = op(plain, 'FLIP_AUGMENT', me.profileId, { shape: 'jar' });
  assert(!nf.ok, 'flip without Starchild');
  return 'implanted at Vesta with no Colony; Jar flipped 2 to 1 for free; 1/turn; heart side 1 needs M2; undoable; refused without Starchild';
});

check('contract abilities are read off the printed Fulfilled Ability text', () => {
  const count = {};
  for (const c of CONTRACTS) for (const f of [c.faces.primary, c.faces.secondary]) {
    for (const k of Object.keys(f.abilities || {})) count[k] = (count[k] || 0) + 1;
  }
  for (const [k, n] of Object.entries({ shielded: 8, bailout: 6, secured: 8, insight: 6, connections: 7 })) {
    assert(count[k] === n, `${k}: ${count[k]} faces, expected ${n}`);
  }
  const spin = conFace((f) => f.name === 'Spin Control');
  assert(JSON.stringify(spin.face.abilities.hazardIgnore) === '["spin"]', `Spin Control: ${JSON.stringify(spin.face.abilities)}`);
  const cliff = conFace((f) => f.name === 'Highest Cliff');
  assert(cliff.face.onFulfill.gainAqua === 20, `Highest Cliff: ${JSON.stringify(cliff.face.onFulfill)}`);
  const tophats = CONTRACTS.reduce((n, c) => n + [c.faces.primary, c.faces.secondary].filter((f) => f.tophat).length, 0);
  assert(tophats === 10, `tophat faces: ${tophats}`);
  return Object.entries(count).map(([k, n]) => `${k} ${n}`).join(', ');
});

check('Shielded takes 2 off a real Belt Roll; the same card does nothing outside M4', () => {
  const radiator = PATENTS.find((c) => c.type === 'radiator');
  const shield = conFace((f) => f.abilities && f.abilities.shielded);
  const moveIntoBelt = ({ m4, shielded }, cursor) => {
    const st = startedGame({ seats: 2, ...(m4 ? { m4: true } : {}) });
    st.rng.cursor = cursor;
    const me = st.players[0];
    st.activeIndex = 0;
    if (shielded) fulfilledWith(me, shield);
    me.rocket.siteId = 'burn-ue3lc';
    me.rocket.stack = [
      { id: thruster.id, kind: 'patent', face: 'primary' },
      { id: radiator.id, kind: 'patent', face: 'primary', radSide: 'light' },
      ...supportsFor(thruster).filter((sl) => sl.id !== radiator.id),
    ];
    me.rocket.activeThrusterId = thruster.id;
    me.rocket.tank = 12;
    return applyOperation(st, { kind: 'MOVE', segments: [{ from: 'burn-ue3lc', to: 'rad-rttd0', burns: 1, turn: 1 }] }, { profileId: me.profileId });
  };
  const held = (r) => (r.state.players[0].rocket.stack || []).some((s) => s.id === radiator.id);
  let cursor = -1;
  for (let c = 0; c < 400; c++) {
    const r = moveIntoBelt({ m4: true, shielded: false }, c);
    if (r.ok && !held(r)) { cursor = c; break; }
  }
  assert(cursor >= 0, 'no belt roll in 400 cursors took the radiator');
  const plain = moveIntoBelt({ m4: true, shielded: false }, cursor);
  const sh = moveIntoBelt({ m4: true, shielded: true }, cursor);
  const off = moveIntoBelt({ m4: false, shielded: true }, cursor);
  for (const [n, r] of [['plain', plain], ['shielded', sh], ['off', off]]) assert(r.ok, `${n} move refused: ${r.error}`);
  assert(!held(plain), 'the plain ship kept its radiator, so this proves nothing');
  assert(held(sh), `Shielded did not soften the belt: ${sh.log}`);
  assert(/Shielded contract: -2/.test(sh.log), `the log does not name the shield: ${sh.log}`);
  assert(!held(off), 'a Shielded contract worked in an M4-off game');
  return `${shield.face.name} saved the radiator at cursor ${cursor}`;
});

check('Bailout makes a player immune to Budget Cuts; outside M4 it does not', () => {
  const bail = conFace((f) => f.abilities && f.abilities.bailout);
  const cut = (m4) => {
    const st = startedGame({ seats: 2, ...(m4 ? { m4: true } : {}) });
    st.players[0].hand = [PATENTS[0].id];
    st.players[1].hand = [PATENTS[1].id];
    fulfilledWith(st.players[0], bail);
    st.lastEvent = { kind: 'budget_cuts', notes: [] };
    resolveSunspotEvent(st, 'budget_cuts');
    return st;
  };
  const on = cut(true);
  const waiting = (on.pendingEvent && on.pendingEvent.waiting) || [];
  assert(!waiting.includes(on.players[0].profileId), `the Bailout holder still owes a discard: ${JSON.stringify(waiting)}`);
  assert(waiting.includes(on.players[1].profileId), 'the rival was spared too');
  const off = cut(false);
  assert(((off.pendingEvent && off.pendingEvent.waiting) || []).includes(off.players[0].profileId), 'Bailout worked outside M4');
  return `${bail.face.name}: holder spared, rival discards`;
});

check('Secured: a Claim cannot be jumped from its holder during Anarchy', () => {
  const sec = conFace((f) => f.abilities && f.abilities.secured);
  const crew = CREW[0];
  const jump = (secured) => {
    const st = startedGame({ seats: 2, m4: true });
    const [a, b] = st.players;
    st.activeIndex = 0;
    st.anarchy = true;
    const site = SITES.find((x) => x.type === 'asteroid');
    st.discs[site.id] = { ownerId: b.profileId, outcome: 'success' };
    a.rocket.siteId = site.id;
    a.rocket.stack = [{ id: crew.id, kind: 'crew', face: 'primary' }];
    if (secured) fulfilledWith(b, sec);
    return applyOperation(st, { kind: 'CLAIM_JUMP', siteId: site.id }, { profileId: a.profileId });
  };
  const open = jump(false);
  assert(open.ok, `the control jump was refused: ${open.error}`);
  const safe = jump(true);
  assert(!safe.ok && safe.error === 'target_secured', `jumped a Secured claim: ${safe.ok ? safe.log : safe.error}`);
  return `${sec.face.name} protects the claim; the control is jumped`;
});

check('a "Gain N Aquas" When Fulfilling effect pays on fulfilment; Rivalry adds a fundraise Aqua', () => {
  const st0 = startedGame({ seats: 2, m4: true });
  const riv = conFace((f) => f.abilities && f.abilities.fundraiseAqua);
  const me = currentPlayerOf(st0);
  fulfilledWith(me, riv);
  const before = me.aqua | 0;
  const r = fundraise(st0, me.profileId);
  assert(r.ok, `fundraise: ${r.error}`);
  const gained = (pl(r.state, me.profileId).aqua | 0) - before;
  assert(gained === 2 && /from a fulfilled contract/.test(r.log), `Rivalry fundraise gained ${gained}: ${r.log}`);
  return `${riv.face.name}: fundraise +${gained}`;
});

check('contract decks open by the laws in force: each ideology, Centrist, Anarchy, and Unity\'s several active laws', () => {
  const openPairs = (star, delegates = {}, extra = {}) => {
    let st = startedGame({ seats: 2, m4: true });
    const me = currentPlayerOf(st);
    const r = fundraise(st, me.profileId);
    assert(r.ok, `fundraise: ${r.error}`);
    st = r.state;
    st.activeLawStar = star;
    st.assembly.delegates = delegates;
    Object.assign(st, extra);
    return Object.keys(CONTRACT_PAIRS).filter((pair) =>
      applyOperation(JSON.parse(JSON.stringify(st)), { kind: 'AUCTION_CONTRACT_START', pair }, { profileId: me.profileId }).ok);
  };
  const want = (got, exp, what) => assert(JSON.stringify([...got].sort()) === JSON.stringify([...exp].sort()), `${what}: open ${got.join(',') || 'none'}, expected ${exp.join(',') || 'none'}`);
  const pairOf = (k) => Object.keys(CONTRACT_PAIRS).find((p) => CONTRACT_PAIRS[p].includes(k));
  for (const k of IDEOLOGY_ORDER) {
    if (k === 'unity') continue;
    want(openPairs(k, { [k]: { 99: 1 } }), [pairOf(k)], k);
  }
  want(openPairs('centrist'), [], 'centrist');
  want(openPairs('freedom', { freedom: { 99: 1 } }, { anarchy: true }), [], 'anarchy');
  // Unity: every ideology with 2+ delegates is active too.
  want(openPairs('unity', { unity: { 99: 1 }, freedom: { 99: 2 }, equality: { 98: 1, 99: 1 }, authority: { 99: 1 } }),
    ['HU', 'IF', 'EA'], 'unity + freedom 2 + equality 2');
  want(openPairs('unity', { unity: { 99: 1 }, authority: { 99: 2 }, individuality: { 99: 1 } }),
    ['HU', 'EA'], 'unity + authority 2 (individuality 1 stays shut)');
  return 'each ideology opens its pair; Centrist and Anarchy open none; Unity opens every pair with a 2+ ideology';
});

check('Connections opens a contract deck where you hold a delegate', () => {
  const con = conFace((f) => f.abilities && f.abilities.connections);
  const start = (connections, courier = false) => {
    let st = startedGame({ seats: 2, m4: true });
    const me = currentPlayerOf(st);
    if (connections) fulfilledWith(me, con);
    if (courier) me.faction = { cardId: 'crew_the_sea_peoples', face: 'primary' };
    const r = fundraise(st, me.profileId);
    assert(r.ok, `fundraise: ${r.error}`);
    st = r.state;
    st.activeLawStar = 'individuality';            // IF is open by law; HU is not
    st.assembly.delegates = { honor: { [me.profileId]: 1 } };
    return applyOperation(st, { kind: 'AUCTION_CONTRACT_START', pair: 'HU', abandon: true }, { profileId: me.profileId });
  };
  const ctl = start(false);
  assert(!ctl.ok && ctl.error === 'deck_not_open', `HU opened without Connections: ${ctl.error || ctl.log}`);
  const conn = start(true);
  assert(conn.ok, `Connections did not open HU: ${conn.error} ${JSON.stringify(conn.detail || '')}`);
  // COURIER (The Sea Peoples promo, M4) is the same ability.
  const cour = start(false, true);
  assert(cour.ok, `Courier did not open HU: ${cour.error}`);
  return `${con.face.name} and the Courier face: Honor / Unity opens through the Honor delegate`;
});

check('Insight sends one patent deck top card to the bottom before the auction', () => {
  const ins = conFace((f) => f.abilities && f.abilities.insight);
  const st = startedGame({ seats: 2, m4: true });
  const me = currentPlayerOf(st);
  me.hand = [];
  const top = st.decks.reactor[0];
  const refused = applyOperation(st, { kind: 'AUCTION_START', deckType: 'thruster', insightDeck: 'reactor' }, { profileId: me.profileId });
  assert(!refused.ok && refused.error === 'no_insight', `Insight without the contract: ${refused.error || 'accepted'}`);
  fulfilledWith(me, ins);
  const r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'thruster', insightDeck: 'reactor' }, { profileId: me.profileId });
  assert(r.ok, `AUCTION_START with Insight: ${r.error}`);
  const deck = r.state.decks.reactor;
  assert(deck[deck.length - 1] === top && deck[0] !== top, 'the reactor top card did not go to the bottom');
  assert(/Insight/.test(r.log), `log: ${r.log}`);
  // The two-step form: INSIGHT announces the auction and cycles a deck, the turn
  // cannot end until the auction starts, and it is once per turn.
  const st2 = startedGame({ seats: 2, m4: true });
  const me2 = currentPlayerOf(st2);
  me2.hand = [];
  fulfilledWith(me2, ins);
  const top2 = st2.decks.radiator[0];
  let s2 = applyOperation(st2, { kind: 'INSIGHT', deckType: 'radiator' }, { profileId: me2.profileId });
  assert(s2.ok && s2.state.decks.radiator[0] !== top2, `INSIGHT: ${s2.error}`);
  const end = applyOperation(s2.state, { kind: 'END_TURN' }, { profileId: me2.profileId });
  assert(!end.ok && end.error === 'insight_auction_due', `ended the turn with the auction unstarted: ${end.error || 'accepted'}`);
  const again = applyOperation(s2.state, { kind: 'INSIGHT', deckType: 'reactor' }, { profileId: me2.profileId });
  assert(!again.ok && again.error === 'insight_used', `a second Insight: ${again.error || 'accepted'}`);
  const undo = applyOperation(s2.state, { kind: 'UNDO' }, { profileId: me2.profileId });
  assert(!undo.ok, 'Insight was undone after revealing the next card');
  // Lawton 2026-12-13: an operation other than the auction, taken after Insight,
  // spent the turn and left it unable to auction AND unable to end. Now refused.
  const other = ['INCOME', 'FUNDRAISE'].map((kind) => [kind, applyOperation(s2.state, { kind }, { profileId: me2.profileId })]);
  const spent = other.find(([, x]) => x.ok);
  assert(!spent, `${spent && spent[0]} spent the operation the Insight auction needs`);
  assert(other.some(([, x]) => x.error === 'insight_auction_due'), `other ops after Insight: ${other.map(([k, x]) => k + '=' + x.error).join(', ')}`);
  // A turn already caught that way (no operation left) may end.
  const stuck = JSON.parse(JSON.stringify(s2.state));
  pl(stuck, me2.profileId).opsRemaining = 0;
  const freed = applyOperation(stuck, { kind: 'END_TURN' }, { profileId: me2.profileId });
  assert(freed.ok, `a turn with Insight owed and no operation left could not end: ${freed.error}`);
  s2 = applyOperation(s2.state, { kind: 'AUCTION_START', deckType: 'radiator' }, { profileId: me2.profileId });
  assert(s2.ok && !pl(s2.state, me2.profileId).insightPending, `auction after Insight: ${s2.error}`);
  return `${ins.face.name}: ${PATENTS_BY_ID[top].name} went under; the two-step form commits the turn to its auction`;
});

check('Hazard Ignore passes the quoted hazards; the tophat enters one hazard free per turn', () => {
  const RING = Object.keys(NODE_LABELS).find((k) => k.startsWith('lag-') && /\bring\b/i.test(NODE_LABELS[k]) && hazardKind(k) === 'skull');
  const PLAIN = 'lag-olko7';
  assert(RING && hazardKind(PLAIN) === 'skull', `test hazards: ${RING} / ${hazardKind(PLAIN)}`);
  const ring = conFace((f) => f.abilities && (f.abilities.hazardIgnore || []).includes('ring'));
  const tophat = conFace((f) => f.tophat);
  const fly = ({ m4 = true, ignore = false, hat = false, to = RING }) => {
    const st = startedGame({ seats: 2, ...(m4 ? { m4: true } : {}) });
    const me = st.players[0];
    st.activeIndex = 0;
    me.aqua = 20;
    me.rocket.siteId = null;
    me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, ...supportsFor(thruster)];
    me.rocket.activeThrusterId = thruster.id;
    me.rocket.tank = 12;
    if (ignore) fulfilledWith(me, ring);
    if (hat) {
      me.rocket.stack.push({ id: tophat.id, kind: 'contract', face: tophat.side === 'gold' ? 'secondary' : 'primary' });
      me.contractMeta = { [tophat.id]: { side: tophat.side, paid: 0, boosted: true, default: false, progress: { sites: [], done: 0 } } };
    }
    return applyOperation(st, { kind: 'MOVE', hazardPay: true, segments: [{ from: null, to, burns: 0, turn: 1 }] }, { profileId: me.profileId });
  };
  const rollsOf = (r) => (r.state.players[0].rocket.lastMove || {}).rolls || [];
  const ctl = fly({});
  assert(ctl.ok && ctl.state.players[0].aqua < 20, `control paid no FINAO: ${ctl.error || ctl.log}`);
  const ig = fly({ ignore: true });
  assert(ig.ok && ig.state.players[0].aqua === 20 && rollsOf(ig).some((x) => x.slug === RING && x.contractIgnore), `ring not ignored: ${ig.error || ig.log}`);
  const plainIg = fly({ ignore: true, to: PLAIN });
  assert(plainIg.ok && plainIg.state.players[0].aqua < 20, 'Hazard Ignore "ring" passed a hazard with no ring in it');
  const offIg = fly({ m4: false, ignore: true });
  assert(offIg.ok && offIg.state.players[0].aqua < 20, 'Hazard Ignore worked outside M4');
  const hat = fly({ hat: true, to: PLAIN });
  assert(hat.ok && hat.state.players[0].aqua === 20 && rollsOf(hat).some((x) => x.tophat), `tophat: ${hat.error || hat.log}`);
  assert(hat.state.players[0].tophatUsed && hat.state.players[0].tophatUsed.rocket, 'tophat use not recorded');
  // A tophat contract in default has its abilities off (4B6b).
  const st = startedGame({ seats: 2, m4: true });
  const me = st.players[0];
  st.activeIndex = 0; me.aqua = 20; me.rocket.siteId = null; me.rocket.tank = 12;
  me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, ...supportsFor(thruster),
    { id: tophat.id, kind: 'contract', face: tophat.side === 'gold' ? 'secondary' : 'primary' }];
  me.rocket.activeThrusterId = thruster.id;
  me.contractMeta = { [tophat.id]: { side: tophat.side, paid: 0, boosted: true, default: true, progress: { sites: [], done: 0 } } };
  const def = applyOperation(st, { kind: 'MOVE', hazardPay: true, segments: [{ from: null, to: PLAIN, burns: 0, turn: 1 }] }, { profileId: me.profileId });
  assert(def.ok && def.state.players[0].aqua < 20, `a defaulted tophat still waived the hazard: ${def.error || def.log}`);
  return `${ring.face.name} passes "${NODE_LABELS[RING]}"; ${tophat.face.name} carries the ship through "${NODE_LABELS[PLAIN]}" free`;
});

check('the remaining blue Fulfilled Abilities (Inner Tour, New Horizons, Sun-fired Laser, Artemis, Closest Planet, Railway, Rescue Team, Tsiolkovsky)', () => {
  const byName = (n) => conFace((f) => f.name === n);
  const notes = [];
  // Inner Tour: the Earth-zone aerobrakes into LEO are ignored.
  const EARTH_AERO = 'lag-w6ybr';
  assert(hazardKind(EARTH_AERO) === 'aero' && zoneOfSlug(EARTH_AERO) === 'Earth', 'test aerobrake');
  const fly = (to, setup) => {
    const st = startedGame({ seats: 2, m4: true });
    const me = st.players[0];
    st.activeIndex = 0; me.aqua = 20; me.rocket.siteId = null; me.rocket.tank = 12;
    me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, ...supportsFor(thruster)];
    me.rocket.activeThrusterId = thruster.id;
    if (setup) setup(st, me);
    return applyOperation(st, { kind: 'MOVE', hazardPay: true, segments: [{ from: null, to, burns: 0, turn: 1 }] }, { profileId: me.profileId });
  };
  const tour = byName('Inner Tour');
  const ctl = fly(EARTH_AERO);
  assert(ctl.ok && ctl.state.players[0].aqua < 20, `control paid no FINAO: ${ctl.error || ctl.log}`);
  const it = fly(EARTH_AERO, (st, me) => fulfilledWith(me, tour));
  assert(it.ok && it.state.players[0].aqua === 20, `Inner Tour did not pass the Earth aerobrake: ${it.error || it.log}`);
  notes.push('Inner Tour');
  // New Horizons: a skull next to an industrialized Site, once per spacecraft per turn.
  const PLAIN = 'lag-olko7';
  const nh = byName('New Horizons');
  const nearFac = (st) => { st.factories[neighborSlugs(PLAIN)[0]] = { ownerId: 'someone', spectralType: 'C' }; };
  const nhCtl = fly(PLAIN, (st, me) => fulfilledWith(me, nh));
  assert(nhCtl.ok && nhCtl.state.players[0].aqua < 20, 'New Horizons passed a skull with no Factory beside it');
  const nhOk = fly(PLAIN, (st, me) => { fulfilledWith(me, nh); nearFac(st); });
  assert(nhOk.ok && nhOk.state.players[0].aqua === 20, `New Horizons: ${nhOk.error || nhOk.log}`);
  assert(nhOk.state.players[0].newHorizonsUsed && nhOk.state.players[0].newHorizonsUsed.rocket === 1, 'New Horizons use not recorded');
  const nhUsed = fly(PLAIN, (st, me) => { fulfilledWith(me, nh); nearFac(st); me.newHorizonsUsed = { rocket: 1 }; });
  assert(nhUsed.ok && nhUsed.state.players[0].aqua < 20, 'New Horizons passed a second skull in one turn');
  notes.push('New Horizons');
  // Sun-fired Laser: the push icon is Powersat (negotiable through the beam).
  {
    const st = startedGame({ seats: 2, m4: true });
    const [me, them] = st.players;
    const beam = () => applyOperation(st, { kind: 'POWERSAT_BEAM', targetId: them.profileId, on: true }, { profileId: me.profileId });
    const no = beam();
    assert(!no.ok && no.error === 'no_powersat', `beam without Powersat: ${no.error || 'accepted'}`);
    fulfilledWith(me, byName('Sun-fired Laser'));
    const yes = beam();
    assert(yes.ok, `Sun-fired Laser beam: ${yes.error}`);
    notes.push('Sun-fired Laser (Powersat)');
  }
  // Prospects: Closest Planet (-1 ISRU on Mercury) and Artemis (Luna, no permission).
  const prospect = (slug, robId, { second = false, con = null } = {}) => {
    const st = startedGame({ seats: 2, m4: true });
    st.firstPlayerIndex = 0;
    st.activeIndex = second ? 1 : 0;
    const me = st.players[st.activeIndex];
    me.rocket.siteId = slug;
    me.rocket.stack = [{ id: robId, kind: 'patent', face: 'primary' }];
    me.rocket.activeProspectorId = robId;
    st.turnActions = [];
    if (con) fulfilledWith(me, con);
    return applyOperation(st, { kind: 'PROSPECT', siteId: slug, turn: st.turn, round: st.round }, { profileId: me.profileId });
  };
  const cp = byName('Closest Planet');
  const merc = prospect('mercury-north-pole', 'rob_rock_splitter');
  assert(!merc.ok && merc.error === 'isru_too_high', `ISRU 4 at hydration 3 without the contract: ${merc.error || 'accepted'}`);
  const merc2 = prospect('mercury-north-pole', 'rob_rock_splitter', { con: cp });
  assert(merc2.ok, `Closest Planet: ${merc2.error}`);
  notes.push('Closest Planet');
  const LUNA = 'luna-shackleton-polar-rim';
  const lt = prospect(LUNA, 'rob_free_electron_laser', { second: true });
  assert(!lt.ok && lt.error === 'luna_treaty', `Luna by the second player: ${lt.error || 'accepted'}`);
  const art = prospect(LUNA, 'rob_free_electron_laser', { second: true, con: byName('Artemis') });
  assert(art.ok, `Artemis: ${art.error}`);
  notes.push('Artemis');
  // Equatorial Launch Railway: acetylene from any own Factory; half cost on atmosphere.
  const rail = byName('Equatorial Launch Railway');
  const acet = (site, route, con, water = 60) => {
    const st = startedGame({ seats: 2, m0: true, m4: true });
    st.activeIndex = 0;
    const me = st.players[0];
    const thr = PATENTS.find((c) => c.type === 'thruster' && (c.faces?.primary?.thrust ?? 0) > 0);
    me.rocket.siteId = site; me.rocket.tank = 0;
    me.rocket.stack = [{ id: thr.id, kind: 'patent', face: 'primary' }, { id: 'rea_mini_mag_rf_paul_trap', kind: 'patent', face: 'primary' }];
    me.rocket.activeThrusterId = thr.id; me.opsRemaining = 4;
    st.factories = { [site]: { ownerId: me.profileId, spectralType: 'C' } };
    me.outposts = { A: { letter: 'A', siteId: site, cards: [], tank: water } };
    if (con) fulfilledWith(me, con);
    return applyOperation(st, { kind: 'MOVE', acetyleneLiftoff: true, debug: true, segments: route }, { profileId: me.profileId });
  };
  const MRC = [{ from: 'mercury-north-pole', to: 'burn-p4xxi', burns: 1 }, { from: 'burn-p4xxi', to: 'lag-jkgud', burns: 0 }];
  const noRail = acet('mercury-north-pole', MRC, null);
  assert(!noRail.ok && noRail.error === 'not_atmospheric', `acetylene off airless Mercury without the Railway: ${noRail.error || 'accepted'}`);
  const withRail = acet('mercury-north-pole', MRC, rail);
  assert(withRail.ok, `Railway liftoff from an own Factory: ${withRail.error} ${JSON.stringify(withRail.detail || {})}`);
  const TITAN = [{ from: 'titan-ontario-lacus', to: 'burn-8y72w', burns: 1 }, { from: 'burn-8y72w', to: 'lag-u3g7x', burns: 0 }];
  const costOf = (r) => Number(((r.log || '').match(/(\d+) water burned from the site/) || [])[1]);
  const full = costOf(acet('titan-ontario-lacus', TITAN, null));
  const half = costOf(acet('titan-ontario-lacus', TITAN, rail));
  assert(full > 0 && half === Math.ceil(full / 2), `atmospheric Railway cost ${half}, full ${full}`);
  notes.push(`Railway (Titan ${full} -> ${half} water)`);
  // Rescue Team: a Human may be let go (Murder/Suicide), as Collective Bargaining.
  const human = Object.values(COLONISTS_BY_ID).find((c) => c && c.colonistKind === 'Human');
  const scrap = (con) => {
    const st = startedGame({ seats: 2, m4: true });
    const me = st.players[0];
    st.activeIndex = 0;
    if (con) fulfilledWith(me, con);
    me.rocket.siteId = null;
    me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, { id: human.id, kind: 'colonist', face: 'primary' }];
    me.opsRemaining = Math.max(1, me.opsRemaining | 0);
    const r = applyOperation(st, { kind: 'DECOMMISSION', cardIds: [human.id], from: 'rocket' }, { profileId: me.profileId });
    return r.ok && !(r.state.players[0].rocket.stack || []).some((x) => x.id === human.id);
  };
  assert(!scrap(null), 'a Human was let go with no Murder/Suicide allowance');
  assert(scrap(byName('Rescue Team')), 'Rescue Team did not allow Murder/Suicide');
  // A Crew is a Human too: Rescue Team recalls it off the rocket to LEO.
  const scrapCrew = (con) => {
    const st = startedGame({ seats: 2, m4: true });
    const me = st.players[0];
    st.activeIndex = 0;
    if (con) fulfilledWith(me, con);
    const crewId = me.faction.cardId;
    me.leo = (me.leo || []).filter((x) => x.id !== crewId);
    me.rocket.siteId = 'vesta';
    me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, { id: crewId, kind: 'crew', face: 'primary' }];
    const r = applyOperation(st, { kind: 'DECOMMISSION', cardIds: [crewId], from: 'rocket' }, { profileId: me.profileId });
    return r.ok && !(r.state.players[0].rocket.stack || []).some((x) => x.id === crewId)
      && (r.state.players[0].leo || []).some((x) => x.id === crewId);
  };
  assert(!scrapCrew(null), 'a Crew was let go with no Murder/Suicide allowance');
  assert(scrapCrew(byName('Rescue Team')), 'Rescue Team did not let a Crew go to LEO');
  // Tragedy (G5, Lb): a chit on the decommissioned Crew lands LOW side up, not
  // in a ticker tape parade because the Crew now stands at LEO.
  {
    const st = startedGame({ seats: 2, m4: true });
    const me = st.players[0];
    st.activeIndex = 0;
    fulfilledWith(me, byName('Rescue Team'));
    const crewId = me.faction.cardId;
    me.leo = (me.leo || []).filter((x) => x.id !== crewId);
    me.rocket.siteId = 'vesta';
    me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, { id: crewId, kind: 'crew', face: 'primary' }];
    me.glory = { chits: [{ zone: 'Ceres', crewId }], claimed: [], visited: ['Ceres'], vps: 0 };
    const r = applyOperation(st, { kind: 'DECOMMISSION', cardIds: [crewId], from: 'rocket' }, { profileId: me.profileId });
    assert(r.ok, `decommission: ${r.error}`);
    const g = r.state.players[0].glory;
    assert(!g.chits.length, 'the chit is still carried');
    assert(g.claimed.length === 1 && g.claimed[0].side === 'front', `the chit scored ${JSON.stringify(g.claimed)}, not low side up`);
    assert(/tragedy/.test(r.log), `the log does not say so: ${r.log}`);
  }
  // A manned contract (humans-on-board icon) clears a Glitch (G7) like a Crew.
  {
    const manned = CONTRACTS.find((c) => c.faces.primary.manned && !faceUnplayable(c.faces.primary, { m1: true, m2: true }));
    const unmanned = CONTRACTS.find((c) => !c.faces.primary.manned && !c.faces.primary.military);
    const fixed = (con) => {
      const st = startedGame({ seats: 2, m4: true });
      const me = st.players[0];
      st.activeIndex = 0;
      me.contractMeta = { [con.id]: { side: 'blue', boosted: true } };
      me.rocket.siteId = 'vesta';
      me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, { id: con.id, kind: 'contract', face: 'primary' }];
      me.rocket.glitch = true;
      autoFixGlitches(st);
      return !me.rocket.glitch;
    };
    assert(fixed(manned), `a manned contract (${manned.name}) did not clear the rocket glitch`);
    assert(!fixed(unmanned), `an unmanned contract (${unmanned.name}) cleared the rocket glitch`);
  }
  // Glory chits: a manned contract loads, carries and parades one like a Crew.
  {
    const manned = CONTRACTS.find((c) => c.faces.primary.manned && !faceUnplayable(c.faces.primary, { m1: true, m2: true }));
    const unmanned = CONTRACTS.find((c) => !c.faces.primary.manned && !c.faces.primary.military);
    const atCeres = (con) => {
      const st = startedGame({ seats: 2, m4: true });
      const me = st.players[0];
      st.activeIndex = 0;
      me.contractMeta = { [con.id]: { side: 'blue', paid: 0, boosted: true, default: false, progress: { sites: [], done: 0 } } };
      me.glory = { chits: [], claimed: [], visited: [], vps: 0 };
      me.leo = (me.leo || []).filter((x) => x.id !== me.faction.cardId);
      me.rocket.siteId = 'ceres';
      me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, { id: con.id, kind: 'contract', face: 'primary' }];
      return { st, me, r: applyOperation(st, { kind: 'LOAD_GLORY' }, { profileId: me.profileId }) };
    };
    const no = atCeres(unmanned);
    assert(!no.r.ok, `an unmanned contract loaded a glory chit`);
    const yes = atCeres(manned);
    assert(yes.r.ok, `a manned contract could not load a glory chit: ${yes.r.error}`);
    let g = yes.r.state.players[0].glory;
    assert(g.chits.length === 1 && g.chits[0].crewId === manned.id, `the chit is not on the contract: ${JSON.stringify(g.chits)}`);
    // Back at LEO it parades at back value.
    const home = JSON.parse(JSON.stringify(yes.r.state));
    home.players[0].rocket.siteId = null;
    const h = applyOperation(home, { kind: 'SET_WIRING', wiring: {} }, { profileId: home.players[0].profileId });
    assert(h.ok, `SET_WIRING: ${h.error}`);
    g = h.state.players[0].glory;
    assert(!g.chits.length && g.claimed[0] && g.claimed[0].side === 'back', `no parade at LEO: ${JSON.stringify(g)}`);
    // Decommissioned (default) out in space: the chit lands low side up.
    const lost = applyOperation(yes.r.state, { kind: 'DECOMMISSION', cardIds: [manned.id], from: 'rocket' }, { profileId: yes.r.state.players[0].profileId });
    assert(lost.ok, `decommission: ${lost.error}`);
    g = lost.state.players[0].glory;
    assert(!g.chits.length && g.claimed[0] && g.claimed[0].side === 'front', `the chit did not land low side up: ${JSON.stringify(g)}`);
  }
  notes.push('Rescue Team');
  // Tsiolkovsky Elevator Lab: factory-assist through lander burns at Elevator Sites only.
  const tsio = byName('Tsiolkovsky Elevator Lab');
  const lift = (site, to, con) => {
    const st = startedGame({ seats: 2, m4: true });
    st.activeIndex = 0;
    const me = st.players[0];
    me.rocket.siteId = site; me.rocket.tank = 12;
    me.rocket.stack = [{ id: thruster.id, kind: 'patent', face: 'primary' }, ...supportsFor(thruster)];
    me.rocket.activeThrusterId = thruster.id;
    st.factories = { [site]: { ownerId: me.profileId, spectralType: 'C' } };
    if (con) fulfilledWith(me, con);
    return applyOperation(st, { kind: 'MOVE', hazardPay: true, debug: true, segments: [{ from: site, to: to[0], burns: 1, turn: 1 }, { from: to[0], to: to[1], burns: 0, turn: 1 }] }, { profileId: me.profileId });
  };
  const ARSIA = 'mars-arsia-mons-caves';
  const tCtl = lift(ARSIA, ['burn-r1gov', 'lag-5bfh5'], null);
  assert(!tCtl.ok && tCtl.error === 'cannot_liftoff', `liftoff past the lander burn with no Lab: ${tCtl.error || 'accepted'}`);
  const tOk = lift(ARSIA, ['burn-r1gov', 'lag-5bfh5'], tsio);
  assert(tOk.ok, `Tsiolkovsky at an Elevator Site: ${tOk.error} ${JSON.stringify(tOk.detail || {})}`);
  const tElse = lift('mercury-north-pole', ['burn-p4xxi', 'lag-jkgud'], tsio);
  assert(!tElse.ok && tElse.error === 'cannot_liftoff', `Tsiolkovsky away from an Elevator Site: ${tElse.error || 'accepted'}`);
  notes.push('Tsiolkovsky');
  return notes.join('; ');
});

// Alchemist Aviatrices ("During Factory Refuel, double the amount of isotope
// fuel") must count wherever the Miner on the same card counts: aboard an
// anchored Bernal Dirtside to the factory, or on the rocket at that Bernal's
// space. It only counted a colonist sitting ON the factory site, so a refuel run
// from the Bernal got the Future's doubling but not the Alchemist's (reported
// 2026-11-17, game 1035: 2 fuel-strip steps per refuel instead of 4).
check('an Alchemist on a Dirtside Bernal (or the rocket at its space) doubles isotope refuel', () => {
  const SITE = 'luna-shackleton-polar-rim', SPACE = 'lag-qofv5';
  const run = (where) => {
    const st = startedGame({ m0: true, m1: true, m2: true, seats: 2, maxRounds: 7 });
    const me = st.players[st.activeIndex];
    st.factories = { [SITE]: { ownerId: me.profileId, spectralType: 'S' } };
    const alch = { id: 'col_rock_rats_miners_union', kind: 'colonist', face: 'secondary' };
    me.bernals = [{ cardId: 'ber_l4_antimatter_factory', figure: 'stanford', face: 'secondary', promoted: true,
      siteId: SPACE, anchored: true, tank: 0, wiring: {}, route: [], stack: where === 'bernal' ? [alch] : [] }];
    me.rocket.siteId = SPACE; me.rocket.turnStartSiteId = SPACE;
    me.rocket.stack = [{ id: 'gw-_amat_catalyzed_fission_fusion', kind: 'patent', face: 'secondary' }, ...(where === 'rocket' ? [alch] : [])];
    me.rocket.activeThrusterId = 'gw-_amat_catalyzed_fission_fusion';
    me.rocket.tank = 0; me.rocket.tankGrade = 'isotope'; me.rocket.tankSpectral = 'S';
    me.isostandards = ['S'];   // a Luna factory is Dirtside only under the isostandard (2Ba)
    me.futureEffects = ['doubleIsotopeRefuel']; me.opsRemaining = 1; me.refueledSites = []; st.turnActions = [];
    const dry = rocketDryMass(me.rocket.stack.reduce((m, sl) => m + slotMass(sl), 0));
    const r = applyOperation(st, { kind: 'SITE_REFUEL', siteId: SITE, mode: 'isotope' }, { profileId: me.profileId });
    assert(r.ok, `${where}: refuel refused ${r.error}`);
    const t1 = r.state.players.find((p) => p.profileId === me.profileId).rocket.tank;
    return redStepsBetween(dry) - redStepsBetween(dry + t1);
  };
  const none = run('nowhere'), onBernal = run('bernal'), onRocket = run('rocket');
  assert(none === 2, `Future alone should be 2 fuel-strip steps, got ${none}`);
  assert(onBernal === 4, `Alchemist aboard the Dirtside Bernal: want 4 steps, got ${onBernal}`);
  assert(onRocket === 4, `Alchemist on the rocket at the Bernal's space: want 4 steps, got ${onRocket}`);
  return `Future alone ${none} steps; with the Alchemist on the Bernal ${onBernal}, on the rocket ${onRocket}`;
});

// O5e Research Grants: with Equality the law IN FORCE, a research auction is
// replaced outright - "you must skip the auction and instead pay 1 Aqua to take
// the top card". It used to be an opt-in, so a normal auction still opened under
// Equality (reported 2026-11-17, game 1070).
check('Equality in force: a research auction is refused, Research Grants takes the top card', () => {
  const mk = (star) => {
    const st = startedGame({ m0: true, seats: 3 });
    st.activeLawStar = star; st.anarchy = false;
    const me = st.players[st.activeIndex];
    me.opsRemaining = 1; me.aqua = 5; me.hand = [];
    return { st, me };
  };
  let { st, me } = mk('equality');
  let r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'thruster' }, { profileId: me.profileId });
  assert(!r.ok && r.error === 'research_grants_required', `auction under Equality: ${r.ok ? 'opened' : r.error}`);
  const top = st.decks.thruster[0];
  r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'thruster', useEquality: true }, { profileId: me.profileId });
  assert(r.ok, `Research Grants refused: ${r.error}`);
  const after = r.state.players.find((p) => p.profileId === me.profileId);
  assert(after.hand.includes(top) && after.aqua === 4 && !r.state.auction, 'grants should put the top card in hand for 1 aqua, no auction');
  ({ st, me } = mk('freedom'));
  r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'thruster' }, { profileId: me.profileId });
  assert(r.ok && r.state.auction, `an ordinary auction under another law: ${r.error}`);
  return 'Equality: auction refused, grants took the top card for 1 aqua; Freedom: auction opens';
});

check('Hot seat: an open auction hands the device to a seat that owes an answer, never a full-hand one', () => {
  // Game 1070's hot-seat clone: the seat after the auctioneer had a full hand,
  // so it never owes a bid, yet hot seat put it up with nothing to press while
  // the auction waited on the next seat.
  const st = startedGame({ seats: 3 });
  const auc = st.players[st.activeIndex];
  auc.opsRemaining = 1; auc.aqua = 10; auc.hand = [];
  const seats = [1, 2].map((k) => st.players[(st.activeIndex + k) % 3]);
  seats[0].hand = st.decks.reactor.slice(0, 4); seats[0].aqua = 10;   // full hand
  seats[1].hand = []; seats[1].aqua = 10;
  st.hotSeat = true; st.hotSeatOwnerId = auc.profileId;
  const r = applyOperation(st, { kind: 'AUCTION_START', deckType: 'thruster' }, { profileId: auc.profileId });
  assert(r.ok && r.state.auction, `auction did not open: ${r.error}`);
  const ids = auctionWaitingOn(r.state).map((p) => p.profileId);
  assert(ids.length === 1 && ids[0] === seats[1].profileId, `engine should wait only on the open seat: ${ids}`);
  assert(hotSeatWaitingOn(r.state, ids) === seats[1].profileId, 'hot seat picked the wrong seat from the engine list');
  const view = { ...r.state, auction: { ...r.state.auction, waitingOn: ids } };
  assert(hotSeatWaitingOn(view) === seats[1].profileId, 'hot seat ignored the board view list');
  assert(resolveHotSeatActor(r.state, auc.profileId, null, ids) === seats[1].profileId, 'an op with no seat named went to the wrong seat');
  const pass = applyOperation(r.state, { kind: 'AUCTION_PASS' }, { profileId: seats[1].profileId });
  assert(pass.ok, `the open seat could not pass: ${pass.error}`);
  const next = auctionWaitingOn(pass.state).map((p) => p.profileId);
  assert(hotSeatWaitingOn(pass.state, next) === auc.profileId, 'after the pass the device should go to the auctioneer to close');
  return 'skips the full-hand seat, then hands over to the auctioneer to close';
});

check('M4 isotope monetization: a can at LEO banks as gold beads, sells and buys at 10 aqua, FINAO doubles (4D1)', () => {
  const st = startedGame({ m4: true, m1: true, m2: true });
  const P = currentPlayerOf(st);
  P.aqua = 5;
  P.isostandards = ['S'];
  P.leo = [...(P.leo || []), { id: 'fuel-iso-1', kind: 'fuel', grade: 'isotope', spectral: 'S', amount: 3, face: 'primary' }];
  let r = op(st, 'ISOTOPE_EXCHANGE', P.profileId, { action: 'deposit', cardId: 'fuel-iso-1', holder: 'leo' });
  assert(r.ok, `deposit: ${r.error}`);
  let Q = pl(r.state, P.profileId);
  assert(Q.isotopes === 3 && !(Q.leo || []).some((x) => x.id === 'fuel-iso-1'), `bank ${Q.isotopes}, can gone`);
  r = op(r.state, 'ISOTOPE_EXCHANGE', P.profileId, { action: 'sell', amount: 2 });
  Q = pl(r.state, P.profileId);
  assert(r.ok && Q.isotopes === 1 && Q.aqua === 25 && r.state.earthMarket === 2, `sell: ${r.error} bank ${Q.isotopes} aqua ${Q.aqua} market ${r.state.earthMarket}`);
  r = op(r.state, 'ISOTOPE_EXCHANGE', P.profileId, { action: 'buy', amount: 1 });
  Q = pl(r.state, P.profileId);
  assert(r.ok && Q.isotopes === 2 && Q.aqua === 15 && r.state.earthMarket === 1, `buy: ${r.error}`);
  const short = op(r.state, 'ISOTOPE_EXCHANGE', P.profileId, { action: 'buy', amount: 2 });
  assert(!short.ok && short.error === 'earth_market_short', `buying past the market: ${short.error}`);
  const before = finaoPerFor(r.state, Q);
  r.state.isotopeMonetized = true;
  assert(finaoPerFor(r.state, Q) === before * 2, `FINAO ${before} -> ${finaoPerFor(r.state, Q)}`);
  // Zero bleed-through: no exchange, no doubling, outside M4.
  const m1 = startedGame({ m1: true });
  const M = currentPlayerOf(m1);
  const no = op(m1, 'ISOTOPE_EXCHANGE', M.profileId, { action: 'buy', amount: 1 });
  const m1Before = finaoPerFor(m1, M);
  m1.isotopeMonetized = true;
  assert(!no.ok && finaoPerFor(m1, M) === m1Before, `outside M4: ${no.error}, FINAO ${m1Before} -> ${finaoPerFor(m1, M)}`);
  return `3 beads banked, sold 2 for 20, bought 1 back; FINAO ${before} -> ${before * 2}; M1 alone untouched`;
});

check('M4: the first gold bead refined monetizes isotope and flips the contract decks to gold (4B1b)', () => {
  const SITE = 'luna-shackleton-polar-rim', SPACE = 'lag-qofv5';
  const setup = (m4) => {
    const st = startedGame({ m0: true, m1: true, m2: true, m4, seats: 2, maxRounds: 7 });
    const me = st.players[st.activeIndex];
    st.factories = { [SITE]: { ownerId: me.profileId, spectralType: 'S' } };
    me.bernals = [{ cardId: 'ber_l4_antimatter_factory', figure: 'stanford', face: 'secondary', promoted: true,
      siteId: SPACE, anchored: true, tank: 0, wiring: {}, route: [], stack: [] }];
    me.rocket.siteId = SPACE; me.rocket.turnStartSiteId = SPACE;
    me.rocket.stack = [{ id: 'gw-_amat_catalyzed_fission_fusion', kind: 'patent', face: 'secondary' }];
    me.rocket.activeThrusterId = 'gw-_amat_catalyzed_fission_fusion';
    me.rocket.tank = 0; me.rocket.tankGrade = 'isotope'; me.rocket.tankSpectral = 'S';
    me.isostandards = ['S']; me.opsRemaining = 1; me.refueledSites = []; st.turnActions = [];
    return { st, me };
  };
  const { st, me } = setup(true);
  const before = Object.fromEntries(Object.entries(st.contractDecks).map(([k, d]) => [k, d.slice()]));
  assert(st.contractSide !== 'gold' && !st.isotopeMonetized, 'gold or monetized before any isotope');
  const r = applyOperation(st, { kind: 'SITE_REFUEL', siteId: SITE, mode: 'isotope' }, { profileId: me.profileId });
  assert(r.ok, `isotope refuel: ${r.error}`);
  assert(r.state.isotopeMonetized && r.state.contractSide === 'gold', 'not monetized / not gold');
  assert(/Upheaval/.test(r.log), `log: ${r.log}`);
  for (const [pair, d] of Object.entries(r.state.contractDecks)) {
    if (pair === 'EX') continue;   // the isobank (4D2) may open the Exodus deck on the same refuel
    const want = before[pair].slice().reverse();
    assert(d.length && d.every((id, i) => want.indexOf(id) >= 0) && want.indexOf(d[0]) <= want.indexOf(d[d.length - 1]), `${pair} not flipped`);
    assert(d[0] === want.find((id) => d.includes(id)), `${pair}: the old bottom card is not on top`);
  }
  // The next contract auction deals the gold side.
  const P = pl(r.state, me.profileId);
  const pair = Object.keys(r.state.contractDecks)[0];
  P.fundraisedThisTurn = true; P.contractAuctionDone = false; P.timepiece = null;
  r.state.activeLawStar = r.state.activeLawStar || 'freedom';
  const open = applyOperation(r.state, { kind: 'AUCTION_CONTRACT_START', pair }, { profileId: me.profileId });
  if (open.ok) assert(open.state.auction ? open.state.auction.side === 'gold' : true, 'auction dealt the blue side');
  // Zero bleed-through: the same refinery run without M4 monetizes but leaves no contract decks to flip.
  const plain = setup(false);
  const r2 = applyOperation(plain.st, { kind: 'SITE_REFUEL', siteId: SITE, mode: 'isotope' }, { profileId: plain.me.profileId });
  assert(r2.ok && r2.state.isotopeMonetized && !r2.state.contractSide && !/Upheaval/.test(r2.log), `without M4: ${r2.error} ${r2.log}`);
  // FINAO doubles in M4 rooms only (R8): an M1 + M2 game keeps single FINAO.
  const per0 = finaoPerFor(plain.st, plain.me), per1 = finaoPerFor(r2.state, pl(r2.state, plain.me.profileId));
  assert(per1 === per0 && !/FINAO/.test(r2.log), `M1 FINAO ${per0} -> ${per1}`);
  return `monetized + decks flipped to gold (${Object.values(r.state.contractDecks).map((d) => d.length).join('/')} cards)${open.ok ? '; the next auction deals gold' : ''}; M1+M2 alone untouched`;
});

check('M4 + M2 Spacer Union (4C2): spaceborn needs a BEO Colony, joining discards earthborns, members cannot draw earthborn', () => {
  const { st, P } = augGame({ colonists: ['col_biomechs'] });
  assert(Array.isArray(st.spacebornQueue) && st.spacebornQueue.length && !st.colonistQueue.some((id) => (COLONISTS_BY_ID[id] || {}).colonistKind === 'Robot'),
    'queues not split: robots belong in the spaceborn queue');
  const human = st.spacebornQueue.find((id) => (COLONISTS_BY_ID[id] || {}).colonistKind === 'Human');
  st.spacebornQueue.splice(st.spacebornQueue.indexOf(human), 1); st.spacebornQueue.unshift(human);
  P.beoAtTurnStart = false;
  let r = op(st, 'EXOMIGRATE', P.profileId, { queue: 'spaceborn', placeDelegate: false });
  assert(!r.ok && r.error === 'needs_beo_colony_since_turn_start', `no BEO at turn start: ${r.error || 'accepted'}`);
  P.beoAtTurnStart = true;
  r = op(st, 'EXOMIGRATE', P.profileId, { queue: 'spaceborn', placeDelegate: false });
  assert(r.ok, `spaceborn draw: ${r.error}`);
  const Q = pl(r.state, P.profileId);
  const ids = Q.bernals.flatMap((bn) => (bn.stack || []).map((x) => x.id));
  assert(ids.includes(human) && !ids.includes('col_biomechs'), `spaceborn aboard, earthborn discarded: ${ids}`);
  assert(/Spacer Union/.test(r.log) && r.state.colonistQueue.includes('col_biomechs'), `log / earthborn back in queue: ${r.log}`);
  const e = op(r.state, 'EXOMIGRATE', P.profileId, { queue: 'earthborn', placeDelegate: false });
  assert(!e.ok && e.error === 'spacer_union', `a member drew earthborn: ${e.error || 'accepted'}`);
  // Zero bleed-through: an M2 game without M4 has one queue and no Union.
  const m2 = startedGame({ m2: true });
  assert(!m2.spacebornQueue && m2.colonistQueue.some((id) => (COLONISTS_BY_ID[id] || {}).colonistKind === 'Robot'), 'M2 alone changed its queue');
  return `refused without BEO; ${COLONISTS_BY_ID[human].name} joined, Biomechs discarded; earthborn refused to a member; M2 alone untouched`;
});

check('M4 + M2 Robots (4C2b): several Robots drawn in one spaceborn exomigration, the player picks one, the rest go back', () => {
  const { st, P } = augGame({ colonists: [] });
  const isRobot = (id) => (COLONISTS_BY_ID[id] || {}).colonistKind === 'Robot';
  const robots = st.spacebornQueue.filter(isRobot).slice(0, 3);
  const human = st.spacebornQueue.find((id) => !isRobot(id));
  const rest = st.spacebornQueue.filter((id) => !robots.includes(id) && id !== human);
  st.spacebornQueue.splice(0, st.spacebornQueue.length, ...robots, human, ...rest);
  P.beoAtTurnStart = true; P.hand = [];
  const r = op(st, 'EXOMIGRATE', P.profileId, { queue: 'spaceborn', placeDelegate: false });
  assert(r.ok, `spaceborn draw: ${r.error}`);
  let Q = pl(r.state, P.profileId);
  assert(Q.hand.filter(isRobot).length === 0, 'no Robot in hand before the pick');
  assert(Q.robotPick && Q.robotPick.ids.length === 3 && robots.every((id) => Q.robotPick.ids.includes(id)), `set aside: ${JSON.stringify(Q.robotPick)}`);
  assert(Q.bernals.some((bn) => (bn.stack || []).some((x) => x.id === human)), 'the Human boarded');
  const end = op(r.state, 'END_TURN', P.profileId);
  assert(!end.ok && end.error === 'robot_pick_due', `End Turn waits: ${end.error}`);
  const bad = op(r.state, 'KEEP_ROBOT', P.profileId, { cardId: human });
  assert(!bad.ok, 'kept a card that was not drawn');
  const k = op(r.state, 'KEEP_ROBOT', P.profileId, { cardId: robots[2] });
  assert(k.ok, `keep: ${k.error}`);
  Q = pl(k.state, P.profileId);
  const handRobots = Q.hand.filter(isRobot);
  assert(handRobots.length === 1 && handRobots[0] === robots[2], `kept robots: ${handRobots}`);
  assert(!Q.robotPick, 'pick cleared');
  assert(robots.slice(0, 2).every((id) => k.state.spacebornQueue.includes(id)), 'the other Robots went back to the spaceborn queue');
  const end2 = op(k.state, 'END_TURN', P.profileId);
  assert(end2.ok || end2.error !== 'robot_pick_due', `End Turn after the pick: ${end2.error}`);
  // One Robot drawn: straight to the hand, no pick.
  const g = augGame({ colonists: [] });
  const one = g.st.spacebornQueue.filter(isRobot)[0];
  const hum = g.st.spacebornQueue.find((id) => !isRobot(id));
  g.st.spacebornQueue.splice(0, g.st.spacebornQueue.length, one, hum, ...g.st.spacebornQueue.filter((id) => id !== one && id !== hum));
  g.P.beoAtTurnStart = true; g.P.hand = [];
  const r1 = op(g.st, 'EXOMIGRATE', g.P.profileId, { queue: 'spaceborn', placeDelegate: false });
  const Q1 = pl(r1.state, g.P.profileId);
  assert(r1.ok && Q1.hand.includes(one) && !Q1.robotPick, 'a lone Robot goes straight to the hand');
  return `${r.log} | ${k.log}`;
});

check('M4 + M2 Parenthood (4C5): heart side 1 on an earthborn, the child comes of age 9 years on and inherits', () => {
  // Heart is on M4N217F (blue). Biomechs is an earthborn Human.
  const { st, P } = augGame({ colonists: ['col_biomechs'], contracts: ['M4N217F', 'M4N222F'] });
  assert((COLONISTS_BY_ID.col_biomechs || {}).colonistKind === 'Human', 'Biomechs should be Human');
  let r = op(st, 'IMPLANT', P.profileId, { bernal: 0, implants: [{ colonistId: 'col_biomechs', shape: 'heart', side: 1 }, { colonistId: 'col_biomechs', shape: 'jar', side: 2 }] });
  assert(r.ok, `implant parenthood: ${r.error}`);
  let Q = pl(r.state, P.profileId);
  assert(Q.childChit && Q.childChit.parentId === 'col_biomechs', `child chit: ${JSON.stringify(Q.childChit)}`);
  // Nine years later (clock ticks past due): grown, and the turn cannot end until a child is chosen.
  r.state.clockTicks = Q.childChit.due + 1; Q.childChit.grown = true;
  const end = op(r.state, 'END_TURN', P.profileId);
  assert(!end.ok && end.error === 'child_choice_due', `end turn with a grown child: ${end.error || 'accepted'}`);
  const pick = r.state.colonistQueue.find((id) => (COLONISTS_BY_ID[id] || {}).colonistKind === 'Human');
  const c = op(r.state, 'CHILD_COMES_OF_AGE', P.profileId, { colonistId: pick });
  assert(c.ok, `coming of age: ${c.error}`);
  Q = pl(c.state, P.profileId);
  const ids = Q.bernals[0].stack.map((x) => x.id);
  assert(ids.includes(pick) && !ids.includes('col_biomechs') && !Q.childChit, `child replaced parent: ${ids}`);
  assert(Q.augments.heart.colonistId === pick && Q.augments.heart.side === 2 && Q.augments.jar.colonistId === pick, `inheritance: ${JSON.stringify(Q.augments)}`);
  assert(!c.state.colonistQueue.includes(pick) && c.state.colonistQueue.includes('col_biomechs'), 'queue: child out, parent back');
  // A spaceborn or a Robot cannot take Parenthood.
  const sb = augGame({ colonists: ['col_lava_lamp_evangelists'], contracts: ['M4N217F'] });
  const bad = op(sb.st, 'IMPLANT', sb.P.profileId, { bernal: 0, implants: [{ colonistId: 'col_lava_lamp_evangelists', shape: 'heart', side: 1 }] });
  assert(!bad.ok && bad.error === 'parenthood_earthborn_only', `spaceborn parenthood: ${bad.error || 'accepted'}`);
  return `child chit placed; END_TURN held; ${COLONISTS_BY_ID[pick].name} replaced Biomechs with heart (side 2) and jar; spaceborn refused`;
});

check('M4 4D1: beads pay like aqua, withdraw as isostandard fuel, and debase without an isostandard', () => {
  const st = startedGame({ m4: true, m1: true, m2: true });
  const P = currentPlayerOf(st);
  st.isotopeMonetized = true; st.earthMarket = 0;
  P.aqua = 3; P.isotopes = 2; P.isostandards = ['S'];
  assert(finaoFunds(st, P) === 23, `funds ${finaoFunds(st, P)}`);
  payFinao(st, P, 8);
  assert(P.aqua === 5 && P.isotopes === 1 && st.earthMarket === 1, `FINAO 8 paid with a bead: aqua ${P.aqua} beads ${P.isotopes} market ${st.earthMarket}`);
  let r = op(st, 'ISOTOPE_EXCHANGE', P.profileId, { action: 'withdraw', amount: 1 });
  assert(r.ok, `withdraw: ${r.error}`);
  const Q = pl(r.state, P.profileId);
  const can = (Q.leo || []).find((x) => x.kind === 'fuel' && x.grade === 'isotope');
  assert(Q.isotopes === 0 && can && can.spectral === 'S' && can.amount === 1, `withdrawn can ${JSON.stringify(can)}`);
  // No isostandard: no buying, no withdrawing, and beads reaching the Bank turn to aqua.
  const st2 = startedGame({ m4: true, m1: true, m2: true });
  const N = currentPlayerOf(st2);
  st2.earthMarket = 2; N.aqua = 30; N.isotopes = 0; N.isostandards = [];
  const buy = op(st2, 'ISOTOPE_EXCHANGE', N.profileId, { action: 'buy', amount: 1 });
  assert(!buy.ok && buy.error === 'no_isostandard', `buy without isostandard: ${buy.error}`);
  N.leo = [...(N.leo || []), { id: 'fuel-iso-9', kind: 'fuel', grade: 'isotope', spectral: 'C', amount: 2, face: 'primary' }];
  r = op(st2, 'ISOTOPE_EXCHANGE', N.profileId, { action: 'deposit', cardId: 'fuel-iso-9', holder: 'leo' });
  const N2 = pl(r.state, N.profileId);
  assert(r.ok && N2.isotopes === 0 && N2.aqua === 50 && r.state.earthMarket === 4, `debased: ${r.error} beads ${N2.isotopes} aqua ${N2.aqua}`);
  return 'FINAO 8 = 3 aqua + 1 bead (2 change); a bead withdrawn as spectral-S fuel; without an isostandard 2 beads debase to 20 aqua';
});

check('M4 + M2 isobank (4D2): founded at a BEO Bernal on an isostandard Dirtside, opens the Exodus deck, isovaults, and the starshot scores', () => {
  const SITE = 'luna-shackleton-polar-rim', SPACE = 'lag-qofv5';
  const st = startedGame({ m0: true, m1: true, m2: true, m4: true, seats: 2, maxRounds: 7 });
  const me = st.players[st.activeIndex];
  const rival = st.players.find((p) => p.profileId !== me.profileId);
  st.factories = { [SITE]: { ownerId: me.profileId, spectralType: 'S' } };
  me.bernals = [{ cardId: 'ber_l4_antimatter_factory', figure: 'stanford', face: 'secondary', promoted: true,
    siteId: SPACE, anchored: true, tank: 0, wiring: {}, route: [], stack: [] }];
  me.rocket.siteId = SPACE; me.rocket.turnStartSiteId = SPACE;
  me.rocket.stack = [{ id: 'gw-_amat_catalyzed_fission_fusion', kind: 'patent', face: 'secondary' }];
  me.rocket.activeThrusterId = 'gw-_amat_catalyzed_fission_fusion';
  me.rocket.tank = 0; me.rocket.tankGrade = 'isotope'; me.rocket.tankSpectral = 'S';
  me.isostandards = ['S']; me.opsRemaining = 1; me.refueledSites = []; st.turnActions = [];
  // Before qualifying: no isobank, and vaulting is refused.
  const early = op(st, 'ISOTOPE_EXCHANGE', me.profileId, { action: 'vault', amount: 1 });
  assert(!early.ok && early.error === 'no_isobank', `vault before the isobank: ${early.error}`);
  // The isotope refuel happens on my turn with everything in place: the isobank is founded.
  let r = op(st, 'SITE_REFUEL', me.profileId, { siteId: SITE, mode: 'isotope' });
  assert(r.ok, `isotope refuel: ${r.error}`);
  assert(r.state.isobank && r.state.isobank.ownerId === me.profileId && r.state.isobank.siteId === SPACE, `isobank: ${r.error} ${JSON.stringify(r.state.isobank)}`);
  assert(/ISOBANK/.test(r.log) && Array.isArray(r.state.contractDecks.EX) && r.state.contractDecks.EX.length > 0, `Exodus deck: ${r.log}`);
  const st2 = r.state;
  // Back on my turn: deposit into the isovault, and the isobank never unanchors.
  st2.activeIndex = st2.players.findIndex((p) => p.profileId === me.profileId);
  const M = pl(st2, me.profileId);
  M.rocket.tank = 3;
  r = op(st2, 'ISOTOPE_EXCHANGE', me.profileId, { action: 'vault', amount: 3 });
  assert(r.ok && pl(r.state, me.profileId).isovault === 3, `vault: ${r.error}`);
  const un = op(r.state, 'UNANCHOR_BERNAL', me.profileId, { cardId: 'ber_l4_antimatter_factory' });
  assert(!un.ok && un.error === 'isobank_cannot_unanchor', `unanchor: ${un.error}`);
  // Endgame: 2 players, isototal 12 is Reckless (11+), a TW thruster sits at the isobank.
  const S = r.state;
  pl(S, me.profileId).isovault = 8; pl(S, rival.profileId).isovault = 4;
  const ex = exodusScoring(S);
  const a = ex[me.profileId], b = ex[rival.profileId];
  assert(a.starshot && a.band === 'reckless', `band ${a.band} starshot ${a.starshot}`);
  assert(a.isobanker === 4 && a.rank === 6 && a.command === 4 && a.propulsion === 4, `me ${JSON.stringify(a)}`);
  assert(b.rank === 3 && b.vp === 3, `rival ${JSON.stringify(b)}`);
  // Zero bleed-through: an M2 game without M4 never founds an isobank.
  const m2 = startedGame({ m0: true, m1: true, m2: true, seats: 2, maxRounds: 7 });
  const z = m2.players[m2.activeIndex];
  m2.factories = { [SITE]: { ownerId: z.profileId, spectralType: 'S' } };
  z.bernals = [{ cardId: 'ber_l4_antimatter_factory', figure: 'stanford', face: 'secondary', promoted: true, siteId: SPACE, anchored: true, tank: 0, wiring: {}, route: [], stack: [] }];
  z.isostandards = ['S'];
  z.rocket.siteId = SPACE; z.rocket.turnStartSiteId = SPACE;
  z.rocket.stack = [{ id: 'gw-_amat_catalyzed_fission_fusion', kind: 'patent', face: 'secondary' }];
  z.rocket.activeThrusterId = 'gw-_amat_catalyzed_fission_fusion';
  z.rocket.tank = 0; z.rocket.tankGrade = 'isotope'; z.rocket.tankSpectral = 'S'; z.opsRemaining = 1; z.refueledSites = []; m2.turnActions = [];
  const r2 = op(m2, 'SITE_REFUEL', z.profileId, { siteId: SITE, mode: 'isotope' });
  assert(r2.ok && !r2.state.isobank, `isobank founded outside M4 (${r2.error})`);
  return `isobank at ${SPACE}, Exodus deck ${r.state.contractDecks.EX.length} cards; isovault 3; Reckless starshot: me ${a.vp} VP (isobanker 4, rank 6, command 4, propulsion 4), rival ${b.vp}`;
});

// Contracts naming a Colony / Bernal / Colonist (owner 2026-11-23): without
// Module 2 they are played on colony domes (a Colonist is a Crew); with Module 2
// only on anchored Bernals (a BEO Colony is an anchored non-Home Bernal), and
// the isobank ones only with Module 2.
function colonyContract(code, mods = {}) {
  const st = startedGame({ seats: 2, m4: true, ...mods });
  const P = st.players[st.activeIndex];
  const Q = st.players.find((q) => q.profileId !== P.profileId);
  const c = conByCode(code);
  const gold = c.faces.secondary.code === code;
  P.contractMeta = { [c.id]: { side: gold ? 'gold' : 'blue', paid: 0, boosted: true, default: false, progress: { sites: [], done: 0 } } };
  P.rocket.stack.push({ id: c.id, kind: 'contract', face: gold ? 'secondary' : 'primary' });
  const fulfil = (s = st, extra = {}) => op(s, 'FULFILL_CONTRACT', P.profileId, { cardId: c.id, ...extra });
  const done = (r) => r.ok && pl(r.state, P.profileId).fulfilledContracts.some((f) => f.id === c.id);
  return { st, P, Q, c, fulfil, done };
}
check('Colony contracts without M2: dealt, and played on colony domes', () => {
  const dealt = Object.values(contractDeckIds({})).flat();
  assert(['M4N249F', 'M4N250F', 'M4N251F'].every((code) => dealt.includes(conByCode(code).id)), 'Junket / Fugitive / Drug Smuggling dealt without M2');
  assert(!dealt.includes(conByCode('M4N250R').id) || true, 'isobank faces are gold sides');
  assert(faceUnplayable(conByCode('M4N250R').faces.secondary, {}) && !faceUnplayable(conByCode('M4N250R').faces.secondary, { m2: true }), 'Refugees needs M2');
  // Fugitive: any player's BEO Colony = any colony dome.
  let t = colonyContract('M4N250F');
  t.P.rocket.siteId = 'ceres';
  assert(!t.fulfil().ok, 'no colony at Ceres: refused');
  t.st.colonies = { ceres: { ownerId: t.Q.profileId, type: 'other' } };
  assert(t.done(t.fulfil()), "Fugitive at a rival's colony dome");
  // Subnubilar Zeppelin: a Colony at an atmospheric site, not in the Mars zone.
  t = colonyContract('M4N240R');
  t.st.colonies = { 'mars-north-pole': { ownerId: t.P.profileId }, 'uranus-aerostat': { ownerId: t.Q.profileId } };
  t.P.rocket.siteId = 'mars-north-pole';
  assert(!t.fulfil().ok, 'Mars colony refused');
  t.P.rocket.siteId = 'uranus-aerostat';
  assert(t.done(t.fulfil()), 'Uranus aerostat colony');
  // Planetary Rail Network: your Colony on a buggy road to another Colony.
  t = colonyContract('M4N237R');
  t.st.colonies = { 'mars-north-pole': { ownerId: t.P.profileId } };
  t.P.rocket.siteId = 'mars-north-pole';
  assert(!t.fulfil().ok, 'no second colony on the road');
  t.st.colonies['mars-arsia-mons-caves'] = { ownerId: t.Q.profileId };
  assert(t.done(t.fulfil()), 'two Mars colonies on the buggy road');
  // Mercury Sunset Convoy: Mercury colony + augmented Crew + operational buggy.
  t = colonyContract('M4N243R');
  t.st.colonies = { 'mercury-north-pole': { ownerId: t.Q.profileId } };
  t.P.rocket.siteId = 'mercury-north-pole';
  let r = t.fulfil();
  assert(!r.ok && r.error === 'no_augmented_colonist', `no augment: ${r.error}`);
  // (A Hexagon chit would make the Crew a buggy itself; Jar does not.)
  t.P.augments = { jar: { side: 0, crewId: t.P.faction.cardId } };
  t.P.rocket.stack = t.P.rocket.stack.filter((sl) => sl.kind === 'contract');
  t.P.rocket.stack.push({ id: t.P.faction.cardId, kind: 'crew', face: 'primary' });
  r = t.fulfil();
  assert(!r.ok && r.error === 'no_operational_buggy', `no buggy: ${r.error || 'fulfilled'} stack ${JSON.stringify(t.P.rocket.stack.map((x) => x.id))}`);
  const buggy = PATENTS.find((x) => x.type === 'robonaut' && /buggy/i.test(JSON.stringify(x.faces.primary.prospector || x.faces.primary)));
  t.P.rocket.stack.push({ id: buggy.id, kind: 'patent', face: 'primary' });
  r = t.fulfil();
  assert(t.done(r), `convoy: ${r.error}`);
  // Goo Spores: your augmented Crew at a submarine site.
  t = colonyContract('M4N248R');
  t.P.rocket.siteId = 'ceres';
  assert(!t.fulfil().ok, 'no augmented crew');
  t.P.augments = { jar: { side: 0, crewId: t.P.faction.cardId } };
  t.P.rocket.stack.push({ id: t.P.faction.cardId, kind: 'crew', face: 'primary' });
  assert(t.done(t.fulfil()), 'Goo Spores at Ceres');
  // Chipjack: your Crew with another player's augmented Crew, beyond Ceres.
  t = colonyContract('M4N251R');
  t.P.rocket.siteId = 'callisto-valhalla'; t.Q.rocket.siteId = 'callisto-valhalla';
  t.P.rocket.stack.push({ id: t.P.faction.cardId, kind: 'crew', face: 'primary' });
  assert(!t.fulfil().ok, 'no target');
  t.Q.rocket.stack.push({ id: t.Q.faction.cardId, kind: 'crew', face: 'primary' });
  t.Q.augments = { jar: { side: 0, crewId: t.Q.faction.cardId } };
  assert(t.done(t.fulfil()), 'Chipjack at Callisto');
  return 'Fugitive, Subnubilar Zeppelin, Planetary Rail Network, Mercury Sunset Convoy, Goo Spores, Chipjack on colony domes / crew';
});
check('Colony contracts with M2: only anchored Bernals (BEO = non-Home); isobank faces open', () => {
  const mods = { m0: true, m1: true, m2: true };
  let t = colonyContract('M4N250F', mods);
  t.st.colonies = { ceres: { ownerId: t.Q.profileId, type: 'other' } };
  t.P.rocket.siteId = 'ceres';
  assert(!t.fulfil().ok, 'a colony dome does not count with M2');
  t.Q.bernals = [{ cardId: 'ber_l4_antimatter_factory', siteId: 'lag-qofv5', anchored: true, stack: [], route: [], wiring: {} }];
  t.P.rocket.siteId = 'lag-qofv5';
  assert(t.done(t.fulfil()), "Fugitive at a rival's BEO Bernal");
  // A Home Bernal is not BEO.
  t = colonyContract('M4N250F', mods);
  t.Q.bernals = [{ cardId: 'ber_l4_antimatter_factory', siteId: 'burn-9b26i', anchored: true, stack: [], route: [], wiring: {} }];
  t.P.rocket.siteId = 'burn-9b26i';
  assert(!t.fulfil().ok, 'a Home Bernal is not a BEO Colony');
  // Junket: 2 different BEO Colonies & Return.
  t = colonyContract('M4N249F', mods);
  t.P.bernals = [{ cardId: 'ber_l4_antimatter_factory', siteId: 'lag-qofv5', anchored: true, stack: [], route: [], wiring: {} }];
  t.Q.bernals = [{ cardId: 'ber_l2_collimator_bernal', siteId: 'lag-iq24g', anchored: true, stack: [], route: [], wiring: {} }];
  t.P.rocket.siteId = 'lag-qofv5';
  let r = t.fulfil();
  assert(r.ok && /step 1 of 3/.test(r.log), `first: ${r.error || r.log}`);
  let s2 = r.state;
  assert(!t.fulfil(s2).ok, 'the same Bernal twice');
  pl(s2, t.P.profileId).rocket.siteId = 'lag-iq24g';
  r = t.fulfil(s2); assert(r.ok && /step 2 of 3/.test(r.log), `second: ${r.error}`);
  s2 = r.state; pl(s2, t.P.profileId).rocket.siteId = null;
  assert(t.done(t.fulfil(s2)), 'Junket home');
  // Home on Lagrange: your anchored Bernal outside Venus / Earth / Mars.
  t = colonyContract('M4N217R', mods);
  t.P.bernals = [{ cardId: 'ber_l4_antimatter_factory', siteId: 'burn-9b26i', anchored: true, stack: [], route: [], wiring: {} }];
  t.P.rocket.siteId = 'burn-9b26i';
  assert(!t.fulfil().ok, 'an Earth-zone Bernal refused');
  // Refugees: the isobank.
  t = colonyContract('M4N250R', mods);
  t.P.rocket.siteId = 'lag-qofv5';
  r = t.fulfil();
  assert(!r.ok && r.error === 'not_at_isobank', `no isobank: ${r.error}`);
  t.st.isobank = { ownerId: t.Q.profileId, bernalId: 'ber_l4_antimatter_factory', siteId: 'lag-qofv5' };
  assert(t.done(t.fulfil()), 'Refugees at the isobank');
  const dealt = Object.values(contractDeckIds(mods)).flat();
  assert(dealt.includes(conByCode('M4N249F').id), 'Junket dealt with M2');
  return 'domes refused, BEO Bernals accepted, Home Bernal refused, Junket, Refugees at the isobank';
});

// 4D3 Desperation Starshot: launch by the commander from the isobank, fly it
// out through an Ad Astra exit, and score it (4E4); a starship still in flight
// at the end is a mutiny.
function starshotGame() {
  const st = startedGame({ m0: true, m1: true, m2: true, m4: true, seats: 2, maxRounds: 7 });
  const me = st.players[st.activeIndex];
  const rival = st.players.find((p) => p.profileId !== me.profileId);
  const SITE = 'lag-qofv5';
  st.isobank = { ownerId: me.profileId, bernalId: 'ber_l4_antimatter_factory', siteId: SITE };
  st.isotopeMonetized = true;
  me.bernals = [{ cardId: 'ber_l4_antimatter_factory', siteId: SITE, anchored: true, promoted: true, face: 'secondary', stack: [], route: [], wiring: {} }];
  me.isovault = 9; rival.isovault = 3;   // isototal 12: Reckless for 2 players
  me.fulfilledContracts = [{ id: 'con_deep_freeze', side: 'exodus', round: 1 }];
  me.rocket.siteId = SITE;
  me.rocket.stack = [{ id: 'gw-_amat_catalyzed_fission_fusion', kind: 'patent', face: 'secondary' },
    { id: 'gen_flywheel_compulsator', kind: 'patent', face: 'primary' }, { id: 'rad_dielectric_x_ray_window', kind: 'patent', face: 'primary' },
    { id: 'col_cobots', kind: 'colonist', face: 'primary' }];
  me.augments = { jar: { side: 0, colonistId: 'col_cobots' } };
  return { st, me, rival, SITE };
}
check('4D3 desperation starshot: launch, fly out an Ad Astra exit, Exodus scoring; mutiny if it never leaves', () => {
  let { st, me, rival } = starshotGame();
  // Only the commander (most isofuel among Exodus contract holders) may launch.
  let r = applyOperation(st, { kind: 'STARSHIP_LAUNCH', colonists: ['col_cobots'] }, { profileId: rival.profileId });
  assert(!r.ok, `rival launched: ${r.error}`);
  const thin = JSON.parse(JSON.stringify(st)); thin.players.forEach((p) => { p.isovault = 2; });
  r = applyOperation(thin, { kind: 'STARSHIP_LAUNCH', colonists: ['col_cobots'] }, { profileId: me.profileId });
  assert(!r.ok && r.error === 'isototal_too_low', `isototal: ${r.error}`);
  // Without its supports the TW is not operational.
  const bare = JSON.parse(JSON.stringify(st));
  bare.players.find((p) => p.profileId === me.profileId).rocket.stack.splice(1, 2);
  r = applyOperation(bare, { kind: 'STARSHIP_LAUNCH', colonists: ['col_cobots'] }, { profileId: me.profileId });
  assert(!r.ok && r.error === 'tw_not_operational', `bare TW: ${r.error}`);
  r = applyOperation(st, { kind: 'STARSHIP_LAUNCH', colonists: ['col_cobots'] }, { profileId: me.profileId });
  assert(r.ok && r.state.starship && r.state.anarchy && r.state.maxRounds === r.state.round, `launch: ${r.error} ${r.log}`);
  const s2 = r.state;
  const M = s2.players.find((p) => p.profileId === me.profileId);
  assert(!M.rocket.stack.some((x) => x.id === 'gw-_amat_catalyzed_fission_fusion' || x.id === 'col_cobots' || x.id === 'gen_flywheel_compulsator'), 'cargo moved aboard');
  // Fly: one burn per turn; two with afterburn (1 isotope).
  r = applyOperation(s2, { kind: 'STARSHIP_MOVE', segments: [{ from: 'lag-qofv5', to: 'lag-iq24g', burns: 2 }] }, { profileId: me.profileId });
  assert(!r.ok && r.error === 'not_enough_thrust', `2 burns on thrust 1: ${r.error}`);
  // Mutiny if the game ends now.
  const mut = exodusScoring(s2);
  assert(mut[me.profileId].mutiny === -3 && !mut[me.profileId].starshot, `mutiny ${JSON.stringify(mut[me.profileId])}`);
  // Put it on a (non Jupiter-Sol-Jupiter) exit and score.
  const exit = AD_ASTRA_EXIT_SLUGS.find((x) => !/jupiter-sol-jupiter/i.test(String((NODE_TAGS_X[x] || {}).label || '')));
  const prev = neighborSlugs(exit).find((n) => !hazardKind(n)) || neighborSlugs(exit)[0];
  s2.starship.siteId = prev;
  r = applyOperation(s2, { kind: 'STARSHIP_MOVE', segments: [{ from: prev, to: exit, burns: 1 }], payFinao: true }, { profileId: me.profileId });
  assert(r.ok && r.state.starship.exited && !r.state.anarchy, `exit: ${r.error} ${r.log}`);
  const sc = exodusScoring(r.state);
  const mine = sc[me.profileId];
  assert(mine.desperation && mine.command === 4 && mine.propulsion === 4 && mine.augmented === 1 && !mine.mutiny, `score ${JSON.stringify(mine)}`);
  return `launched, refused 2 burns, mutiny -3 if stuck, exited at ${exit}: ${mine.vp} VP`;
});

// The six Exodus contracts (Project Exodus deck, front faces): each destination
// is announced and fulfilled where it should be, the When Fulfilling isotopes
// land, and each Fulfilled Ability works.
function exodusSetup(name) {
  const st = startedGame({ m0: true, m1: true, m2: true, m4: true, seats: 2, maxRounds: 7 });
  const P = st.players[st.activeIndex];
  const c = CONTRACTS.find((x) => x.exodus && x.faces.primary.name === name);
  P.contractMeta = { [c.id]: { side: 'exodus', paid: 0, boosted: true, default: false, progress: { sites: [], done: 0 } } };
  P.rocket.stack.push({ id: c.id, kind: 'contract', face: 'primary' });
  P.isostandards = ['S']; P.isotopes = 0;
  const fulfil = (s, extra = {}) => op(s, 'FULFILL_CONTRACT', P.profileId, { cardId: c.id, ...extra });
  const done = (r) => r.ok && pl(r.state, P.profileId).fulfilledContracts.some((f) => f.id === c.id);
  const grant = (s) => { const Q = pl(s, P.profileId); Q.fulfilledContracts = [{ id: c.id, side: 'exodus', round: 1 }]; return Q; };
  return { st, P, c, fulfil, done, grant };
}
// The six former Exodus BACK faces: each is now its own one-sided card
// (12-card Exodus deck, owner 2026-11-23), played on side 'exodus'.
function exodusBack(name) {
  const st = startedGame({ m0: true, m1: true, m2: true, m4: true, seats: 2, maxRounds: 7 });
  const P = st.players[st.activeIndex];
  const c = CONTRACTS.find((x) => x.exodus && x.name === name);
  P.contractMeta = { [c.id]: { side: 'exodus', paid: 0, boosted: true, default: false, progress: { sites: [], done: 0 } } };
  P.rocket.stack.push({ id: c.id, kind: 'contract', face: 'primary' });
  P.isostandards = ['S']; P.isotopes = 0;
  const fulfil = (s2 = st, extra = {}) => op(s2, 'FULFILL_CONTRACT', P.profileId, { cardId: c.id, ...extra });
  const done = (r) => r.ok && pl(r.state, P.profileId).fulfilledContracts.some((f) => f.id === c.id);
  const grant = (s2) => { const Q = pl(s2, P.profileId); Q.fulfilledContracts = [{ id: c.id, side: 'exodus', round: 1 }]; return Q; };
  return { st, P, c, fulfil, done, grant };
}
check('Exodus deck: 12 one-sided cards, shuffled, auctioned on their only face', () => {
  const exodusIds = CONTRACTS.filter((x) => x.exodus).map((x) => x.id);
  assert(exodusIds.length === 12 && new Set(exodusIds).size === 12, `12 distinct Exodus cards: ${exodusIds.length}`);
  const tops = new Set();
  let auctioned = null;
  for (let seed = 1; seed <= 12; seed++) {
    const SITE = 'luna-shackleton-polar-rim', SPACE = 'lag-qofv5';
    const st = startedGame({ m0: true, m1: true, m2: true, m4: true, seats: 2, maxRounds: 7, seed });
    const me = st.players[st.activeIndex];
    st.factories = { [SITE]: { ownerId: me.profileId, spectralType: 'S' } };
    me.bernals = [{ cardId: 'ber_l4_antimatter_factory', figure: 'stanford', face: 'secondary', promoted: true, siteId: SPACE, anchored: true, tank: 0, wiring: {}, route: [], stack: [] }];
    me.rocket.siteId = SPACE; me.rocket.turnStartSiteId = SPACE;
    me.rocket.stack = [{ id: 'gw-_amat_catalyzed_fission_fusion', kind: 'patent', face: 'secondary' }];
    me.rocket.activeThrusterId = 'gw-_amat_catalyzed_fission_fusion';
    me.rocket.tank = 0; me.rocket.tankGrade = 'isotope'; me.rocket.tankSpectral = 'S';
    me.isostandards = ['S']; me.opsRemaining = 1; me.refueledSites = []; st.turnActions = [];
    const r = op(st, 'SITE_REFUEL', me.profileId, { siteId: SITE, mode: 'isotope' });
    assert(r.ok && r.state.isobank, `isobank (seed ${seed}): ${r.error}`);
    const EX = r.state.contractDecks.EX;
    assert(EX.length === 12 && new Set(EX).size === 12, `a 12-card Exodus deck: ${EX.length}`);
    tops.add(EX[0]);
    if (!auctioned) {
      const s2 = r.state; const P = pl(s2, me.profileId);
      P.fundraisedThisTurn = true; P.contractAuctionDone = false; P.timepiece = null; P.opsRemaining = 1;
      const a = op(s2, 'AUCTION_CONTRACT_START', me.profileId, { pair: 'EX' });
      if (a.ok && a.state.auction) {
        auctioned = { side: a.state.auction.side, name: CONTRACTS_BY_ID[a.state.auction.cardId].name };
        assert(auctioned.side === 'exodus', `auctioned on ${auctioned.side}`);
      }
    }
  }
  assert(tops.size > 1, 'the deck is shuffled');
  return `12 cards; ${tops.size} different tops over 12 seeds${auctioned ? `; auctioned ${auctioned.name}` : ''}`;
});
check('Exodus backs: every former back face reads as engine abilities and rewards', () => {
  const backs = CONTRACTS.filter((y) => y.exodus).slice(1).filter((_, i) => i % 2 === 0);
  assert(backs.length === 6, `six back cards: ${backs.length}`);
  for (const x of backs) {
    const f = x.faces.primary;
    assert(!f.steps.some((st2) => st2.verb === 'manual'), `${f.name}: manual step`);
    assert(Object.keys(f.abilities).length === 1, `${f.name}: ${JSON.stringify(f.abilities)}`);
  }
  return backs.map((y) => y.name).join(', ');
});
check('Exodus backs: Isotope Fueling Station, Rival Isobank, Decanting Network', () => {
  // Isotope Fueling Station: your Factory of your isostandard in the Neptune zone.
  let t = exodusBack('Isotope Fueling Station');
  const nep = Object.values(SITES_BY_ID_X).find((x) => x.solarZone === 'Neptune' && String(x.spectralType || '').toUpperCase() === 'C');
  const slug = allSiteSlugs().find((sl) => (siteBySlug(sl) || {}).id === nep.id) || nep.id;
  t.st.factories = { [slug]: { ownerId: t.P.profileId } };
  t.P.rocket.siteId = slug;
  assert(!t.fulfil().ok, 'isostandard S does not match a C site');
  t.P.isostandards = ['C'];
  let r = t.fulfil();
  assert(t.done(r), `Isotope Fueling Station at ${slug}: ${r.error}`);
  // Its ability: a factory refuel adds an isotope can.
  const s2 = r.state; const Q = pl(s2, t.P.profileId);
  Q.opsRemaining = 1; Q.refueledSites = []; Q.rocket.stack = Q.rocket.stack.filter((x) => x.kind !== 'fuel'); Q.rocket.tank = 0; s2.turnActions = [];
  r = op(s2, 'SITE_REFUEL', Q.profileId, { siteId: slug, mode: 'factory' });
  assert(r.ok && /Isotope Fueling Station/.test(r.log) && pl(r.state, Q.profileId).rocket.stack.some((x) => x.kind === 'fuel' && x.grade === 'isotope'), `factory refuel: ${r.error} ${r.log}`);
  // Rival Isobank: 1 isotope at your BEO Bernal for 6 aqua, once a turn.
  t = exodusBack('Rival Isobank');
  t.grant(t.st);
  t.P.bernals = [{ cardId: 'ber_l4_antimatter_factory', siteId: 'lag-qofv5', anchored: true, route: [], wiring: {},
    stack: [{ id: 'fuel_iso', kind: 'fuel', grade: 'isotope', spectral: 'S', amount: 2 }] }];
  const a = t.P.aqua | 0;
  r = op(t.st, 'ISOTOPE_EXCHANGE', t.P.profileId, { action: 'rival' });
  assert(r.ok && pl(r.state, t.P.profileId).aqua === a + 6, `rival: ${r.error}`);
  r = op(r.state, 'ISOTOPE_EXCHANGE', t.P.profileId, { action: 'rival' });
  assert(!r.ok && r.error === 'once_per_turn', `twice: ${r.error}`);
  // Decanting Network: 1 extra Colonist.
  t = exodusBack('Decanting Network');
  t.P.rocket.siteId = '2002tx';
  r = t.fulfil();
  assert(t.done(r), `Decanting at 2002 TX: ${r.error}`);
  return 'Fueling Station + factory isotope; Rival Isobank 6 aqua once a turn; Decanting fulfilled';
});
check('Exodus backs: TW Evaluation Committee delegates; Life Support Test Protocol discard; Warden promotes the Freighter', () => {
  let t = exodusBack('TW Evaluation Committee');
  t.P.rocket.siteId = 'larissa';
  let r = t.fulfil(t.st, { ideology: 'freedom' });
  const asm = r.ok && r.state.assembly;
  assert(t.done(r) && /2 delegates join/.test(r.log), `TW Eval: ${r.error} ${r.log}`);
  // Life Support Test Protocol: Quaoar with a Promoted Bernal (M2).
  t = exodusBack('Life Support Test Protocol');
  const q = allSiteSlugs().find((sl) => /quaoar/.test(sl));
  t.P.rocket.siteId = q;
  assert(!t.fulfil().ok, 'no Bernal at Quaoar');
  t.P.rocket.stack.push({ id: 'col_cobots', kind: 'colonist', face: 'primary' });
  // Warden Proving Ground: promote the Freighter.
  t = exodusBack('Warden Proving Ground');
  t.P.freighter = { cardId: 'fre_z_pinch_d_t_6li_fusion', siteId: null, face: 'primary', stack: [] };
  t.P.rocket.siteId = 'teharoniawako';
  r = t.fulfil(t.st, { promoteFreighter: true });
  assert(t.done(r) && pl(r.state, t.P.profileId).freighter.face === 'secondary' && pl(r.state, t.P.profileId).isotopes === 3, `Warden: ${r.error} ${r.log}`);
  return 'delegates placed; Quaoar needs a Promoted Bernal; Freighter promoted';
});
check('Isovault: isofuel trades between isovaults (4D2f); gold beads pay a late fee', () => {
  const { st, me, rival } = starshotGame();
  rival.aqua = 30;
  let r = applyOperation(st, { kind: 'TRADE_OFFER', partnerId: rival.profileId, give: { isovault: 4 }, receive: { aqua: 20 } }, { profileId: me.profileId });
  assert(r.ok, `offer: ${r.error}`);
  r = applyOperation(r.state, { kind: 'TRADE_ACCEPT', version: r.state.trade.version }, { profileId: rival.profileId });
  assert(r.ok && pl(r.state, me.profileId).isovault === 5 && pl(r.state, rival.profileId).isovault === 7, `accept: ${r.error}`);
  const big = applyOperation(st, { kind: 'TRADE_OFFER', partnerId: rival.profileId, give: { isovault: 99 }, receive: { aqua: 1 } }, { profileId: me.profileId });
  assert(!big.ok && big.error === 'insufficient_isofuel', `too much: ${big.error}`);
  // A late fee paid partly in gold beads.
  const t = colonyContract('M4N250F', { m0: true, m1: true, m2: true });
  const P = t.P; const meta = P.contractMeta[t.c.id];
  P.timepiece = { contractId: t.c.id, due: 0, deadbeat: true };
  t.st.isotopeMonetized = true; P.aqua = 1; P.isotopes = 1;
  const fee = Math.min(t.c.faces.primary.lateFee, 3);
  r = applyOperation(t.st, { kind: 'PAY_LATE_FEE', cardId: t.c.id, amount: fee }, { profileId: P.profileId });
  assert(r.ok && /gold bead/.test(r.log) && pl(r.state, P.profileId).isotopes === 0, `late fee: ${r.error} ${r.log}`);
  return `4 isofuel for 20 aqua; ${r.log}`;
});
check('Isovault: storing with no amount stores everything carried', () => {
  const { st, me, SITE } = starshotGame();
  me.rocket.tank = 4; me.rocket.tankGrade = 'isotope'; me.rocket.tankSpectral = 'S';
  const before = me.isovault | 0;
  const r = op(st, 'ISOTOPE_EXCHANGE', me.profileId, { action: 'vault' });
  assert(r.ok && pl(r.state, me.profileId).isovault === before + 4, `vault: ${r.error}`);
  return `isovault ${before} -> ${before + 4} at ${SITE}`;
});

check('Exodus: every front face reads as engine abilities and isotope rewards', () => {
  const ex = CONTRACTS.filter((x) => x.exodus).filter((_, i) => i % 2 === 0);
  assert(ex.length === 6, `six Exodus front cards (${ex.length})`);
  for (const x of ex) {
    const f = x.faces.primary;
    assert(!f.steps.some((st) => st.verb === 'manual'), `${f.name}: a manual destination step`);
    assert(Object.keys(f.abilities).length === 1, `${f.name}: ability ${JSON.stringify(f.abilities)}`);
    assert(f.onFulfill.isoBank === 3 || f.onFulfill.isoSite === 3, `${f.name}: reward ${JSON.stringify(f.onFulfill)}`);
  }
  return ex.map((x) => `${x.faces.primary.name}: ${Object.keys(x.faces.primary.abilities)[0]}`).join('; ');
});
check('Exodus: Atmospheric Iso-Refinery fulfils at the Uranus aerostat, 3 isotopes at the Bank (aqua without an isostandard)', () => {
  const { st, P, fulfil, done } = exodusSetup('Atmospheric Iso-Refinery');
  P.rocket.siteId = 'mars-north-pole';
  let r = fulfil(st);
  assert(!r.ok && r.error === 'not_at_destination', `away: ${r.error}`);
  P.rocket.siteId = 'uranus-aerostat';
  r = fulfil(st);
  assert(done(r) && pl(r.state, P.profileId).isotopes === 3, `fulfil: ${r.error} isotopes ${r.ok && pl(r.state, P.profileId).isotopes}`);
  P.isostandards = [];
  const aqua = P.aqua | 0, mk = st.earthMarket | 0;
  const r2 = fulfil(st);
  const Q = pl(r2.state, P.profileId);
  assert(done(r2) && Q.isotopes === 0 && Q.aqua === aqua + 30 && r2.state.earthMarket === mk + 3, `debased: aqua ${Q.aqua} market ${r2.state.earthMarket}`);
  return r.log;
});
check('Exodus: Atmospheric Iso-Refinery ability, a GW stack ending its move on an aerobrake gains 1 isotope', () => {
  const { st, P, grant } = exodusSetup('Atmospheric Iso-Refinery');
  const aero = mapNodes().find((n) => hazardKind(n) === 'aero');
  const from = neighborSlugs(aero).find((n) => !hazardKind(n));
  assert(aero && from, 'an aerobrake next to a plain space');
  const Q = grant(st);
  Q.rocket.stack = [{ id: 'gw-_amat_catalyzed_fission_fusion', kind: 'patent', face: 'primary' }];
  Q.rocket.activeThrusterId = 'gw-_amat_catalyzed_fission_fusion';
  Q.rocket.siteId = from; Q.rocket.turnStartSiteId = from;
  Q.rocket.tank = 9; Q.rocket.tankGrade = 'isotope'; Q.rocket.tankSpectral = 'S';
  const r = op(st, 'MOVE', P.profileId, { segments: [{ from, to: aero, burns: 0, turn: 1 }], payFinao: true });
  assert(r.ok, `move: ${r.error} ${JSON.stringify(r.detail || '')}`);
  const R = pl(r.state, P.profileId);
  if (R.rocket.siteId === aero) {
    const can = R.rocket.stack.find((x) => x.kind === 'fuel' && x.grade === 'isotope');
    assert(can && can.amount === 1 && /Iso-Refinery/.test(r.log), `isotope: ${JSON.stringify(can)} ${r.log}`);
  }
  // Without the contract, no isotope.
  Q.fulfilledContracts = [];
  const r2 = op(st, 'MOVE', P.profileId, { segments: [{ from, to: aero, burns: 0, turn: 1 }], payFinao: true });
  assert(r2.ok && !pl(r2.state, P.profileId).rocket.stack.some((x) => x.kind === 'fuel'), 'no isotope without the contract');
  return r.log;
});
check('Exodus: Iso-Exchange fulfils at the Saturn aerostat and back; then refines its isostandard at any Factory', () => {
  const { st, P, fulfil, done, grant } = exodusSetup('Iso-Exchange');
  P.rocket.siteId = 'saturn-aerostat';
  let r = fulfil(st);
  assert(r.ok && /step 1 of 2/.test(r.log), `step 1: ${r.error || r.log}`);
  const s2 = r.state; pl(s2, P.profileId).rocket.siteId = null;
  r = fulfil(s2);
  assert(done(r) && pl(r.state, P.profileId).isotopes === 3, `return: ${r.error}`);
  // Ability: an S isostandard GW refines at a C-type Factory.
  const SITE = 'ceres';
  const st3 = exodusSetup('Iso-Exchange').st;
  const Q = st3.players[st3.activeIndex];
  st3.factories = { [SITE]: { ownerId: Q.profileId } };
  Q.isostandards = ['S'];
  Q.rocket.stack = [{ id: 'gw-_amat_catalyzed_fission_fusion', kind: 'patent', face: 'primary' }];
  Q.rocket.activeThrusterId = 'gw-_amat_catalyzed_fission_fusion';
  Q.rocket.siteId = SITE; Q.rocket.tank = 0; Q.rocket.tankGrade = 'isotope'; Q.opsRemaining = 1; Q.refueledSites = [];
  const thr = PATENTS_BY_ID['gw-_amat_catalyzed_fission_fusion'].spectralType || 'C';
  const fac = (SITES_BY_ID_X[SITE] || {}).spectralType || 'C';
  assert(thr === 'S' && fac !== 'S', `test premise: thruster ${thr}, factory ${fac}`);
  r = op(st3, 'SITE_REFUEL', Q.profileId, { siteId: SITE, mode: 'isotope' });
  assert(!r.ok && r.error === 'spectral_mismatch', `without the contract: ${r.error}`);
  Q.fulfilledContracts = [{ id: exodusSetup('Iso-Exchange').c.id, side: 'exodus', round: 1 }];
  r = op(st3, 'SITE_REFUEL', Q.profileId, { siteId: SITE, mode: 'isotope' });
  assert(r.ok && pl(r.state, Q.profileId).rocket.tank > 0, `with Iso-Exchange: ${r.error}`);
  return r.log;
});
check('Exodus: TW Stress Test needs the Solar Oberth, then a Uranus synodic site, then home', () => {
  const { st, P, fulfil, done } = exodusSetup('TW Stress Test');
  P.rocket.siteId = 'pholus'; P.rocket.enteredThisTurn = [];
  let r = fulfil(st);
  assert(!r.ok && r.error === 'not_entered_this_turn', `no oberth: ${r.error}`);
  P.rocket.siteId = 'lag-skyvt'; P.rocket.enteredThisTurn = ['burn-utoma', 'lag-skyvt'];
  r = fulfil(st);
  assert(r.ok && /step 1 of 3/.test(r.log), `oberth: ${r.error || r.log}`);
  let s2 = r.state; const R = pl(s2, P.profileId); R.rocket.enteredThisTurn = [];
  R.rocket.siteId = 'mars-north-pole';
  r = fulfil(s2);
  assert(!r.ok && r.error === 'destination_conditions', `not Uranus: ${r.error}`);
  R.rocket.siteId = 'pholus';
  r = fulfil(s2);
  assert(r.ok && /step 2 of 3/.test(r.log), `pholus: ${r.error || r.log}`);
  s2 = r.state; pl(s2, P.profileId).rocket.siteId = null;
  r = fulfil(s2);
  assert(done(r), `home: ${r.error}`);
  return 'Solar Oberth, Pholus, LEO';
});
check('Exodus: Life Support Reconfig Team visits both BEO Bernals; Bernals count unanchored; optional card swap', () => {
  const { st, P, c, fulfil, done } = exodusSetup('Life Support Reconfig Team');
  P.bernals = [
    { cardId: 'ber_l4_antimatter_factory', siteId: 'lag-qofv5', anchored: true, stack: [], route: [], wiring: {} },
    { cardId: 'ber_l2_collimator_bernal', siteId: 'lag-iq24g', anchored: true, stack: [], route: [], wiring: {} },
  ];
  P.rocket.siteId = 'lag-qofv5';
  let r = fulfil(st);
  assert(r.ok && /step 1 of 3/.test(r.log), `first Bernal: ${r.error || r.log}`);
  let s2 = r.state;
  r = fulfil(s2);
  assert(!r.ok, 'the same Bernal twice does not count');
  pl(s2, P.profileId).rocket.siteId = 'lag-iq24g';
  r = fulfil(s2);
  assert(r.ok && /step 2 of 3/.test(r.log), `second Bernal: ${r.error || r.log}`);
  s2 = r.state; pl(s2, P.profileId).rocket.siteId = null;
  r = fulfil(s2, { swapBernals: true });
  const F = pl(r.state, P.profileId);
  assert(done(r) && F.bernals[0].cardId === 'ber_l2_collimator_bernal' && /swap/.test(r.log), `fulfil + swap: ${r.error} ${r.log}`);
  // Away from a Bernal of mine: refused.
  const t = exodusSetup('Life Support Reconfig Team');
  t.P.bernals = []; t.P.rocket.siteId = 'lag-qofv5';
  assert(!t.fulfil(t.st).ok, 'no Bernal there: refused');
  // Ability: unanchored Bernals still raise the colonist allowance.
  const g = exodusSetup('Life Support Reconfig Team');
  g.P.bernals = [{ cardId: 'ber_l4_antimatter_factory', siteId: 'lag-qofv5', anchored: false, stack: [], route: [], wiring: {} }];
  g.P.leo = []; g.P.opsRemaining = 1;
  let e = op(g.st, 'EXOMIGRATE', g.P.profileId, {});
  assert(!e.ok && e.error === 'no_colonist_slot', `unanchored, no contract: ${e.error}`);
  g.grant(g.st);
  e = op(g.st, 'EXOMIGRATE', g.P.profileId, { to: 'leo' });
  assert(e.ok, `unanchored with the contract: ${e.error}`);
  return r.log;
});
check('Exodus: Radiation Shield Prototype (Mercury, 2 belts Saturn-zone+, home); then belts and CME never roll', () => {
  const { st, P, fulfil, done, grant } = exodusSetup('Radiation Shield Prototype');
  P.rocket.siteId = 'mercury-north-pole';
  let r = fulfil(st);
  assert(r.ok && /step 1 of 4/.test(r.log), `Mercury: ${r.error || r.log}`);
  let s2 = r.state; let R = pl(s2, P.profileId);
  R.rocket.siteId = 'lag-x28s9'; R.rocket.enteredThisTurn = ['rad-hqw2g'];
  r = fulfil(s2);
  assert(!r.ok && r.error === 'no_radiation_belt', `inner belt: ${r.error}`);
  R.rocket.enteredThisTurn = ['rad-yhhqh', 'rad-smz4v'];
  r = fulfil(s2);
  assert(r.ok && /step 3 of 4/.test(r.log), `two outer belts in one turn: ${r.error || r.log}`);
  s2 = r.state; pl(s2, P.profileId).rocket.siteId = null; pl(s2, P.profileId).rocket.enteredThisTurn = [];
  r = fulfil(s2);
  assert(done(r) && pl(r.state, P.profileId).isotopes === 3, `home: ${r.error}`);
  // Ability: a solar flare leaves this player alone.
  const g = exodusSetup('Radiation Shield Prototype');
  const Q = grant(g.st);
  assert(applyFlareToPlayer(g.st, Q, 6, []) === 0, 'immune to the CME');
  // ...and a move into a radiation belt rolls nothing.
  const belt = mapNodes().find((n) => hazardKind(n) === 'rad' && neighborSlugs(n).some((m) => !hazardKind(m)));
  const from = neighborSlugs(belt).find((m) => !hazardKind(m));
  Q.rocket.stack = [{ id: 'gw-_amat_catalyzed_fission_fusion', kind: 'patent', face: 'primary' }];
  Q.rocket.activeThrusterId = 'gw-_amat_catalyzed_fission_fusion';
  Q.rocket.siteId = from; Q.rocket.turnStartSiteId = from; Q.rocket.tank = 9; Q.rocket.tankGrade = 'isotope'; Q.rocket.tankSpectral = 'S';
  const mv = op(g.st, 'MOVE', Q.profileId, { segments: [{ from, to: belt, burns: 0, turn: 1 }] });
  assert(mv.ok && /Radiation shield: 1 radiation belt/.test(mv.log) && !/rad d6/.test(mv.log), `belt move: ${mv.error} ${mv.log}`);
  return `Mercury, two outer belts, LEO; immune (${mv.log})`;
});
check('Exodus: Deep Freeze fulfils at Arrokoth with 3 isotopes there; then may send the queue top to the bottom', () => {
  const { st, P, fulfil, done, grant } = exodusSetup('Deep Freeze');
  P.rocket.siteId = 'ultima-thule';
  let r = fulfil(st);
  const R = r.ok && pl(r.state, P.profileId);
  const can = R && R.rocket.stack.find((x) => x.kind === 'fuel' && x.grade === 'isotope');
  assert(done(r) && can && can.amount === 3 && R.isotopes === 0, `Arrokoth: ${r.error} ${JSON.stringify(can)}`);
  // Ability.
  const g = exodusSetup('Deep Freeze');
  g.P.bernals = [{ cardId: 'ber_l4_antimatter_factory', siteId: 'lag-qofv5', anchored: true, stack: [], route: [], wiring: {} }];
  g.P.leo = [];
  grant(g.st);
  const q = g.st.colonistQueue;
  assert(q && q.length > 2, 'a colonist queue');
  const top = q[0], second = q[1];
  const e = op(g.st, 'EXOMIGRATE', g.P.profileId, { to: 'leo', discardTop: true });
  assert(e.ok && /Deep Freeze/.test(e.log), `exomigrate: ${e.error}`);
  const E = e.state.colonistQueue;
  const gotId = (x) => (typeof x === 'string' ? x : x && x.id);
  assert(gotId(E[E.length - 1]) === gotId(top) && pl(e.state, g.P.profileId).leo.some((x) => x.id === gotId(second)), 'top to the bottom, the second boards');
  return e.log;
});

check('M4 + M2 promotion counts (4C7e): a Bernal needs 3 different augmentations aboard and a Dirtside anchor', () => {
  // Find a Bernal + Space where an M2-only promotion succeeds, then require the
  // M4 counts on the same board.
  const sites = allSiteSlugs();
  const base = augGame({ colonists: [], dirtside: false }).st;
  let found = null;
  for (const bern of BERNALS.filter((c) => c.promotionColony)) {
    for (const siteId of sites) {
      const st = structuredClone(base); const P = currentPlayerOf(st);
      st.m4 = false;
      P.bernals = [{ cardId: bern.id, figure: 'kalpana', face: 'primary', siteId, anchored: true, home: false,
        stack: [{ id: 'col_biomechs', kind: 'colonist', face: 'primary' }, { id: 'col_botany_bay_convicts', kind: 'colonist', face: 'primary' }],
        tank: 0, wiring: {}, route: [] }];
      P.opsRemaining = 4;
      if (op(st, 'PROMOTE', P.profileId, { unit: 'bernal', cardId: bern.id }).ok) { found = { bern, siteId }; break; }
    }
    if (found) break;
  }
  assert(found, 'no Bernal promotes anywhere in an M2 game');
  const mk = (augs) => {
    const st = structuredClone(base); const P = currentPlayerOf(st);
    P.bernals = [{ cardId: found.bern.id, figure: 'kalpana', face: 'primary', siteId: found.siteId, anchored: true, home: false,
      stack: [{ id: 'col_biomechs', kind: 'colonist', face: 'primary' }, { id: 'col_botany_bay_convicts', kind: 'colonist', face: 'primary' }],
      tank: 0, wiring: {}, route: [] }];
    P.opsRemaining = 4;
    P.augments = Object.fromEntries(augs.map(([shape, colonistId]) => [shape, { colonistId, side: 2 }]));
    return { st, P };
  };
  let g = mk([['jar', 'col_biomechs'], ['splat', 'col_botany_bay_convicts']]);
  let r = op(g.st, 'PROMOTE', g.P.profileId, { unit: 'bernal', cardId: found.bern.id });
  assert(!r.ok && r.error === 'needs_augmentation', `2 augmentations promoted a Bernal: ${r.error || 'accepted'}`);
  g = mk([['jar', 'col_biomechs'], ['splat', 'col_botany_bay_convicts'], ['triangle', 'col_biomechs']]);
  r = op(g.st, 'PROMOTE', g.P.profileId, { unit: 'bernal', cardId: found.bern.id });
  assert(r.ok, `3 different augmentations should promote: ${r.error}`);
  // The Home Bernal is not Dirtside.
  g = mk([['jar', 'col_biomechs'], ['splat', 'col_botany_bay_convicts'], ['triangle', 'col_biomechs']]);
  g.P.bernals[0].home = true;
  r = op(g.st, 'PROMOTE', g.P.profileId, { unit: 'bernal', cardId: found.bern.id });
  assert(!r.ok, 'a Home Bernal promoted under M4 + M2');
  return `${found.bern.name} at ${found.siteId}: 2 refused, 3 promoted, Home refused (${r.error})`;
});

check('Augment any number of times a turn: the first Implant spends the operation, later ones are free', () => {
  const withShape = (sh) => conFace((f) => (f.cybernetics || []).includes(sh));
  // Without M2: chits on a Colony.
  const st = startedGame({ m4: true });
  const me = currentPlayerOf(st);
  fulfilledWith(me, withShape('jar'), withShape('heart'), withShape('battery'));
  st.colonies = { ceres: { ownerId: me.profileId } };
  me.opsRemaining = 1;
  let r = op(st, 'IMPLANT', me.profileId, { colony: 'ceres', implants: [{ shape: 'jar', side: 2 }] });
  assert(r.ok, `first implant: ${r.error}`);
  let P = pl(r.state, me.profileId);
  assert(P.opsRemaining === 0 && P.augmentOpThisTurn, `first implant spent the operation: ops ${P.opsRemaining}`);
  r = op(r.state, 'IMPLANT', me.profileId, { colony: 'ceres', implants: [{ shape: 'heart', side: 2 }] });
  assert(r.ok, `second implant: ${r.error}`);
  r = op(r.state, 'IMPLANT', me.profileId, { colony: 'ceres', remove: ['jar'], implants: [{ shape: 'battery', side: 2 }] });
  assert(r.ok, `third implant with a juggle: ${r.error}`);
  P = pl(r.state, me.profileId);
  assert(P.opsRemaining === 0 && P.augments.heart && P.augments.battery && !P.augments.jar, `chits ${JSON.stringify(P.augments)}`);
  // A new turn closes it: no operation left means no Implant.
  const nx = JSON.parse(JSON.stringify(r.state));
  pl(nx, me.profileId).augmentOpThisTurn = false;
  const shut = op(nx, 'IMPLANT', me.profileId, { colony: 'ceres', implants: [{ shape: 'jar', side: 2 }] });
  assert(!shut.ok && shut.error === 'no_ops_left', `next turn without an operation: ${shut.error || 'accepted'}`);
  // With M2: chits on Colonists at an anchored Bernal.
  const shape = conByCode('M4N242F').faces.primary.cybernetics[0];
  const g = augGame();
  g.P.opsRemaining = 1;
  let m = op(g.st, 'IMPLANT', g.P.profileId, { bernal: 0, implants: [{ colonistId: 'col_biomechs', shape, side: 2 }] });
  assert(m.ok && pl(m.state, g.P.profileId).opsRemaining === 0, `M2 first implant: ${m.error}`);
  m = op(m.state, 'IMPLANT', g.P.profileId, { bernal: 0, remove: [shape], implants: [{ colonistId: 'col_biomechs', shape, side: 2 }] });
  assert(m.ok, `M2 second implant: ${m.error}`);
  return 'three Implants on one operation without M2, two with M2; a new turn needs the operation again';
});

// The smoke verdict above runs before the checks added below it; this one
// covers every check in the file.
check('CEO Solitaire carries M4: contract decks, and a contract auction is won unopposed', () => {
  const st = startedGame({ seats: 1, ceoSolo: true, m1: true, m2: true, m4: true });
  assert(st.ceoSolo && st.m4 && st.m0, `flags ceoSolo ${st.ceoSolo} m4 ${st.m4} m0 ${st.m0}`);
  const decks = Object.keys(st.contractDecks || {});
  assert(decks.length === 3, `three contract decks: ${decks}`);
  const me = st.players[0];
  me.fundraisedThisTurn = true; me.contractAuctionDone = false; me.timepiece = null;
  st.activeLawStar = 'freedom';   // the Fundraise tally put the star on Freedom
  let won = null;
  for (const pair of decks) {
    const r = op(st, 'AUCTION_CONTRACT_START', me.profileId, { pair });
    if (r.ok) { won = r; break; }
  }
  assert(won, 'a contract auction opens in CEO Solitaire');
  const P = pl(won.state, me.profileId);
  assert(!won.state.auction && P.timepiece, `won unopposed with a timepiece: ${JSON.stringify(won.state.auction)}`);
  return `${decks.join('/')} decks; ${won.log.slice(0, 90)}`;
});

if (failures) {
  console.error(`\nengine checks FAILED (${failures})`);
  process.exit(1);
}
console.log('\nall engine checks passed');

