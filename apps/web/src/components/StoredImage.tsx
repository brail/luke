import type { ComponentProps } from 'react';

type Props = Omit<ComponentProps<'img'>, 'src' | 'alt' | 'loading'> & { src: string; alt: string };

/**
 * A picture kept in Luke's storage (logos, row photos, specsheet images) or its local preview,
 * requested only when it nears the viewport.
 *
 * Not `next/image`: storage URLs require a session, and its optimizer fetches the source without
 * cookies, so it gets a 401. The API already stores resized variants. A static asset under
 * `public/` uses `next/image`.
 */
export function StoredImage({ alt, ...props }: Props) {
  // eslint-disable-next-line @next/next/no-img-element -- the one place for it: see above
  return <img loading="lazy" alt={alt} {...props} />;
}
