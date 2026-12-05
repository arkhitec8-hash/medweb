/**
 * Picks the repo: Supabase when EXPO_PUBLIC_SUPABASE_URL and _ANON_KEY are set, otherwise the
 * on-device demo with fictional data.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSupabaseConfigured } from '../config/env';
import { deviceZone } from '../lib/time';
import { DemoRepo } from './demo/DemoRepo';
import type { KeyValueStore } from './demo/store';
import type { HealthRepo } from './repo';

export const asyncStore: KeyValueStore = {
  getItem: (k) => AsyncStorage.getItem(k),
  setItem: (k, v) => AsyncStorage.setItem(k, v),
  removeItem: (k) => AsyncStorage.removeItem(k),
};

export function createRepo(): HealthRepo {
  if (isSupabaseConfigured()) {
    // Required lazily so demo mode never loads the Supabase client.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { SupabaseRepo } = require('./supabase/SupabaseRepo') as typeof import('./supabase/SupabaseRepo');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createSupabaseClient } = require('./supabase/client') as typeof import('./supabase/client');
    return new SupabaseRepo(createSupabaseClient(), asyncStore);
  }
  return new DemoRepo({ store: asyncStore, zone: deviceZone() });
}
