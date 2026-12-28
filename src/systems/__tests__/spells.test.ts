import { expect, it } from 'vitest';
import { DUO_BOONS } from '../../data/duoBoons';
import { CORE_SPELLS, MAGE_MODULES, MODIFIERS, MODIFIER_MATRIX, SUMMONS, TRIGGERS } from '../../data/mageModules';
import type { CoreId, DuoId, ModuleId, SpellLink, SummonId } from '../../types/game';
import { banUpgrade, bindingStillValid, compileLinks, detachMobius, duoEligible, echoSource, refreshDuos,
  retimeCooldown, rollUpgrades, rootCooldownTicks, triggerBatch, triggerTicks } from '../RuleCompiler';

function link(...ids: ModuleId[]): SpellLink {
  return { capacity: Math.max(3, ids.length), slots: ids.map((id, i) => ({ uid: 'slot' + i, id })) };
}
function build(...ids: ModuleId[]) {
  return [{ capacity: 3, slots: [{ id: 'core_ember', uid: 'starter' }] }, link(...ids), link(), link()] as SpellLink[];
}
it('uses a unique catalog of 10 cores, 6 triggers, 8 modifiers, 4 summons and 6 Duos', () => {
  expect([CORE_SPELLS, TRIGGERS, MODIFIERS, SUMMONS, DUO_BOONS].map(x => x.length)).toEqual([10,6,8,4,6]);
  expect(new Set(MAGE_MODULES.map(x => x.id)).size).toBe(28);
  expect([...CORE_SPELLS, ...SUMMONS].filter(s => s.heavy).map(s => s.id)).toEqual([
    'core_meteor','core_thunderpillar','core_gravity','sum_golem',
  ]);
  expect(MODIFIERS.map(m => m.id)).toEqual(['mod_pyro','mod_hydro','mod_cryo','mod_electro',
    'mod_multishot','mod_pierce_chain','mod_expand','mod_focus']);
});
const rows: Record<CoreId | SummonId, string> = {
  core_ember: '弹+2 穿跳 域', core_meteor: '点+1 脉+1 域', core_tidebolt: '弹+2 穿跳 域',
  core_rain: '点+1 雨+1 时域', core_icelance: '弹+2 穿跳 域', core_frostnova: '点+1 脉+1 域',
  core_chainlightning: '弧+1 跳+2 域', core_thunderpillar: '点+1 脉+1 域',
  core_orbitblades: '刃+1 禁配 时域', core_gravity: '点+1 脉+1 时域', sum_skelmage: '只+1 穿跳 仆域',
  sum_golem: '只+1 禁配 仆域', sum_turret: '只+1 穿跳 仆域', sum_imp: '只+1 禁配 仆域',
};
for (const id of Object.keys(rows) as (CoreId | SummonId)[]) {
  const summon = id.startsWith('sum_');
  const expected = ['火','水','冰',summon ? '雷仆' : '雷', ...rows[id].split(' '), summon ? '仆焦' : '焦'];
  MODIFIERS.forEach((mod, i) => it(id + ' binds ' + mod.id, () => {
    const result = compileLinks(build(id, mod.id));
    const effect = expected[i];
    expect(MODIFIER_MATRIX[id][i]).toBe(effect);
    expect(result.ok).toBe(effect !== '禁配');
    if (!result.ok) return;
    const seg = result.chains[1].segments[0];
    if (mod.convert) expect(seg.element).toBe(mod.convert);
    if (effect === '弹+2') expect(seg.count).toBe(3);
    if (effect === '穿跳') expect([seg.chains, seg.pierces]).toEqual([2, id === 'core_tidebolt' ? 3 : 2]);
    if (effect === '跳+2') expect(seg.chains).toBe(4);
    if (effect === '脉+1' || effect === '雨+1') expect(seg.extraPulses).toBe(1);
    if (effect === '只+1') expect([seg.count, seg.damageFactor]).toEqual([2,1]);
    if (effect === '刃+1') expect(seg.count).toBe(3);
    if (effect === '点+1' || effect === '弧+1') expect(seg.count).toBe(2);
    if (mod.id === 'mod_expand') expect([seg.radiusBonus, seg.minionHp]).toEqual([0.4, summon ? 0.25 : 0]);
    if (mod.id === 'mod_focus') expect([seg.damageBonus, seg.mastery, seg.radiusBonus]).toEqual([0.45,40,summon ? 0 : -0.2]);
  }));
}
it('rejects illegal grammar, capacities, root replacement, holes and duplicate or unowned instances', () => {
  const invalid: ModuleId[][] = [
    ['mod_focus'], ['trig_hit'], ['core_rain','core_ember'], ['trig_hit','core_ember'],
    ['core_rain','trig_hit','mod_focus'], ['core_ember','trig_minion','sum_imp'],
    ['core_ember','trig_kill','trig_crit','sum_imp'], ['sum_imp','trig_cwdt','core_rain'],
    ['trig_cwdt','core_meteor','trig_hit','core_rain','mod_pyro','mod_focus'],
  ];
  for (const ids of invalid) {
    const parsed = compileLinks(build(...ids));
    expect(parsed.ok).toBe(false);
    expect(parsed.errors[0].reason).toMatch(/[\u4e00-\u9fff]/);
    expect(parsed.chains).toEqual([]);
  }
  expect(compileLinks(build('mod_focus')).errors[0].reason).toBe('需要左侧法术');
  expect(compileLinks(build('core_rain','trig_minion','core_ember')).errors[0].reason).toBe('只能跟在召唤之后');
  for (const first of [link(), link('trig_cwdt','core_ember')]) {
    const parsed = compileLinks([first,link(),link(),link()]);
    expect(parsed.ok).toBe(false);
    expect(echoSource(parsed)).toBeNull();
  }
  const summonRoot = compileLinks([link('sum_imp'),link(),link(),link()]);
  expect(summonRoot.ok).toBe(false);
  expect(echoSource(summonRoot)).toBeNull();
  const secondChainCore = compileLinks([link(),link('core_rain'),link(),link()]);
  expect(secondChainCore.ok).toBe(false);
  expect(echoSource(secondChainCore)).toBeNull();
  const substitute = build();
  substitute[0].slots[0].id = 'core_icelance';
  substitute[0].slots[0].uid = 'replacement';
  expect(compileLinks(substitute, {}, { previous: compileLinks(build()) }).ok).toBe(false);
  substitute[0].slots[0].id = 'core_ember';
  expect(compileLinks(substitute, {}, { previous: compileLinks(build()) }).ok).toBe(false);
  substitute[0].slots[0].uid = 'starter';
  expect(compileLinks(substitute).ok).toBe(true);
  Object.assign(substitute[0].slots[0], { enabled: false });
  expect(compileLinks(substitute).ok).toBe(false);
  const candidate = build('core_rain');
  candidate[1].slots[0].uid = 'starter';
  expect(compileLinks(candidate).ok).toBe(false);
  delete candidate[1].slots[0];
  expect(compileLinks(candidate).ok).toBe(false);
  expect(compileLinks(build(), {}, { owned: [] }).ok).toBe(false);
  expect(compileLinks(build('core_ember','mod_focus','mod_pyro','mod_hydro'), {}, { capacities:[3,3,3,3] }).ok).toBe(false);
});
it('binds legal passive and active loops, and returns a detached tail without mutating the original', () => {
  const links = build('sum_turret', 'mod_electro', 'trig_minion');
  expect(compileLinks(links).ok).toBe(false);
  const result = compileLinks(links, { leg_mobius: true });
  expect(result.ok).toBe(true);
  const binding = result.chains[1]!.bindings[0];
  expect(binding).toMatchObject({ loop:true, left:'slot0', right:'slot0', uid:'slot2' });
  const detached = detachMobius(links);
  expect(detached.returned).toEqual([{ id:'trig_minion', uid:'slot2' }]);
  expect(detached.compilation.ok).toBe(true);
  expect(bindingStillValid(detached.compilation, 1, binding)).toBe(false);
  expect(links[1].slots).toHaveLength(3);
  expect(compileLinks(build('trig_cwdt','sum_golem','trig_minion','core_meteor')).ok).toBe(true);
  expect(compileLinks(build('trig_cwdt','sum_golem','trig_minion'),{leg_mobius:true}).ok).toBe(false);
});
it('applies only the final conversion, extends rain before adding repeats, and never penalizes saturated shots', () => {
  const converted = compileLinks(build('core_gravity','mod_pyro','mod_hydro'));
  expect(converted.chains[1]!.segments[0]).toMatchObject({ element:'water', units:1, damageBonus:0, radiusBonus:0.15, overwritten:['slot1'] });
  const rain = compileLinks(build('core_rain','mod_pierce_chain','mod_expand'));
  expect(rain.chains[1]!.segments[0]).toMatchObject({ rainPulses:10, durationTicks:300 });
  const links = build('core_tidebolt','mod_multishot');
  const partial = compileLinks(links, {}, { stats: { projectileCount: 4 } });
  expect(partial.chains[1]!.segments[0]).toMatchObject({ count:5, damageFactor:0.75 });
  expect(partial.warnings).toHaveLength(1);
  const stats = { projectileCount:5 };
  expect(compileLinks(links, {}, { stats }).ok).toBe(false);
  const rescaled = compileLinks(links, {}, { stats, previous:partial });
  expect(rescaled.chains[1]!.segments[0].damageFactor).toBe(1);
});
it('reserves capped gains for retained bindings regardless of a new modifier’s slot', () => {
  for (const [spell, id, stats] of [
    ['core_chainlightning','mod_pierce_chain',{}],
    ['core_tidebolt','mod_pierce_chain',{ pierceCount: 1, chainCount: 2 }],
    ['core_ember','mod_multishot',{ projectileCount: 3 }],
  ] as const) {
    const links = build(spell,id);
    const previous = compileLinks(links, {}, { stats });
    expect(previous.ok).toBe(true);
    for (const slot of [1,2]) {
      const candidate = structuredClone(links);
      candidate[1].slots.splice(slot,0,{ id, uid:'extra' });
      const result = compileLinks(candidate, {}, { previous, stats });
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual([{ chain:1,slot,reason:'已达上限，此修饰不会生效' }]);
    }
  }
  const links = build('core_ember','mod_pierce_chain');
  const previous = compileLinks(links);
  links[1].slots.splice(1,0,{ id:'mod_pierce_chain', uid:'partial' });
  const partial = compileLinks(links, {}, { previous, stats: { pierceCount: 2, chainCount: 1 } });
  expect(partial.ok).toBe(true);
  expect(partial.chains[1]!.segments[0]).toMatchObject({ pierces:4, chains:4 });
  expect(partial.warnings[0].slot).toBe(1);
});
it('honors fractional batches, a single shared lock, depth and independent cooldown clocks', () => {
  expect(TRIGGERS.map(t => triggerTicks(t.id, 0.65))).toEqual([6,6,6,6,6,9]);
  expect(rootCooldownTicks(0.7,0,0)).toBe(42);
  expect(rootCooldownTicks(4.5,0.7,2)).toBe(27);
  expect(rootCooldownTicks(0.7,0.35,0.6)).toBe(18);
  expect(rootCooldownTicks(4.5,0.1 + 0.2,0.4)).toBe(135);
  expect(triggerTicks('trig_hit',0.2)).toBe(12);
  expect(retimeCooldown(1,3,10)).toBe(4);
  const stats = { triggerChance:1 };
  const counts = Array.from({length:100},(_,i) => triggerBatch('trig_hit', 12, 0, 3, stats, () => i / 100));
  expect(counts.filter(c => c.count === 2)).toHaveLength(35);
  expect(counts.filter(c => c.count === 1)).toHaveLength(65);
  expect(counts.every(c => c.ready === 27)).toBe(true);
  const noDraw = () => { throw new Error('unexpected roll'); };
  expect(triggerBatch('trig_hit',26,27,0,stats,noDraw)).toEqual({ count:0,ready:27 });
  expect(triggerBatch('trig_hit',27,27,4,stats,noDraw)).toEqual({ count:0,ready:27 });
  expect(triggerBatch('trig_hit',27,27,0,{},()=>0.99)).toEqual({ count:0,ready:27 });
});
it('requires committed and researched effective segments for every Duo', () => {
  const samples: [DuoId,ModuleId[]][] = [
    ['duo_thermal',['core_icelance']], ['duo_resonance',['trig_cwdt','sum_golem']],
    ['duo_stormlegion',['core_rain','trig_hit','sum_turret']], ['duo_shrapnel',['sum_imp']],
    ['duo_aftershock',['sum_skelmage']], ['duo_permafrost',['core_rain','trig_hit','core_icelance']],
  ];
  for (const [id, ids] of samples) {
    const committed = compileLinks(build(...ids));
    expect(duoEligible(id, committed, true)).toBe(true);
    expect(duoEligible(id, committed, false)).toBe(false);
    expect(duoEligible(id, compileLinks(build()), true)).toBe(false);
    expect(duoEligible(id, compileLinks(build(...ids, 'trig_hit')), true)).toBe(false);
  }
  const inactive = compileLinks(build('core_rain','mod_cryo','mod_pyro'));
  const id = 'duo_thermal';
  const dormant = refreshDuos({ owned:[id], active:[id], ready:{ [id]:72 }, buffs:[{ id,stacks:1,until:180 }],
    pending:[{id, dueTick:32, uid:'job'}] },inactive,true);
  expect(dormant).toMatchObject({ active:[], buffs:[], pending:[], ready:{ [id]:72 } });
  expect(refreshDuos(dormant,compileLinks(build('core_icelance')),true).active).toEqual([id]);
});
it('draws one independent Duo in the last slot and preserves it across ordinary rerolls and bans', () => {
  const links = build('core_icelance');
  const pool = { links, committed:compileLinks(links), researched:true, fourthPage:true, owned:[], banned:[], rerolls:1, bans:1 };
  const first = rollUpgrades(pool, () => 0.18);
  expect(first.choices).toHaveLength(4);
  expect(first.choices.at(-1)).toEqual({ kind:'duo', id:'duo_thermal' });
  const second = rollUpgrades(pool, () => 0.8, first.choices);
  expect(second.choices.at(-1)).toEqual(first.choices.at(-1));
  expect(second.pool.rerolls).toBe(0);
  expect(rollUpgrades(pool, () => 0.2).choices.some(c=>c.kind==='duo')).toBe(false);
  expect(rollUpgrades({ ...pool, owned:['duo_thermal'] }, () => 0).choices.some(c=>c.kind==='duo')).toBe(false);
  const removed = banUpgrade(pool, first.choices, 0, () => 0);
  expect(removed.pool.bans).toBe(0);
  expect(removed.choices).not.toContainEqual(first.choices[0]);
  expect(removed.choices.at(-1)).toEqual(first.choices.at(-1));
  expect(() => banUpgrade(pool, [{kind:'module', id:'core_ember'}], 0, () => 0)).toThrow('不可禁用');
  expect(pool.banned).toEqual([]);
});
