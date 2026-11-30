// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { authClient } from '../../../lib/auth-client';
import { HeaderMenu } from '../HeaderMenu';

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => router,
}));

type SignOutOptions = { fetchOptions?: { onSuccess?: () => void } };

describe('HeaderMenu', () => {
  beforeEach(() => {
    router.push.mockClear();
    router.refresh.mockClear();
  });

  it('handles menu items', async () => {
    const open = vi.spyOn(window, 'open');
    vi.mocked(authClient.signOut).mockResolvedValueOnce({ data: { success: true }, error: null } as never);

    render(<HeaderMenu />);

    await userEvent.click(screen.getByLabelText('Header menu'));
    await userEvent.click(screen.getByText('Support channel'));

    await waitFor(() => {
      expect(open).toHaveBeenCalledExactlyOnceWith('login.supportUrl', '_blank');
    });

    await userEvent.click(screen.getByText('ui.documentationLabel'));

    await waitFor(() => {
      expect(open).toHaveBeenCalledTimes(2);
      expect(open).toHaveBeenCalledWith('ui.documentationUrl', '_blank');
    });

    await userEvent.click(screen.getByText('Log out'));

    await waitFor(() => {
      expect(authClient.signOut).toHaveBeenCalledOnce();
    });
  });

  it('refreshes the server-rendered header after signing out', async () => {
    vi.mocked(authClient.signOut).mockImplementationOnce((async (options?: SignOutOptions) => {
      options?.fetchOptions?.onSuccess?.();
      return { data: { success: true }, error: null };
    }) as never);

    render(<HeaderMenu />);

    await userEvent.click(screen.getByLabelText('Header menu'));
    await userEvent.click(screen.getByText('Log out'));

    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/login'));
    expect(router.refresh).toHaveBeenCalled();
  });

  it('shows an error when signing out fails', async () => {
    vi.mocked(authClient.signOut).mockResolvedValueOnce({
      data: null,
      error: { status: 500, statusText: 'Internal Server Error' },
    } as never);

    render(<HeaderMenu />);

    await userEvent.click(screen.getByLabelText('Header menu'));
    await userEvent.click(screen.getByText('Log out'));

    expect(await screen.findByText('Sign-out failed. Please try again.')).toBeInTheDocument();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('shows an error when the auth server cannot be reached', async () => {
    vi.mocked(authClient.signOut).mockRejectedValueOnce(new TypeError('fetch failed'));

    render(<HeaderMenu />);

    await userEvent.click(screen.getByLabelText('Header menu'));
    await userEvent.click(screen.getByText('Log out'));

    expect(await screen.findByText('Sign-out failed. Please try again.')).toBeInTheDocument();
    expect(router.push).not.toHaveBeenCalled();
  });
});
