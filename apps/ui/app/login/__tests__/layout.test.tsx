// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import LoginLayout from '../layout';

const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => router,
}));

describe('Login layout', () => {
  it('refreshes the root layout once so a stale signed-in header is replaced', () => {
    const { rerender } = render(
      <LoginLayout>
        <p>Login form</p>
      </LoginLayout>,
    );
    rerender(
      <LoginLayout>
        <p>Login form</p>
      </LoginLayout>,
    );

    expect(screen.getByText('Login form')).toBeInTheDocument();
    expect(router.refresh).toHaveBeenCalledOnce();
  });
});
