'use client';

import { ShieldAlert } from 'lucide-react';
import Link from 'next/link';
import { useLayoutEffect, useState } from 'react';

import LogoLockup from '../LogoLockup';
import { LogoutForm } from '../system/LogoutForm';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from '../ui/alert-dialog';

interface MaintenanceLockScreenProps {
  message: string | null;
}

/**
 * Full-screen block shown to non-admin users while maintenance mode is `ACTIVE`.
 * Covers the app rather than unmounting it, so the app tree stays intact and simply reappears once
 * the state flips back to `INACTIVE`, with the focus where it was. An alert dialog, mounted when the
 * window starts: the top modal layer, usable whatever dialog is open below it (#355). `Esci` signs
 * the user out (#238); the link leads an administrator signed out during the window to the login
 * form, which it never covers.
 */
export function MaintenanceLockScreen({ message }: MaintenanceLockScreenProps) {
  // The last modal to open is the top one: when another takes the focus, this one is mounted again.
  const [layer, setLayer] = useState(0);

  useLayoutEffect(() => {
    const focused = document.activeElement;
    // Once the dialog has let the focus go.
    return () => { setTimeout(() => { if (focused instanceof HTMLElement) focused.focus(); }); };
  }, []);

  return (
    <AlertDialog key={layer} open>
      <AlertDialogContent
        // The screen itself, not `Esci`: whoever is typing must not sign out with the next Enter.
        onOpenAutoFocus={e => {
          e.preventDefault();
          if (e.currentTarget instanceof HTMLElement) e.currentTarget.focus();
        }}
        onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setLayer(n => n + 1); }}
        className="left-0 top-0 flex h-screen w-screen max-w-none translate-x-0 translate-y-0 items-center justify-center border-0 bg-background/95 p-0 shadow-none outline-none backdrop-blur-sm data-[state=open]:animate-none sm:rounded-none"
      >
        <div className="mx-4 flex max-w-md flex-col items-center gap-4 text-center">
          <LogoLockup variant="stacked" />
          <ShieldAlert className="h-10 w-10 text-amber-500" />
          <AlertDialogTitle asChild>
            <h1 className="text-xl">Sistema in manutenzione</h1>
          </AlertDialogTitle>
          <AlertDialogDescription>
            {message || 'Il sistema è temporaneamente non disponibile per manutenzione. Riprova tra qualche minuto.'}
          </AlertDialogDescription>
          <LogoutForm />
          <Link href="/login" className="text-xs text-muted-foreground underline-offset-4 hover:underline">
            Accesso amministratori
          </Link>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
