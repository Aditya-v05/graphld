import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { GraphPayload, Lead } from '@core/web/payload.js';
import { visibleLeadIds } from '@core/web/graph-data.js';
import { LeadList } from './LeadList.js';

/**
 * The list is the accessible surface.
 *
 * A 3D force graph cannot be keyboard-navigated or read by a screen reader, so "every lead
 * is reachable without a mouse" is not a nicety here — it is the only route to the data for
 * anyone who cannot use the canvas. That promise is the reason this workspace has a DOM
 * test runner at all.
 *
 * Proportions mirror the real run: 2 very strong, 9 strong, 8 medium, 56 weak.
 */
function makeLead(i: number, band: Lead['band'], hops: 1 | 2): Lead {
  return {
    id: `l${i}`,
    rank: i,
    score: band === 'very strong' ? 0.7 : band === 'strong' ? 0.45 : band === 'medium' ? 0.3 : 0.18,
    band,
    hops,
    championId: 'p:champ',
    bridgeId: hops === 2 ? 'p:bridge' : null,
    targetId: `p:t${i}`,
    edges: [],
    flags: i === 1 ? ['huge shared entity'] : [],
  };
}

function payload(): GraphPayload {
  const bands: Lead['band'][] = [
    ...Array<Lead['band']>(2).fill('very strong'),
    ...Array<Lead['band']>(9).fill('strong'),
    ...Array<Lead['band']>(8).fill('medium'),
    ...Array<Lead['band']>(56).fill('weak'),
  ];
  const leads = bands.map((b, i) => makeLead(i + 1, b, i % 6 === 0 ? 2 : 1));
  return {
    version: 1,
    run: { id: 'r', orgName: 'Blitzy', orgLinkedinUrl: '', targetsTotal: 4426, reachable: 75, status: 'complete', startedAt: '', finishedAt: null },
    bands: { veryStrong: 0.6, strong: 0.4, medium: 0.25 },
    displayFloor: 0.15,
    edgeClamp: 0.92,
    dustCount: 4351,
    nodes: [
      { id: 'p:champ', type: 'champion', name: 'Hao Xu', url: null, role: null },
      { id: 'p:bridge', type: 'bridge', name: 'Andy Tang', url: null, role: null },
      ...leads.map((l) => ({
        id: l.targetId, type: 'target' as const, name: `Target ${l.rank}`,
        url: null, title: 'VP Engineering', company: 'Goldman Sachs', companyHeadcount: 47000,
      })),
    ],
    links: [],
    leads,
  };
}

const pay = payload();
const ALL = { hops: new Set([1, 2]), hideWeak: false };
const DEFAULT = { hops: new Set([1, 2]), hideWeak: true };

function renderList(filters: { hops: Set<number>; hideWeak: boolean }, over: Partial<{
  onHoverLead: (id: string | null) => void;
  onPickLead: (id: string) => void;
  onShowWeak: () => void;
  activeLeadId: string | null;
}> = {}) {
  const visible = visibleLeadIds(pay, filters);
  const weak = pay.leads.filter((l) => l.band === 'weak').length;
  return render(
    <LeadList
      payload={pay}
      visibleLeads={visible}
      activeLeadId={over.activeLeadId ?? null}
      hiddenWeakCount={filters.hideWeak ? weak : 0}
      onHoverLead={over.onHoverLead ?? (() => {})}
      onPickLead={over.onPickLead ?? (() => {})}
      onShowWeak={over.onShowWeak ?? (() => {})}
    />,
  );
}

describe('LeadList', () => {
  it('shows the 19 worth acting on by default, not all 75', () => {
    renderList(DEFAULT);
    expect(screen.getAllByRole('button', { name: /score/i })).toHaveLength(19);
  });

  it('shows all 75 once the weak tail is revealed', () => {
    renderList(ALL);
    expect(screen.getAllByRole('button', { name: /score/i })).toHaveLength(75);
  });

  it('offers the hidden tail as an explicit affordance', async () => {
    const onShowWeak = vi.fn();
    renderList(DEFAULT, { onShowWeak });
    await userEvent.click(screen.getByRole('button', { name: /56 weak/ }));
    expect(onShowWeak).toHaveBeenCalledOnce();
  });

  /** The promise: every lead reachable without a mouse. */
  it('reaches every row by keyboard alone', async () => {
    renderList(DEFAULT);
    const rows = screen.getAllByRole('button', { name: /score/i });
    for (let i = 0; i < rows.length; i += 1) {
      await userEvent.tab();
      expect(document.activeElement, `row ${i + 1}`).toBe(rows[i]);
    }
  });

  it('activates a row with the keyboard, not just the pointer', async () => {
    const onPickLead = vi.fn();
    renderList(DEFAULT, { onPickLead });
    await userEvent.tab();
    await userEvent.keyboard('{Enter}');
    expect(onPickLead).toHaveBeenCalledWith('l1');
  });

  it('drives the highlight from focus as well as hover, so keyboard users see the path', async () => {
    const onHoverLead = vi.fn();
    renderList(DEFAULT, { onHoverLead });
    await userEvent.tab();
    expect(onHoverLead).toHaveBeenCalledWith('l1');
  });

  it('marks the active row with aria-current for assistive tech', () => {
    renderList(DEFAULT, { activeLeadId: 'l3' });
    const current = screen.getAllByRole('button', { name: /score/i })
      .filter((b) => b.getAttribute('aria-current') === 'true');
    expect(current).toHaveLength(1);
    expect(within(current[0]!).getByText('Target 3')).toBeDefined();
  });

  it('announces score, band and hop count in each row label', () => {
    renderList(DEFAULT);
    expect(screen.getByRole('button', { name: 'Target 1, score 0.70, very strong, 2 hop' })).toBeDefined();
  });

  it('says something useful when filters match nothing', () => {
    renderList({ hops: new Set<number>(), hideWeak: true });
    expect(screen.getByText(/No leads match these filters/)).toBeDefined();
  });

  it('flags a lead that carries one', () => {
    renderList(DEFAULT);
    expect(screen.getByTitle('huge shared entity')).toBeDefined();
  });
});

describe('mid-run list', () => {
  /**
   * The screenshot bug: the graph hid targets no path had reached, the list showed all
   * nineteen anyway, and "No paths yet" ended up sitting directly above them. Whatever the
   * two disagree about, they must not disagree about how many leads exist.
   */
  it('shows only the leads found so far, not everything the filters allow', () => {
    const foundSoFar = new Set(['l1', 'l5']);
    render(
      <LeadList
        payload={pay}
        visibleLeads={foundSoFar}
        activeLeadId={null}
        hiddenWeakCount={0}
        onHoverLead={() => {}}
        onPickLead={() => {}}
        onShowWeak={() => {}}
      />,
    );
    expect(screen.getAllByRole('button', { name: /score/i })).toHaveLength(2);
  });

  it('offers no weak-tail button while the run is still going', () => {
    render(
      <LeadList
        payload={pay}
        visibleLeads={new Set(['l1'])}
        activeLeadId={null}
        hiddenWeakCount={0}
        onHoverLead={() => {}}
        onPickLead={() => {}}
        onShowWeak={() => {}}
      />,
    );
    // 56 weak leads exist in the payload, but none has arrived — a button revealing leads
    // that do not exist yet would do nothing.
    expect(screen.queryByRole('button', { name: /weak/ })).toBeNull();
  });
});
