import { expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import { StoredImage } from '../StoredImage';

/** The picture loads lazily from the URL as given, and reports a failed load to whoever shows it. */

test('it asks for the stored URL itself, lazily', async () => {
  const src = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
  const screen = await render(<StoredImage src={src} alt="Logo" className="h-16" />);
  const image = screen.getByRole('img', { name: 'Logo' });

  await expect.element(image).toHaveAttribute('src', src);
  await expect.element(image).toHaveAttribute('loading', 'lazy');
  await expect.element(image).toHaveClass('h-16');
});

test('a failed load reaches onError', async () => {
  const onError = vi.fn();
  await render(<StoredImage src="data:image/gif;base64,broken" alt="Logo" onError={onError} />);

  await expect.poll(() => onError.mock.calls.length).toBe(1);
});
