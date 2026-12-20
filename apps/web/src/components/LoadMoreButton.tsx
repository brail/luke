'use client';

import { Button } from './ui/button';

interface LoadMoreButtonProps {
  /** How many rows the table shows so far. */
  shown: number;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => unknown;
}

/**
 * The foot of a paged table (#108): how many rows are shown and a button for the next page, while
 * one follows. A table never presents its first page as the whole list. Takes an infinite query's
 * fields as they are: `<LoadMoreButton shown={rows.length} {...query} />`.
 */
export function LoadMoreButton({ shown, hasNextPage, isFetchingNextPage, fetchNextPage }: LoadMoreButtonProps) {
  if (!hasNextPage) return null;
  return (
    <div className="flex items-center justify-center gap-3 pt-4">
      <span className="text-sm text-muted-foreground">{shown} mostrati</span>
      <Button variant="outline" onClick={() => void fetchNextPage()} disabled={isFetchingNextPage}>
        {isFetchingNextPage ? 'Caricamento…' : 'Carica altri'}
      </Button>
    </div>
  );
}
