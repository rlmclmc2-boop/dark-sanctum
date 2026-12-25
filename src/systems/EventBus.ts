import type { GameEventMap } from '../types/game';

type Handler<T> = (payload: T) => void;
interface Listener<T> {
  handler: Handler<T>;
  once: boolean;
  fired: boolean;
}

export class TypedEventBus<TMap extends object> {
  private listeners: { [K in keyof TMap]?: Set<Listener<TMap[K]>> } = Object.create(null);

  private subscribe<K extends keyof TMap>(event: K, handler: Handler<TMap[K]>, once: boolean) {
    const bucket = this.listeners[event] ??= new Set<Listener<TMap[K]>>();
    const listener = { handler, once, fired: false };
    bucket.add(listener);
    return () => { bucket.delete(listener); };
  }

  on<K extends keyof TMap>(event: K, handler: Handler<TMap[K]>): () => void {
    return this.subscribe(event, handler, false);
  }

  once<K extends keyof TMap>(event: K, handler: Handler<TMap[K]>): () => void {
    return this.subscribe(event, handler, true);
  }

  off<K extends keyof TMap>(event: K, handler: Handler<TMap[K]>): void {
    const bucket = this.listeners[event];
    if (!bucket) return;
    for (const listener of bucket) {
      if (listener.handler === handler) bucket.delete(listener);
    }
  }

  emit<K extends keyof TMap>(event: K, payload: TMap[K]): void {
    const bucket = this.listeners[event];
    if (!bucket) return;
    for (const listener of [...bucket]) {
      if (listener.once) {
        // An earlier callback may have emitted recursively and consumed this registration.
        if (listener.fired) continue;
        listener.fired = true;
        bucket.delete(listener);
      }
      listener.handler(payload);
    }
  }

  clear(event?: keyof TMap): void {
    if (event === undefined) this.listeners = Object.create(null);
    else delete this.listeners[event];
  }
}

export class EventBus extends TypedEventBus<GameEventMap> {}
