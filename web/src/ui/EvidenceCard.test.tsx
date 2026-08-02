import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Edge } from '@core/types.js';
import type { GraphPayload, Lead } from '@core/web/payload.js';
import { EvidenceCard } from './EvidenceCard.js';

function edge(from: string, to: string, name: string, over: Partial<Edge> = {}): Edge {
  return {
    kind: 'entity', fromPersonId: from, toPersonId: to, probability: 0.5,
    factors: { base: 0.5, size: 2, duration: 0.5 },
    evidence: {
      kind: 'entity', entityId: name, entityName: name, entityKind: 'company',
      sizeEst: 150, sizeBasis: 'headcount_aged', months: 9, gapMonths: 0,
      intervalConfidence: 1, fromRole: 'Engineer', toRole: 'Architect',
      fromYear: 2012, toYear: 2012,
    },
    ...over,
  };
}

function payload(lead: Lead): GraphPayload {
  return {
    version: 1,
    run: { id: 'r', orgName: 'Blitzy', orgLinkedinUrl: '', targetsTotal: 4426, reachable: 75, status: 'complete', startedAt: '', finishedAt: null },
    bands: { veryStrong: 0.6, strong: 0.4, medium: 0.25 },
    displayFloor: 0.15,
    edgeClamp: 0.92,
    dustCount: 4351,
    nodes: [
      { id: 'p:hao', type: 'champion', name: 'Hao Xu', url: 'https://x/hao', role: 'Founding engineer' },
      { id: 'p:andy', type: 'bridge', name: 'Andy Tang', url: 'https://x/andy', role: 'Partner' },
      { id: 'p:tgt', type: 'target', name: 'Anirudh Kanukuntla', url: 'https://x/a', title: 'VP Software Dev', company: 'Goldman Sachs', companyHeadcount: 47000 },
    ],
    links: [],
    leads: [lead],
  };
}

const oneHop: Lead = {
  id: 'l1', rank: 1, score: 0.708, band: 'very strong', hops: 1,
  championId: 'p:hao', bridgeId: null, targetId: 'p:tgt',
  edges: [edge('p:hao', 'p:tgt', 'Intralinks engineering', {
    probability: 0.708,
    factors: { base: 0.708, standalone: 0.708, corroboratingEdges: 0 },
    corroborating: [edge('p:hao', 'p:tgt', 'Intralinks', { probability: 0.3126 })],
  })],
  flags: [],
};

const twoHop: Lead = {
  id: 'l2', rank: 2, score: 0.6, band: 'strong', hops: 2,
  championId: 'p:hao', bridgeId: 'p:andy', targetId: 'p:tgt',
  edges: [edge('p:hao', 'p:andy', 'Draper Associates'), edge('p:andy', 'p:tgt', 'Intuit')],
  flags: ['huge shared entity'],
};

const renderCard = (lead: Lead, pinned = true) =>
  render(<EvidenceCard payload={payload(lead)} lead={lead} pinned={pinned} onClose={vi.fn()} />);

describe('EvidenceCard glance state', () => {
  it('shows who, where and the score without the maths', () => {
    const { container } = renderCard(oneHop, false);
    // The name appears twice on purpose — as the heading and again in the path chain.
    expect(container.querySelector('.card-name')?.textContent).toBe('Anirudh Kanukuntla');
    expect(screen.getByText('VP Software Dev', { exact: false })).toBeDefined();
    expect(screen.getByText('very strong')).toBeDefined();
    expect(screen.queryByRole('button', { name: /show the math/ })).toBeNull();
  });

  it('describes the shared entity in prose from the pipeline renderer', () => {
    renderCard(oneHop, false);
    expect(screen.getByText(/Intralinks engineering/)).toBeDefined();
  });
});

describe('EvidenceCard pinned ledger', () => {
  it('keeps the maths behind one click', async () => {
    renderCard(oneHop);
    expect(screen.queryByText('base')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /show the math/ }));
    expect(screen.getByText('base')).toBeDefined();
  });

  /**
   * The heart of it. The top lead's corroborating edge restates the same organisation, so
   * it did NOT raise the score — a card claiming a noisy-OR here would be inventing a
   * calculation that never happened.
   */
  it('says corroboration agreed without raising the score', async () => {
    renderCard(oneHop);
    await userEvent.click(screen.getByRole('button', { name: /show the math/ }));
    expect(screen.getByText(/without raising the score/)).toBeDefined();
    expect(screen.queryByText(/raised this from/)).toBeNull();
  });

  it('renders a ledger per hop for a two-hop lead', async () => {
    renderCard(twoHop);
    await userEvent.click(screen.getByRole('button', { name: /show the math/ }));
    expect(screen.getAllByText('base')).toHaveLength(2);
    expect(screen.getByText(/Draper Associates/)).toBeDefined();
    expect(screen.getByText(/Intuit/)).toBeDefined();
  });

  it('surfaces flags without needing the ledger open', () => {
    renderCard(twoHop);
    expect(screen.getByText(/huge shared entity/)).toBeDefined();
  });

  it('offers the profile and the champion to ask', () => {
    renderCard(oneHop);
    expect(screen.getByRole('link', { name: 'Open profile' }).getAttribute('href')).toBe('https://x/a');
    expect(screen.getByRole('link', { name: 'Ask Hao' })).toBeDefined();
  });

  it('closes when asked', async () => {
    const onClose = vi.fn();
    render(<EvidenceCard payload={payload(oneHop)} lead={oneHop} pinned onClose={onClose} />);
    await userEvent.click(screen.getByRole('button', { name: /close evidence/i }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('the ceiling, on screen', () => {
  it('explains a capped chain instead of printing an impossible product', async () => {
    const capped: Lead = {
      ...oneHop, id: 'l3', score: 0.92,
      edges: [edge('p:hao', 'p:tgt', 'Layerup', {
        probability: 0.92,
        factors: { base: 0.6, size: 2.4, seniority: 1.03, standalone: 0.92, corroboratingEdges: 0 },
      })],
    };
    renderCard(capped);
    await userEvent.click(screen.getByRole('button', { name: /show the math/ }));
    expect(screen.getByText(/capped at/)).toBeDefined();
    expect(screen.getByText(/stronger than the scale can express/)).toBeDefined();
  });
});
