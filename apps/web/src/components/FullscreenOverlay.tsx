'use client';

import { type ReactNode, useRef } from 'react';

import { useMaintenanceLocked } from '../hooks/useMaintenanceLocked';

import { Dialog, DialogContent, DialogTitle } from './ui/dialog';



interface FullscreenOverlayProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Names the overlay, in its top bar and for assistive technology. */
  title: string;
  /** Shown after the title, left in the top bar. */
  meta?: ReactNode;
  /** Shown right in the top bar. */
  actions?: ReactNode;
  children: ReactNode;
}

/**
 * A page section over the whole viewport, as a modal dialog: Escape closes only the topmost layer
 * (a popover, a drawer or a confirm opened from it first), and the focus stays inside. Hand-rolled
 * overlays with a window Escape listener closed themselves on an Escape meant for a nested layer and
 * let Tab reach the page behind (#111).
 */
export function FullscreenOverlay({ open, onOpenChange, title, meta, actions, children }: FullscreenOverlayProps) {
  // Opened by state, not by a `DialogTrigger`: Radix has no control to give the focus back to.
  const opener = useRef<Element | null>(null);
  // A modal holds the focus and the pointer: over the maintenance lock screen it would leave that
  // screen unusable. It steps aside while the lock is on, and comes back after it.
  const locked = useMaintenanceLocked();
  return (
    <Dialog open={open && !locked} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        onOpenAutoFocus={() => {
          opener.current = document.activeElement;
        }}
        onCloseAutoFocus={e => {
          if (opener.current instanceof HTMLElement && opener.current.isConnected) {
            e.preventDefault();
            opener.current.focus();
          }
        }}
        // Nothing outside the overlay (a toast) is a reason to close it.
        onInteractOutside={e => e.preventDefault()}
        className="left-0 top-0 flex h-screen w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 border-0 p-0 shadow-none data-[state=closed]:animate-none data-[state=open]:animate-none sm:rounded-none"
      >
        <div className="flex shrink-0 items-center justify-between border-b bg-card px-6 py-3">
          <div className="flex items-center gap-3">
            <DialogTitle className="text-sm font-semibold">{title}</DialogTitle>
            {meta}
          </div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </div>
        <div className="flex-1 overflow-y-auto p-6">{children}</div>
      </DialogContent>
    </Dialog>
  );
}
