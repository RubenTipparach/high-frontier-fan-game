// Promo Pack 3 crew icons (docs/promo-pack-rules.md), redrawn from the rules
// cards: Ground Crew (figure with two red batons) and Memory (chip). A side with
// no Ground Crew icon prints nothing in its place, so neither do we.
import { crewFaceMarks } from '../../data/crew.js';

const MARKS = {
  ground: {
    svg: '<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="31" fill="#fff"/><g stroke="#d3202f" stroke-width="3" stroke-linecap="round"><path d="M12.5 20.5L15 7.5M51.5 20.5L49 7.5"/></g><g stroke="#33383f" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M21 34L15.5 33L13 26M43 34L48.5 33L51 26"/></g><circle cx="12.3" cy="21.5" r="3.3" fill="#8b9098"/><circle cx="51.7" cy="21.5" r="3.3" fill="#8b9098"/><path d="M19 31.5H45L43 53Q42.800 54.5 41.3 54.5H22.7Q21.2 54.5 21 53Z" fill="#33383f"/><circle cx="32" cy="19.5" r="8" fill="#8b9098"/><path d="M22.5 16.2Q23 8.5 32 8.5T41.5 16.2Q32 13.4 22.5 16.2Z" fill="#33383f"/><path d="M20.5 16h3v7h-3zM40.5 16h3v7h-3z" fill="#33383f"/></svg>',
    tip: 'Ground crew: starts play on this side. Free flip at your anchored Home Bernal.',
  },
  memory: {
    svg: '<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="31" fill="#fff"/><path d="M20 9V15M20 49V55M9 20H15M49 20H55M26 9V15M26 49V55M9 26H15M49 26H55M32 9V15M32 49V55M9 32H15M49 32H55M38 9V15M38 49V55M9 38H15M49 38H55M44 9V15M44 49V55M9 44H15M49 44H55" stroke="#33383f" stroke-width="2.2"/><rect x="14" y="14" width="36" height="36" rx="2.5" fill="#33383f"/><rect x="18.5" y="18.5" width="27" height="27" fill="none" stroke="#fff" stroke-width="1.6"/><g stroke="#fff" stroke-width="2.6" fill="#33383f"><path d="M14 27H34M50 37.5H30"/><circle cx="37" cy="27" r="3"/><circle cx="27" cy="37.5" r="3"/></g></svg>',
    tip: 'Memory: keeps its faceup side when decommissioned, and its privilege needs no Home Bernal.',
  },
};

// The icons for one crew face as an HTML string ('' when it prints none).
export function crewMarksHtml(cardId, faceKey) {
  const marks = crewFaceMarks(cardId, faceKey);
  if (!marks.length) return '';
  return `<span class="crew-marks">${marks.map((m) => `<span class="crew-mark" data-tip="${MARKS[m].tip}">${MARKS[m].svg}</span>`).join('')}</span>`;
}
