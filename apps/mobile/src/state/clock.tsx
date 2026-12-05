/** "Now" for screens, refreshed every 30 seconds; replaceable in tests. */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

const ClockCtx = createContext<() => number>(() => Date.now());

export function ClockProvider(props: { now: () => number; children: ReactNode }) {
  return <ClockCtx.Provider value={props.now}>{props.children}</ClockCtx.Provider>;
}

export function useClock(): () => number {
  return useContext(ClockCtx);
}

export function useNow(refreshMs = 30_000): number {
  const clock = useClock();
  const [now, setNow] = useState(() => clock());
  useEffect(() => {
    setNow(clock());
    const t = setInterval(() => setNow(clock()), refreshMs);
    return () => clearInterval(t);
  }, [clock, refreshMs]);
  return now;
}

/** A chosen time that means "now" (and keeps following the clock) until the person picks another. */
export function useWhen(now: number, initial: number | null = null): [number, (ms: number) => void, boolean] {
  const [override, setOverride] = useState<number | null>(initial);
  return [override ?? now, (ms: number) => setOverride(Math.abs(ms - now) < 1000 ? null : ms), override === null];
}
