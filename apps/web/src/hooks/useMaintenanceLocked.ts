'use client';

import { usePathname } from 'next/navigation';

import { useMaintenanceStatus } from './useMaintenanceStatus';
import { usePermission } from './usePermission';

/**
 * The pages never covered: an administrator signed out during a window must reach the login form to
 * end it, the recovery link (`/auth/reset?token=…`) must work, and signing out stays reachable as a
 * plain address (`/logout`, #238).
 */
const UNCOVERED_PATHS = ['/login', '/auth/reset', '/logout'];

/**
 * Whether the maintenance lock screen covers this page: a window is active and the signed-in user
 * cannot bypass it (`maintenance:update`, the server's `bypassesMaintenance`). A modal that would
 * hold the focus above it steps aside meanwhile (`FullscreenOverlay`).
 */
export function useMaintenanceLocked(): boolean {
  const { state } = useMaintenanceStatus({ follow: false });
  const { can } = usePermission();
  const pathname = usePathname();
  return state?.status === 'ACTIVE' && !can('maintenance:update') && !UNCOVERED_PATHS.includes(pathname);
}
