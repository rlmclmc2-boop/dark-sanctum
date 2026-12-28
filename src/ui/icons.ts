// The folded corner and incoming hook identify families even in a monochrome cooldown slot.
const fold = 'M2 10v12h12L2 10z';
const hook = 'M2 4v10a4 4 0 0 0 4 4h5m-3-3 3 3-3 3';
const marks: Record<string, string> = {
  sanctum: 'M2 20h20M4 18V8l4 4V7l4-5 4 5v5l4-4v10M9 20v-5l3-4 3 4v5M12 5v3',
  lock: 'M6 10V8a6 6 0 0 1 12 0v2M4 10h16v11H4zM12 14v3',
  equipped: 'M3 12l6 6L21 5',
  soul: 'M9 15l6-6M9 10l-2-1-4 4a5 5 0 0 0 7 7l4-4-1-2M15 14l2 1 4-4a5 5 0 0 0-7-7l-4 4 1 2',
  door: 'M11 21H4V3h12v4M8 20V6l8-3M11 13h11l-4-4m4 4-4 4',
  settings: 'M10 2h4l1 3 2 1 3-1 2 4-2 2v2l2 2-2 4-3-1-2 1-1 3h-4l-1-3-2-1-3 1-2-4 2-2v-2L2 9l2-4 3 1 2-1zM16 12a4 4 0 1 0-8 0 4 4 0 1 0 8 0',
  clothes: 'M8 3l-6 4 2 5 3-2-1 10 6 2 6-2-1-10 3 2 2-5-6-4-4 5zM7 15l5 2 5-2M12 8v9',
  shoes: 'M6 3h11l-1 10 5 3v4H4v-4l3-4zM7 8h9M5 16l9 1 3-3',
  amulet: 'M3 2l7 9m11-9-7 9M12 9l6 6-6 7-6-7zM12 13l2 2-2 3-2-3z',
  ring: 'M9 8a7 7 0 1 0 6 0M6 5l3-3h6l3 3-6 6zM6 5h12',
  white: 'M5 5h14v14H5z', green: 'M3 21L15 9M6 18C0 8 13 4 21 3c0 9-3 19-15 15Z',
  blue: 'M3 4l9 8 9-8M3 12l9 8 9-8',
  gold: 'M12 2v4m0 12v4M2 12h4m12 0h4M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2M16 12a4 4 0 1 0-8 0 4 4 0 1 0 8 0',
  rainbow: 'M2 9l5-6h10l5 6-10 13zM2 9h20M12 22L8 9l4-6 4 6z',
  coin: 'M22 12a10 10 0 1 0-20 0 10 10 0 1 0 20 0M19 12a7 7 0 1 0-14 0 7 7 0 1 0 14 0M12 8l3 4-3 4-3-4z',
  embers: 'M3 15h18l-4 5H7zM12 2c1 5-6 6-4 10m4 0 3-5c1 2 3 3 2 5',
  shards: 'M3 19l3-10 4 3-4 9zM10 20l3-15 5-3 2 7-6 11zM18 21l1-6 3-2-1 6z',
  crystals: 'M12 2l8 7-2 9-6 4-6-4-2-9zM4 9l8 3 8-3M12 2l-3 9 3 11 3-11z',
  duo: 'M15 12a7 7 0 1 0-14 0 7 7 0 0 0 14 0M23 12a7 7 0 1 0-14 0 7 7 0 0 0 14 0',
  sword: 'M4 20l7-7M5 11l8 8M8 14L17 3l5-1-1 5-11 9M3 18l3 3',
  shield: 'M3 5l9-3 9 3-1 9-8 8-8-8zM12 6v11',
  crown: 'M2 6l6 6 4-9 4 9 6-6-3 12H5zM6 21h12',
  arrow: 'M12 2L3 20l9-5 9 5z',
  blink: 'M2 9l8-6-3 6h7l-9 12 2-9H2M15 5l6 7-8 7',
  bag: 'M9 6V3h6v3M6 7h12l3 5v8H3v-8zM4 12l8 3 8-3M12 14v3',
  pause: 'M6 4h4v16H6zM14 4h4v16h-4z', resume: 'M6 3v18l15-9z',
  plus: 'M5 12h14M12 5v14', close: 'M5 5l14 14M5 19L19 5',
  core_ember: 'M12 22C2 22 1 12 7 8l1 5c3-3 4-7 2-11 6 2 8 7 7 10l3-3c3 6-1 13-8 13zM12 22c-5-3-2-6 1-9 0 4 4 5-1 9z',
  core_meteor: 'M2 15L11 4M9 10l12-8-5 13M21 9l-7 10M14 16a6 6 0 1 0-12 0 6 6 0 1 0 12 0',
  core_tidebolt: 'M12 2Q0 15 12 19 24 15 12 2ZM4 16c-10 8 26 8 16 0',
  core_rain: 'M6 12a4 4 0 0 1 1-8 6 6 0 0 1 11 3 3 3 0 0 1 0 6M8 12l-4 7M14 12L8 22M19 14l-4 7',
  core_icelance: 'M3 21l4-10L21 3l-8 14zM3 21L21 3M7 11l6 6',
  core_frostnova: 'M12 1v22M3 6l18 12M3 18L21 6M12 5l6 4v6l-6 4-6-4V9z',
  core_chainlightning: 'M15 1L4 14h7L8 23l12-14h-7z',
  core_thunderpillar: 'M2 19l10 3 10-3M8 2h9l-4 7h4L8 20l3-9H7z',
  core_orbitblades: 'M4 8Q18-3 21 13L11 6zM20 16Q6 27 3 11l10 7zM11 12h2',
  core_gravity: 'M20 7C9-5-5 13 9 20c11 5 17-12 6-13-8-2-9 10-1 8l1-3',
  sum_skelmage: 'M7 17C-2 11 5 2 12 2s14 9 5 15v4H7zM7 10l3 2m7-2-3 2m-2 6v3',
  sum_golem: 'M4 5l8-3 8 3 2 9-5 7H7l-5-7zM4 5l5 8 3-5 3 5 5-8M9 17h6',
  sum_turret: 'M3 20h18M6 17h12l-2-7H8zM10 10V3h4v7M3 12l2-6m16 6-2-6',
  sum_imp: 'M2 3l5 6 5-3 5 3 5-6-2 13-8 6-8-6zM7 12l3 2m7-2-3 2',
  trig_hit: hook + 'M15 2v3m0 8v3M8 9h3m8 0h3M20 9a5 5 0 1 0-10 0 5 5 0 1 0 10 0',
  trig_crit: hook + 'M15 2l2 5 5 2-5 2-2 6-2-6-5-2 5-2z',
  trig_reaction: hook + 'M12 2h6m-5 0v5l-4 6h12l-4-6V2m-6 8h8',
  trig_kill: hook + 'M9 3l12 12m0-12L9 15M8 9l7 7 7-7',
  trig_minion: hook + 'M12 15v-3C5 7 10 2 15 2s10 5 3 10v3zM12 8l1 1m5-1-1 1',
  trig_cwdt: hook + 'M8 4l7-2 7 2-1 7-6 5-6-5zM16 3l-2 5h3l-3 6',
  mod_pyro: fold + 'M15 2c0 4-2 6-4 7l-1-3C4 17 24 20 20 8l-2 2c1-3-1-6-3-8z',
  mod_hydro: fold + 'M15 2C12 6 9 9 10 12a5 5 0 0 0 10 0c1-3-2-6-5-10z',
  mod_cryo: fold + 'M15 2v14M9 5l12 8m0-8L9 13',
  mod_electro: fold + 'M17 2L9 10h5l-1 7 8-10h-5z',
  mod_multishot: 'M12 22V2l-3 4m3-4 3 4M12 22L3 8v5m0-5 5 1M12 22l9-14v5m0-5-5 1',
  mod_pierce_chain: 'M2 12h20l-5-4m5 4-5 4M7 4v16M12 4v16',
  mod_expand: 'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6M3 3l18 18M3 21L21 3',
  mod_focus: 'M3 3l6 6V4M9 9H4m17 12-6-6v5m0-5h5M3 21l6-6m12-12-6 6',
  el_fire: 'M12 21c-4.5 0-7-3.2-7-7 0-3 2-5.4 3.5-7 .2 1.8 1 2.8 1.5 3.2C11.4 7.5 12.2 4.8 11.5 2c4.2 2 6.8 6 6.5 10.2.8-.6 1.4-1.4 1.8-2.4 1.4 2.4 1.2 6.4-.8 8.8-1.6 1.6-4.1 2.4-7 2.4z',
  el_water: 'M12 2.5C8.5 7.4 6 10.6 6 13.8a6 6 0 0 0 12 0c0-3.2-2.5-6.4-6-11.3zM5 19.5c2.2 1.4 4.5 2 7 2s4.8-.6 7-2',
  el_ice: 'M12 2v20M3.5 7l17 10M3.5 17l17-10M12 6.5l4.8 2.8v5.4L12 17.5l-4.8-2.8V9.3z',
  el_lightning: 'M14.5 2L5 13.5h6.5L9 22l10-12h-6.2z',
  el_frozen: 'M12 2.5l8 4.6v9.8l-8 4.6-8-4.6V7.1zM12 7v10M7.5 9.6l9 4.8M16.5 9.6l-9 4.8',
  undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 1 1 0 12h-3',
  arrange: 'M4 7h6M14 7h6M4 12h16M4 17h6M14 17h6M10 5v4M14 15v4',
  map: 'M3 6.5l6-3 6 3 6-3v14l-6 3-6-3-6 3zM9 3.5v14M15 6.5v14',
};
const aliases: Record<string, string> = {
  ring1: 'ring', ring2: 'ring', weapon: 'sword',
};
export function icon(name: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'ds-icon');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', marks[aliases[name] ?? name] ?? marks.plus);
  svg.append(path);
  return svg;
}

