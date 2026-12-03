import type { SourceFile } from '../core/model/build'
import { WANTED_FILE } from '../core/adapters/detect'

export const MAX_BYTES = 1_000_000 // skip huge files (generated YAML, lock files …)
// `tofu show -json` plans are one long line and often several MB
const MAX_JSON_BYTES = 25_000_000
/** size limit for one file */
export const maxBytes = (path: string) => (/\.json$/i.test(path) ? MAX_JSON_BYTES : MAX_BYTES)
// tool caches, VCS folders, and macOS zip junk (__MACOSX/ folders, ._* AppleDouble files)
export const SKIP = /(^|\/)(\.terraform|\.git|node_modules|\.terragrunt-cache|__MACOSX)(\/|$)|(^|\/)\._[^/]*$/
export const MAX_FILES = 2000

/** zip entry path with Windows separators normalised, so filters and skip rules see `a/b/c` */
export const zipPath = (name: string) => name.replace(/\\/g, '/').replace(/^\/+/, '')

/** is this zip entry worth reading (wanted name, not skipped, not too big)? */
export function wantZipEntry(path: string, uncompressedSize: number | undefined): boolean {
  if (!WANTED_FILE(path) || SKIP.test(path)) return false
  return uncompressedSize === undefined || uncompressedSize <= maxBytes(path)
}

// TextDecoder drops a leading UTF-8 BOM (ignoreBOM defaults to false), like File.text()
const utf8 = new TextDecoder('utf-8')

async function fromZip(file: File): Promise<SourceFile[]> {
  // loaded on demand: most uploads aren't zips, and the landing page shouldn't ship JSZip
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(file)
  const out: SourceFile[] = []
  for (const e of Object.values(zip.files)) {
    if (e.dir) continue
    const path = zipPath(e.name)
    // JSZip keeps the central-directory size on the (untyped) private `_data`; check it before inflating
    const size = (e as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize
    if (!wantZipEntry(path, typeof size === 'number' && size >= 0 ? size : undefined)) continue
    const bytes = await e.async('uint8array')
    if (bytes.byteLength > maxBytes(path)) continue
    out.push({ path, content: utf8.decode(bytes) })
    if (out.length >= MAX_FILES) break
  }
  return out
}

/** Read <input type=file> FileList (files or a folder via webkitdirectory) */
export async function readFileList(list: FileList | File[]): Promise<SourceFile[]> {
  const out: SourceFile[] = []
  for (const f of Array.from(list)) {
    const path = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name
    if (/\.zip$/i.test(f.name)) out.push(...(await fromZip(f)))
    else if (WANTED_FILE(path) && !SKIP.test(path) && f.size <= maxBytes(path)) out.push({ path, content: await f.text() })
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
    else if (WANTED_FILE(path) && !SKIP.test(path) && f.size <= maxBytes(path)) out.push({ path, content: await f.text() })
  }
  return normalize(out)
}

/** strip a shared leading folder so paths are relative to the upload root (and drop skipped junk) */
export function normalize(input: SourceFile[]): SourceFile[] {
  const files = input
    .map((f) => ({ path: zipPath(f.path), content: f.content.charCodeAt(0) === 0xfeff ? f.content.slice(1) : f.content }))
    .filter((f) => !SKIP.test(f.path))
  if (!files.length) return files
  const split = files.map((f) => f.path.split('/'))
  let common = 0
  const minLen = Math.min(...split.map((s) => s.length - 1))
  // `.github` stays: GitHub Actions refer to `./.github/workflows/…` / `./.github/actions/…` from the repo root
  while (common < minLen && split[0][common] !== '.github' && split.every((s) => s[common] === split[0][common])) common++
  return files
    .map((f, i) => ({ path: split[i].slice(common).join('/'), content: f.content }))
    .sort((a, b) => a.path.localeCompare(b.path))
}
