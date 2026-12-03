import { useForm } from 'react-hook-form';
import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import type { CollectionLayoutRowInput } from '@luke/core';

import { Form } from '../../../../../../components/ui/form';
import { TooltipProvider } from '../../../../../../components/ui/tooltip';
import { PlanningSection } from '../CollectionRowSections';


/** The drawer names the row's current phase marked when it was retired (#251), as the table does. */

vi.mock('../../../../../../lib/trpc', () => {
  const answers: Record<string, unknown> = {
    'phase.list': [
      { id: 'design', label: 'Design', color: 'teal', isActive: true },
      { id: 'archive', label: 'Archivio', color: 'gray', isActive: false },
    ],
  };
  const procedure = (path: string): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'useQuery') return () => ({ data: answers[path], isPending: false, isError: false });
        if (key === 'useMutation') return () => ({ mutate: vi.fn(), isPending: false });
        if (key === 'useUtils') return () => ({});
        return procedure(path ? `${path}.${String(key)}` : String(key));
      },
    });
  return { trpc: procedure('') };
});

function Section({ phaseId }: { phaseId: string }) {
  // Only the field the section reads; the rest of the row input is irrelevant here.
  const form = useForm<CollectionLayoutRowInput>({ defaultValues: { phaseId } as CollectionLayoutRowInput });
  return (
    <TooltipProvider>
      <Form {...form}>
        <PlanningSection
          control={form.control} canUpdate planningGroups={[]} mode="edit" rowId="r1" completedAt={null}
          onCompletionChanged={() => undefined}
        />
      </Form>
    </TooltipProvider>
  );
}

test.each([
  ['a retired phase, marked', 'archive', 'Archivio (non attiva)'],
  ['an active phase, as it is', 'design', 'Design'],
])('the current phase line names %s', async (_case, phaseId, expected) => {
  const screen = await render(<Section phaseId={phaseId} />);

  await expect.element(screen.getByText(expected, { exact: true })).toBeVisible();
});
