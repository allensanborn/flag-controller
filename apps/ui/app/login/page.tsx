// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

import { redirect } from 'next/navigation';

import getSession from '../../api/requests/getSession';
import { LoginForm } from '../../features/LoginForm/LoginForm';
import LoginFooterLinks from './LoginFooterLinks';
import styles from './page.module.scss';

export default async function Login() {
  // Same destination as LoginForm's post-login callbackURL.
  if (await getSession()) {
    redirect('/flags');
  }

  return (
    <div className={styles.root}>
      <LoginForm className={styles.login} />
      <LoginFooterLinks />
    </div>
  );
}
