'use client';
// Overlay controls for the map: find a file (keyboard combobox), filters (layer, language, only cycles),
// and the banner that says when the map is clustered or filtered. Nothing here runs per frame.
import { Filter, FolderOpen, Search, X } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import type { GLayer } from '../graphTypes';
import { isClusterId, clusterPath } from './cluster';
import { facetCounts, filtersActive, moveActive, searchFiles, toggleValue, type FileFacts, type GraphFilters } from './query';
import { bannerText, type MapCounts } from './view';

interface Props {
  files: readonly FileFacts[];
  layers: readonly GLayer[];
  filters: GraphFilters;
  setFilters: (f: GraphFilters) => void;
  counts: MapCounts;
  cycleFiles: number;
  expanded: readonly string[];
  refused: readonly string[];
  onCollapse: (id: string | null) => void;
  /** Pick a search result: reveal and select the file. */
  onPick: (id: string) => void;
  query: string;
  setQuery: (q: string) => void;
}

export default function GraphControls(p: Props) {
  const [open, setOpen] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [active, setActive] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const uid = useId();
  const listId = `${uid}-results`;
  const hits = useMemo(() => searchFiles(p.files, p.query, 12), [p.files, p.query]);
  const byId = useMemo(() => new Map(p.files.map(f => [f.id, f])), [p.files]);
  const layerFacets = useMemo(() => facetCounts(p.files, 'layer'), [p.files]);
  const langFacets = useMemo(() => facetCounts(p.files, 'language'), [p.files]);
  const filtered = filtersActive(p.filters);
  const banner = bannerText(p.counts, filtered);
  const layerName = (k: string) => p.layers.find(l => l.key === k)?.name ?? k;

  const pick = (id: string) => {
    p.onPick(id);
    setOpen(false);
    setActive(-1);
  };

  return (
    <div className="graph-controls">
      <div className="graph-find" role="search">
        <Search className="icon" aria-hidden />
        <label className="sr" htmlFor={`${uid}-q`}>
          Find a file on the map
        </label>
        <input
          ref={input}
          id={`${uid}-q`}
          role="combobox"
          aria-expanded={open && hits.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={active >= 0 && hits[active] ? `${uid}-opt-${active}` : undefined}
          placeholder="Find a file"
          value={p.query}
          autoComplete="off"
          spellCheck={false}
          onChange={e => {
            p.setQuery(e.target.value);
            setOpen(true);
            setActive(-1);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 120)}
          onKeyDown={e => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setOpen(true);
              setActive(a => moveActive(a, hits.length, e.key));
            } else if (e.key === 'Enter') {
              const h = hits[active >= 0 ? active : 0];
              if (h) {
                e.preventDefault();
                pick(h.id);
              }
            } else if (e.key === 'Escape') {
              if (p.query) p.setQuery('');
              setOpen(false);
              e.stopPropagation();
            }
          }}
        />
        {p.query && (
          <button
            type="button"
            className="graph-icon-btn"
            onClick={() => {
              p.setQuery('');
              input.current?.focus();
            }}
            aria-label="Clear file search"
          >
            <X className="icon" aria-hidden />
          </button>
        )}
        <button
          type="button"
          className="graph-icon-btn"
          aria-pressed={showFilters || filtered}
          aria-expanded={showFilters}
          aria-controls={`${uid}-filters`}
          onClick={() => setShowFilters(s => !s)}
          title="Filter the map"
        >
          <Filter className="icon" aria-hidden />
          <span className="sr">Filter the map</span>
        </button>
      </div>
      {open && p.query.trim() !== '' && (
        <ul className="graph-results" id={listId} role="listbox" aria-label="Matching files">
          {hits.length ? (
            hits.map((h, i) => {
              const f = byId.get(h.id)!;
              return (
                <li
                  key={h.id}
                  id={`${uid}-opt-${i}`}
                  role="option"
                  aria-selected={i === active}
                  onMouseDown={e => {
                    e.preventDefault();
                    pick(h.id);
                  }}
                >
                  <span className="name">{f.name}</span>
                  <span className="path">{f.id}</span>
                </li>
              );
            })
          ) : (
            <li className="none" role="option" aria-selected={false} aria-disabled>
              No file matches
            </li>
          )}
        </ul>
      )}
      <p className="sr" aria-live="polite">
        {p.query.trim() ? `${hits.length} matching file${hits.length === 1 ? '' : 's'}` : ''}
      </p>

      {showFilters && (
        <div className="graph-filters" id={`${uid}-filters`} role="group" aria-label="Map filters">
          <span className="kicker">Layer</span>
          <div className="chips">
            {layerFacets.map(f => (
              <button
                key={f.value}
                type="button"
                className="toggle-chip"
                aria-pressed={p.filters.layers.includes(f.value)}
                onClick={() => p.setFilters({ ...p.filters, layers: toggleValue(p.filters.layers, f.value) })}
              >
                {layerName(f.value)} <span className="num">{f.count}</span>
              </button>
            ))}
          </div>
          <span className="kicker">Language</span>
          <div className="chips">
            {langFacets.map(f => (
              <button
                key={f.value}
                type="button"
                className="toggle-chip"
                aria-pressed={p.filters.languages.includes(f.value)}
                onClick={() => p.setFilters({ ...p.filters, languages: toggleValue(p.filters.languages, f.value) })}
              >
                {f.value} <span className="num">{f.count}</span>
              </button>
            ))}
          </div>
          <label className="row small">
            <input
              type="checkbox"
              checked={p.filters.onlyCycles}
              onChange={e => p.setFilters({ ...p.filters, onlyCycles: e.target.checked })}
              disabled={!p.cycleFiles && !p.filters.onlyCycles}
            />
            Only files in import cycles <span className="num dim">({p.cycleFiles})</span>
          </label>
          {filtered && (
            <button
              type="button"
              className="btn btn-quiet btn-xs"
              style={{ justifySelf: 'start' }}
              onClick={() => p.setFilters({ layers: [], languages: [], onlyCycles: false })}
            >
              Clear filters
            </button>
          )}
        </div>
      )}

      {banner && (
        <p className="map-banner" role="status">
          {banner}
          {p.counts.clusters > 0 && ' Click a folder to open it.'}
        </p>
      )}
      {p.counts.filteredFiles === 0 && p.counts.totalFiles > 0 && (
        <p className="map-banner" role="status">
          No file matches these filters.
        </p>
      )}
      {!!p.refused.length && (
        <p className="map-banner warn-text" role="alert">
          {p.refused.map(r => clusterPath(r)).join(', ')} {p.refused.length === 1 ? 'has' : 'have'} too many files to draw one by one. Use
          Find or the filters to narrow it.
        </p>
      )}
      {p.expanded.filter(isClusterId).length > 0 && (
        <div className="map-banner row wrap-ok" style={{ gap: 6 }}>
          <FolderOpen className="icon" aria-hidden />
          <span>Opened:</span>
          {p.expanded.filter(isClusterId).map(id => (
            <button key={id} type="button" className="chip" onClick={() => p.onCollapse(id)} aria-label={`Close folder ${clusterPath(id)}`}>
              {clusterPath(id)} <X size={11} aria-hidden />
            </button>
          ))}
          <button type="button" className="btn btn-quiet btn-xs" onClick={() => p.onCollapse(null)}>
            Close all
          </button>
        </div>
      )}
    </div>
  );
}
