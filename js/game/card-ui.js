// Game-style card renderer. Builds a DOM element for any of the
// component cards (patents, crew) that follows the published
// HF4 card silhouette: name bar, stats box (mass + rad), spectral
// hex, content area (thrust visualization for thrusters, type-
// specific for everything else), requirement icons, blurb.
//
// Cards are double-sided. The active face is stored as a data
// attribute on the root node; flipping just toggles it. Radiator
// secondaries render rotated 180° so the "stowed" face reads
// upside-down when installed.

import { renderContractCard } from './contract-card.js';
import { augmentSideSvg, augmentSideTip } from './augment-sides.js';
import { supportIconSvg, thermBadgeSvg, hasSupportIcon, typeIconSvg, pacmanSvg } from './support-icons.js';
import { toLayoutPx } from '../ui-scale.js';
import { assetUrl } from '../base.js';

// Radiator boost-side memory. The host app (browse.js) registers a hook so a
// player who flips a radiator's Light/Heavy toggle WHILE IT IS IN HAND has that
// choice remembered as the boost default - that is what you would do at the
// table: flip the card to the side you want before you launch it. get(cardId)
// seeds the initial deployed side when the caller passed no explicit radSide;
// set(cardId, side) fires on every in-view toggle and the hook decides whether
// to persist (it only remembers cards actually in the player's hand).
let _radBoostSideHook = null;
export function setRadBoostSideHook(hook) { _radBoostSideHook = hook || null; }
// M4 augmentation chits on a Crew card: hook(cardId) -> [[shape, side], ...]
// (set by browse.js from the game; null off M4). The chits are drawn as part of
// the card, clipped to its right edge, so they travel with it everywhere.
let _augChitHook = null;
export function setAugChitHook(hook) { _augChitHook = hook || null; }

// M2 colonist card art (scripts/gen-colonist-art.mjs -> assets/colonists/).
// Each colonist has a front (White face) + back (Purple/promoted face) SVG
// that paints as the card-body's background; the CSS in css/cards.css makes
// the body content transparent + outlines the front text so it reads over
// the art. Only the 18 shipped colonists have art, so a card with no asset
// simply keeps its plain body (the guard below reads a manifest set).
import { COLONIST_ART_IDS } from '../../data/colonist-art.js';
import { colonistMarksHtml } from './colonist-marks.js';
import { crewMarksHtml } from './crew-marks.js';
import { CREW_BY_ID, crewGroundSide } from '../../data/crew.js';
// Patent card art (thrusters first; scripts/fetch-card-art.py -> assets/cards/).
// A plain background picture behind the card body, nothing else: the card
// layout is untouched (unlike the colonist .has-art recipe, which docks the
// thrust triangle). Only approved entries render; a preview harness can set
// globalThis.HF_CARD_ART_PREVIEW = true to see pending art.
import { CARD_ART } from '../../data/card-art.js';
// Battery saver draws each SVG card art from a pre-rendered WebP texture
// (scripts/rasterize-card-art.mjs) instead: the SVGs carry blur and grain
// filters the browser re-runs every time a card is drawn.
import { CARD_ART_TEXTURES } from '../../data/card-art-textures.js';
import { isBatterySave, onBatterySaveChange } from '../prefs.js';

// The url() for a piece of card art: its texture under Battery saver (when one
// was rendered), otherwise the SVG itself.
function cardArtUrl(src) {
  const tex = isBatterySave() && CARD_ART_TEXTURES[src];
  return `url("${assetUrl(tex || src)}")`;
}
// Paint card art onto an element and remember its source, so flipping Battery
// saver can repaint cards already on screen (below) without re-rendering them.
function setCardArt(el, src) {
  el.dataset.artSrc = src;
  el.style.backgroundImage = cardArtUrl(src);
}
onBatterySaveChange(() => {
  try {
    for (const el of document.querySelectorAll('[data-art-src]')) {
      el.style.backgroundImage = cardArtUrl(el.dataset.artSrc);
    }
  } catch { /* no document (non-browser) */ }
});

// Spectral type -> { glyph, fill, ink }. Used for the per-card
// spectral hex. Falls back to 'unknown' for anything unmapped.
const SPECTRAL_STYLE = {
  C: { glyph: 'C', fill: '#1f2937', ink: '#e5e7eb' },  // carbonaceous
  S: { glyph: 'S', fill: '#fbbf24', ink: '#1f2937' },  // silicate
  M: { glyph: 'M', fill: '#9ca3af', ink: '#0c0a16' },  // metallic
  V: { glyph: 'V', fill: '#f97316', ink: '#0c0a16' },  // basaltic / volcanic
  B: { glyph: 'B', fill: '#60a5fa', ink: '#0c0a16' },  // alkaline
  D: { glyph: 'D', fill: '#67e8f9', ink: '#0c0a16' },  // icy / cometary
  H: { glyph: 'H', fill: '#0ea5e9', ink: '#f0f9ff' },  // hydrous (matches map + industrialize badge)
  Any: { glyph: 'any', fill: '#6b7280', ink: '#f3f4fa' },  // freighters: works at any spectral type
  unknown: { glyph: '?', fill: '#475569', ink: '#e5e7eb' },
};
const SPECTRAL_LABEL = {
  C: 'Carbonaceous',
  S: 'Silicate',
  M: 'Metallic',
  V: 'Basaltic / volcanic',
  B: 'Alkaline',
  D: 'Icy / cometary',
  H: 'Hydrous',
  Any: 'Any spectral type',
  unknown: 'Unknown',
};

// Requirement-kind -> { glyph, label }. Each entry describes the
// icon shown in the requirement row on a card. count is rendered
// next to the glyph (1 -> bare icon; >1 -> icon + "×N").
// Which card type supplies each requirement kind. Chips for a
// support requirement get the same accent colour as that card
// type's typebar, so a player sees at a glance "this thruster
// needs a purple-card (reactor) in the stack" without reading
// labels. Kinds that aren't supplied by a card type fall
// through to a neutral grey chip.
export const REQ_SUPPLIER_TYPE = {
  'reactor-fission':    'reactor',
  'reactor-fusion':     'reactor',
  'reactor-antimatter': 'reactor',
  'reactor-any':        'reactor',
  'gen-radioisotope':   'generator',
  'gen-electric':       'generator',
  'pulse-generator':    'reactor',
  'thermostat':         'radiator',
  'crew-quarters':      'robonaut',
};

export const REQUIREMENT_VIS = {
  // Power-source supports. These are the ONLY columns under the
  // spreadsheet's "Support Requirements" banner - operational
  // flags like Solar, Push, ISRU, Air Eater are card properties
  // (rendered separately as badges) rather than stack supports.
  'reactor-fission':    { glyph: 'X',  label: 'Exotic reactor'         },
  'reactor-fusion':     { glyph: '∿',  label: 'Flux reactor'           },
  'reactor-antimatter': { glyph: '💣', label: 'Bomb reactor'           },
  'reactor-any':        { glyph: '⚛', label: 'Any reactor'             },
  'gen-radioisotope':   { glyph: '⟛', label: 'Pulse generator'        },
  'gen-electric':       { glyph: 'e',  label: 'Electric generator'     },
  // Legacy / hand-written supports retained so older data still
  // loads cleanly.
  'pulse-generator':    { glyph: '⚡', label: 'Pulse generator'         },
  'thermostat':         { glyph: '🌡️', label: 'Radiator therms'         },
  'crew-quarters':      { glyph: '👤', label: 'Crew quarters'          },
  'sail':               { glyph: '⛵', label: 'Sail rigging'           },
  'spin-grav':          { glyph: '💃', label: 'Spin gravity'           },
};

// Pick a readable ink (#0c0a16 vs #fff) for text laid over a hex
// fill, from the fill's perceived luminance.
function readableInk(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return '#0c0a16';
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return lum > 0.6 ? '#0c0a16' : '#ffffff';
}

// V9 Sirens: which library a card came out of is a property of the CARD, for
// the whole game. A Siren patent handed to an Earthling by Technology Trade is
// still Sirenian, so it keeps its aqua edge wherever it is drawn - in a hand, a
// stack, the market, an auction lot, the browse catalog. Held here rather than
// passed per call site so EVERY render picks it up from one place; the server's
// state.sirenOrigin is the record, hydrated on each snapshot. Empty in every
// game without a split, so nothing is marked.
let _sirenOriginIds = new Set();
export function setSirenOriginIds(ids) {
  _sirenOriginIds = new Set((Array.isArray(ids) ? ids : []).map(String));
}
export function isSirenOriginCard(cardId) {
  return cardId != null && _sirenOriginIds.has(String(cardId));
}

// V9 Sirens, "Diamonds Aren't Forever": Sirenian Crew and Colonists are
// CONSIDERED rad-hard 0. The card DATA is never rewritten (it comes from the
// spreadsheet), so the card keeps printing its own number and the override is
// shown beside it - the printed value struck through, the effective 0 in the
// Sirens cyan. Which cards those are is a game read (a Siren player's crew, a
// colonist out of the Siren queue), so the game side computes the set and this
// module only draws it. Empty in every game without the variant.
let _sirenRadZeroIds = new Set();
export function setSirenRadZeroIds(ids) {
  _sirenRadZeroIds = new Set((Array.isArray(ids) ? ids : []).map(String));
}
export function isSirenRadZero(cardId) {
  return cardId != null && _sirenRadZeroIds.has(String(cardId));
}
// The Sirens' mark: a MERMAID, on anything Sirenian - a Siren's Crew, a colonist
// out of the Siren queue. Not the wave, which already means Submarine on this
// map. Sits in the card's corner so it reads at a glance in a hand or a stack
// without covering a stat, and rides the card frame (not a face) so it survives
// a flip.
const SIREN_GLYPH = '\u{1F9DC}';
function addSirenMark(el, cardId) {
  // PEOPLE only: a Siren's Crew and non-robot Colonists (user 2026-07-29). A
  // patent out of the Siren library is Sirenian STOCK, not a Siren - it keeps
  // the aqua border that marks its provenance, but a mermaid on a thruster
  // would read as "this card is a Siren", which it is not. isSirenRadZero is
  // exactly that set already: crew by owner, colonists by queue, robots out.
  if (!isSirenRadZero(cardId)) return;
  const mark = document.createElement('span');
  mark.className = 'card-siren-mark';
  mark.textContent = SIREN_GLYPH;
  mark.title = 'Sirenian';
  el.appendChild(mark);
}

// Fill a `.r` RAD slot, applying the Sirens override when it applies.
function fillRadStat(el, printed, cardId) {
  const shown = printed != null ? printed : '-';
  if (!isSirenRadZero(cardId)) { el.textContent = shown; return; }
  el.textContent = '';
  el.classList.add('rad-siren-zero');
  const was = document.createElement('s');
  was.className = 'rad-printed';
  was.textContent = shown;
  const now = document.createElement('span');
  now.className = 'rad-now';
  now.textContent = '0';
  now.title = "Sirens are considered rad-hard 0 (Diamonds Aren't Forever) - the printed value does not apply.";
  el.append(was, now);
}

// The M4 augmentation chits a Crew card (or, with M2, a Colonist) carries,
// clipped to its right edge.
// Hover fades a chit to half so the card shows through, and the tip says what
// that side does (owner 2026-11-18).
function addAugChits(el, card) {
  if (!_augChitHook) return;
  const chits = _augChitHook(card.srcId || card.id) || [];
  if (!chits.length) return;
  const box = document.createElement('div');
  box.className = 'card-aug-chits';
  box.innerHTML = chits.map(([shape, side]) => {
    const tip = augmentSideTip(shape, side);
    return `<span class="card-aug-chit" data-tip="${tip.replace(/"/g, '&quot;')}">${augmentSideSvg(shape, side, { size: 40, title: false })}</span>`;
  }).join('');
  el.appendChild(box);
}
export function renderCard(card, { type, supplied, onSupportClick, face, radSide, privilegeDisabled, crewPreview } = {}) {
  // M4: a contract card draws in its own layout, on the side it rides on (the
  // secondary face is the gold side, 4B1b).
  if (card && card.type === 'contract') {
    const side = face === 'secondary' ? 'gold' : (card.exodus ? 'exodus' : 'blue');
    const el = renderContractCard(card.id, side);
    if (el) return el;
  }
  const _crewOpts = { onSupportClick, privilegeDisabled };
  const kind = type || (card.faces && card.faces.primary && card.faces.primary.role ? 'crew' : 'patent');
  const el = document.createElement('div');
  // type-<card.type> on every patent; a colonist keeps type-colonist however it
  // was drawn (its text-over-art backing hangs off it).
  el.className = `card kind-${kind}` + (kind === 'patent' || card.type === 'colonist' ? ` type-${card.type}` : '')
    // A ROBOTIC colonist is only obtained by ET Production, so (like a freighter /
    // TW thruster) its WORKING front is a BLACK card, not the white-Human face.
    + (card.type === 'colonist' && card.colonistKind === 'Robot' ? ' colonist-robot' : '')
    // Sirenian by PROVENANCE (a card the Siren library dealt) or by OWNER (a
    // Siren's crew, which has no queue to come from). Either way it wears the
    // Sirens' aqua border and the mermaid.
    + ((isSirenOriginCard(card.srcId || card.id) || isSirenRadZero(card.srcId || card.id))
        ? ' siren-origin' : '');
  // Stamp the physical card id (crew faces are a projection of one
  // physical card via srcId) so callers can find a rendered card on the
  // map - e.g. the multiplayer transfer drift-in animation keys off it.
  el.dataset.cardId = card.srcId || card.id;
  // Default to the primary face, but honor an explicit secondary
  // request (e.g. an ET-Produced card lands Black-Side-up) so the
  // card opens showing its black face instead of needing a manual
  // flip. Only meaningful when a secondary face actually exists.
  el.dataset.side = (face === 'secondary' && card.faces && card.faces.secondary)
    ? 'secondary' : 'primary';
  if (card.flipOrientation === 'rotated180') el.classList.add('flip-rotates');
  // Crew cards carry a faction band colour (the player-colour
  // slot). Expose it (+ a readable ink colour derived from its
  // luminance) as CSS variables so the typebar + frame can tint
  // to match the printed card without illegible text.
  if (kind === 'crew' && card.color) {
    el.style.setProperty('--crew-color', card.color);
    el.style.setProperty('--crew-ink', readableInk(card.color));
  }

  const inner = document.createElement('div');
  inner.className = 'card-inner';

  // Crew is single-faced in play: each faction face is its own
  // crew member, and the player committed to ONE. Render just the
  // chosen face (defaults to primary). A crew card with one Ground Crew side
  // (Promo Pack 3) CAN flip in play, so with crewPreview it gets both faces and
  // the ordinary Flip button; its other side is labelled with what it needs.
  if (kind === 'crew') {
    const crewId = card.srcId || card.id;
    const showSide = (card.srcId ? card.face : face) === 'secondary' ? 'secondary' : 'primary';
    const ground = crewPreview && crewGroundSide(crewId);
    if (ground) {
      el.dataset.side = showSide;
      for (const side of ['primary', 'secondary']) {
        const faceEl = buildFace(CREW_BY_ID[crewId], side, kind, supplied,
          side === showSide ? _crewOpts : { onSupportClick });
        if (side !== ground) {
          const need = document.createElement('p');
          need.className = 'card-home-bernal';
          need.textContent = 'Needs Home Bernal anchored';
          faceEl.querySelector('.card-bonus').before(need);
        }
        inner.appendChild(faceEl);
      }
      el.appendChild(flipButton(el));
    } else {
      const only = (face === 'secondary' && card.faces && card.faces.secondary) ? 'secondary' : 'primary';
      el.dataset.side = only;
      inner.appendChild(buildFace(card, only, kind, supplied, _crewOpts));
    }
    el.prepend(inner);
    addAugChits(el, card);
    addSirenMark(el, card.srcId || card.id);
    attachTipsTo(el);
    return el;
  }

  // Fuel cargo card (house rule): a movable canister of tank fuel (water OR
  // isofuel). Single-faced, custom render - a droplet glyph, the amount it
  // holds, and its mass (= the fuel). No flip, no supports.
  if (kind === 'fuel') {
    const g = card.grade === 'isotope' ? 'isotope' : 'water';
    el.classList.add('card-fuel', 'is-' + g);
    el.dataset.side = 'primary';
    const faceEl = document.createElement('div');
    faceEl.className = 'card-face card-face-fuel';
    // Isotope cargo carries a SPECTRAL type (its GW/TW engine's) that can't mix
    // with a different spectral - name it on the bar so the player sees which
    // engine it fuels.
    const spec = g === 'isotope' ? escapeText(String(card.spectral || card.spectralType || 'C')) : '';
    const barLabel = g === 'isotope' ? `🟡 ISOTOPE (${spec})` : '💧 WATER';
    faceEl.innerHTML = `
      <div class="card-fuel-bar">${barLabel} FUEL</div>
      <div class="card-fuel-amt">${card.amount | 0}</div>
      <div class="card-fuel-sub">${g === 'isotope' ? `spectral ${spec} · ` : ''}fuel cargo · ${card.amount | 0} mass</div>`;
    inner.appendChild(faceEl);
    el.appendChild(inner);
    attachTipsTo(el);
    return el;
  }

  // Both faces live inside a single .card-inner that rotates as
  // one rigid 3D body. Each face uses backface-visibility:hidden,
  // so only the side facing the viewer is painted.
  inner.appendChild(buildFace(card, 'primary', kind, supplied, { onSupportClick }));
  if (card.faces && card.faces.secondary) {
    inner.appendChild(buildFace(card, 'secondary', kind, supplied, { onSupportClick }));
  }
  el.appendChild(inner);

  if (card.faces && card.faces.secondary) {
    el.appendChild(flipButton(el));
  }

  // Radiators carry TWO stat sets per face - Light Side
  // (upright) and Heavy Side (rotated 180°). The rotate button
  // toggles a data-rotated attribute that drives both the
  // CSS rotation transform and the Light↔Heavy stat swap. Only
  // emitted for cards flagged `rotatable: true` (radiators).
  // Radiators carry a data-rotated attribute on the root so the
  // CSS rotation transform + Light↔Heavy active-side dimming
  // still works. The dedicated rotate (↻) button was removed -
  // the Light(N) / Heavy(N) labels under each half's name now
  // act as the side toggle (see buildRadiatorFace).
  // Open the radiator on its DEPLOYED side: data-rotated='1' brings the heavy
  // side upright (active), '0' the light side. Callers rendering a STACK slot
  // pass radSide (default heavy = max cooling, matching the boost + the server);
  // a bare catalog/auction preview passes nothing and keeps the light-up
  // default. Without this a heavy-deployed radiator rendered light-side-up
  // everywhere (LEO / rocket stack / outpost).
  if (card.rotatable) {
    // Seed the deployed side. An explicit radSide (a locked stack slot) wins;
    // otherwise fall back to the player's remembered in-hand flip for this card,
    // so a radiator flipped to Heavy in hand keeps reading Heavy everywhere.
    let initSide = radSide;
    if (initSide == null && _radBoostSideHook && typeof _radBoostSideHook.get === 'function') {
      initSide = _radBoostSideHook.get(card.id) || undefined;
    }
    el.dataset.rotated = (initSide === 'heavy') ? '1' : '0';
  }

  // With M2 an augmentation chit rides a Colonist (4C4): draw it there too.
  if (card.type === 'colonist') addAugChits(el, card);
  addSirenMark(el, card.srcId || card.id);
  attachTipsTo(el);
  return el;
}

// The Flip button: turns the whole card over in place.
function flipButton(el) {
  const flip = document.createElement('button');
  flip.type = 'button';
  flip.className = 'card-flip';
  flip.textContent = 'Flip';
  flip.addEventListener('click', () => {
    el.dataset.side = el.dataset.side === 'primary' ? 'secondary' : 'primary';
  });
  return flip;
}

function buildFace(card, sideName, kind, supplied, opts = {}) {
  const face = document.createElement('div');
  face.className = 'card-face';
  face.dataset.face = sideName;

  // Radiators print as mirror-symmetric two-headed cards: each
  // face is really two complete mini-cards stacked, one for the
  // Light Side (upright) and one for the Heavy Side (upside-down
  // so it reads correctly when the whole card is physically
  // flipped 180°). Both halves carry their OWN typebar - and
  // the typebar's leading glyph row is one 🌡 per Therm of THAT
  // side - their own mass + rad-hardness stats, and a name
  // label. The inactive half (driven by data-rotated on the
  // card root) is dimmed.
  if (card.type === 'radiator') {
    const radFace = buildRadiatorFace(card, sideName);
    // Radiator art sits in the open band between the two half-cards (css
    // .is-radiator.has-bg-art). The whole card spins 180 degrees to its heavy
    // side, so the art is drawn to read either way up.
    const radArt = CARD_ART[card.id] && CARD_ART[card.id][sideName];
    if (radArt && (radArt.approved || globalThis.HF_CARD_ART_PREVIEW)) {
      setCardArt(radFace, radArt.src);
      radFace.classList.add('has-bg-art');
    }
    return radFace;
  }

  // Crew faces are functionally independent: each face is a
  // complete crew record. Keep the layout simple (header, bonus,
  // blurb, mass/rad/spectral footer).
  if (kind === 'crew') {
    const c = card.faces[sideName];
    // The crew member's NAME lives in the typebar (it's obviously a crew card,
    // so "CREW" was redundant and left a gap above the name). The body then
    // opens straight on the faction/role line.
    face.innerHTML = `
      <div class="card-typebar crew-name-bar"></div>
      <div class="card-statbox">
        <span><strong class="m"></strong> MASS</span>
        <span><strong class="r"></strong> RAD</span>
        <span class="crew-isru"></span>
      </div>
      <div class="card-body">
        <p class="card-role"></p>
        <p class="card-priv-disabled" hidden></p>
        <p class="card-bonus"></p>
        <p class="card-blurb"></p>
      </div>
      <div class="crew-thrust"></div>
    `;
    const nameBar = face.querySelector('.crew-name-bar');
    nameBar.textContent = c.name || '';
    // Ground Crew / Memory icons at the right end of the name bar.
    const marks = crewMarksHtml(card.srcId || card.id, card.srcId && card.face ? card.face : sideName);
    if (marks) {
      nameBar.classList.add('has-marks');
      nameBar.insertAdjacentHTML('beforeend', marks);
    }
    face.querySelector('.card-role').textContent = c.role || '';
    // Faction-privilege-disabled label: a red banner ABOVE the ability text (not
    // overlapping it) when the caller says this faction's privilege is currently
    // off. reason explains why (e.g. suspended during Anarchy, or anchor your
    // Home Bernal). Only meaningful on a face that carries a privilege (bonus).
    if (opts.privilegeDisabled && c.bonus) {
      const pd = face.querySelector('.card-priv-disabled');
      pd.hidden = false;
      pd.textContent = typeof opts.privilegeDisabled === 'string'
        ? `⚠ Privilege disabled - ${opts.privilegeDisabled}`
        : '⚠ Privilege disabled';
    }
    face.querySelector('.card-bonus').textContent = c.bonus || '';
    face.querySelector('.card-blurb').textContent = c.blurb || '';
    face.querySelector('.m').textContent = c.mass != null ? c.mass : '-';
    fillRadStat(face.querySelector('.r'), c.radHardness, card.srcId || card.id);
    // Crews have NO spectral type. The third stat cell instead
    // shows the prospector kind icon + ISRU rating (the same
    // missile / raygun / buggy badge a robonaut uses) when the
    // face carries one.
    const isruCell = face.querySelector('.crew-isru');
    if (isruCell && c.isru != null) {
      const pk = (c.prospector === 'raygun' || c.prospector === 'missile')
        ? c.prospector : 'buggy';
      const icon = supportIconSvg(pk, { size: 21 }) || '';
      isruCell.innerHTML = `${icon}${escapeText(String(c.isru))}`;
    }
    // Thrust triangle. Crew that double as a thruster carry a
    // { thrust, fuelPerBurn, afterburn, dirt } block; render it
    // with the same thrustVisual the patent thrusters use, via
    // a synthetic face that maps the crew field names onto what
    // thrustVisual expects (fuel = fuelPerBurn; fuelType drives
    // the 💧 vs 🪨 droplet for dirt thrusters). Lander faces
    // (thruster == null, e.g. Shimizu) get no triangle + a
    // "lander" note.
    const thrustHost = face.querySelector('.crew-thrust');
    if (thrustHost) {
      if (c.thruster) {
        const t = c.thruster;
        const synthetic = {
          thrust: t.thrust,
          fuel: t.fuelPerBurn,
          afterburn: t.afterburn || false,
          fuelType: t.dirt ? 'Dirt' : 'Water',
        };
        thrustHost.appendChild(thrustVisual(card, synthetic));
        if (t.name) {
          const rk = document.createElement('p');
          rk.className = 'crew-rocket';
          rk.textContent = t.dirt ? `${t.name} (dirt)` : t.name;
          thrustHost.appendChild(rk);
        }
      } else {
        const note = document.createElement('p');
        note.className = 'crew-rocket muted';
        note.textContent = 'Lander (no thruster)';
        thrustHost.appendChild(note);
      }
    }
    // Crew background art: the faction's launcher on its home pad, painted
    // behind the whole face below the name bar (both crew faces are cream).
    // Same approval gate as the patent decks (data/card-art.js).
    // The Library and the crew picker render single-face projections
    // (data/crew.js#CREW_FACES: id "<card>__<face>", the face itself stored
    // as faces.primary), so look the art up by the physical card + real face.
    const artId = card.srcId || card.id;
    const artSide = card.srcId && card.face ? card.face : sideName;
    const crewArt = CARD_ART[artId] && CARD_ART[artId][artSide];
    if (crewArt && (crewArt.approved || globalThis.HF_CARD_ART_PREVIEW)) {
      setCardArt(face, crewArt.src);
      face.classList.add('has-bg-art', 'is-crew-art');
    }
    return face;
  }

  // Show the thrust triangle on any card whose CURRENT face carries a thrust
  // value - that includes Missile-type robonauts (the spreadsheet gives them
  // their own Thrust / Fuel / Afterburn under the "Thruster" banner), GW
  // Thrusters, and cards that only gain thrust on their BLACK side (Rock
  // Splitter flips to MagBeam, thrust 4). Read the per-FACE thrust, not the
  // card-level (primary) value, so a black-side-only thruster still draws its
  // triangle on the face that actually has the thrust.
  const faceData = (card.faces && card.faces[sideName]) || {};
  // Read THIS face's own thrust. Do NOT fall back to the card-level (primary)
  // thrust for a two-faced card: a no-thrust secondary face (e.g. the buggy
  // "Nanobot" back of the missile robonaut MET Steamer) would otherwise borrow
  // the primary's thrust and wrongly draw a thrust triangle, making it look
  // like a selectable thruster when its installed face carries no thrust at all.
  // Single-faced cards (no `card.faces`) still use the card-level value.
  const faceThrust = faceData.thrust != null ? faceData.thrust
    : (card.faces ? null : card.thrust);
  const isThruster = card.type === 'thruster' || faceThrust != null;
  face.innerHTML = `
    <div class="card-typebar"></div>
    <div class="card-name-row"><span class="card-name"></span></div>
    <div class="card-statbox">
      <span data-tip="Mass: wet mass this card adds to your ship stack. Heavier stacks need more thrust to move.">
        <strong class="m"></strong> MASS</span>
      <span data-tip="Rad-hardness: how well this card resists radiation. Lower values degrade faster near radiation hazards.">
        <strong class="r"></strong> RAD</span>
      <span class="card-spectral"></span>
    </div>
    <div class="card-body">
      ${isThruster ? '<div class="card-thrust"></div>' : '<div class="card-thrust-mod"></div>'}
      <div class="card-properties"></div>
      <ul class="card-stats"></ul>
      <div class="card-supports">
        <div class="card-supports-label">Supports</div>
        <div class="card-requires"></div>
      </div>
      <p class="card-blurb"></p>
    </div>
    <div class="card-footer"></div>
  `;
  // Typebar icon strategy: for cards that SUPPLY support chips
  // (reactors, generators, radiators) show the actual chip
  // glyphs this card supplies - so the player can immediately
  // see which chip-slots on a thruster this card satisfies.
  // For cards that don't supply chips (thrusters, refineries,
  // robonauts) we fall back to the card-type icon.
  const tbar = face.querySelector('.card-typebar');
  // "reactor-any" is a matching tag on every reactor's supplies, not a chip of
  // its own, so it never draws in the header.
  const supplies = (faceData.supplies || card.supplies || []).filter((k) => k !== 'reactor-any');
  // The leading glyph row uses the custom support icons (reactor squares /
  // generator circles / therm badge / robonaut prospector squares), falling
  // back to the text glyph or a generic type emoji only where no icon exists.
  const iconFor = (k) => (k === 'thermostat')
    ? thermBadgeSvg(1, { size: 22 })
    : (supportIconSvg(k, { size: 22 }) || `<em>${(REQUIREMENT_VIS[k] || {}).glyph || ''}</em>`);
  const supplyGlyphs = supplies.map(iconFor).filter(Boolean).join('');
  // Robonauts ARE their prospector role - show the missile / raygun / buggy
  // icon(s) (dual-purpose cards stack both) instead of the generic robonaut
  // head. Crews aren't robonauts, so they skip this branch.
  let robonautGlyphs = '';
  if (card.type === 'robonaut') {
    const props = faceData.properties || card.properties || [];
    const active = [];
    for (const key of ['missile', 'raygun', 'buggy']) {
      if (props.some((p) => p.key === key && p.value)) active.push(supportIconSvg(key, { size: 22 }));
    }
    robonautGlyphs = active.join('');
  }
  // A colonist's specialty icon (Engineer / Miner / Prospector / Industrialist)
  // leads the typebar on BOTH faces: the specialty is a card-level trait that
  // still grants its extra operation after promotion, so the purple promoted
  // side shows it too (user 2026-07-04).
  const colonistLead = (card.type === 'colonist')
    ? specialtyIconSvg(card.specialty, { size: 22 }) : '';
  const fallback = colonistLead || robonautGlyphs || (typeIconSvg(card.type, { size: 22 }) || '');
  // A colonist's profession/specialty icon must ALWAYS lead the typebar and is
  // never replaced by a supply glyph. A colonist that also supplies a support
  // chip (e.g. Programmable Matter supplies reactor-fusion) shows the specialty
  // FIRST, then the supply glyph after it - so the profession stays visible.
  // Non-colonists keep the supplies-lead behaviour (supplies, else the fallback).
  const lead = colonistLead
    ? colonistLead + supplyGlyphs
    : (supplyGlyphs || fallback);
  // GW Thrusters promote to a TW (Terawatt) thruster on their purple back, so
  // that face's typebar reads "TW THRUSTER"; the white front reads "GW THRUSTER".
  let typeLabel = card.type.toUpperCase();
  if (card.type === 'gw-thruster') typeLabel = sideName === 'secondary' ? 'TW THRUSTER' : 'GW THRUSTER';
  tbar.innerHTML = `${lead ? `<span class="typebar-icons">${lead}</span>` : ''}${escapeText(typeLabel)}`;
  // Card name reads from the active face - the dark side carries
  // its own printed name on every HF4 card.
  const faceName = (card.faces && card.faces[sideName] && card.faces[sideName].name);
  face.querySelector('.card-name').textContent = faceName || card.name;
  // Colonist card art: paint the per-colonist illustration behind the body.
  // Front (White) face uses <id>-front.svg, the promoted (Purple) face uses
  // <id>-back.svg. The .has-art class flips on the CSS (transparent body
  // content, outlined front text, thrust triangle docked lower-left).
  if (card.type === 'colonist' && COLONIST_ART_IDS.has(card.id)) {
    const body = face.querySelector('.card-body');
    if (body) {
      const artSide = sideName === 'secondary' ? 'back' : 'front';
      body.style.backgroundImage = `url("${assetUrl(`assets/colonists/${card.id}-${artSide}.svg`)}")`;
      face.classList.add('has-art');
    }
  }
  // Colonist marks (humans aboard, + Spaceborn on M4 Humans, or the Robot gear), both faces.
  const marks = colonistMarksHtml(card);
  if (marks) {
    const body = face.querySelector('.card-body');
    if (body) {
      const m = document.createElement('div');
      m.className = 'colonist-marks' + (card.colonistKind === 'Robot' ? ' robot' : '')
        + (face.querySelector('.card-thrust') ? ' beside-thrust' : '');
      m.innerHTML = marks;
      body.appendChild(m);
    }
  }
  const patentArt = CARD_ART[card.id] && CARD_ART[card.id][sideName];
  if (patentArt && (patentArt.approved || globalThis.HF_CARD_ART_PREVIEW)) {
    const body = face.querySelector('.card-body');
    if (body) {
      setCardArt(body, patentArt.src);
      face.classList.add('has-bg-art');
    }
  }
  // The Tier-2 face is a different tech with different numbers,
  // so mass + rad-hardness come from the face data when present.
  const faceMass = (card.faces && card.faces[sideName] && card.faces[sideName].mass);
  const faceRad  = (card.faces && card.faces[sideName] && card.faces[sideName].radHardness);
  const massVal  = (faceMass != null ? faceMass : card.mass);
  const radVal   = (faceRad  != null ? faceRad  : card.radHardness);
  face.querySelector('.m').textContent = massVal != null ? massVal : '-';
  fillRadStat(face.querySelector('.r'), radVal, card.srcId || card.id);

  // Spectral hex shows on both faces normally. Freighters / Colonists / Bernals
  // drop it on their purple BACK (that side doesn't use spectral matching). GW
  // thrusters KEEP it on their promoted TW back: a TW's spectral value IS its
  // isostandard (1Cb), so the player must see the letter on the TW face to know
  // which isostandard it grants (user 2026-07-06). It only renders when the card
  // actually has a spectral type (Human colonists / Bernals have none).
  const dropsHexOnBack = card.type === 'freighter'
    || card.type === 'colonist' || card.type === 'bernal';
  if (!(dropsHexOnBack && sideName === 'secondary') && card.spectralType) {
    // Robot colonists carry a white-outlined hex, marking the card as a
    // Robot at a glance (Humans have no hex at all).
    const robot = card.type === 'colonist' && card.colonistKind === 'Robot';
    face.querySelector('.card-spectral').appendChild(
      spectralHex(card.spectralType, { outline: robot ? '#ffffff' : null }));
  }
  // Promotion colony dome - FRONT (white) face only. The purple Tier-2 side is
  // already promoted, so per the published cards it drops the promotion symbol.
  if (sideName === 'primary' && card.promotionColony) {
    // V9c: for a Siren every card but a Bernal promotes only at a push colony
    // (or a Lab), whatever its printed dome, so draw the dome that applies.
    const v9c = _sirenPromotionRule && card.type !== 'bernal';
    face.querySelector('.card-spectral').appendChild(colonyDomeGlyph(v9c ? 'Push' : card.promotionColony, { v9c }));
  }
  // M2 colonist delegate cube - FRONT face only, like the dome. A Human colonist
  // seats a delegate of its ideology colour in the Assembly when gained; robots
  // have no ideology (null), so no cube renders.
  if (sideName === 'primary' && card.type === 'colonist' && card.ideology) {
    const cubeStr = delegateCubeSvg(card.ideology, { size: 24 });
    if (cubeStr) {
      const tpl = document.createElement('template');
      tpl.innerHTML = cubeStr.trim();
      face.querySelector('.card-spectral').appendChild(tpl.content.firstElementChild);
    }
  }

  if (isThruster) {
    const thrustHost = face.querySelector('.card-thrust');
    // Pass the face-specific data so the Tier-2 silhouette
    // reflects that face's own thrust/fuel/afterburn rather
    // than copying the primary face's.
    thrustHost.appendChild(thrustVisual(card, card.faces && card.faces[sideName]));
  } else if (card.faces && card.faces[sideName] &&
             (card.faces[sideName].thrustMod != null
              || (faceIsSolar(card.faces[sideName])
                  && (card.type === 'reactor' || card.type === 'generator')))) {
    // Reactor / generator pairing modifier: smaller black-tinted
    // triangle with a 🔧 wrench corner, showing the thrust +
    // fuel multipliers this card applies to whichever thruster
    // it's stacked with. Reuses the same SVG shape as the
    // normal thruster triangle so the visual idiom carries. A
    // solar-only modifier (no numeric mod) still draws the triangle,
    // showing just the Sun (it makes the stack solar) - but ONLY for a
    // reactor / generator that actually modifies the stack. A colonist or
    // robonaut whose face merely carries the Solar PROPERTY (Siren
    // Cybernautics, Calypso 2 Seed Sail) is not a thrust modifier: its
    // Solar shows as a property badge in the row below, never as a triangle.
    const host = face.querySelector('.card-thrust-mod');
    if (host) host.appendChild(thrustModVisual(card.faces[sideName]));
  }

  // Type-specific stat list (everything that doesn't fit in the
  // thrust visual / requirement row).
  const stats = face.querySelector('.card-stats');
  const add = (k, v, color) => {
    if (v == null) return;
    const li = document.createElement('li');
    li.innerHTML = `<span></span><strong></strong>`;
    li.querySelector('span').textContent = k;
    const strong = li.querySelector('strong');
    strong.textContent = v;
    if (color) strong.style.color = color;
    stats.appendChild(li);
  };
  // Reach into the active face for stats that vary between
  // Tier-1 (white) and Tier-2 (black). The black side is a
  // genuinely different technology with different numbers.
  const fdata = (card.faces && card.faces[sideName]) || {};
  if (isThruster) {
    add('ISP', fdata.isp ?? card.isp);
    // Thrust + Fuel are NOT listed here: the thrust triangle already shows the
    // thrust value (pink circle) and the fuel-per-burn (droplet), so a separate
    // text row would just duplicate it. Afterburn likewise reads off the flame
    // on the triangle.
  } else if (card.type === 'reactor') {
    add('Power', card.power);
    add('Heat',  card.heat);
  } else if (card.type === 'radiator') {
    // Radiator cards are mirror-symmetric - the published HF4
    // card prints the light side at the top (upright) and the
    // heavy side at the bottom (upside-down). Both are always
    // visible; whichever is currently "up" (driven by the
    // rotate button and data-rotated) reads as active and the
    // other half greys out. Therms render as 🌡️ icons rather
    // than a numeric row.
    const sideMeta = card.faces && card.faces[sideName];
    const light = sideMeta && sideMeta.light;
    const heavy = sideMeta && sideMeta.heavy;
    if (light && heavy) {
      const addSide = (cls, label, block) => {
        const wrap = document.createElement('li');
        wrap.className = `side-block ${cls}`;
        const therms = block.therms ?? 0;
        const thermRow = therms > 0
          ? thermBadgeSvg(Math.min(8, therms), { size: 24 })
          : '-';
        wrap.innerHTML = `<header>${label}</header>`
          + `<div class="rad-therms">${thermRow}</div>`
          + `<span>Mass <strong>${block.mass ?? '-'}</strong></span>`
          + `<span>Rad-Hard <strong>${block.radHardness ?? '-'}</strong></span>`;
        stats.appendChild(wrap);
      };
      addSide('side-light', 'Light side', light);
      addSide('side-heavy', 'Heavy side', heavy);
    } else {
      add('Therms', card.therms ?? card.heat_cap);
    }
  } else if (card.type === 'refinery') {
    add('Water out', card.water_out);
  } else if (card.type === 'freighter') {
    // Freighters haul cargo, not thrust: the Load-Limit is the headline stat.
    add('Load limit', fdata.loadLimit ?? card.loadLimit);
  } else if (card.type === 'robonaut') {
    add('+Prospect', card.prospect_bonus);
  } else if (card.type === 'lab' || card.type === 'generator') {
    add('Science', card.science);
  } else if (card.type === 'modifier' && card.modifier) {
    const tgt = card.modifier.target === 'any' ? 'Any card' : cap(card.modifier.target);
    add('Attaches to', tgt);
    for (const [k, v] of Object.entries(card.modifier.effect || {})) {
      add('Δ ' + k, (v > 0 ? '+' : '') + v);
    }
  }

  // Requirements row: icon + ×N for each requirement entry. A
  // Card-properties row: small badges for the card's per-face
  // capabilities (Push, Solar, Air-Eater, ISRU, Afterburn, Bonus
  // Pivots, Missile, Raygun, Buggy). These are NOT supports -
  // they describe what the card itself does. Each property's
  // glyph + label lives on the data record so we don't repeat
  // the catalogue here.
  const propHost  = face.querySelector('.card-properties');
  const faceMeta  = (card.faces && card.faces[sideName]) || {};
  const propsList = faceMeta.properties || card.properties || [];
  for (const p of propsList) {
    const b = document.createElement('span');
    b.className = 'card-prop';
    // ISRU has its own visual treatment: the chip reads as
    // "ISRU: N" text instead of a glyph + counter, since the
    // number IS the rule (site water must be >= this value to
    // refuel or prospect). Tooltip spells out the gating.
    if (p.key === 'isru') {
      b.classList.add('card-prop-isru');
      b.setAttribute(
        'data-tip',
        `ISRU ${p.value}. The site's water (💧) must be ≥ ${p.value} `
        + `to prospect or refuel with this rig. ISRU refuel yield = `
        + `1 + site water - ${p.value} fuel tanks per op.`,
      );
      b.innerHTML = `<strong>ISRU:</strong> <b>${p.value}</b>`;
      propHost.appendChild(b);
      continue;
    }
    // Factory-Loading-Only reads as a text chip (not a bare glyph) because the
    // restriction is easy to miss and it changes how the freighter is loaded:
    // it can only take on cargo while parked at a Factory (rule 1B3b).
    if (p.key === 'factoryOnly') {
      b.classList.add('card-prop-factory');
      b.setAttribute('data-tip', p.desc
        || 'Factory loading only: this freighter can only take on cargo while parked at a Factory.');
      b.innerHTML = `<em>🏭</em> <strong>Factory only</strong>`;
      propHost.appendChild(b);
      continue;
    }
    // GW afterburn reads as the thrust GAINED ("+N", burn 1 fuel step), not a
    // "×N" multiplier like the other numeric properties - and carries its own
    // tooltip explaining the inverted cost.
    const isGwAfterburn = card.type === 'gw-thruster' && p.key === 'afterburn';
    b.setAttribute('data-tip', isGwAfterburn
      ? `Afterburn: burn 1 fuel step to add +${p.value} net thrust this turn. This number is the thrust gained, not a fuel cost.`
      : (p.desc || (p.value === true ? p.label : `${p.label}: ${p.value}`)));
    const count = isGwAfterburn
      ? `<b>+${p.value}</b>`
      : ((typeof p.value === 'number' && p.value > 1) ? `<b>×${p.value}</b>` : '');
    // Robonaut prospector types (missile / raygun / buggy) get the custom
    // support-icon glyph; the air-eater gets the PAC-MAN icon; everything else
    // keeps its emoji.
    const propIcon = p.key === 'airEater' ? pacmanSvg({ size: 27 }) : supportIconSvg(p.key, { size: 27 });
    if (propIcon) { b.classList.add('has-support-icon'); b.innerHTML = `${propIcon}${count}`; }
    else b.innerHTML = `<em>${p.glyph}</em>${count}`;
    propHost.appendChild(b);
  }

  // count of 1 omits the multiplier so a single-icon row reads as
  // a clean bare glyph.
  const reqHost = face.querySelector('.card-requires');
  const supportsRow = face.querySelector('.card-supports');
  // Each face carries its own supports - Tier-2 is a different
  // tech with potentially different chip requirements.
  const reqs = (faceData.requires) || card.requires || [];
  // Hide the whole supports row when the card needs nothing - a
  // bare "Supports required" heading over an empty chip row reads
  // as broken on cards like reactors (which supply, not require).
  if (!reqs.length) {
    if (supportsRow) supportsRow.classList.add('is-empty');
  } else {
    // Re-label so the row clearly reads as REQUIRED supports.
    // (Old label was just "Supports", ambiguous against the
    // typebar's "what this card supplies" glyphs.)
    const lab = supportsRow && supportsRow.querySelector('.card-supports-label');
    if (lab) lab.textContent = 'Supports required';
  }
  // Same-supplier supports are OR-alternatives, not AND-required.
  // A refinery that lists X / ∿ / 💣 reactor needs ANY ONE of the
  // three, so we collapse all reactor-* into one OR-chip with
  // the glyphs slash-separated. Generators do the same. Reqs
  // that don't share a supplier (e.g. one reactor + one
  // generator) stay as separate chips - those ARE both needed.
  const groups = new Map();
  const loose = [];
  for (const r of reqs) {
    const supplier = REQ_SUPPLIER_TYPE[r.kind];
    if (!supplier) { loose.push(r); continue; }
    if (!groups.has(supplier)) groups.set(supplier, []);
    groups.get(supplier).push(r);
  }
  // When the caller wires onSupportClick, each chip becomes a
  // tap target that hands back the requirement-kind(s) it covers.
  // OR-groups (e.g. a reactor chip stamped X/∿/💣) carry all
  // member kinds so the library can filter to any-of-the-above.
  const onSupportClick = opts && opts.onSupportClick;
  // A requirement's visual: the custom support icon (reactor / generator /
  // robonaut), the ×N therm badge for the radiator thermostat, else the text
  // glyph. The count rides as ×N except for therms (the N thermometers ARE
  // the count).
  const reqGlyphHtml = (kind, count) => {
    if (kind === 'thermostat') return thermBadgeSvg(count, { size: 27 });
    // Two "any" reactors print as two icons ("any any"), not "any ×2".
    if (kind === 'reactor-any' && count > 1) return supportIconSvg(kind, { size: 27 }).repeat(Math.min(4, count));
    const icon = supportIconSvg(kind, { size: 27 });
    const cnt = count > 1 ? `<b>×${count}</b>` : '';
    if (icon) return `${icon}${cnt}`;
    const vis = REQUIREMENT_VIS[kind] || { glyph: '◇' };
    return `<em>${vis.glyph}</em>${cnt}`;
  };
  const makeChip = (visGlyphs, supplier, tip, satisfied, kinds) => {
    const span = document.createElement('span');
    span.className = 'req';
    span.setAttribute('data-tip', satisfied ? `${tip} - satisfied` : tip);
    if (supplier) span.dataset.supplier = supplier;
    if (satisfied) span.classList.add('is-satisfied');
    if (kinds && kinds.length) span.dataset.kinds = kinds.join(',');
    // Chips that hold a custom icon drop the supplier-tinted pill background -
    // the icon carries its own colour.
    if (visGlyphs.includes('support-icon')) span.classList.add('has-support-icon');
    span.innerHTML = visGlyphs;
    if (onSupportClick && kinds && kinds.length) {
      span.classList.add('is-clickable');
      span.setAttribute('role', 'button');
      span.tabIndex = 0;
      span.addEventListener('click', (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        onSupportClick(kinds, { label: tip });
      });
      span.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          onSupportClick(kinds, { label: tip });
        }
      });
    }
    reqHost.appendChild(span);
  };
  for (const [supplier, group] of groups) {
    const parts = group.map((r) => reqGlyphHtml(r.kind, r.count));
    const labelParts = group.map((r) =>
      (REQUIREMENT_VIS[r.kind] || { label: r.kind }).label);
    const tip = group.length > 1
      ? `Any of: ${labelParts.join(' / ')}`
      : labelParts[0];
    // OR-group satisfied if ANY member kind is in the supplied set.
    const satisfied = !!supplied && group.some((r) => supplied.has(r.kind));
    const kinds = group.map((r) => r.kind);
    makeChip(parts.join('<span class="req-or">/</span>'), supplier, tip, satisfied, kinds);
  }
  for (const r of loose) {
    const vis = REQUIREMENT_VIS[r.kind] || { glyph: '◇', label: r.kind };
    let chipHtml;
    if (r.kind === 'beam-receiver')  chipHtml = svgSunChip(16) + (r.count > 1 ? `<b>×${r.count}</b>` : '');
    else if (r.kind === 'spin-grav') chipHtml = svgBallerinaChip(16) + (r.count > 1 ? `<b>×${r.count}</b>` : '');
    else if (hasSupportIcon(r.kind)) chipHtml = reqGlyphHtml(r.kind, r.count);
    else                             chipHtml = `<em>${vis.glyph}</em>${r.count > 1 ? `<b>×${r.count}</b>` : ''}`;
    const satisfied = !!supplied && supplied.has(r.kind);
    makeChip(chipHtml, null,
      r.count > 1 ? `${vis.label} ×${r.count}` : vis.label,
      satisfied, [r.kind]);
  }

  // Blurb / ability text varies per face. The Tier-2 dark side
  // is a different technology with its own ability description.
  const meta = (card.faces && card.faces[sideName]) || {};
  face.querySelector('.card-blurb').textContent =
    meta.ability || meta.blurb || card.blurb || '';
  // Future mission: the end-game objective printed on the Tier-2 (purple /
  // promoted) side. Rendered as a blue callout below the ability, with the
  // mission name (before the colon) emphasised. Only the secondary face carries
  // a `future`, so it never shows on the white side.
  if (meta.future) {
    const fut = document.createElement('div');
    fut.className = 'card-future';
    const ci = meta.future.indexOf(':');
    if (ci > 0) {
      // The goal NAME (before the colon, e.g. "SETI FUTURE") - stamped on the
      // element so the online UI can mark it accomplished + link it to the
      // Missions (Futures) tracker.
      fut.dataset.futureName = meta.future.slice(0, ci).trim();
      fut.innerHTML = `<span class="card-future-head">${escapeText(meta.future.slice(0, ci))}</span> `
        + escapeText(meta.future.slice(ci + 1).trim());
    } else {
      fut.textContent = meta.future;
    }
    // On a GW Thruster's purple (TW) back the FULL-SIZE thrust triangle shifts
    // to the right (CSS) and the future fills the freed column on the left - no
    // overlap with the gold, and the afterburn "+N" stays visible on the
    // triangle. Everywhere else (e.g. freighters, no triangle) it goes below.
    const thrustEl = (card.type === 'gw-thruster' && sideName === 'secondary')
      ? face.querySelector('.card-thrust') : null;
    if (thrustEl) {
      fut.classList.add('card-future-side');
      thrustEl.appendChild(fut);
    } else {
      const body = face.querySelector('.card-body');
      if (body) body.appendChild(fut);
    }
  }
  return face;
}

// Small flat-top hex with the spectral letter in the centre.
// Returns an SVG element the caller appends.
// Render one face of a radiator card. The face contains two
// stacked "half-cards" - Light Side at the top (upright) and
// Heavy Side at the bottom (rotated 180° via CSS). Each half
// has its own typebar, stat box, and name label so the card
// reads as two complete radiators sharing a physical body, the
// way the published HF4 card prints. data-rotated on the .card
// root dims whichever half is currently inactive.
function buildRadiatorFace(card, sideName) {
  const face = document.createElement('div');
  face.className = 'card-face is-radiator';
  face.dataset.face = sideName;
  if (card.flipOrientation === 'rotated180') face.classList.add('flip-rotates');

  const faceMeta = (card.faces && card.faces[sideName]) || {};
  const light = faceMeta.light || {};
  const heavy = faceMeta.heavy || {};
  const cardName = faceMeta.name || card.name;
  const ability  = faceMeta.ability || '';
  // Therm-supply badges in the cyan typebar: kept compact so the radiator's
  // cyan banner reads clearly (the 50%-larger icon pass washed it out).
  const therms = (n) => n > 0 ? thermBadgeSvg(Math.min(8, n), { size: 15 }) : '';

  // Name sits directly below the typebar so it reads as a
  // banner-and-title pair (matching the published radiator card
  // where "Bubble Membrane" hugs the cyan "Radiator" header).
  // Stats sit below, then ability text fills the remainder of
  // the half.
  const lightT = light.therms || 0;
  const heavyT = heavy.therms || 0;

  // Power-source requirements (e.g. an active refrigerator's e-generator) DO
  // apply to radiators - render them as a supports-required row so the card
  // shows what the support chain enforces. Therms are SUPPLIED by a radiator,
  // never required, so they're not here (the typebar therm badge is the supply).
  const reqs = Array.isArray(faceMeta.requires) ? faceMeta.requires : [];
  const reqChip = (r) => {
    const icon = supportIconSvg(r.kind, { size: 17 })
      || `<em>${(REQUIREMENT_VIS[r.kind] || { glyph: '◇' }).glyph}</em>`;
    const cnt = (r.count > 1) ? `<b>×${r.count}</b>` : '';
    return `<span class="req has-support-icon">${icon}${cnt}</span>`;
  };
  const reqHtml = reqs.length
    ? `<div class="card-supports"><div class="card-supports-label">Supports required</div>`
      + `<div class="card-requires">${reqs.map(reqChip).join('')}</div></div>`
    : '';

  // Per-half toggle row: "Light (N) | Heavy (M)" with the
  // currently-active side bolded via CSS rule on the .card
  // root (which carries data-rotated). Tapping either label
  // sets data-rotated accordingly - the rotate (↻) button is
  // gone; these labels are the toggle.
  const toggleHtml = `
    <div class="rad-toggle">
      <button type="button" class="rad-side rad-side-light"
        data-rotated="0">Light (${lightT})</button>
      <span class="rad-sep">|</span>
      <button type="button" class="rad-side rad-side-heavy"
        data-rotated="1">Heavy (${heavyT})</button>
    </div>`;

  const halfHtml = (cls, block, showSpectral) => `
    <div class="rad-half ${cls}">
      <div class="card-typebar">${therms(block.therms || 0)}  RADIATOR</div>
      <div class="card-name-row"><span class="card-name">${escapeText(cardName)}</span></div>
      ${toggleHtml}
      <div class="card-statbox">
        <span><strong>${block.mass ?? '-'}</strong> MASS</span>
        <span><strong>${block.radHardness ?? '-'}</strong> RAD</span>
        ${showSpectral ? '<span class="card-spectral"></span>' : '<span></span>'}
      </div>
      ${reqHtml}
      <p class="card-blurb">${escapeText(ability)}</p>
    </div>`;

  face.innerHTML = halfHtml('half-light', light, true)
                 + halfHtml('half-heavy', heavy, false);
  const spec = face.querySelector('.card-spectral');
  if (spec) spec.appendChild(spectralHex(card.spectralType || 'C'));

  // Wire the Light/Heavy toggle buttons to set data-rotated on
  // the .card root. The CSS rules driven by data-rotated handle
  // the visual swap (dimmed inactive half + bold active label).
  face.querySelectorAll('.rad-side').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const cardRoot = face.closest('.card');
      if (cardRoot) cardRoot.dataset.rotated = btn.dataset.rotated;
      // Remember this flip as the boost default (the hook only persists it when
      // the card is in the player's hand), so flipping to Heavy in hand carries
      // into the boost instead of the popup re-defaulting to Light.
      if (_radBoostSideHook && typeof _radBoostSideHook.set === 'function') {
        _radBoostSideHook.set(card.id, btn.dataset.rotated === '1' ? 'heavy' : 'light');
      }
    });
  });
  return face;
}

// Tiny safe-escape so radiator-card text drops into innerHTML
// without re-introducing the XSS attack surface that text
// content would otherwise prevent.
function escapeText(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function spectralHex(type, { outline = null } = {}) {
  const style = SPECTRAL_STYLE[type] || SPECTRAL_STYLE.unknown;
  const label = SPECTRAL_LABEL[type] || SPECTRAL_LABEL.unknown;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  // viewBox swapped to a wider-than-tall box because the hex is
  // now FLAT-TOP (a 30° rotation from the pointy-top default).
  // All hexes use the same black fill regardless of spectral
  // letter - the letter alone reads the type; colour-coding
  // turned out to confuse the read against the saturated
  // typebars sitting next to it.
  svg.setAttribute('viewBox', '-14 -12 28 24');
  svg.setAttribute('class', 'spectral-hex');
  svg.setAttribute('data-tip', `Spectral type ${style.glyph} - ${label}`);
  const r = 12;
  const points = [];
  for (let i = 0; i < 6; i++) {
    // No -π/2 offset → first vertex points right (0°), giving
    // horizontal flats on top + bottom (flat-top hex).
    const t = (i / 6) * Math.PI * 2;
    points.push(`${(Math.cos(t) * r).toFixed(1)},${(Math.sin(t) * r).toFixed(1)}`);
  }
  const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
  poly.setAttribute('points', points.join(' '));
  poly.setAttribute('fill', '#0c0a16');
  poly.setAttribute('stroke', outline || '#1f1b2e');
  poly.setAttribute('stroke-width', outline ? '1.6' : '1.2');
  svg.appendChild(poly);
  const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
  text.setAttribute('x', '0');
  text.setAttribute('y', '4');
  text.setAttribute('text-anchor', 'middle');
  // Single spectral letters render large; a multi-character glyph (e.g. "any")
  // shrinks to fit inside the hex.
  text.setAttribute('font-size', style.glyph.length > 1 ? '8' : '12');
  text.setAttribute('font-weight', '700');
  text.setAttribute('fill', '#ffffff');
  text.textContent = style.glyph;
  svg.appendChild(text);
  return svg;
}

let _domeSeq = 0;
// Promotion colony dome. GW Thrusters and Freighters flip to their purple
// (promoted) side at a Colony of a given type; the published cards mark that
// with a teal colony dome (matching the map's colony sprite) carrying the
// colony's letter - a spectral class (C/S/M/V/B/D/H) - or a beamed-power symbol
// for "Push". Rendered on the FRONT face only: the purple side is already
// promoted and drops the symbol.
// V9c (Sirenian Promotion Colonies): set from the game while the viewer plays a
// Siren, so their cards show the push dome they actually promote at.
let _sirenPromotionRule = false;
export function setSirenPromotionRule(on) { _sirenPromotionRule = !!on; }
function colonyDomeGlyph(promo, opts = {}) {
  const p = String(promo || '').trim();
  const pl = p.toLowerCase();
  const isPush = pl === 'push';
  // A Bernal promotes at a COLONY TYPE (Atmospheric / Submarine / Astrobiology),
  // which the board marks with a symbol, NOT a letter (the first letters even
  // collide: Submarine vs spectral S, Astrobiology vs Atmospheric). Match the
  // full type name to the same glyph the map uses (render.js site flags). GW
  // thrusters / freighters keep the spectral-class letter (C/S/M/V/B/D/H).
  // Submarine is drawn, not an emoji: the blue wave emoji vanished on the blue
  // dome (owner 2026-12-28), so it is a white breaking wave with a foam lip.
  const COLONY_SYMBOL = { atmospheric: '⛅', astrobiology: '\u{1F33F}' };
  const isSub = pl === 'submarine';
  const colonySym = COLONY_SYMBOL[pl];
  const letter = (isPush || isSub || colonySym) ? '' : p.charAt(0).toUpperCase();
  const gid = 'dome' + (_domeSeq++);
  // Letter / symbol sits low inside the dome body (dominant-baseline central +
  // text-anchor middle), a touch smaller so it reads as inside the dome.
  const inner = isPush
    ? '<g transform="translate(0,2)" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round" fill="none"><path d="M-4.5 2 L0 -2.5 L4.5 2"/><path d="M-4.5 7 L0 2.5 L4.5 7"/></g>'
    : isSub
      ? `<clipPath id="${gid}c"><path d="M-11.8 8.5A11.8 11.8 0 0 1 11.8 8.5Z"/></clipPath><path clip-path="url(#${gid}c)" fill="#ffffff" d="M-12 7.8C-8 7 -6.9 3.2 -4.6 .7C-2.2 -1.9 1.8 -2.6 4.6 -1C6.6 .1 8 1.7 8 3.3C8 4.2 6.7 4.4 6.4 3.5C6.4 4.9 4.7 5.1 4.5 3.8C4.2 4.7 2.9 4.5 3 3.4C1.4 3 .2 3.9 .5 5.2C.9 6.7 3.6 7.4 12 7.4V9H-12Z"/>`
    : colonySym
      ? `<text x="0" y="2.6" text-anchor="middle" dominant-baseline="central" font-size="12">${colonySym}</text>`
      : `<text x="0" y="3.6" text-anchor="middle" dominant-baseline="central" font-family="ui-sans-serif, system-ui, sans-serif" font-size="12" font-weight="800" fill="#ffffff" stroke="#0e3f4f" stroke-width="0.7" paint-order="stroke">${escapeText(letter)}</text>`;
  const tip = opts.v9c
    ? 'Promotion (V9c, Sirens): flips to its purple side only at a push colony or a Lab, whatever its printed dome.'
    : isPush
      ? 'Promotion: flips to its purple side at a push-sat colony.'
      : `Promotion: flips to its purple side at a ${p} colony.`;
  const str = `<svg viewBox="-15 -14 30 29" class="colony-dome-glyph" data-tip="${escapeText(tip)}">`
    + `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#46c4df"/><stop offset="1" stop-color="#15697f"/></linearGradient></defs>`
    + '<ellipse cx="0" cy="8.5" rx="13" ry="3" fill="#0c4554"/>'
    + `<path d="M -12.5 8.5 A 12.5 12.5 0 0 1 12.5 8.5 Z" fill="url(#${gid})" stroke="#0c3a48" stroke-width="1.4"/>`
    + inner
    + '</svg>';
  const tpl = document.createElement('template');
  tpl.innerHTML = str.trim();
  return tpl.content.firstElementChild;
}

// Colonist specialty icons (Engineer / Miner / Prospector / Industrialist). A
// monochrome glyph that leads the typebar on a colonist's WHITE front face so
// the colonist's job reads at a glance; it tints to the typebar ink via
// currentColor (the factory windows are real cutouts, so it works on any
// background). Returns an SVG STRING - the typebar lead is built as innerHTML.
const SPECIALTY_ICON_BODIES = {
  Engineer: '<path fill="currentColor" d="M22.6 19l-9.08-9.08c.86-2.3.38-4.99-1.46-6.83-2.04-2.04-5.16-2.41-7.6-1.16l4.34 4.34-3.01 3.01-4.34-4.34C.21 7.37.58 10.49 2.62 12.53c1.84 1.84 4.53 2.32 6.83 1.46l9.08 9.08c.39.39 1.02.39 1.41 0l2.66-2.66c.4-.39.4-1.03 0-1.42z"/>',
  Miner: '<path fill="currentColor" d="M1.6 11.2 Q12 0.6 22.4 11.2 Q12 8.4 1.6 11.2 Z"/><rect x="10.5" y="8" width="3" height="14" rx="1.3" fill="currentColor"/>',
  Prospector: '<g fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="10" cy="10" r="6.2"/><line x1="14.7" y1="14.7" x2="20.6" y2="20.6"/><circle cx="10" cy="10" r="1.5" fill="currentColor" stroke="none"/></g>',
  Industrialist: '<g fill="currentColor"><rect x="5.5" y="2.5" width="2.6" height="9"/><rect x="10.5" y="2.5" width="2.6" height="9"/><path fill-rule="evenodd" d="M3 11h18v10H3zM6 14h2.4v2.4H6zM10.8 14h2.4v2.4h-2.4zM15.6 14h2.4v2.4h-2.4z"/></g>',
};
// The bonus operation each specialty grants, in player-facing gameplay terms
// (M2 colonist rules 2C1). Shown in the specialty-icon tooltip so a player reads
// the extra action a colonist brings without reaching for the rulebook. The
// industrialist's implant clause is an Exodus (M4) addition, out of scope here.
const SPECIALTY_BONUS = {
  Engineer: 'During an ET Production, make one extra card of the matching spectral type for each engineer at that Factory or its anchored Bernal.',
  Miner: 'During a Site Refuel, take one extra refuel for each colocated miner. The extra refuels may be different types (an isotope plus aquas, say).',
  Prospector: 'Once each turn, take a free Prospect or Promotion, drawing ISRU from this colonist or a colocated card.',
  Industrialist: 'Once each turn, take a free Industrialize or Anchoring.',
};
function specialtyIconSvg(specialty, { size = 22 } = {}) {
  const name = String(specialty || '').trim();
  const body = SPECIALTY_ICON_BODIES[name];
  if (!body) return '';
  const bonus = SPECIALTY_BONUS[name];
  const tip = bonus ? `Specialty: ${name}. ${bonus}` : `Specialty: ${name}`;
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" class="specialty-icon" `
    + `data-tip="${escapeText(tip)}" aria-label="${escapeText(name)} specialty">${body}</svg>`;
}

// A colonist's faction Ideology (the seat-band colour named on the card) seats a
// delegate of that colour in the Assembly when the colonist is gained. The cube
// glyph below paints that colour; robots carry no ideology, so they get no cube.
// Colour names pair to the canonical faction ideologies (see data/assembly.js).
const DELEGATE_COLOR = {
  red: '#c01f6e', yellow: '#e0a81e', purple: '#b98fd0',
  green: '#74c79a', grey: '#6b7280', white: '#b8bcc6',
};
const IDEOLOGY_NAME = {
  red: 'Freedom', yellow: 'Unity', purple: 'Authority',
  green: 'Equality', grey: 'Individuality', white: 'Honor',
};
function shadeHex(hex, f) {
  const n = parseInt(String(hex).slice(1), 16);
  let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  if (f > 0) { r += (255 - r) * f; g += (255 - g) * f; b += (255 - b) * f; }
  else { r *= 1 + f; g *= 1 + f; b *= 1 + f; }
  const h = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return '#' + h(r) + h(g) + h(b);
}
// Isometric delegate cube in a token ring, painted in the colonist's ideology
// colour. Front (white) face only; robots and Bernals carry no ideology.
function delegateCubeSvg(ideology, { size = 24 } = {}) {
  const key = String(ideology || '').toLowerCase();
  const base = DELEGATE_COLOR[key];
  if (!base) return '';
  const top = shadeHex(base, 0.32), left = base, right = shadeHex(base, -0.28), edge = shadeHex(base, -0.5);
  const idName = IDEOLOGY_NAME[key] || cap(key);
  const tip = `${idName} ideology. Gaining this colonist seats a ${key} delegate in the Assembly.`;
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" class="delegate-cube" `
    + `data-tip="${escapeText(tip)}" aria-label="${escapeText(idName)} delegate">`
    + `<circle cx="12" cy="12" r="11" fill="#0c0c16" stroke="#cdd0e0" stroke-width="1" opacity="0.95"/>`
    + `<g stroke="${edge}" stroke-width="0.6" stroke-linejoin="round">`
    + `<polygon points="12,4.5 18.5,8.2 12,11.9 5.5,8.2" fill="${top}"/>`
    + `<polygon points="5.5,8.2 12,11.9 12,19.3 5.5,15.6" fill="${left}"/>`
    + `<polygon points="18.5,8.2 12,11.9 12,19.3 18.5,15.6" fill="${right}"/>`
    + `</g></svg>`;
}

// Small inline glyphs that echo the card's thrust triangle: the pink thrust
// circle (number inside) and the fuel water-droplet (number on the droplet,
// 🪨 for dirt). Used in the at-a-glance chips so a thruster reads like its card.
function thrustCircleGlyph(value) {
  return '<svg class="gl-thrust" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">'
    + '<circle cx="12" cy="12" r="10" fill="#ec4899" stroke="#fbcfe8" stroke-width="1.6"/>'
    + `<text x="12" y="16.3" text-anchor="middle" font-size="12.5" font-weight="700" fill="#fff">${escapeText(String(value))}</text>`
    + '</svg>';
}
// Inline afterburn flame for the at-a-glance chips (no emoji).
function flameGlyphInline() {
  return '<svg class="gl-flame" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">'
    + '<path d="M12 2 C16 8 21 9.5 17 17 C15.5 21 8.5 21 7 16 C5.8 12 9 11 10 7 C11 10 13 8.5 12 2 Z" fill="#e07d1e" stroke="#ffd9a0" stroke-width="0.8"/>'
    + '<path d="M12 11 C14 13.5 15 15 13.5 18 C12.5 20 9 20 8.5 16.5 C8 13.5 11 13 12 11 Z" fill="#f4a93a"/>'
    + '</svg>';
}
function fuelDropletGlyph(value, dirt) {
  // Inline vector droplet matching the card's fuel glyph: light-blue for water,
  // grey for dirt. No emoji, so it scales crisply at any chip size.
  const fill = dirt ? '#b6bcc4' : '#52caf2';
  const rim = dirt ? '#e6e9ee' : '#d6f3ff';
  const s = String(value);
  const fs = s.length <= 2 ? 9.5 : 7.5;
  return `<svg class="gl-fuel-svg" viewBox="0 0 24 28" width="15" height="17.5" aria-hidden="true">`
    + `<path d="M12 3 C12 3 20 13.2 20 18.5 A8 8 0 0 1 4 18.5 C4 13.2 12 3 12 3 Z" fill="${fill}" stroke="${rim}" stroke-width="1.1"/>`
    + `<ellipse cx="9" cy="18" rx="1.9" ry="2.6" fill="#ffffff" opacity="0.55"/>`
    + `<text x="12" y="22.2" text-anchor="middle" font-size="${fs}" font-weight="800" fill="#0a2230" stroke="#f2fbff" stroke-width="2.2" paint-order="stroke">${escapeText(s)}</text></svg>`;
}
// Reactor / generator thrust MODIFIER: the dark-pink circle from the card's
// wrench triangle, showing how much thrust it adds to the thruster it powers.
function modThrustGlyph(value) {
  const txt = (value > 0 ? '+' : '') + value;
  return '<svg class="gl-thrust gl-thrust-mod" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">'
    + '<circle cx="12" cy="12" r="10" fill="#831843" stroke="#fbcfe8" stroke-width="1.6"/>'
    + `<text x="12" y="16.3" text-anchor="middle" font-size="11" font-weight="700" fill="#fff">${escapeText(txt)}</text>`
    + '</svg>';
}

// Compact "at a glance" summary of a card for list/overview chips (e.g. the
// All cards view). Reuses the SAME glyph language as the full card: the
// typebar lead icon (supplied chips / robonaut role icons / type icon), the
// spectral hex, and the type-specific headline numbers (the pink thrust circle
// + fuel droplet for thrusters, therms for radiators, ISRU + role for
// robonauts, etc.). Reads the ACTIVE face so a flipped (installed / Tier-2)
// card reports its own stats. Returns ready-to-inject HTML (statsHtml).
export function cardGlanceSummary(card, faceName = 'primary', radSide = null) {
  const sideName = (faceName === 'secondary' && card.faces && card.faces.secondary)
    ? 'secondary' : 'primary';
  const fdata = (card.faces && card.faces[sideName]) || {};
  const props = fdata.properties || card.properties || [];
  const supplies = (fdata.supplies || card.supplies || []).filter((k) => k !== 'reactor-any');
  const propByKey = (k) => props.find((p) => p && p.key === k);
  const type = card.type || (fdata.role != null ? 'crew' : 'card');
  const thr = fdata.thrust ?? card.thrust;
  const isThruster = type === 'thruster' || thr != null;

  // Icon: the same typebar lead the full card draws.
  const iconFor = (k) => (k === 'thermostat')
    ? thermBadgeSvg(1, { size: 14 })
    : (supportIconSvg(k, { size: 14 }) || `<em>${(REQUIREMENT_VIS[k] || {}).glyph || ''}</em>`);
  let icon = supplies.map(iconFor).filter(Boolean).join('');
  if (!icon && type === 'robonaut') {
    icon = ['missile', 'raygun', 'buggy']
      .filter((k) => { const p = propByKey(k); return p && p.value; })
      .map((k) => supportIconSvg(k, { size: 14 })).join('');
  }
  if (!icon) icon = typeIconSvg(type, { size: 14 }) || '';
  // Thrust-bearing cards with no chip / type icon of their own (e.g. GW
  // thrusters) borrow the thruster icon; crew fall back to a person glyph.
  if (!icon && isThruster) icon = typeIconSvg('thruster', { size: 14 }) || '';
  if (!icon && type === 'crew') icon = '👤';

  // Type-specific headline stats, then ISRU, then notable flags. Each entry is
  // HTML: thrust / fuel use the card's glyphs, text entries are escaped.
  const stats = [];
  const txt = (s) => escapeText(String(s));
  if (isThruster) {
    const fuel = fdata.fuel ?? card.fuel;
    const fuelType = fdata.fuelType ?? card.fuelType;
    const dirt = !!(fuelType && /dirt/i.test(String(fuelType)));
    if (thr != null) stats.push(thrustCircleGlyph(thr));
    if (fuel != null) stats.push(fuelDropletGlyph(Number.isInteger(fuel) ? fuel : fuel.toFixed(2), dirt));
    if (fdata.afterburn ?? card.afterburn) stats.push(flameGlyphInline());
  } else if (type === 'radiator') {
    // A radiator cools by the side it's deployed on (light vs heavy therms).
    // Prefer the radSide block when the caller knows which side is in play.
    const sideBlk = (radSide === 'light' || radSide === 'heavy') ? fdata[radSide] : null;
    const therms = (sideBlk && sideBlk.therms != null) ? sideBlk.therms
      : (card.therms ?? card.heat_cap ?? fdata.therms
        ?? (fdata.light && fdata.light.therms) ?? (fdata.heavy && fdata.heavy.therms));
    if (therms != null) stats.push(`🌡 ${txt(therms)} therm${therms === 1 ? '' : 's'}`);
  } else if (type === 'crew') {
    if (fdata.role) stats.push(txt(cap(fdata.role)));
    // Crew that doubles as a thruster reads like a thruster: pink thrust
    // circle + fuel droplet (rock for a dirt thruster) + afterburn.
    const t = fdata.thruster;
    if (t && t.thrust != null) {
      stats.push(thrustCircleGlyph(t.thrust));
      const fuel = t.fuelPerBurn ?? t.fuel;
      if (fuel != null) {
        stats.push(fuelDropletGlyph(Number.isInteger(fuel) ? fuel : fuel.toFixed(2), !!t.dirt));
      }
      if (t.afterburn) stats.push('🔥');
    }
  }
  const isru = propByKey('isru');
  if (isru && isru.value != null) stats.push(`ISRU ${txt(isru.value)}`);
  if (type === 'robonaut') {
    for (const k of ['missile', 'raygun', 'buggy']) {
      const p = propByKey(k);
      if (p && p.value) stats.push(txt(p.label || cap(k)));
    }
    if (card.prospect_bonus != null) stats.push(`+prospect ${txt(card.prospect_bonus)}`);
  }
  // Reactor / generator thrust + fuel MODIFIER (the card's wrench triangle):
  // how much it boosts / throttles whatever thruster it powers in the chain.
  // Shown as the dark-pink mod circle + a ×fuel multiplier.
  const tMod = fdata.thrustMod ?? card.thrustMod;
  const fMod = fdata.fuelMod ?? card.fuelMod;
  if (tMod != null && tMod !== 0) stats.push(modThrustGlyph(tMod));
  if (fMod != null && fMod !== 1) {
    stats.push('🔧×' + txt(Number.isInteger(fMod) ? fMod : fMod.toFixed(2)));
  }
  // Reactors / generators carry their meaning in what chip they SUPPLY; if no
  // numeric headline landed, name the supplied chip(s) so the row isn't blank.
  if (!stats.length && supplies.length) {
    for (const k of supplies) stats.push(txt((REQUIREMENT_VIS[k] || {}).label || k));
  }

  const spectralHtml = (type !== 'crew' && card.spectralType)
    ? spectralHex(card.spectralType).outerHTML : '';
  return {
    icon,
    statsHtml: stats.join('<span class="acc-sep"> · </span>'),
    hasStats: stats.length > 0,
    spectralHtml,
    type,
  };
}

// Hand-drawn sun glyph: filled disc + 8 rays. Returns just the
// shape elements (no wrapper) so callers can drop it into either
// a triangle, a chip, or anywhere else and add their own data-tip.
function svgSunContent(cx, cy, size) {
  const r = size * 0.28;
  const inner = r + size * 0.06;
  const outer = size * 0.46;
  const rays = [];
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4;
    const x1 = cx + Math.cos(a) * inner;
    const y1 = cy + Math.sin(a) * inner;
    const x2 = cx + Math.cos(a) * outer;
    const y2 = cy + Math.sin(a) * outer;
    rays.push(`<line x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" `
      + `x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}" stroke="#fde047" `
      + `stroke-width="1.4" stroke-linecap="round"/>`);
  }
  return rays.join('')
    + `<circle cx="${cx}" cy="${cy}" r="${r.toFixed(2)}" `
    + `fill="#fbbf24" stroke="#f59e0b" stroke-width="0.6"/>`;
}

// Hand-drawn ballerina stick-figure: head + torso + outstretched
// arms + V-spread legs, the published-card "spin gravity" glyph.
// Avoids the 💃 emoji which renders as a balloon-shaped figure
// on several platforms.
function svgBallerinaContent(cx, cy, size) {
  const s = size / 18;
  const headR = 2.0 * s;
  const headY = cy - 6 * s;
  const shoulderY = cy - 3 * s;
  const armSpan = 6 * s;
  const hipY = cy + 2 * s;
  const footSpread = 3.2 * s;
  const footY = cy + 6 * s;
  const stroke = (1.4 * s).toFixed(2);
  return `<g stroke="#ec4899" stroke-width="${stroke}" `
    + `stroke-linecap="round" fill="none">`
    + `<circle cx="${cx}" cy="${headY.toFixed(2)}" r="${headR.toFixed(2)}" `
    + `fill="#ec4899" stroke="#9d174d" stroke-width="0.5"/>`
    + `<line x1="${cx}" y1="${(headY + headR).toFixed(2)}" `
    + `x2="${cx}" y2="${hipY.toFixed(2)}"/>`
    + `<line x1="${(cx - armSpan).toFixed(2)}" y1="${shoulderY.toFixed(2)}" `
    + `x2="${(cx + armSpan).toFixed(2)}" y2="${shoulderY.toFixed(2)}"/>`
    + `<line x1="${cx}" y1="${hipY.toFixed(2)}" `
    + `x2="${(cx - footSpread).toFixed(2)}" y2="${footY.toFixed(2)}"/>`
    + `<line x1="${cx}" y1="${hipY.toFixed(2)}" `
    + `x2="${(cx + footSpread).toFixed(2)}" y2="${footY.toFixed(2)}"/></g>`;
}

// Inline SVG wrapper for use inside HTML chips.
export function svgSunChip(size) {
  return `<svg class="req-svg" viewBox="-12 -12 24 24" `
    + `width="${size}" height="${size}">${svgSunContent(0, 0, 22)}</svg>`;
}
export function svgBallerinaChip(size) {
  return `<svg class="req-svg" viewBox="-12 -12 24 24" `
    + `width="${size}" height="${size}">${svgBallerinaContent(0, 1, 22)}</svg>`;
}

// Thrust visualisation: rounded blue triangle. The pink thrust
// circle + 💧 fuel droplet sit INSIDE the triangle, in the wider
// lower portion where they fit comfortably above the base.
// Support icons live in a separate supports box outside the
// triangle - they're never drawn here.
// Public so callers (rocket-stack modal totals row, hover
// tooltip on the rocket sprite) can render the same triangle
// with overridden numbers - synthesise a face-like object with
// the effective thrust / fuel / afterburn / fuelType values.
// Optional `opts.breakdown` lets callers override the per-element
// data-tip text (used by the rocket-stack headliner so clicks on
// the thrust / fuel / afterburn glyphs surface the full modifier
// math: "11 = 6 base + 3 reactor mod + 2 WISP mass class").
// Shape: { thrust?, fuel?, afterburn? } strings; missing keys
// fall back to the short default text.
// ---------------------------------------------------------------------------
// Thrust-triangle glyph kit. All-vector (no emoji) so the wedge scales cleanly.
// Layout: a tall wedge (cyan = water thruster, grey = dirt thruster, dark =
// modifier); a magenta thrust circle + a fuel droplet share the base; an
// optional centre symbol (Sun = solar, Push-sat = beamed) and an optional top
// symbol (afterburn flame, or a wrench on a modifier). Colours are centralised
// here so they can be retuned in one place.
// ---------------------------------------------------------------------------
const TVC = {
  cyanTri: '#00aeef', cyanTri2: '#00aeef', cyanStroke: '#0089bd',
  greyTri: '#a3a9b1', greyTri2: '#7d838c',
  // GW Thrusters run isotope fuel: a gold wedge + gold fuel droplet, set apart
  // from the cyan (water) / grey (dirt) thrusters.
  goldTri: '#f8cf3b', goldTri2: '#e0aa2c', goldStroke: '#a8761a',
  goldFuel: '#e0aa2c', goldFuelRim: '#f6e3a8',
  darkTri: '#1b2030', magenta: '#e60a7e', magentaRim: '#f7a8cf', modPink: '#831843',
  water: '#52caf2', waterRim: '#d6f3ff', dirt: '#b6bcc4', dirtRim: '#e6e9ee',
  orange: '#e07d1e', orange2: '#f4a93a', wrench: '#eef2f8', sun: '#f6b51e',
};
const TV_VB = '0 0 140 114';
const TV_TRI = 'M 63 16 L 23 94 Q 18 102 28 102 L 112 102 Q 122 102 117 94 L 77 16 Q 70 6 63 16 Z';
const TV_BASE = 99, TV_CXL = 46, TV_CXR = 95, TV_R = 13, TV_DS = 1.35, TV_TOP = 24, TV_CTR = 60;
let _tvSeq = 0;   // unique gradient ids so a removed card SVG never breaks others

function tvWedge(g1, g2, stroke, id) {
  return `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">`
    + `<stop offset="0" stop-color="${g1}"/><stop offset="1" stop-color="${g2}"/></linearGradient></defs>`
    + `<path class="tv-wedge" d="${TV_TRI}" fill="url(#${id})" stroke="${stroke}" stroke-width="2.5" stroke-linejoin="round"/>`;
}
function tvDarkWedge() {
  return `<path class="tv-wedge" d="${TV_TRI}" fill="${TVC.darkTri}" stroke="#3c465e" stroke-width="2.5" stroke-linejoin="round"/>`;
}
// Magenta thrust circle (or the dark-pink modifier circle), bottom-aligned to `by`.
function tvCircle(cx, by, n, fill, rim) {
  const cy = by - TV_R;
  const s = String(n);
  const fs = s.length <= 2 ? 16 : 12;
  return `<circle cx="${cx}" cy="${cy}" r="${TV_R}" fill="${fill}" stroke="${rim}" stroke-width="2"/>`
    + `<text x="${cx}" y="${cy + 5.6}" text-anchor="middle" font-size="${fs}" font-weight="800" fill="#fff">${escapeText(s)}</text>`;
}
// Fuel water-droplet (light blue = water, grey = dirt), bottom-aligned to `by`.
function tvDroplet(cx, by, n, fill, rim) {
  const cy = by - 12 * TV_DS;
  const s = String(n);
  const fs = s.length <= 2 ? 9 : 7;
  return `<g transform="translate(${cx},${cy}) scale(${TV_DS})">`
    + `<path d="M0 -12 C0 -12 8.5 -1.5 8.5 4 A8.5 8.5 0 0 1 -8.5 4 C-8.5 -1.5 0 -12 0 -12 Z" fill="${fill}" stroke="${rim}" stroke-width="1.1"/>`
    + `<ellipse cx="-2.8" cy="2.6" rx="2.2" ry="3" fill="#ffffff" opacity="0.55"/>`
    + `<text x="0" y="6.6" text-anchor="middle" font-size="${fs}" font-weight="800" fill="#0a2230" stroke="#f2fbff" stroke-width="2.2" paint-order="stroke">${escapeText(s)}</text></g>`;
}
function tvFlame(cx, cy, n) {
  const s = 1.35;
  return `<g transform="translate(${cx},${cy}) scale(${s})">`
    + `<path d="M0 -12 C4.5 -5 9 -4 6 4 C5 9 -5 9 -6.5 3 C-7.5 -1 -3.2 -2 -2 -6 C-1 -3 1 -4 0 -12 Z" fill="${TVC.orange}" stroke="#ffd9a0" stroke-width="0.8"/>`
    + `<path d="M0 -4 C2 -1 3 1 1.5 4 C0.5 6 -2 6 -2.4 3 C-2.7 0 -0.8 -1 0 -4 Z" fill="${TVC.orange2}"/>`
    + (n != null ? `<text x="0" y="3" text-anchor="middle" font-size="7.5" font-weight="800" fill="#3a1500" stroke="#ffe2bf" stroke-width="1.8" paint-order="stroke">${escapeText(String(n))}</text>` : '')
    + '</g>';
}
// Open-end wrench: ONE path - handle, round head and a real U-shaped jaw cut
// out of it - so whatever is behind the wedge (card art through the 50% fill)
// shows through the jaw. The old version faked the jaw with a dark patch,
// which read as a solid block over art (user 2026-11-13: "make it a proper svg").
function tvWrench(cx, cy, s) {
  s = s || 1.25;
  return `<g transform="translate(${cx},${cy}) rotate(-28) scale(${s})">`
    + `<path d="M 2.4 -1.07 L 2.4 10.6 A 2.4 2.4 0 0 1 -2.4 10.6 L -2.4 -1.07 A 6.4 6.4 0 0 1 -3 -12.65 L -3 -7 A 3 3 0 0 0 3 -7 L 3 -12.65 A 6.4 6.4 0 0 1 2.4 -1.07 Z" fill="${TVC.wrench}" stroke="#1f2937" stroke-width="0.6" stroke-linejoin="round"/></g>`;
}
function tvSun(cx, cy, s) {
  s = s || 1.3;
  let rays = '';
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4;
    rays += `<line x1="${(Math.cos(a) * 7.5).toFixed(2)}" y1="${(Math.sin(a) * 7.5).toFixed(2)}" x2="${(Math.cos(a) * 11).toFixed(2)}" y2="${(Math.sin(a) * 11).toFixed(2)}" stroke="${TVC.sun}" stroke-width="2.4" stroke-linecap="round"/>`;
  }
  return `<g transform="translate(${cx},${cy}) scale(${s})">${rays}<circle r="6" fill="${TVC.sun}" stroke="#fff3c4" stroke-width="1"/><circle cx="-1.8" cy="-1.8" r="1.8" fill="#fde68a"/></g>`;
}
function tvPushsat(cx, cy, s) {
  s = s || 1.25;
  return `<g transform="translate(${cx},${cy}) scale(${s})">`
    + `<rect x="-9.5" y="-3.2" width="6" height="6.4" rx="0.6" fill="#5aa0e0" stroke="#cde6ff" stroke-width="0.8"/>`
    + `<rect x="3.5" y="-3.2" width="6" height="6.4" rx="0.6" fill="#5aa0e0" stroke="#cde6ff" stroke-width="0.8"/>`
    + `<rect x="-3" y="-4.2" width="6" height="8.4" rx="1.2" fill="#cbd5e1" stroke="#7b8aa3" stroke-width="0.8"/><circle cx="0" cy="-0.2" r="1.5" fill="#7b8aa3"/>`
    + `<g stroke="#9fd0ff" stroke-width="1.5" stroke-linecap="round" fill="none"><path d="M-3 6.2 L0 8.6 L3 6.2"/><path d="M-3 8.8 L0 11.2 L3 8.8"/></g></g>`;
}

// Does this face carry the Solar property? Solar is a stack-wide BOOLEAN: one
// solar card makes the whole stack solar (extras count as one).
export function faceIsSolar(face) {
  return !!(face && (face.properties || []).some((p) => p && p.key === 'solar' && p.value));
}

export function thrustVisual(card, face, opts = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'thrust-visual';
  // The Tier-2 face is a different technology with different
  // stats. Prefer face-specific thrust/fuel/afterburn when the
  // caller passes a face block; fall back to top-level fields
  // for legacy hand-written cards that don't carry faces.
  const thrust = (face && face.thrust != null ? face.thrust : card.thrust) ?? 0;
  const rawFuel = face && face.fuel != null ? face.fuel : card.fuel;
  const isp = face && face.isp != null ? face.isp : card.isp;
  // Fuel cost per burn. Published-card sheet stores Fuel
  // Consumption directly, so use the face's fuel when present.
  // Fall back to the legacy ceil(thrust / isp) derivation for
  // any hand-written card still on the old ISP schema. Render
  // fractional values to two decimal places (so 0.33 displays
  // as "0.33" instead of being rounded to "0.3" or "1").
  let fuel;
  if (rawFuel != null) {
    fuel = rawFuel;
  } else if (isp >= 50) {
    fuel = 0;
  } else {
    fuel = Math.max(1, Math.ceil(thrust / Math.max(1, isp || 1)));
  }
  const fuelText = Number.isInteger(fuel) ? `${fuel}` : fuel.toFixed(2);
  // Fuel type drives the wedge + droplet colour: water = cyan wedge + light-blue
  // droplet; dirt = grey wedge + grey droplet. Read off the face's Fuel Type.
  const ftype = (face && face.fuelType) || card.fuelType;
  const isDirt = ftype === 'Dirt';
  // GW Thrusters burn isotope (ISO) fuel and afterburn differently from the rest.
  const isGw = card && card.type === 'gw-thruster';
  // Afterburn. Normal thrusters: the number is the FUEL STEPS spent to gain a
  // fixed +1 net thrust. GW Thrusters invert it - burn ONE fuel step to gain
  // that many net thrust - so the number is the thrust GAINED and reads as "+N".
  const afterVal = (face && face.afterburn != null) ? face.afterburn : (card ? card.afterburn : null);
  const afterN = Number(afterVal) || 0;
  const showAfter = afterN > 0;
  const afterTip = isGw
    ? `Afterburn: burn 1 fuel step to add +${afterN} net thrust this turn. This number is the thrust gained, not a fuel cost.`
    : `Afterburn: spend ${afterN} fuel step${afterN === 1 ? '' : 's'} to add +1 net thrust this turn. `
      + `This number is the fuel steps spent to perform afterburn, not a water or aqua cost.`;
  // Centre symbol: Sun (solar power) or Push-sat (beamed power), from the
  // installed face's property booleans.
  const props = (face && face.properties) || card.properties || [];
  const hasProp = (k) => props.some((p) => p && p.key === k && p.value);
  const solar = hasProp('solar');
  const push = hasProp('push');

  // GW gold wedge + gold droplet (isGw computed above), regardless of the
  // water/dirt split that colours the other thrusters.
  const uid = 'tv' + (_tvSeq++);
  const wedge = isGw
    ? tvWedge(TVC.goldTri, TVC.goldTri2, TVC.goldStroke, uid)
    : isDirt
      ? tvWedge(TVC.greyTri, TVC.greyTri2, '#6b7280', uid)
      : tvWedge(TVC.cyanTri, TVC.cyanTri2, TVC.cyanStroke, uid);
  const fuelFill = isGw ? TVC.goldFuel : (isDirt ? TVC.dirt : TVC.water);
  const fuelRim = isGw ? TVC.goldFuelRim : (isDirt ? TVC.dirtRim : TVC.waterRim);
  const center = solar ? tvSun(70, TV_CTR) : (push ? tvPushsat(70, TV_CTR) : '');
  // GW afterburn shows the thrust GAIN as "+N" sitting ON TOP of the flame
  // (centred, drawn over it), not crammed inside it; other thrusters keep the
  // fuel-step count inside.
  const flameGlyph = isGw
    ? tvFlame(70, TV_TOP + 5, null)
      + `<text x="70" y="${TV_TOP + 5}" text-anchor="middle" dominant-baseline="central" font-size="13" font-weight="800" fill="#ffffff" stroke="#3a1500" stroke-width="2.8" paint-order="stroke">+${afterN}</text>`
    : tvFlame(70, TV_TOP, afterN);
  const top = showAfter
    ? `<g data-tip="${escapeText(opts.breakdown?.afterburn || afterTip)}">${flameGlyph}</g>`
    : '';
  const thrustTip = escapeText(opts.breakdown?.thrust || `Thrust: ${thrust}`);
  const fuelTip = escapeText(opts.breakdown?.fuel || `Fuel per burn: ${fuelText} ${ftype || (isGw ? 'ISO' : 'Water')}`);

  wrap.innerHTML = `
    <svg viewBox="${TV_VB}" class="thrust-svg">
      ${wedge}
      ${top}
      ${center}
      <g data-tip="${thrustTip}">${tvCircle(TV_CXL, TV_BASE, thrust, TVC.magenta, TVC.magentaRim)}</g>
      <g data-tip="${fuelTip}">${tvDroplet(TV_CXR, TV_BASE, fuelText, fuelFill, fuelRim)}</g>
    </svg>
  `;
  return wrap;
}

// Modifier triangle for reactor / generator cards that pair with a thruster.
// Dark wedge capped with an open-end WRENCH (this card modifies a thruster I'm
// stacked with, not its own thrust), plus a Sun in the centre when the modifier
// is solar. Thrust mod (+N / -N) sits in a dark-pink circle; fuel mod (×N) in a
// grey droplet, same base row as the regular thrust visual.
export function thrustModVisual(face) {
  const wrap = document.createElement('div');
  wrap.className = 'thrust-visual is-modifier';
  const tm = face.thrustMod;
  const hasTm = tm != null;                    // a numeric thrust modifier (+N / -N)
  const fm = face.fuelMod;
  const tmText = hasTm ? ((tm > 0 ? '+' : '') + tm) : '';
  const fmText = fm == null
    ? ''
    : (Number.isInteger(fm) ? `×${fm}` : `×${fm.toFixed(2)}`);
  const props = face.properties || [];
  const solar = props.some((p) => p && p.key === 'solar' && p.value);
  // A solar-ONLY modifier (no numeric thrust/fuel mod) reads as the dark
  // modifier wedge with just the Sun - it's a boolean that makes the stack
  // solar, not a +N modifier. The Sun sits centred + larger so it's the whole
  // story (user 2026-06-28). A modifier that ALSO carries a number keeps its
  // circle/droplet and the smaller Sun above.
  const solarOnly = solar && !hasTm && fm == null;
  const center = solar ? tvSun(70, solarOnly ? TV_CTR + 4 : TV_CTR, solarOnly ? 2.1 : 1.3) : '';
  const wrenchTop = tvWrench(70, solar ? 40 : 50, 1.25);
  wrap.innerHTML = `
    <svg viewBox="${TV_VB}" class="thrust-svg thrust-svg-mod">
      ${tvDarkWedge()}
      <g data-tip="${solarOnly ? 'Solar modifier: makes the whole stack solar-powered (output scales with distance to the Sun). One is enough; extras do not add.' : 'Thruster modifier'}">${wrenchTop}</g>
      ${center}
      ${hasTm ? `<g data-tip="Thrust modifier: ${escapeText(tmText)}">${tvCircle(TV_CXL, TV_BASE, tmText, TVC.modPink, TVC.magentaRim)}</g>` : ''}
      ${fm != null ? `<g data-tip="Fuel modifier: ${escapeText(fmText)}">${tvDroplet(TV_CXR, TV_BASE, fmText, TVC.dirt, TVC.dirtRim)}</g>` : ''}
    </svg>
  `;
  return wrap;
}

function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

// Tooltip layer for card icons. One floating div per page; we
// reuse it across every [data-tip] target. Hover (mouse) shows
// after a small delay so it doesn't flicker on accidental
// crossings; tap (touch) shows immediately and auto-dismisses
// after TIP_HOLD_MS, or when the user taps somewhere else.
const TIP_HOVER_DELAY = 200;
const TIP_HOLD_MS = 2800;
let _tipEl = null;
let _tipTarget = null;
let _tipHideTimer = null;

function ensureTip() {
  if (_tipEl) return _tipEl;
  _tipEl = document.createElement('div');
  _tipEl.className = 'card-tip';
  _tipEl.setAttribute('role', 'tooltip');
  (document.fullscreenElement || document.body).appendChild(_tipEl);
  document.addEventListener('pointerdown', (e) => {
    if (!_tipTarget) return;
    if (_tipTarget === e.target || _tipTarget.contains(e.target)) return;
    hideTip();
  });
  return _tipEl;
}

function showTip(target, text) {
  const tip = ensureTip();
  tip.textContent = text;
  tip.classList.add('visible');
  // Position above the target; flip below if it'd clip off-screen. The
  // rects are visual (zoomed) pixels; the style values are layout px, so
  // convert through the UI scale before writing them back.
  const r = target.getBoundingClientRect();
  const t = tip.getBoundingClientRect();
  let left = r.left + r.width / 2 - t.width / 2;
  let top = r.top - t.height - 8;
  if (top < 8) top = r.bottom + 8;
  left = Math.max(8, Math.min(window.innerWidth - t.width - 8, left));
  tip.style.left = `${toLayoutPx(left)}px`;
  tip.style.top = `${toLayoutPx(top)}px`;
  _tipTarget = target;
  clearTimeout(_tipHideTimer);
}

function hideTip() {
  if (_tipEl) _tipEl.classList.remove('visible');
  _tipTarget = null;
  clearTimeout(_tipHideTimer);
}

// Bind hover + tap tooltip behaviour to every [data-tip]
// descendant of `root`. Safe to call once per card after build.
// Exported so external callers that render data-tip nodes
// outside renderCard (the rocket-stack headliner triangle, the
// modified-thrust hover tooltip) can wire the hover / tap
// pop-up handlers consistently.
export function attachTipsTo(_root) {
  // Kept for callers; every [data-tip] on the page is handled by the
  // page-wide listeners below, wherever and whenever it was rendered.
  ensureTipDelegation();
}

// One page-wide set of listeners serves every [data-tip], so a tooltip works
// on anything (contract abilities, glyphs, panel text) without each renderer
// having to wire it up. Hover shows after a short delay; a tap or click shows
// it at once and it stays up for TIP_HOLD_MS (or until a tap elsewhere). The
// tap never blocks the element's own action.
let _tipDelegated = false;
let _tipHoverTimer = null;
function ensureTipDelegation() {
  if (_tipDelegated || typeof document === 'undefined') return;
  _tipDelegated = true;
  const tipOf = (e) => {
    const t = e.target;
    const el = t && t.closest ? t.closest('[data-tip]') : null;
    return el && el.getAttribute('data-tip') ? el : null;
  };
  document.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const el = tipOf(e);
    if (!el || el === _tipTarget) return;
    clearTimeout(_tipHoverTimer);
    _tipHoverTimer = setTimeout(() => { if (el.isConnected) showTip(el, el.getAttribute('data-tip')); }, TIP_HOVER_DELAY);
  });
  document.addEventListener('pointerout', (e) => {
    if (e.pointerType === 'touch') return;
    const el = tipOf(e);
    if (!el) return;
    if (e.relatedTarget && el.contains(e.relatedTarget)) return;
    clearTimeout(_tipHoverTimer);
    if (_tipTarget === el) hideTip();
  });
  document.addEventListener('click', (e) => {
    const el = tipOf(e);
    if (!el) return;
    clearTimeout(_tipHoverTimer);
    showTip(el, el.getAttribute('data-tip'));
    _tipHideTimer = setTimeout(hideTip, TIP_HOLD_MS);
  }, true);
}
ensureTipDelegation();
