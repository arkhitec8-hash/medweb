import 'react-native-url-polyfill/auto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { SUPABASE_ANON_KEY, SUPABASE_URL } from '../../config/env';

/**
 * expo-secure-store values should stay under ~2 KB and a session can be larger, so it is stored
 * in chunks with a count key. Web uses supabase-js's default (localStorage).
 */
const CHUNK = 1800;
const keyOf = (key: string) => key.replace(/[^A-Za-z0-9._-]/g, '_');

const secureChunkedStorage = {
  async getItem(key: string): Promise<string | null> {
    const k = keyOf(key);
    const countRaw = await SecureStore.getItemAsync(`${k}__n`);
    if (countRaw === null) return SecureStore.getItemAsync(k);
    const count = Number(countRaw);
    if (!Number.isInteger(count) || count < 0) return null;
    const parts: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const part = await SecureStore.getItemAsync(`${k}__${i}`);
      if (part === null) return null;
      parts.push(part);
    }
    return parts.join('');
  },
  async setItem(key: string, value: string): Promise<void> {
    const k = keyOf(key);
    await secureChunkedStorage.removeItem(key);
    const count = Math.ceil(value.length / CHUNK);
    for (let i = 0; i < count; i += 1) {
      await SecureStore.setItemAsync(`${k}__${i}`, value.slice(i * CHUNK, (i + 1) * CHUNK));
    }
    await SecureStore.setItemAsync(`${k}__n`, String(count));
  },
  async removeItem(key: string): Promise<void> {
    const k = keyOf(key);
    const countRaw = await SecureStore.getItemAsync(`${k}__n`);
    const count = countRaw === null ? 0 : Number(countRaw);
    for (let i = 0; i < count; i += 1) await SecureStore.deleteItemAsync(`${k}__${i}`);
    await SecureStore.deleteItemAsync(`${k}__n`);
    await SecureStore.deleteItemAsync(k);
  },
};

export function createSupabaseClient(): SupabaseClient {
  const web = Platform.OS === 'web';
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      storage: web ? undefined : secureChunkedStorage,
      autoRefreshToken: true,
      persistSession: true,
      detectSessionInUrl: false,
    },
  });
}
