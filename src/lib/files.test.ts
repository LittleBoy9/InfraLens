import { describe, expect, it } from 'vitest'
import JSZip from 'jszip'
import { normalize, readFileList, SKIP, wantZipEntry, zipPath } from './files'

describe('upload reading', () => {
  it('normalises backslash zip paths before filtering', () => {
    expect(zipPath('proj\\api\\Dockerfile')).toBe('proj/api/Dockerfile')
    expect(wantZipEntry(zipPath('proj\\api\\Dockerfile'), 10)).toBe(true)
    expect(wantZipEntry(zipPath('proj\\.terraform\\modules\\x\\main.tf'), 10)).toBe(false)
  })

  it('skips macOS zip junk', () => {
    expect(SKIP.test('__MACOSX/proj/._main.tf')).toBe(true)
    expect(SKIP.test('proj/._main.tf')).toBe(true)
    expect(SKIP.test('proj/main.tf')).toBe(false)
    const files = normalize([
      { path: 'proj/main.tf', content: 'x' },
      { path: '__MACOSX/proj/._main.tf', content: '\u0000junk' },
    ])
    expect(files.map((f) => f.path)).toEqual(['main.tf'])
  })

  it('keeps a shared .github folder (GitHub Actions paths are repo-relative)', () => {
    const files = normalize([
      { path: 'repo/.github/workflows/ci.yml', content: 'x' },
      { path: 'repo/.github/actions/setup/action.yml', content: 'y' },
    ])
    expect(files.map((f) => f.path)).toEqual(['.github/actions/setup/action.yml', '.github/workflows/ci.yml'])
  })

  it('rejects oversized zip entries by their declared size', () => {
    expect(wantZipEntry('main.tf', 2_000_000)).toBe(false)
    expect(wantZipEntry('main.tf', 1000)).toBe(true)
  })

  it('reads a zip: Windows paths, junk, BOM and size limit', async () => {
    const zip = new JSZip()
    zip.file('proj\\main.tf', '﻿resource "aws_vpc" "v" {}\n')
    zip.file('proj\\api\\Dockerfile', 'FROM alpine\n')
    zip.file('__MACOSX/proj/._main.tf', 'junk')
    zip.file('proj/huge.yaml', 'a: 1\n'.repeat(250_000))
    const bytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
    const files = await readFileList([new File([bytes], 'up.zip')])
    expect(files.map((f) => f.path)).toEqual(['api/Dockerfile', 'main.tf'])
    expect(files.find((f) => f.path === 'main.tf')?.content.startsWith('resource')).toBe(true)
  })
})
