import { ContainerNode, ResourceNode } from './nodes'
import { FlowEdge } from './edges'

/** React Flow type registries, kept out of the component files so fast refresh keeps working. */
export const nodeTypes = { tf: ResourceNode, container: ContainerNode }
export const edgeTypes = { flow: FlowEdge }
