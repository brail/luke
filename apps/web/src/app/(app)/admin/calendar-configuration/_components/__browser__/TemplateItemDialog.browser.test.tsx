import { type ComponentProps } from 'react';
import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { TemplateItemDialog } from '../TemplateItemDialog';

/**
 * A new template item of a phase that declares a duration gets its offset proposed: the furthest
 * phase item's offset plus that duration (#158). The proposal never overwrites an offset the user
 * typed, and the item's own `Durata giorni` — the span of the event — is a different field it leaves
 * alone. Every opening starts from the item it is given, with the proposal on again.
 */

const { DESIGN, PROTO, updateItem } = vi.hoisted(() => ({ DESIGN: 'phase-design', PROTO: 'phase-proto', updateItem: vi.fn() }));

vi.mock('../../../../../../lib/trpc', () => ({
  trpc: {
    phase: {
      list: {
        useQuery: () => ({
          data: [
            { id: DESIGN, label: 'Design', durationDays: 30, isActive: true },
            { id: PROTO, label: 'Prototipo', durationDays: 20, isActive: true },
            { id: 'phase-meeting', label: 'Riunione', durationDays: null, isActive: true },
            { id: 'phase-old', label: 'Vecchia', durationDays: null, isActive: false },
          ],
        }),
      },
    },
    seasonCalendar: {
      createTemplateItem: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      updateTemplateItem: { useMutation: () => ({ mutate: updateItem, isPending: false }) },
    },
    company: { profile: { get: { useQuery: () => ({ data: undefined }) } } },
  },
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const dialog = (siblingItems: { id: string; title: string; phaseId: string | null; offsetDays: number }[] = []) => (
  <TemplateItemDialog open onClose={() => undefined} onSaved={() => undefined} templateId="t1" availableFunctions={[]} siblingItems={siblingItems} />
);

async function choosePhase(screen: Awaited<ReturnType<typeof render>>, label: string) {
  await screen.getByRole('combobox', { name: 'Fase', exact: true }).click();
  await screen.getByRole('option', { name: label }).click();
}

test("follows #158's example: Prototype after a Design item at +30 is proposed at +50", async () => {
  const screen = await render(dialog([{ id: 'i1', title: 'Design', phaseId: DESIGN, offsetDays: 30 }]));

  await choosePhase(screen, 'Prototipo');

  await expect.element(screen.getByLabelText('Offset giorni *')).toHaveValue(50);
  await expect.element(screen.getByLabelText('Durata giorni')).toHaveValue(1);
});

test('proposes the duration alone when the template has no phase item yet', async () => {
  const screen = await render(dialog([{ id: 'i1', title: 'Kickoff', phaseId: null, offsetDays: 90 }]));

  await choosePhase(screen, 'Design');

  await expect.element(screen.getByLabelText('Offset giorni *')).toHaveValue(30);
});

test('proposes nothing for a phase with no duration', async () => {
  const screen = await render(dialog());

  await choosePhase(screen, 'Riunione');

  await expect.element(screen.getByLabelText('Offset giorni *')).toHaveValue(0);
});

// 0 too, typed over another value: it equals the field's default, so "dirty" alone could not tell it
// was typed. (Typed over the untouched 0 it changes nothing, and React reports no change.)
test.each([7, 0])('leaves an offset the user typed: %i', async offset => {
  const screen = await render(dialog());

  await screen.getByLabelText('Offset giorni *').fill('5');
  await screen.getByLabelText('Offset giorni *').fill(String(offset));
  await choosePhase(screen, 'Prototipo');

  await expect.element(screen.getByLabelText('Offset giorni *')).toHaveValue(offset);
});

test('leaves an offset applied from the relative calculator', async () => {
  const screen = await render(dialog([{ id: 'i1', title: 'Design', phaseId: DESIGN, offsetDays: 30 }]));

  // Third combobox: the calculator's reference item, after the phase and the day count.
  await screen.getByRole('combobox').nth(2).click();
  await screen.getByRole('option', { name: 'Design (+30gg)' }).click();
  await screen.getByRole('button', { name: 'Usa' }).click();
  await choosePhase(screen, 'Prototipo');

  await expect.element(screen.getByLabelText('Offset giorni *')).toHaveValue(30);
});

// An item kept from before #237 may name an inactive function, which the API refuses to save: the
// dialog shows it by name, marked, so it can be removed. Other inactive functions are not offered.
test('offers an inactive function only where the item has it, so it can be removed (#237)', async () => {
  const item = {
    id: 'item-1', title: 'Sketch', phaseId: null, calendarDaysRelevance: null, offsetDays: 0, durationDays: 1,
    allDay: true, publishExternally: true, description: null, visibilities: [{ templateItemId: 'item-1', functionId: 'fn-sales' }],
  } as unknown as ComponentProps<typeof TemplateItemDialog>['item']; // only the fields the dialog reads
  const functions = [
    { id: 'fn-product', name: 'Prodotto', isActive: true },
    { id: 'fn-sales', name: 'Sales', isActive: false },
    { id: 'fn-retired', name: 'Retail', isActive: false },
  ];
  const screen = await render(
    <TemplateItemDialog open onClose={() => undefined} onSaved={() => undefined} templateId="t1" item={item} availableFunctions={functions} />
  );

  await expect.element(screen.getByText('Sales (non attiva)')).toBeVisible();
  await expect.element(screen.getByText('Retail', { exact: false })).not.toBeInTheDocument();

  await screen.getByRole('checkbox', { name: 'Sales (non attiva)' }).click();
  await screen.getByRole('checkbox', { name: 'Prodotto' }).click();
  await screen.getByRole('button', { name: 'Salva' }).click();

  expect(updateItem).toHaveBeenCalledWith(expect.objectContaining({ id: 'item-1', visibilityFunctionIds: ['fn-product'] }));
});

// An item saved on a phase later retired keeps it shown, marked, instead of a blank picker (#251);
// a retired phase the item does not hold is not offered.
test.each([
  ['an item on a retired phase shows it, marked', 'phase-old', 'Vecchia (non attiva)'],
  ['an item on an active phase is not offered the retired one', DESIGN, 'Design'],
])('%s', async (_case, phaseId, shown) => {
  const item = {
    id: 'item-2', title: 'Sketch', phaseId, calendarDaysRelevance: null, offsetDays: 0, durationDays: 1,
    allDay: true, publishExternally: true, description: null, visibilities: [],
  } as unknown as ComponentProps<typeof TemplateItemDialog>['item']; // only the fields the dialog reads
  const screen = await render(
    <TemplateItemDialog open onClose={() => undefined} onSaved={() => undefined} templateId="t1" item={item} availableFunctions={[]} />
  );
  const picker = screen.getByRole('combobox').nth(0);

  await expect.element(picker).toHaveTextContent(shown);
  await picker.click();
  const offered = screen.getByRole('option').elements().map(o => o.textContent);
  expect(offered.includes('Vecchia (non attiva)')).toBe(phaseId === 'phase-old');
});

test('reopened after an unsaved edit, it starts from its item, and a new item is proposed an offset again', async () => {
  const siblings = [{ id: 'i1', title: 'Design', phaseId: DESIGN, offsetDays: 30 }];
  const sketch = {
    id: 'item-3', title: 'Sketch', phaseId: null, calendarDaysRelevance: null, offsetDays: 12, durationDays: 1,
    allDay: true, publishExternally: true, description: null, visibilities: [],
  } as unknown as ComponentProps<typeof TemplateItemDialog>['item']; // only the fields the dialog reads
  const at = (open: boolean, item?: typeof sketch) => (
    <TemplateItemDialog open={open} onClose={() => undefined} onSaved={() => undefined} templateId="t1" item={item} availableFunctions={[]} siblingItems={siblings} />
  );
  const screen = await render(at(true, sketch));
  const title = screen.getByLabelText('Titolo *');
  const offset = screen.getByLabelText('Offset giorni *');
  await title.fill('Non salvato');
  await offset.fill('99');

  await screen.rerender(at(false));
  await screen.rerender(at(true, sketch));
  await expect.element(title).toHaveValue('Sketch');
  await expect.element(offset).toHaveValue(12);

  await screen.rerender(at(false));
  await screen.rerender(at(true));
  await expect.element(title).toHaveValue('');
  await choosePhase(screen, 'Prototipo');
  await expect.element(offset).toHaveValue(50);
});

test('the deadline count is named by its label', async () => {
  const screen = await render(dialog());

  await expect.element(screen.getByRole('combobox', { name: 'Conteggio giorni scadenza' })).toBeVisible();
});
