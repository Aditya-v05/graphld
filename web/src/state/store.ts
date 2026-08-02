import { create } from 'zustand';
import type { GraphPayload } from '@core/web/payload.js';
import { visibleLeadIds, type Filters } from '@core/web/graph-data.js';

/**
 * The only shared UI state, and deliberately tiny.
 *
 * Four discrete values. Node positions are not here and must never be: the graph owns its
 * own loop and reads from three.js objects directly, and putting per-frame data into React
 * state is the single most likely way to ruin this build.
 */
interface UiState {
  hoveredNodeId: string | null;
  /**
   * The list row under the cursor. Kept apart from `hoveredNodeId` because the two sides of
   * the bidirectional highlight point at different things — the graph knows a node, the
   * list knows a lead — and collapsing them would make the list pick an arbitrary node to
   * stand for its row.
   */
  hoveredLeadId: string | null;
  pinnedLeadId: string | null;
  filters: Filters;
  setHovered: (id: string | null) => void;
  setHoveredLead: (id: string | null) => void;
  pin: (leadId: string | null) => void;
  toggleHop: (hop: number) => void;
  setHideWeak: (v: boolean) => void;
}

export const useUi = create<UiState>((set) => ({
  hoveredNodeId: null,
  hoveredLeadId: null,
  pinnedLeadId: null,
  /**
   * `hideWeak` starts ON. The real run produced 2 very strong, 9 strong, 8 medium and 56
   * weak, so the honest default is the 19 worth acting on, with the tail one click away.
   */
  filters: { hops: new Set([1, 2]), hideWeak: true },
  setHovered: (id) => set((s) => (s.hoveredNodeId === id ? s : { hoveredNodeId: id })),
  setHoveredLead: (id) => set((s) => (s.hoveredLeadId === id ? s : { hoveredLeadId: id })),
  pin: (leadId) => set({ pinnedLeadId: leadId }),
  toggleHop: (hop) => set((s) => {
    const hops = new Set(s.filters.hops);
    if (hops.has(hop)) hops.delete(hop);
    else hops.add(hop);
    return { filters: { ...s.filters, hops } };
  }),
  setHideWeak: (v) => set((s) => ({ filters: { ...s.filters, hideWeak: v } })),
}));

export const selectVisibleLeads = (payload: GraphPayload, filters: Filters): Set<string> =>
  visibleLeadIds(payload, filters);
