import {
  Activity, ArrowRight, Bell, Box, Boxes, Braces, ChartBar, Cloud, Cog, Container, Database, FileCode, FileText, FolderOpen,
  Globe, HardDrive, Hash, KeyRound, Layers, LayoutGrid, Link2, Lock, LogOut, MessageSquare, Network, Package, Plug, Router,
  Search, Server, Shield, Shuffle, Siren, Timer, Variable, Waypoints, Zap, type LucideIcon,
} from 'lucide-react'

const MAP: Record<string, LucideIcon> = {
  Activity, ArrowRight, Bell, Box, Boxes, Braces, ChartBar, Cloud, Cog, Container, Database, FileCode, FileText, FolderOpen,
  Globe, HardDrive, Hash, KeyRound, Layers, LayoutGrid, Link2, Lock, LogOut, MessageSquare, Network, Package, Plug, Router,
  Search, Server, Shield, Shuffle, Siren, Timer, Variable, Waypoints, Zap,
}

export function Icon({ name, size = 16, className, style }: { name: string; size?: number; className?: string; style?: React.CSSProperties }) {
  const C = MAP[name] ?? Box
  return <C size={size} className={className} style={style} strokeWidth={1.9} />
}
