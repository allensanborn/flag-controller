// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

import { ErrorCode } from 'shared-types';
import { describe, expect, it, vi } from 'vitest';

import Login from '../page';
import resolvePromiseWithData from '../../../test/resolvePromiseWithData';
import resolvePromiseWithProblem from '../../../test/resolvePromiseWithProblem';

describe('Login page', () => {
  it('sends a signed-in user to /flags', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(
      resolvePromiseWithData({ user: { id: 'user-id' }, session: { id: 'session-id' } }),
    );

    await expect(Login({ searchParams: Promise.resolve({ error: undefined }) })).rejects.toMatchObject({
      digest: expect.stringMatching(/^NEXT_REDIRECT;\w+;\/flags;/),
    });
  });

  it('shows the login form to a signed-out user', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(resolvePromiseWithProblem(ErrorCode.Unauthorized));

    await expect(Login({ searchParams: Promise.resolve({ error: undefined }) })).resolves.toBeTruthy();
  });
});
