import { expect, it } from 'vitest';

import { SubmitPendingEmailSchema } from '../auth.js';

const submit = (email: string) => SubmitPendingEmailSchema.safeParse({ username: 'alice', password: 'x', email });

it('takes an address Luke can mail, stored lower-case', () => {
  expect(submit('Alice@Example.com')).toMatchObject({ success: true, data: { email: 'alice@example.com' } });
});

it.each(['alice@ldap.local', 'not an address'])('refuses %s with the text the form shows', email => {
  // The API's error formatter answers with the first issue's message.
  expect(submit(email).error?.issues[0]?.message).toBe('Email non valida');
});
