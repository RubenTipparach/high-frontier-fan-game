// Bridge between a server game snapshot and the sandbox state modules.
//
// The sandbox UI renders entirely from the state modules (rocket.js,
// hand.js, discs.js, ...), so hydrating those modules from a server
// snapshot makes the classic map + panels show the live multiplayer
// game - no second renderer needed. This module is the one place that
// (a) maps site ids across the two worlds and (b) fans a snapshot out
// to the per-module hydrators.
//
// Site-id boundary: the server speaks data/sites.js slugs
// ("mercury_north_pole"); the classic planner map keys off its own node
// ids, with each matched site carrying a `serverId` (its sites.js id,
// stamped in planner-map.js). We translate site-keyed state here.
// Anything that doesn't translate (a server site with no matching
// planner node, or vice-versa) is dropped from the render rather than
// mis-placed; getUnmatchedServerSites() reports the gap for debugging.

import { hydrateRocket, setAqua } from './rocket.js';
import { hydrateHand } from './hand.js';
import { hydrateOutposts } from './stacks.js';
import { hydrateDiscs } from './discs.js';
import { hydrateFactories } from './factories.js';
import { hydrateGlory } from './glory.js';
import { hydrateDecks } from './decks.js';
import { setSirenOriginIds, setSirenRadZeroIds, setSirenPromotionRule } from './card-ui.js';
import { COLONISTS_BY_ID } from '../../data/colonists.js';
import { isMySiren } from './online-mode.js';
import { hydrateLeo } from './leo-stack.js';
import { hydrateClock } from './turn-clock.js';

// Build wire-id <-> planner-node-id maps from loaded planner data. The
// wire id is the node's id2 - the makeRefId slug derived from the shared
// mission-planner data, IDENTICAL to the slug the server's planner-graph
// keys on. Every node has one (sites AND lagrange / burn / hohmann / rad
// waypoints), so the rocket can move to and park at any of them. (id2,
// not serverId: the server's one id space is the planner slug, with
// data/sites.js layered on as metadata looked up by that slug.)
export function buildIdMaps(mapData) {
  const serverToPlanner = new Map();
  const plannerToServer = new Map();
  for (const s of (mapData && mapData.sites) || []) {
    const wire = s.id2;
    if (!wire) continue;
    if (!serverToPlanner.has(wire)) serverToPlanner.set(wire, s.id);
    plannerToServer.set(s.id, wire);
  }
  return { serverToPlanner, plannerToServer };
}

// planner node id -> server slug (for outgoing op payloads).
export function toServerId(maps, plannerId) {
  if (!maps || plannerId == null) return null;
  return maps.plannerToServer.get(plannerId) || null;
}

// server slug -> planner node id (for placing things on the map).
export function toPlannerId(maps, serverId) {
  if (!maps || serverId == null) return null;
  return maps.serverToPlanner.get(serverId) || null;
}

// Server site ids that have no planner node to render on (name-match
// gaps). Useful to log once so missing markers are explainable.
export function getUnmatchedServerSites(maps, snapshot) {
  if (!maps || !snapshot) return [];
  const ids = new Set();
  for (const k of Object.keys(snapshot.discs || {})) ids.add(k);
  for (const k of Object.keys(snapshot.factories || {})) ids.add(k);
  for (const k of Object.keys(snapshot.colonies || {})) ids.add(k);
  for (const p of snapshot.players || []) {
    if (p.rocket && p.rocket.siteId) ids.add(p.rocket.siteId);
  }
  return [...ids].filter((id) => !maps.serverToPlanner.has(id));
}

// Re-key a {[serverSiteId]: value} map onto planner node ids, dropping
// entries whose site has no planner node.
function rekeyToPlanner(maps, obj) {
  const out = {};
  for (const [serverId, val] of Object.entries(obj || {})) {
    const pid = maps.serverToPlanner.get(serverId);
    if (pid != null) out[pid] = val;
  }
  return out;
}

// Hydrate every sandbox module from one server snapshot, for player
// `myId`. Returns the planner-node id the player's rocket sits on, or
// null (render at LEO) when the server site has no planner node.
export function hydrateFromSnapshot(snapshot, myId, maps) {
  if (!snapshot) return null;
  const me = (snapshot.players || []).find((p) => p.profileId === myId);
  // Personal state (rocket / hand / outposts / glory / clock / LEO).
  // For a spectator (myId not in the roster) every personal hydrator
  // gets an empty payload so the side panels read "no rocket" /
  // "no hand" etc. instead of carrying stale solo state. The shared
  // board state still hydrates below so the spectator sees the
  // live map.
  const r = (me && me.rocket) || {};
  hydrateRocket({
    stack: r.stack || [],
    activeThrusterId: r.activeThrusterId || null,
    activeProspectorId: r.activeProspectorId || null,
    tank: Math.max(0, Math.round((Number(r.tank) || 0) * 1e6) / 1e6),
    // Carry every non-water grade through: dirt (grey) AND isotope (gold, a GW
    // thruster's fuel). Collapsing isotope to water here was why a tank kept
    // reading as blue water after an Isotope Refuel. rocket.js#normGrade also
    // normalises, but pass the real value so it lands.
    tankGrade: (r.tankGrade === 'dirt' || r.tankGrade === 'isotope') ? r.tankGrade : 'water',
    afterburnEngaged: !!r.afterburnEngaged,
    wiring: (r.wiring && typeof r.wiring === 'object') ? r.wiring : {},
    groups: Array.isArray(r.groups) ? r.groups : [],
  });
  setAqua(me ? (me.aqua | 0) : 0);
  // M4: contracts are Hand cards too (4B3h), on the side they were won on.
  const cMeta = (me && me.contractMeta) || {};
  hydrateHand((me && me.hand) || [], (snapshot.m4 && me && Array.isArray(me.contractHand))
    ? me.contractHand.map((id) => ({
      id, side: (cMeta[id] && cMeta[id].side) || 'blue', default: !!(cMeta[id] && cMeta[id].default),
      // Carried so the hand repaints when a fee falls due or Anarchy starts / ends.
      late: !!(me.timepiece && me.timepiece.contractId === id && me.timepiece.deadbeat),
      anarchy: !!(snapshot.anarchy || snapshot.war),
    }))
    : []);

  // Outposts are keyed by letter; translate the site each one sits on.
  const outposts = {};
  for (const [letter, op] of Object.entries((me && me.outposts) || {})) {
    const siteId = op && op.siteId;
    outposts[letter] = {
      ...op,
      siteId: (siteId && maps.serverToPlanner.get(siteId)) || siteId || null,
    };
  }
  hydrateOutposts(outposts);

  hydrateGlory((me && me.glory) || {});
  const allPlayers = Array.isArray(snapshot.players) ? snapshot.players : [];
  const firstP = allPlayers[snapshot.firstPlayerIndex || 0];
  hydrateClock({
    turn: snapshot.turn | 0,
    round: snapshot.round || 1,
    maxRounds: snapshot.maxRounds || null,
    lastEvent: snapshot.lastEvent || null,
    opsRemaining: me ? (me.opsRemaining | 0) : 0,
    movesRemaining: me ? (me.movesRemaining | 0) : 0,
    discardsRemaining: me ? (me.discardsRemaining | 0) : 0,
    firstPlayerColor: (firstP && firstP.color) || null,
    ceoSolo: !!snapshot.ceoSolo,
  });

  // V9 Sirens, "Diamonds Aren't Forever": which cards currently READ as rad-hard 0
// on their face. Two different keys, matching the engine's effectiveRadHardness:
//
//   - CREW have no queue - a player's crew are their own faction's - so a crew
//     card is Sirenian when its OWNER is. Every seated Siren's crew card counts,
//     not just my own, so an opponent's card reads the same on my screen.
//   - COLONISTS are Sirenian by PROVENANCE ("Colonists from the Siren queue"),
//     so a traded one keeps the 0 in an Earthling's stack. Robots are excluded:
//     the rule covers Crew and Colonists, and a robot is hardware.
//
// Empty in every game without a species split, so nothing is marked.
function sirenRadZeroIds(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.sirenOrigin)) return [];
  const out = [];
  for (const p of (snapshot.players || [])) {
    if (p && p.species === 'siren' && p.faction && p.faction.cardId) out.push(p.faction.cardId);
  }
  for (const id of snapshot.sirenOrigin) {
    const col = COLONISTS_BY_ID[id];
    if (col && col.colonistKind === 'Human') out.push(id);
  }
  return out;
}

// Shared, site-keyed board state -> re-key onto planner ids. This
  // is the live map every player + spectator sees.
  hydrateDiscs(rekeyToPlanner(maps, snapshot.discs));
  hydrateFactories(
    rekeyToPlanner(maps, snapshot.factories),
    rekeyToPlanner(maps, snapshot.colonies),
  );
  // V9 Sirens: hydrate MY OWN library. With the libraries split the server sends
  // both halves (the Siren half under sirenDecks), and everything that reads the
  // local decks store rather than the snapshot - the Patent Market pane, the
  // auction's next-up and bonus-support previews, CEO take pricing - would
  // otherwise show a Siren the Earthling deck they cannot draw from.
  hydrateDecks((snapshot.sirenDecks && isMySiren()) ? snapshot.sirenDecks : (snapshot.decks || {}));
  // Card PROVENANCE, not ownership: every card the Siren library / queue dealt
  // out carries the aqua Sirenian edge for the rest of the game, in whoever's
  // hands it ends up. One registry feeds every renderCard call site.
  setSirenOriginIds(snapshot.sirenOrigin || []);
  setSirenRadZeroIds(sirenRadZeroIds(snapshot));
  setSirenPromotionRule(!!snapshot.sirens && isMySiren());
  // LEO Stack: server carries a flat per-player slot array
  // (state.js#freshPlayer.leo). Spectators see no LEO stack (no
  // player slot of their own).
  hydrateLeo((me && me.leo) || []);

  return (me && r.siteId && maps.serverToPlanner.get(r.siteId)) || null;
}
