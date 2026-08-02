import type { GraphPayload, RunEvent } from '@core/web/payload.js';
import type { GraphldApi, ResolvedCompany, RunEstimate } from './client.js';

/**
 * Reads what `scripts/export-web-fixtures.ts` wrote. Served at `/fixtures` by a dev-server
 * middleware in vite.config.ts, so the files stay out of the bundle.
 */
export class FixtureApi implements GraphldApi {
  private cached: GraphPayload | null = null;

  async getGraph(_runId: string): Promise<GraphPayload> {
    if (this.cached !== null) return this.cached;
    const res = await fetch('/fixtures/graph.json');
    if (!res.ok) {
      throw new Error(
        `no fixture at /fixtures/graph.json (${res.status}) — run scripts/export-web-fixtures.ts`,
      );
    }
    this.cached = (await res.json()) as GraphPayload;
    return this.cached;
  }

  async resolveCompany(input: { name: string; linkedinUrl: string }): Promise<ResolvedCompany> {
    const g = await this.getGraph('');
    return { id: g.run.id, name: g.run.orgName || input.name, linkedinUrl: g.run.orgLinkedinUrl, headcount: null };
  }

  async estimateRun(input: { orgId: string; targetCount: number }): Promise<RunEstimate> {
    return {
      amount: input.targetCount * 0.004,
      currency: 'USD',
      unit: 'profile',
      note: 'no-email profile tier',
      estimatedMinutes: Math.round(input.targetCount / 37),
    };
  }

  async startRun(_input: { orgId: string; targetCount: number }): Promise<{ runId: string }> {
    const g = await this.getGraph('');
    return { runId: g.run.id };
  }

  /** Task 8 replaces this with the real player. The interface is fixed now so nothing waits. */
  subscribe(_runId: string, _onEvent: (e: RunEvent) => void): () => void {
    throw new Error('FixtureApi.subscribe arrives with the event player in Task 8');
  }
}
