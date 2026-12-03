import { useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, FileCode, Search, X } from 'lucide-react'
import { ROOT_KIND_TEXT, type Project, type InfraNode } from '../../core/model/build'
import { CATEGORIES, type Category } from '../../core/model/catalog'
import { Icon } from '../../components/Icon'
import { kindColor } from './diagram/kindColor'

interface Props {
  project: Project
  query: string
  onQuery: (q: string) => void
  onSubmitSearch: () => void
  selected: string | null
  onPick: (id: string) => void
  onHover: (id: string | null) => void
  visibleIds: Set<string>
  /** file shown in the code panel, if open */
  openFile: string | null
  onOpenFile: (path: string) => void
}

interface Group {
  key: string
  label: string
  color: string
  icon: string
  items: InfraNode[]
}

export function Sidebar({ project, query, onQuery, onSubmitSearch, selected, onPick, onHover, visibleIds, openFile, onOpenFile }: Props) {
  const [tab, setTab] = useState<'inventory' | 'files'>('inventory')
  const [closed, setClosed] = useState<Set<string>>(new Set(['variable', 'local', 'output', 'provider']))

  const groups = useMemo(() => {
    const byCat = new Map<string, Group>()
    const special: Record<string, Omit<Group, 'items'>> = {
      module: { key: 'module', label: 'Modules', color: 'var(--c-module)', icon: 'Package' },
      data: { key: 'data', label: 'Data sources (lookups)', color: 'var(--c-data)', icon: 'Search' },
      variable: { key: 'variable', label: 'Input variables', color: 'var(--c-variable)', icon: 'Variable' },
      local: { key: 'local', label: 'Locals', color: 'var(--c-local)', icon: 'Braces' },
      output: { key: 'output', label: 'Outputs', color: 'var(--c-output)', icon: 'LogOut' },
      provider: { key: 'provider', label: 'Providers', color: 'var(--c-provider)', icon: 'Plug' },
    }
    const q = query.trim().toLowerCase()
    for (const n of project.nodes.values()) {
      if (q && !n.id.toLowerCase().includes(q) && !n.friendly.toLowerCase().includes(q)) continue
      // resources group by category; everything else by its kind (or custom label, e.g. "Build args")
      const key = n.kind === 'resource' ? n.category : n.kindLabel ? `${n.kind}:${n.kindLabel}` : n.kind
      let g = byCat.get(key)
      if (!g) {
        const base =
          n.kind === 'resource'
            ? { key, label: CATEGORIES[n.category as Category].label, color: CATEGORIES[n.category as Category].color, icon: CATEGORIES[n.category as Category].icon }
            : n.kindLabel
              ? { key, label: n.kindLabel.endsWith('s') ? n.kindLabel : `${n.kindLabel}s`, color: kindColor(n), icon: n.icon }
              : special[n.kind]
        g = { ...base, items: [] }
        byCat.set(key, g)
      }
      g.items.push(n)
    }
    const order = ['module', ...Object.keys(CATEGORIES), 'data', 'variable', 'local', 'output', 'provider']
    const rank = (k: string) => {
      const i = order.indexOf(k)
      return i >= 0 ? i : order.indexOf(k.split(':')[0]) + 0.5
    }
    return [...byCat.values()].sort((a, b) => rank(a.key) - rank(b.key))
  }, [project, query])

  const fileStats = useMemo(() => {
    const m = new Map<string, number>()
    for (const n of project.nodes.values()) m.set(n.file, (m.get(n.file) ?? 0) + 1)
    return project.files.map((f) => ({ path: f.path, count: m.get(f.path) ?? 0, lines: f.content.split('\n').length }))
  }, [project])

  const toggle = (k: string) =>
    setClosed((s) => {
      const n = new Set(s)
      if (n.has(k)) n.delete(k)
      else n.add(k)
      return n
    })

  return (
    <aside className="sidebar">
      <div className="sidebar-search">
        <Search size={14} className="sidebar-search-icon" />
        <input
          className="input"
          placeholder="Search resources…"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onSubmitSearch()
            if (e.key === 'Escape') onQuery('')
          }}
        />
        {query ? (
          <button className="btn ghost icon sidebar-clear" onClick={() => onQuery('')} aria-label="Clear search">
            <X size={14} />
          </button>
        ) : null}
      </div>
      <div className="seg sidebar-tabs">
        <button className={tab === 'inventory' ? 'on' : ''} onClick={() => setTab('inventory')}>
          Inventory
        </button>
        <button className={tab === 'files' ? 'on' : ''} onClick={() => setTab('files')}>
          Files <span className="chip">{project.files.length}</span>
        </button>
      </div>

      <div className="sidebar-scroll">
        {tab === 'inventory' ? (
          groups.length === 0 ? (
            <div className="empty-note">Nothing matches “{query}”.</div>
          ) : (
            groups.map((g) => {
              const open = !closed.has(g.key) || !!query
              return (
                <div key={g.key} className="inv-group">
                  <button className="inv-head" onClick={() => toggle(g.key)}>
                    {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <span className="inv-dot" style={{ background: g.color }} />
                    <span className="inv-label">{g.label}</span>
                    <span className="chip">{g.items.length}</span>
                  </button>
                  {open ? (
                    <div className="inv-items">
                      {g.items.map((n) => (
                        <button
                          key={n.id}
                          className={`inv-item ${selected === n.id ? 'on' : ''} ${visibleIds.has(n.id) ? '' : 'hidden-in-view'}`}
                          onClick={() => onPick(n.id)}
                          onMouseEnter={() => onHover(n.id)}
                          onMouseLeave={() => onHover(null)}
                          title={n.id}
                        >
                          <Icon name={n.icon} size={13} style={{ color: kindColor(n) }} />
                          <span className="inv-name">{n.kind === 'resource' || n.kind === 'data' ? n.name : n.name}</span>
                          <span className="inv-type">{n.format === 'dockerfile' ? n.file : n.kind === 'resource' || n.kind === 'data' ? n.friendly : n.modulePath.length ? moduleName(n) : ''}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              )
            })
          )
        ) : (
          <div className="file-list">
            {fileStats.map((f) => (
              <button key={f.path} className={`file-row ${openFile === f.path ? 'on' : ''}`} title={`Open ${f.path}`} aria-current={openFile === f.path ? 'true' : undefined} onClick={() => onOpenFile(f.path)}>
                <FileCode size={14} />
                <span className="file-path mono">{f.path}</span>
                <span className="chip">{f.path.endsWith('.tfvars') ? 'values' : project.renderInputs.has(f.path) ? 'input' : project.rendered.has(f.path) ? `rendered · ${f.count}` : `${f.count} blocks`}</span>
              </button>
            ))}
            {project.rootDir ? (
              <div className="empty-note">
                {ROOT_KIND_TEXT[project.rootKind].label}: <code>{project.rootDir}</code>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </aside>
  )
}

/** the enclosing module / nested stack, as shown next to a variable or output: `network`, `NetworkStack` */
function moduleName(n: InfraNode) {
  const m = n.modulePath[n.modulePath.length - 1]
  return n.format === 'cloudformation' ? m.slice(m.lastIndexOf('.') + 1) : m.replace('module.', '')
}
