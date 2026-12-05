// Draws the log mark: a log lying on its side, cut end showing, with saw cuts along its top at log10(1..10),
// bunching toward the far end like a slide rule's C scale. Deterministic.
// Regenerate: node scripts/logmark.mjs > public/log.svg; node scripts/logmark.mjs --mono > public/log-mono.svg
const f = (n) => n.toFixed(2);
const lg = Math.log10;
const C = { disc: "#f4e8d4", bark: "#5e3a22", barkLine: "#3f2616", face0: "#f6dcae", face1: "#d9a466", ring: "#a8693a", cut: "#f0cf98", pith: "#8a5530" };

// The colour mark, on a pale wood-shaving disc so the wide log sits well in a round avatar; tilted up a little
// toward the bunched end, as a slide rule picked up off a desk.
function colour() {
  const top = 23, bot = 43, cy = (top + bot) / 2, ry = (bot - top) / 2, left = 13, right = 57;
  const x0 = left + 8.5, x1 = right - 4;
  const bark = [
    `<path d="M${left} ${top} H${right - 3} Q${right + 1} ${top} ${right + 1} ${cy - 4} V${cy + 4} Q${right + 1} ${bot} ${right - 3} ${bot} H${left} Z" fill="${C.bark}"/>`,
    ...[28.5, 33, 37.5].map((y, i) => `<path d="M${left + 8 + i * 3} ${y} H${right - 6 - i * 4}" stroke="${C.barkLine}" stroke-width="0.9" stroke-linecap="round" opacity="0.7"/>`),
  ];
  const cuts = [];
  for (let k = 1; k <= 10; k++) {
    const x = x0 + (x1 - x0) * lg(k);
    const depth = k === 1 || k === 10 ? 9 : k === 5 ? 6.5 : 4.5;
    cuts.push(`<path d="M${f(x - 1.1)} ${top} L${f(x)} ${f(top + depth)} L${f(x + 1.1)} ${top} Z" fill="${C.cut}"/>`);
  }
  const face = [
    `<ellipse cx="${left}" cy="${cy}" rx="6.2" ry="${ry}" fill="url(#face)" stroke="${C.bark}" stroke-width="1.6"/>`,
    ...[3.2, 6.2].map((r) => `<ellipse cx="${left - 0.3}" cy="${cy + 0.4}" rx="${f(r * 0.6)}" ry="${r}" fill="none" stroke="${C.ring}" stroke-width="1"/>`),
    `<ellipse cx="${left - 0.3}" cy="${cy + 0.4}" rx="0.8" ry="1.2" fill="${C.pith}"/>`,
  ];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<defs><radialGradient id="face" cx="0.5" cy="0.5" r="0.55"><stop offset="0" stop-color="${C.face0}"/><stop offset="1" stop-color="${C.face1}"/></radialGradient></defs>
<circle cx="32" cy="32" r="32" fill="${C.disc}"/>
<g transform="translate(32 32) rotate(-10) scale(1.04) translate(-32.5 -33)">
${[...bark, ...cuts, ...face].join("\n")}
</g>
</svg>
`;
}

// --mono: a black template for the menu bar, where macOS tints it. One solid silhouette with three deep V cuts at
// log10(3, 6, 10), whose gaps shrink toward the far end (a fourth merges at 18pt), and the cut end as a ring
// with a pith dot.
function mono() {
  const top = 18, bot = 46, cy = (top + bot) / 2, ry = (bot - top) / 2, rx = 6, left = 8, right = 62;
  const x0 = left + 6, x1 = right - 8;
  let edge = "";
  for (const k of [3, 6, 10]) {
    const x = x0 + (x1 - x0) * lg(k);
    edge += ` L${f(x - 2)} ${top} L${f(x)} ${top + 14} L${f(x + 2)} ${top}`;
  }
  // The body's left side is the face's right half, so the face shows through as a hole.
  const body = `M${left} ${top}${edge} L${right - 5} ${top} Q${right} ${top} ${right} ${top + 5} V${bot - 5} Q${right} ${bot} ${right - 5} ${bot} L${left} ${bot} A${rx} ${ry} 0 0 0 ${left} ${top} Z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<path d="${body}" fill="#000"/>
<ellipse cx="${left}" cy="${cy}" rx="${rx - 1.6}" ry="${ry - 1.6}" fill="none" stroke="#000" stroke-width="3.2"/>
<ellipse cx="${left}" cy="${cy}" rx="1.8" ry="3" fill="#000"/>
</svg>
`;
}

process.stdout.write(process.argv.includes("--mono") ? mono() : colour());
