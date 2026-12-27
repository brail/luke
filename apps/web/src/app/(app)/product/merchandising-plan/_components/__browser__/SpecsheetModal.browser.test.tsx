import { type ComponentProps } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';

import { SpecsheetModal } from '../SpecsheetModal';

/**
 * The API reads the session from the `Authorization: Bearer` header only. The specsheet image
 * upload was a hand-written `fetch` that sent cookies and no header, so every upload was refused.
 * An image added, removed or made the default reads the specsheet again: the edits in progress stay.
 */

const h = vi.hoisted(() => ({
  fetch: vi.fn<(url: string, init: { method: string; headers: Record<string, string> }) => Promise<Response>>(),
  deleteImage: vi.fn(),
  saveHeader: vi.fn(),
  saveComponents: vi.fn(),
  specsheet: {
    id: 'spec-1',
    madeIn: null as string | null,
    components: [] as object[],
    images: [] as Array<{ id: string; url: string; isDefault: boolean; caption: string | null }>,
  },
}));

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { role: 'admin' }, accessToken: 't' } }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../../../lib/trpc', () => {
  const mutation = { useMutation: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }) };
  return {
    trpc: {
      useUtils: () => ({ merchandisingPlan: { getSpecsheet: { invalidate: vi.fn() } } }),
      merchandisingPlan: {
        getSpecsheet: { useQuery: () => ({ data: h.specsheet, isLoading: false }) },
        upsertSpecsheet: { useMutation: () => ({ mutateAsync: h.saveHeader, isPending: false }) },
        upsertComponents: { useMutation: () => ({ mutateAsync: h.saveComponents, isPending: false }) },
        setDefaultImage: mutation,
        deleteImage: { useMutation: () => ({ mutate: h.deleteImage, isPending: false }) },
      },
    },
  };
});

// The upload reads only the id; the header's other fields render empty, which this test ignores.
const row = { id: 'row-1' } as ComponentProps<typeof SpecsheetModal>['row'];

afterEach(() => {
  vi.unstubAllGlobals();
  h.deleteImage.mockReset();
  h.saveHeader.mockReset();
  h.saveComponents.mockReset();
  h.specsheet = { id: 'spec-1', madeIn: null, components: [], images: [] };
});

test('an image upload carries the session token', async () => {
  h.fetch.mockResolvedValue(new Response(JSON.stringify({ id: 'img-1', publicUrl: '/x.png' }), { status: 200 }));
  vi.stubGlobal('fetch', h.fetch);
  await render(<SpecsheetModal open onOpenChange={vi.fn()} row={row} canUpdate onSaved={vi.fn()} />);

  // The drop zone's file input carries no label of its own: it sits inside the dialog's portal.
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[type="file"]');
  if (!input) throw new Error('The specsheet dialog shows no file input');
  await userEvent.upload(input, new File(['png'], 'scarpa.png', { type: 'image/png' }));

  await expect.poll(() => h.fetch.mock.calls.length).toBe(1);
  const [url, init] = h.fetch.mock.calls[0];
  expect(url).toContain('/upload/specsheet-image/spec-1');
  expect(init.headers).toMatchObject({ Authorization: 'Bearer t' });
});

/** Deleting a specsheet image cannot be undone, so it asks first (#303). */
test('deleting an image asks first; Annulla keeps it and the specsheet open', async () => {
  h.specsheet.images = [{ id: 'img-1', url: '/x.png', isDefault: false, caption: null }];
  const screen = await render(<SpecsheetModal open onOpenChange={vi.fn()} row={row} canUpdate onSaved={vi.fn()} />);

  await screen.getByTitle('Elimina immagine').click();
  await expect.element(screen.getByRole('alertdialog')).toBeInTheDocument();
  expect(h.deleteImage).not.toHaveBeenCalled();

  await screen.getByRole('button', { name: 'Annulla' }).click();
  expect(h.deleteImage).not.toHaveBeenCalled();
  await expect.element(screen.getByRole('dialog')).toBeInTheDocument();

  await screen.getByTitle('Elimina immagine').click();
  await screen.getByRole('button', { name: 'Elimina' }).click();
  expect(h.deleteImage).toHaveBeenCalledTimes(1);
  expect(h.deleteImage).toHaveBeenCalledWith({ id: 'img-1' });
});

/** Each mutation's own `onError` toasts; the save used to reject as well, with nobody to catch it. */
test.each([
  ['header', () => h.saveHeader.mockRejectedValue(new Error('Rifiutato'))],
  ['components', () => {
    h.saveHeader.mockResolvedValue({ id: 'spec-1' });
    h.saveComponents.mockRejectedValue(new Error('Rifiutato'));
  }],
])('a refused %s save keeps the specsheet open and rejects nowhere', async (_step, refuse) => {
  refuse();
  const onSaved = vi.fn();
  const onOpenChange = vi.fn();
  const screen = await render(<SpecsheetModal open onOpenChange={onOpenChange} row={row} canUpdate onSaved={onSaved} />);

  await screen.getByRole('button', { name: 'Salva' }).click();

  await expect.poll(() => h.saveHeader.mock.calls.length).toBe(1);
  // Vitest fails the run on an unhandled rejection; the browser reports it in a later task.
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(onSaved).not.toHaveBeenCalled();
  expect(onOpenChange).not.toHaveBeenCalled();
});

test('the specsheet read again for an image keeps the edits; one changed elsewhere replaces them', async () => {
  const component = { id: 'c1', partNumber: null, component: 'Tomaia', material: null, color: null, pantoneNotes: null, order: 0, section: 'UPPER' };
  h.specsheet = { id: 'spec-1', madeIn: 'Italy', components: [component], images: [] };
  const modal = () => <SpecsheetModal open onOpenChange={vi.fn()} row={row} canUpdate onSaved={vi.fn()} />;
  const screen = await render(modal());
  const madeIn = screen.getByLabelText('Made In');
  const names = () => [...document.querySelectorAll<HTMLInputElement>('[role="dialog"] input')].map(i => i.value);
  await expect.element(madeIn).toHaveValue('Italy');
  await expect.poll(names).toContain('Tomaia');
  await madeIn.fill('Portugal');
  const part = [...document.querySelectorAll<HTMLInputElement>('[role="dialog"] input')].find(i => i.value === 'Tomaia');
  if (!part) throw new Error('component name input not found');
  await userEvent.fill(part, 'Tomaia in pelle');

  // As the query answers after an upload: a new specsheet that shares what did not change.
  h.specsheet = { ...h.specsheet, images: [{ id: 'img-1', url: '/x.png', isDefault: true, caption: null }] };
  await screen.rerender(modal());
  await expect.element(screen.getByTitle('Elimina immagine')).toBeInTheDocument();
  await expect.element(madeIn).toHaveValue('Portugal');
  expect(names()).toContain('Tomaia in pelle');

  h.specsheet = { ...h.specsheet, madeIn: 'Spain', components: [{ ...component, component: 'Suola' }] };
  await screen.rerender(modal());
  await expect.element(madeIn).toHaveValue('Spain');
  await expect.poll(names).toContain('Suola');
});
