'use client';

import { useState } from 'react';

/**
 * One key per opening of a dialog that stays mounted, for the component that holds its form: a new
 * key starts the form from `subject`, also when the dialog reopens while the last one is still
 * fading out. A closing dialog keeps the subject it shows, which its page clears in the same update.
 *
 * @param subject - What the dialog opens on, stable while it is open; nothing for a new record.
 */
export function useDialogOpening<T>(open: boolean, subject: T): { key: number; subject: T } {
  const [opening, setOpening] = useState({ open, subject, key: 0 });
  if (open !== opening.open || (open && subject !== opening.subject)) {
    setOpening(open ? { open, subject, key: opening.key + 1 } : { ...opening, open });
  }
  return opening;
}
