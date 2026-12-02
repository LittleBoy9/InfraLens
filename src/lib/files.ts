import JSZip from 'jszip'
import type { SourceFile } from '../core/model/build'
import { WANTED_FILE } from '../core/adapters/detect'

const MAX_BYTES = 1_000_000 // skip huge files (generated YAML, lock files …)
const SKIP = /(^|\/)(\.terraform|\.git|node_modules|\.terragrunt-cache)(\/|$)/
const MAX_FILES = 2000

async function fromZip(file: File): Promise<SourceFile[]> {
  const zip = await JSZip.loadAsync(file)
  const out: SourceFile[] = []
  const entries = Object.values(zip.files).filter((e) => !e.dir && WANTED_FILE(e.name) && !SKIP.test(e.name))
  for (const e of entries.slice(0, MAX_FILES)) out.push({ path: e.name, content: await e.async('string') })
  return out
}

/** Read <input type=file> FileList (files or a folder via webkitdirectory) */
export async function readFileList(list: FileList | File[]): Promise<SourceFile[]> {
  const out: SourceFile[] = []
  for (const f of Array.from(list)) {
    const path = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name
    if (/\.zip$/i.test(f.name)) out.push(...(await fromZip(f)))
    else if (WANTED_FILE(path) && !SKIP.test(path) && f.size <= MAX_BYTES) out.push({ path, content: await f.text() })
    if (out.length > MAX_FILES) break
  }
  return normalize(out)
}

/** Read a drop event, walking folders recursively */
export async function readDataTransfer(dt: DataTransfer): Promise<SourceFile[]> {
  const items = Array.from(dt.items ?? [])
  const entries = items.map((i) => i.webkitGetAsEntry?.()).filter(Boolean) as FileSystemEntry[]
  if (!entries.length) return readFileList(dt.files)
  const files: File[] = []
  const paths = new Map<File, string>()
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (files.length > MAX_FILES) return
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej))
      files.push(file)
      paths.set(file, prefix + entry.name)
    } else if (entry.isDirectory) {
      if (SKIP.test(prefix + entry.name)) return
      const reader = (entry as FileSystemDirectoryEntry).createReader()
      const all: FileSystemEntry[] = []
      // readEntries returns batches
      while (true) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej))
        if (!batch.length) break
        all.push(...batch)
      }
      for (const e of all) await walk(e, prefix + entry.name + '/')
    }
  }
  for (const e of entries) await walk(e, '')
  const out: SourceFile[] = []
  for (const f of files) {
    const path = paths.get(f) ?? f.name
    if (/\.zip$/i.test(f.name)) out.push(...(await fromZip(f)))
    else if (WANTED_FILE(path) && !SKIP.test(path) && f.size <= MAX_BYTES) out.push({ path, content: await f.text() })
  }
  return normalize(out)
}

/** strip a shared leading folder so paths are relative to the upload root */
export function normalize(files: SourceFile[]): SourceFile[] {
  if (!files.length) return files
  const split = files.map((f) => f.path.replace(/\\/g, '/').replace(/^\/+/, '').split('/'))
  let common = 0
  const minLen = Math.min(...split.map((s) => s.length - 1))
  while (common < minLen && split.every((s) => s[common] === split[0][common])) common++
  return files
    .map((f, i) => ({ path: split[i].slice(common).join('/'), content: f.content }))
    .sort((a, b) => a.path.localeCompare(b.path))
}
