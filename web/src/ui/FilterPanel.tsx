import type { Filters } from '@core/web/graph-data.js';

export interface FilterPanelProps {
  filters: Filters;
  counts: { hop1: number; hop2: number; weak: number; dust: number };
  onToggleHop: (hop: number) => void;
  onSetHideWeak: (v: boolean) => void;
}

export function FilterPanel(props: FilterPanelProps): JSX.Element {
  const { filters, counts } = props;
  return (
    <section className="panel filters" aria-label="Filters">
      <div className="panel-head">Filter</div>

      <div className="filter-group">Hops</div>
      <Check
        label="one hop"
        count={counts.hop1}
        on={filters.hops.has(1)}
        onToggle={() => props.onToggleHop(1)}
      />
      <Check
        label="two hop"
        count={counts.hop2}
        on={filters.hops.has(2)}
        onToggle={() => props.onToggleHop(2)}
      />

      <div className="filter-group">Strength</div>
      <Check
        label="hide weak"
        count={counts.weak}
        on={filters.hideWeak}
        onToggle={() => props.onSetHideWeak(!filters.hideWeak)}
      />
    </section>
  );
}

function Check(props: { label: string; count: number; on: boolean; onToggle: () => void }): JSX.Element {
  return (
    <button
      type="button"
      className="filter-row"
      role="switch"
      aria-checked={props.on}
      onClick={props.onToggle}
    >
      <span className="filter-box" data-on={props.on} aria-hidden="true">{props.on ? '✓' : ''}</span>
      {props.label}
      <span className="filter-count">{props.count}</span>
    </button>
  );
}
