// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

'use client';

import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect } from 'react';

export default function LoginLayout({ children }: { children: ReactNode }) {
  const router = useRouter();

  // A redirect to /login from a server action doesn't re-render the root layout, so the header
  // can still show the signed-in menu. One refresh re-renders it from the current session.
  useEffect(() => {
    router.refresh();
  }, [router]);

  return children;
}
