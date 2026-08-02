import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { GraphldApi, ResolvedCompany } from '../api/client.js';
import { EstimateGate } from './EstimateGate.js';

const org: ResolvedCompany = { id: 'o1', name: 'Blitzy', linkedinUrl: 'https://x/b', headcount: 168 };

function apiStub(over: Partial<GraphldApi> = {}): GraphldApi {
  return {
    resolveCompany: vi.fn(),
    estimateRun: vi.fn(async ({ targetCount }) => ({
      amount: targetCount * 0.004, currency: 'USD', unit: 'profile',
      note: 'no-email profile tier', estimatedMinutes: Math.round(targetCount / 37),
    })),
    startRun: vi.fn(),
    getGraph: vi.fn(),
    subscribe: vi.fn(),
    ...over,
  } as GraphldApi;
}

const csv = (rows: string[]) => new File([rows.join('\n')], 'targets.csv', { type: 'text/csv' });

async function upload(file: File, api = apiStub()) {
  const onStart = vi.fn();
  render(<EstimateGate api={api} org={org} onStart={onStart} onBack={vi.fn()} />);
  await userEvent.upload(screen.getByLabelText(/choose a csv/i), file);
  return { onStart, api };
}

describe('EstimateGate', () => {
  it('counts the rows it can actually look up', async () => {
    await upload(csv(['name,linkedin', 'A,https://x/a', 'B,https://x/b', 'C,']));
    await waitFor(() => expect(screen.getByText('2')).toBeDefined());
    expect(screen.getByText(/of 3 rows/)).toBeDefined();
    expect(screen.getByText(/1 have no URL/)).toBeDefined();
  });

  /** Two hours is the number that changes behaviour. Eighteen dollars is not. */
  it('leads with duration, not cost', async () => {
    const rows = ['name,linkedin', ...Array.from({ length: 4426 }, (_, i) => `p${i},https://x/${i}`)];
    await upload(csv(rows));
    await waitFor(() => expect(screen.getByText(/~2\.0 hours/)).toBeDefined());
    expect(screen.getByText('Time')).toBeDefined();
    expect(screen.getByText(/close the tab and come back/)).toBeDefined();
  });

  it('renders the budget opaquely, doing no per-profile arithmetic of its own', async () => {
    const est = vi.fn(async () => ({
      amount: 42, currency: 'EUR', unit: 'profile', note: 'flat plan', estimatedMinutes: 30,
    }));
    await upload(csv(['name,linkedin', 'A,https://x/a']), apiStub({ estimateRun: est }));
    await waitFor(() => expect(screen.getByText('EUR 42.00')).toBeDefined());
    expect(screen.getByText('flat plan')).toBeDefined();
  });

  it('refuses a file with no LinkedIn column instead of counting zero silently', async () => {
    await upload(csv(['name,company', 'A,Acme']));
    await waitFor(() => expect(screen.getByText(/No LinkedIn URL column found/)).toBeDefined());
    expect(screen.queryByRole('button', { name: 'Start run' })).toBeNull();
  });

  /** graphld never reads emails. A customer whose file has them deserves to be told. */
  it('says out loud that an email column will be ignored', async () => {
    await upload(csv(['name,Work Email,linkedin', 'A,a@b.com,https://x/a']));
    await waitFor(() => expect(screen.getByText(/never reads email addresses/)).toBeDefined());
    expect(screen.getByText(/Work Email/)).toBeDefined();
  });

  it('does not mention emails when the file has none', async () => {
    await upload(csv(['name,linkedin', 'A,https://x/a']));
    await waitFor(() => expect(screen.getByText('1')).toBeDefined());
    expect(screen.queryByText(/never reads email addresses/)).toBeNull();
  });

  it('starts the run only on an explicit confirmation', async () => {
    const { onStart } = await upload(csv(['name,linkedin', 'A,https://x/a']));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start run' })).toBeDefined());
    expect(onStart).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Start run' }));
    expect(onStart).toHaveBeenCalledOnce();
  });
});
