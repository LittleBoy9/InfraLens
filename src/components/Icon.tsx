import {
  Activity, ArrowRight, Bell, Box, Boxes, Braces, ChartBar, Cloud, Cog, Container, Database, FileCode, FileText, FolderOpen,
  Globe, HardDrive, Hash, KeyRound, Layers, LayoutGrid, Link2, Lock, LogOut, MessageSquare, Network, Package, Plug, Router,
  Search, Server, Shield, Shuffle, Siren, Timer, Variable, Waypoints, Zap, type LucideIcon,
  // Kubernetes kinds
  CalendarClock, Copy, Gauge, Play, Puzzle, Route, ShieldCheck, UserRound,
  // GitHub Actions: workflows, triggers, jobs
  CircleDot, ExternalLink, FlaskConical, GitBranch, GitMerge, GitPullRequest, Hammer, ListChecks, MousePointerClick, Rocket, Sparkles, Tag,
  Webhook, Workflow,
} from 'lucide-react'

const MAP: Record<string, LucideIcon> = {
  Activity, ArrowRight, Bell, Box, Boxes, Braces, ChartBar, Cloud, Cog, Container, Database, FileCode, FileText, FolderOpen,
  Globe, HardDrive, Hash, KeyRound, Layers, LayoutGrid, Link2, Lock, LogOut, MessageSquare, Network, Package, Plug, Router,
  Search, Server, Shield, Shuffle, Siren, Timer, Variable, Waypoints, Zap,
  CalendarClock, Copy, Gauge, Play, Puzzle, Route, ShieldCheck, UserRound,
  CircleDot, ExternalLink, FlaskConical, GitBranch, GitMerge, GitPullRequest, Hammer, ListChecks, MousePointerClick, Rocket, Sparkles, Tag,
  Webhook, Workflow,
}

export function Icon({ name, size = 16, className, style }: { name: string; size?: number; className?: string; style?: React.CSSProperties }) {
  const C = MAP[name] ?? Box
  return <C size={size} className={className} style={style} strokeWidth={1.9} />
}
