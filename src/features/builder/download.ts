import type { SourceFile } from '../../core/model/build'

/** zip the generated files under <name>/ and hand them to the browser as a download */
export async function downloadZip(files: SourceFile[], name: string) {
  const { default: JSZip } = await import('jszip') // only needed on click, keep it out of the builder chunk
  const zip = new JSZip()
  const root = zip.folder(name || 'app')!
  for (const f of files) root.file(f.path, f.content)
  const blob = await zip.generateAsync({ type: 'blob' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `${name || 'app'}.zip`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}
