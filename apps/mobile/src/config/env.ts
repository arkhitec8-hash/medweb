/**
 * Supabase settings come only from EXPO_PUBLIC_* environment variables (see .env.example).
 * With none set, the app runs in demo mode on fictional data. Only the anon key is ever used.
 */
export const SUPABASE_URL = (process.env.EXPO_PUBLIC_SUPABASE_URL ?? '').trim();
export const SUPABASE_ANON_KEY = (process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '').trim();

export function isSupabaseConfigured(url: string = SUPABASE_URL, key: string = SUPABASE_ANON_KEY): boolean {
  return /^https?:\/\/\S+$/.test(url) && key.length > 20 && !url.includes('your-project-ref') && key !== 'your-anon-key';
}
