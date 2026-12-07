// SPDX-FileCopyrightText: © 2026 CVS Health and/or one of its affiliates.
// SPDX-License-Identifier: Apache-2.0

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ReadOnlySidebarRulesList } from '../ReadOnlySidebarRulesList';
import TestProviders from '../../../test/TestProviders';

describe('ReadOnlySidebarRulesList', () => {
  it('should render rules and allow clicking to navigate', () => {
    const rules = [
      { id: 'rule-id', key: 'rule-1' },
      { id: 'rule-id-2', key: 'rule-2' },
      { id: 'rule-id-3', key: '' },
    ];

    render(
      <TestProviders>
        <ReadOnlySidebarRulesList rules={rules} />
      </TestProviders>,
    );

    expect(screen.getByRole('heading', { name: 'Rules' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /rule-1$/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /rule-2$/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /New rule$/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'default rule' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /rule-1$/ })).toHaveAttribute('href', '#rule-rule-id');
    expect(screen.getByRole('link', { name: /rule-2$/ })).toHaveAttribute('href', '#rule-rule-id-2');
    expect(screen.getByRole('link', { name: 'default rule' })).toHaveAttribute('href', '#default-rule');
  });
});
