import type { LootStreams } from '../systems';

// Independent deterministic streams. Each cursor counts only draws for its own purpose.
export class RandomStreams {
  readonly cursors = new Map<string, number>();
  private readonly streams = new Map<string, () => number>();
  constructor(private readonly seed: number) {}

  stream(name: string) {
    const existing = this.streams.get(name);
    if (existing) return existing;
    let state = this.seed >>> 0;
    for (const ch of name) state = Math.imul(state ^ ch.charCodeAt(0), 16777619) >>> 0;
    let cursor = 0;
    const next = () => {
      this.cursors.set(name, ++cursor);
      state = (state + 0x6d2b79f5) >>> 0;
      let x = Math.imul(state ^ (state >>> 15), state | 1);
      x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
    this.streams.set(name, next);
    return next;
  }

  loot(): LootStreams {
    return { count: this.stream('count'), rarity: this.stream('rarity'), slot: this.stream('slot'),
      level: this.stream('level'), affix: this.stream('affix'), crystal: this.stream('crystal'),
      module: this.stream('module') };
  }
}
