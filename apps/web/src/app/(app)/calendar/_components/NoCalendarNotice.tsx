'use client';

import { CreateActionButton } from '../../../../components/CreateActionButton';
import { Card, CardContent } from '../../../../components/ui/card';

interface NoCalendarNoticeProps {
  brandName: string;
  seasonName: string;
  canCreate: boolean;
  isCreating: boolean;
  onCreate: () => void;
}

/**
 * Shown above the grid when the brand and season have no calendar yet: opening the page no longer
 * creates one (#156, ADR-056), `Crea calendario` does.
 */
export function NoCalendarNotice({ brandName, seasonName, canCreate, isCreating, onCreate }: NoCalendarNoticeProps) {
  return (
    <Card className="mb-4">
      <CardContent className="flex items-center justify-between gap-4 py-4">
        <p className="text-muted-foreground">Per {brandName} · {seasonName} non c&apos;è ancora un calendario.</p>
        <CreateActionButton
          label="Crea calendario"
          onClick={onCreate}
          canCreate={canCreate}
          resourceName="il calendario"
          isLoading={isCreating}
        />
      </CardContent>
    </Card>
  );
}
