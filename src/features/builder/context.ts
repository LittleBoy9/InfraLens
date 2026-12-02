/** Shared canvas context and node/edge types (kept out of the .tsx files for fast refresh). */
import { createContext } from 'react'
import type { Edge, Node } from '@xyflow/react'
import type { Link, Service } from './design'
import type { SvcTick } from './loadModel'
import type { Severity } from './validate'

export interface BuilderCtx {
  issues: Map<string, Severity>
  /** live load numbers during a test playback */
  live: Record<string, SvcTick> | null
  /** traffic per link during playback */
  linkRps: Map<string, number> | null
  proxyIds: Set<string>
  onDeleteService?: (id: string) => void
  onDeleteLink?: (id: string) => void
}
export const BuilderContext = createContext<BuilderCtx>({ issues: new Map(), live: null, linkRps: null, proxyIds: new Set() })

export type SvcNode = Node<{ svc: Service }, 'svc'>
export type LinkEdge = Edge<{ link: Link }, 'link'>
