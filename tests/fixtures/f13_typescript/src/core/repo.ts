export interface Repo<T> {
  find(id: string): T | undefined;
  save(item: T): void;
}

export class MemoryRepo<T> implements Repo<T> {
  private items = new Map<string, T>();
  find(id: string): T | undefined {
    return this.items.get(id);
  }
  save(item: T): void {
    this.items.set(this.key(item), item);
  }
  private key(item: T): string {
    return String(item);
  }
}
