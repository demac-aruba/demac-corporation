import React, { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { vanHalfDayScheduleOnDate, type VanHalfDayVersion } from '../../apps/erp-next/lib/van-half-day-history';
import { canonicalVanId } from '../../apps/erp-next/lib/van-identity';
import { listFirestoreCollection } from '../services/firebase';
import { OperationResult, useAppState } from './AppState';

export type VanHalfDayWeekday = 1 | 2 | 3 | 4 | 5 | 6;
export const VAN_HALF_DAY_EFFECTIVE_FROM = '2026-08-01';

export interface VanHalfDaySchedule {
  id: string;
  vanId: string;
  weekday: VanHalfDayWeekday;
  active: boolean;
  workdayStart?: string;
  workdayEnd?: string;
  extraMorningSlot?: string;
  versions?: VanHalfDayVersion[];
  notes?: string;
  updatedAt?: string;
}

type VanHalfDayStateValue = {
  vanHalfDaySchedules: VanHalfDaySchedule[];
  halfDayLoading: boolean;
  halfDayError: string | null;
  refreshVanHalfDays: () => Promise<void>;
  saveDemoVanHalfDaySchedule: (schedule: VanHalfDaySchedule) => OperationResult;
};

const VanHalfDayStateContext = createContext<VanHalfDayStateValue | undefined>(undefined);
const SYNC_INTERVAL_MS = 30_000;

function friendlyError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  if (normalized.includes('permission') || normalized.includes('denied') || normalized.includes('insufficient')) {
    return 'Tu cuenta no tiene acceso a las tardes libres de las vans.';
  }
  if (normalized.includes('network') || normalized.includes('fetch')) {
    return 'No se pudo conectar con Firebase para sincronizar las tardes libres.';
  }
  return `No se pudieron sincronizar las tardes libres: ${message}`;
}

export function VanHalfDayStateProvider({ children }: { children: ReactNode }) {
  const { currentUser } = useAppState();
  const [vanHalfDaySchedules, setVanHalfDaySchedules] = useState<VanHalfDaySchedule[]>([]);
  const [halfDayLoading, setHalfDayLoading] = useState(false);
  const [halfDayError, setHalfDayError] = useState<string | null>(null);

  const refreshVanHalfDays = useCallback(async (showLoader = true) => {
    if (currentUser?.authProvider !== 'firebase') {
      setVanHalfDaySchedules([]);
      setHalfDayError(null);
      return;
    }
    if (showLoader) setHalfDayLoading(true);
    try {
      const remote = await listFirestoreCollection<VanHalfDaySchedule>('vanHalfDaySchedules');
      setVanHalfDaySchedules(remote.sort((a, b) => a.vanId.localeCompare(b.vanId)));
      setHalfDayError(null);
    } catch (error) {
      setHalfDayError(friendlyError(error));
    } finally {
      if (showLoader) setHalfDayLoading(false);
    }
  }, [currentUser?.authProvider]);

  useEffect(() => { void refreshVanHalfDays(true); }, [refreshVanHalfDays, currentUser?.id]);

  useEffect(() => {
    if (currentUser?.authProvider !== 'firebase') return undefined;
    const timer = setInterval(() => { void refreshVanHalfDays(false); }, SYNC_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [currentUser?.authProvider, refreshVanHalfDays]);

  const saveDemoVanHalfDaySchedule = useCallback((schedule: VanHalfDaySchedule): OperationResult => {
    if (currentUser?.authProvider !== 'demo') {
      return { ok: false, message: 'Programa la vigencia del cambio en ERP Next, en Vans → Crew & Schedule.' };
    }
    setVanHalfDaySchedules((previous) => [schedule, ...previous.filter((item) => item.id !== schedule.id)]);
    return { ok: true };
  }, [currentUser?.authProvider]);

  const value = useMemo<VanHalfDayStateValue>(() => ({
    vanHalfDaySchedules,
    halfDayLoading,
    halfDayError,
    refreshVanHalfDays: () => refreshVanHalfDays(true),
    saveDemoVanHalfDaySchedule,
  }), [vanHalfDaySchedules, halfDayLoading, halfDayError, refreshVanHalfDays, saveDemoVanHalfDaySchedule]);

  return <VanHalfDayStateContext.Provider value={value}>{children}</VanHalfDayStateContext.Provider>;
}

export function useVanHalfDayState() {
  const context = useContext(VanHalfDayStateContext);
  if (!context) throw new Error('useVanHalfDayState debe utilizarse dentro de VanHalfDayStateProvider');
  return context;
}

type VanIdentity = { id: string; name?: string };

export function vanWeeklyRuleOnDate(vanId: string, date: string, schedules: VanHalfDaySchedule[], vans: VanIdentity[]) {
  const laneId = canonicalVanId(vanId, vans);
  const schedule = schedules.find((item) => canonicalVanId(item.vanId, vans) === laneId);
  return vanHalfDayScheduleOnDate(schedule, date);
}

export function vanHasHalfDayOnDate(vanId: string, date: string, schedules: VanHalfDaySchedule[], vans: VanIdentity[]) {
  if (date < VAN_HALF_DAY_EFFECTIVE_FROM) return false;
  const weekday = new Date(`${date}T12:00:00`).getDay();
  const rule = vanWeeklyRuleOnDate(vanId, date, schedules, vans);
  return rule != null && rule.active !== false && Number(rule.weekday) === weekday;
}
