/** Where the demo data is kept between launches: AsyncStorage in the app, memory in tests. */
export interface KeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export function memoryStore(initial: Record<string, string> = {}): KeyValueStore & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    async getItem(k) {
      return k in data ? (data[k] as string) : null;
    },
    async setItem(k, v) {
      data[k] = v;
    },
    async removeItem(k) {
      delete data[k];
    },
  };
}
