// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

'use client';

import classNames from 'classnames';
import { HeaderGlobalAction, HeaderPanel, InlineNotification, MenuItem, MenuItemDivider } from '@carbon/react';
import { Menu } from '@carbon/icons-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import styles from './HeaderMenu.module.scss';
import { authClient } from '../../lib/auth-client';

export function HeaderMenu() {
  const { t } = useTranslation();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  function handleToggle() {
    setOpen(!open);
  }

  // shortcut: no loading state while signing out; add one if sign-out gets slow.
  async function handleLogout() {
    // Better Auth resolves with `error` for API failures but rejects when the auth server is unreachable.
    const { error } = await authClient.signOut().catch((cause: unknown) => ({ error: cause }));

    if (error) {
      setSignOutFailed(true);
      return;
    }

    router.push('/login');
    // The root layout renders the header from the session, and client navigation doesn't re-render it.
    router.refresh();
    handleToggle();
  }

  return (
    <>
      <HeaderGlobalAction
        aria-label="Header menu"
        tooltipAlignment="end"
        onClick={handleToggle}
        isActive={open}
        className={classNames(open && styles.open)}
      >
        <Menu size={20} />
      </HeaderGlobalAction>
      <HeaderPanel expanded={open} className={styles.headerPanel}>
        {signOutFailed && (
          <InlineNotification hideCloseButton kind="error" title="Sign-out failed. Please try again." />
        )}
        <ul>
          <MenuItem
            label="Support channel"
            onClick={() =>
              window.open(
                t(($) => $.login.supportUrl),
                '_blank',
              )
            }
          />
          <MenuItem
            label={t(($) => $.ui.documentationLabel)}
            onClick={() =>
              window.open(
                t(($) => $.ui.documentationUrl),
                '_blank',
              )
            }
          />
          <MenuItemDivider />
          <MenuItem label="Log out" onClick={handleLogout} />
        </ul>
      </HeaderPanel>
    </>
  );
}
