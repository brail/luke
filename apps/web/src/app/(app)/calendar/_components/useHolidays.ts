'use client';

import { useMemo } from 'react';

import { trpc } from '../../../../lib/trpc';
import { expandDateRangeToIsoDates } from '../utils';

/** A single holiday entry stored in the HolidayMap for a given ISO date key. */
export interface HolidayEntry {
  countryCode: string;
  name: string;
  nameEn: string | null;
}

/** Map from UTC ISO date string ('YYYY-MM-DD') to the holidays falling on that day. */
export type HolidayMap = Map<string, HolidayEntry[]>;

/**
 * The holidays of every configured country, multi-day ranges expanded into a `HolidayMap` keyed by
 * UTC ISO date string. `failed`: the countries or their holidays could not load, so an empty map
 * does not mean "no holidays" (#129).
 */
export function useHolidays(): { holidays: HolidayMap; failed: boolean } {
  const { data: countries, isLoadingError: countriesFailed } = trpc.holidays.listCountries.useQuery(undefined, { staleTime: 60 * 60 * 1000 });
  const countryCodes = useMemo(() => (countries ?? []).map(c => c.code), [countries]);
  const { data, isLoadingError } = trpc.holidays.listHolidays.useQuery(
    { countryCodes },
    { enabled: countryCodes.length > 0, staleTime: 30 * 60 * 1000 },
  );

  const holidays = useMemo(() => {
    const map = new Map<string, HolidayEntry[]>();
    for (const h of data ?? []) {
      const entry: HolidayEntry = { countryCode: h.countryCode, name: h.name, nameEn: h.nameEn ?? null };
      for (const iso of expandDateRangeToIsoDates(new Date(h.startDate), new Date(h.endDate))) {
        const existing = map.get(iso);
        if (existing) existing.push(entry);
        else map.set(iso, [entry]);
      }
    }
    return map;
  }, [data]);

  return { holidays, failed: countriesFailed || isLoadingError };
}
