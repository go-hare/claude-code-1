/**
 * Word COM automation module for Windows.
 * Uses PowerShell to drive Word.Application COM object — fully headless (Visible=false).
 * Each function builds a PowerShell script, runs it via spawnSync, and parses JSON output.
 */

import { spawnSync } from 'node:child_process'
import {
  assertNoControlChars,
  escapePowerShellSingleQuoted,
  psUtf8StringExpr,
} from './shared.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WordParagraph {
  text: string
  bold?: boolean
  italic?: boolean
  fontSize?: number
}

export interface WordTable {
  rows: number
  cols: number
  data: string[][]
}

export interface WordDocInfo {
  text: string
  paragraphs: WordParagraph[]
  tables: WordTable[]
  wordCount: number
  pageCount: number
}

export interface AppendTextOptions {
  bold?: boolean
  italic?: boolean
  fontSize?: number
  fontName?: string
}

// ---------------------------------------------------------------------------
// PowerShell runner
// ---------------------------------------------------------------------------

const COM_WORD_MAX_BUFFER = 32 * 1024 * 1024

function runPs(script: string): string {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const result = spawnSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: COM_WORD_MAX_BUFFER,
      windowsHide: true,
    },
  )
  if (result.error || result.status !== 0) return ''
  return result.stdout ? result.stdout.toString('utf8').trim() : ''
}

function parseJsonOutput<T>(raw: string, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

/** Escape a string for safe embedding inside a PowerShell single-quoted string (ASCII + Unicode \u2018-\u201b). */
function psEscape(s: string): string {
  return escapePowerShellSingleQuoted(s)
}

/** Encode a file path as a runtime UTF-8 Base64 PowerShell expression after rejecting control chars. */
function psPathExpr(filePath: string, label: string = 'File path'): string {
  return psUtf8StringExpr(assertNoControlChars(filePath, label))
}

function assertFiniteInt(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`${label} must be a finite integer`)
  }
  return value
}

function assertFiniteNum(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`)
  }
  return value
}

// ---------------------------------------------------------------------------
// Word COM wrapper template
// ---------------------------------------------------------------------------

/**
 * Wraps a Word COM script body with standard open/cleanup boilerplate.
 * The body receives $word and $doc variables.
 * If `openPath` is provided the document is opened; otherwise a new doc is created.
 */
function wrapWordScript(body: string, openPath?: string): string {
  const openCmd = openPath
    ? `$openPath = ${psPathExpr(openPath)}\n    $doc = $word.Documents.Open($openPath)`
    : '$doc = $word.Documents.Add()'

  return `
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
    ${openCmd}
    ${body}
} finally {
    if ($doc -ne $null) { $doc.Close($false); }
    if ($word -ne $null) { $word.Quit(); }
    if ($word -ne $null) { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) | Out-Null }
}
`
}

/**
 * Same as wrapWordScript but the body is responsible for saving before close.
 * After body runs, $doc.Save() is called automatically.
 */
function wrapWordScriptWithSave(body: string, openPath: string): string {
  const openPathExpr = psPathExpr(openPath)
  return `
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
    $openPath = ${openPathExpr}
    $doc = $word.Documents.Open($openPath)
    ${body}
    $doc.Save()
    Write-Output '{"ok":true}'
} catch {
    Write-Output ('{"ok":false,"error":"' + ($_.Exception.Message -replace '"','\\"') + '"}')
} finally {
    if ($doc -ne $null) { $doc.Close($false); }
    if ($word -ne $null) { $word.Quit(); }
    if ($word -ne $null) { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) | Out-Null }
}
`
}

// ---------------------------------------------------------------------------
// 1. openWord
// ---------------------------------------------------------------------------

export async function openWord(filePath: string): Promise<WordDocInfo> {
  const script = wrapWordScript(
    `
    # Paragraphs (limit 500)
    $paras = @()
    $paraCount = $doc.Paragraphs.Count
    $limit = [Math]::Min($paraCount, 500)
    for ($i = 1; $i -le $limit; $i++) {
        $p = $doc.Paragraphs.Item($i)
        $r = $p.Range
        $paras += @{
            text    = $r.Text -replace '\\r$',''
            bold    = [bool]($r.Font.Bold -eq -1)
            italic  = [bool]($r.Font.Italic -eq -1)
            fontSize = $r.Font.Size
        }
    }

    # Tables
    $tables = @()
    foreach ($table in $doc.Tables) {
        $rows = $table.Rows.Count
        $cols = $table.Columns.Count
        $data = @()
        for ($r = 1; $r -le $rows; $r++) {
            $row = @()
            for ($c = 1; $c -le $cols; $c++) {
                try {
                    $cellText = $table.Cell($r, $c).Range.Text
                    # Trim trailing \\r\\a that Word adds to cell text
                    $cellText = $cellText -replace '[\\r\\n\\a]+$',''
                    $row += $cellText
                } catch {
                    $row += ''
                }
            }
            $data += ,@($row)
        }
        $tables += @{ rows = $rows; cols = $cols; data = $data }
    }

    # Counts: wdStatisticWords=0, wdStatisticPages=2
    $wordCount = $doc.ComputeStatistics(0)
    $pageCount = $doc.ComputeStatistics(2)

    $result = @{
        text       = $doc.Content.Text
        paragraphs = $paras
        tables     = $tables
        wordCount  = $wordCount
        pageCount  = $pageCount
    }
    Write-Output (ConvertTo-Json $result -Depth 5 -Compress)
`,
    filePath,
  )

  const raw = runPs(script)
  return parseJsonOutput<WordDocInfo>(raw, {
    text: '',
    paragraphs: [],
    tables: [],
    wordCount: 0,
    pageCount: 0,
  })
}

// ---------------------------------------------------------------------------
// 2. readText
// ---------------------------------------------------------------------------

export async function readText(filePath: string): Promise<string> {
  const script = wrapWordScript(`Write-Output $doc.Content.Text`, filePath)
  return runPs(script)
}

// ---------------------------------------------------------------------------
// 3. appendText
// ---------------------------------------------------------------------------

function buildAppendTextScript(
  filePath: string,
  text: string,
  opts?: AppendTextOptions,
): string {
  const fontSetup = opts
    ? [
        opts.bold !== undefined
          ? `$sel.Font.Bold = ${opts.bold ? '-1' : '0'}`
          : '',
        opts.italic !== undefined
          ? `$sel.Font.Italic = ${opts.italic ? '-1' : '0'}`
          : '',
        opts.fontSize !== undefined
          ? `$sel.Font.Size = ${assertFiniteNum(opts.fontSize, 'fontSize')}`
          : '',
        opts.fontName
          ? `$sel.Font.Name = ${psPathExpr(opts.fontName, 'fontName')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n    ')
    : ''

  const body = `
    $sel = $word.Selection
    $sel.EndKey(6) | Out-Null
    ${fontSetup}
    $appendText = ${psUtf8StringExpr(text)}
    $sel.TypeText($appendText)
`

  return wrapWordScriptWithSave(body, filePath)
}

export async function appendText(
  filePath: string,
  text: string,
  opts?: AppendTextOptions,
): Promise<boolean> {
  const script = buildAppendTextScript(filePath, text, opts)
  const raw = runPs(script)
  return parseJsonOutput<{ ok: boolean }>(raw, { ok: false }).ok
}

// ---------------------------------------------------------------------------
// 4. insertText
// ---------------------------------------------------------------------------

function buildInsertTextScript(
  filePath: string,
  paraIndex: number,
  text: string,
): string {
  const safeParaIndex = assertFiniteInt(paraIndex, 'paraIndex')
  const body = `
    $insertText = ${psUtf8StringExpr(text)}
    $doc.Paragraphs.Item(${safeParaIndex}).Range.InsertBefore($insertText)
`
  return wrapWordScriptWithSave(body, filePath)
}

export async function insertText(
  filePath: string,
  paraIndex: number,
  text: string,
): Promise<boolean> {
  const script = buildInsertTextScript(filePath, paraIndex, text)
  const raw = runPs(script)
  return parseJsonOutput<{ ok: boolean }>(raw, { ok: false }).ok
}

// ---------------------------------------------------------------------------
// 5. findReplace
// ---------------------------------------------------------------------------

function buildFindReplaceScript(
  filePath: string,
  find: string,
  replace: string,
  replaceAll?: boolean,
): string {
  // wdReplaceAll=2, wdReplaceOne=1
  const replaceConst = replaceAll !== false ? 2 : 1
  const openPathExpr = psPathExpr(filePath)
  const findExpr = psUtf8StringExpr(find)
  const replaceExpr = psUtf8StringExpr(replace)

  const body = `
    $content = $doc.Content
    $findObj = $content.Find
    $findObj.ClearFormatting()
    $findObj.Replacement.ClearFormatting()

    $findText = ${findExpr}
    $replaceText = ${replaceExpr}

    # Count replacements by iterating
    $count = 0
    $findObj.Text = $findText
    $findObj.Replacement.Text = $replaceText
    $findObj.Forward = $true
    $findObj.Wrap = 0
    $findObj.Format = $false
    $findObj.MatchCase = $false
    $findObj.MatchWholeWord = $false
    $findObj.MatchWildcards = $false

    if (${replaceConst} -eq 2) {
        # Count occurrences first using a clone of content
        $range2 = $doc.Content.Duplicate
        while ($range2.Find.Execute($findText)) { $count++ }
        # Now do the actual replace
        $findObj.Execute($findText, $false, $false, $false, $false, $false, $true, 0, $false, $replaceText, 2)
    } else {
        $found = $findObj.Execute($findText, $false, $false, $false, $false, $false, $true, 0, $false, $replaceText, 1)
        if ($found) { $count = 1 }
    }
`

  return `
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
    $openPath = ${openPathExpr}
    $doc = $word.Documents.Open($openPath)
    ${body}
    $doc.Save()
    Write-Output ('{"count":' + $count + '}')
} catch {
    Write-Output '{"count":0}'
} finally {
    if ($doc -ne $null) { $doc.Close($false); }
    if ($word -ne $null) { $word.Quit(); }
    if ($word -ne $null) { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) | Out-Null }
}
`
}

export async function findReplace(
  filePath: string,
  find: string,
  replace: string,
  replaceAll?: boolean,
): Promise<number> {
  const script = buildFindReplaceScript(filePath, find, replace, replaceAll)
  const raw = runPs(script)
  return parseJsonOutput<{ count: number }>(raw, { count: 0 }).count
}

// ---------------------------------------------------------------------------
// 6. insertTable
// ---------------------------------------------------------------------------

function buildInsertTableScript(
  filePath: string,
  rows: number,
  cols: number,
  data: string[][],
): string {
  const safeRows = assertFiniteInt(rows, 'rows')
  const safeCols = assertFiniteInt(cols, 'cols')
  // Build PowerShell array literal for the data using Base64-decoded UTF-8 strings
  const psData = data
    .map(
      row =>
        ',@(' + row.map(cell => `(${psUtf8StringExpr(cell)})`).join(',') + ')',
    )
    .join('\n    ')

  const body = `
    $sel = $word.Selection
    $sel.EndKey(6) | Out-Null
    $table = $doc.Tables.Add($sel.Range, ${safeRows}, ${safeCols})
    $data = @(${psData})
    for ($r = 0; $r -lt $data.Count; $r++) {
        for ($c = 0; $c -lt $data[$r].Count; $c++) {
            $table.Cell($r + 1, $c + 1).Range.Text = $data[$r][$c]
        }
    }
`

  return wrapWordScriptWithSave(body, filePath)
}

export async function insertTable(
  filePath: string,
  rows: number,
  cols: number,
  data: string[][],
): Promise<boolean> {
  const script = buildInsertTableScript(filePath, rows, cols, data)
  const raw = runPs(script)
  return parseJsonOutput<{ ok: boolean }>(raw, { ok: false }).ok
}

// ---------------------------------------------------------------------------
// 7. saveWord
// ---------------------------------------------------------------------------

function buildSaveWordScript(filePath: string, savePath?: string): string {
  if (!savePath || savePath === filePath) {
    return wrapWordScriptWithSave('', filePath)
  }

  const openPathExpr = psPathExpr(filePath)
  const savePathExpr = psPathExpr(savePath, 'savePath')
  return `
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
    $openPath = ${openPathExpr}
    $savePath = ${savePathExpr}
    $doc = $word.Documents.Open($openPath)
    $doc.SaveAs($savePath)
    Write-Output '{"ok":true}'
} catch {
    Write-Output ('{"ok":false,"error":"' + ($_.Exception.Message -replace '"','\\"') + '"}')
} finally {
    if ($doc -ne $null) { $doc.Close($false); }
    if ($word -ne $null) { $word.Quit(); }
    if ($word -ne $null) { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) | Out-Null }
}
`
}

export async function saveWord(
  filePath: string,
  savePath?: string,
): Promise<boolean> {
  const script = buildSaveWordScript(filePath, savePath)
  const raw = runPs(script)
  return parseJsonOutput<{ ok: boolean }>(raw, { ok: false }).ok
}

// ---------------------------------------------------------------------------
// 8. saveAsPdf
// ---------------------------------------------------------------------------

function buildSaveAsPdfScript(filePath: string, pdfPath: string): string {
  const openPathExpr = psPathExpr(filePath)
  const pdfPathExpr = psPathExpr(pdfPath, 'pdfPath')
  // wdFormatPDF = 17
  return `
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
    $openPath = ${openPathExpr}
    $pdfPath = ${pdfPathExpr}
    $doc = $word.Documents.Open($openPath)
    $doc.SaveAs2($pdfPath, 17)
    Write-Output '{"ok":true}'
} catch {
    Write-Output ('{"ok":false,"error":"' + ($_.Exception.Message -replace '"','\\"') + '"}')
} finally {
    if ($doc -ne $null) { $doc.Close($false); }
    if ($word -ne $null) { $word.Quit(); }
    if ($word -ne $null) { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) | Out-Null }
}
`
}

export async function saveAsPdf(
  filePath: string,
  pdfPath: string,
): Promise<boolean> {
  const script = buildSaveAsPdfScript(filePath, pdfPath)
  const raw = runPs(script)
  return parseJsonOutput<{ ok: boolean }>(raw, { ok: false }).ok
}

// ---------------------------------------------------------------------------
// 9. createWord
// ---------------------------------------------------------------------------

function buildCreateWordScript(savePath: string): string {
  const savePathExpr = psPathExpr(savePath, 'savePath')
  return `
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
    $savePath = ${savePathExpr}
    $doc = $word.Documents.Add()
    $doc.SaveAs($savePath)
    Write-Output '{"ok":true}'
} catch {
    Write-Output ('{"ok":false,"error":"' + ($_.Exception.Message -replace '"','\\"') + '"}')
} finally {
    if ($doc -ne $null) { $doc.Close($false); }
    if ($word -ne $null) { $word.Quit(); }
    if ($word -ne $null) { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) | Out-Null }
}
`
}

export async function createWord(savePath: string): Promise<boolean> {
  const script = buildCreateWordScript(savePath)
  const raw = runPs(script)
  return parseJsonOutput<{ ok: boolean }>(raw, { ok: false }).ok
}

// ---------------------------------------------------------------------------
// 10. closeWord (no-op)
// ---------------------------------------------------------------------------

/**
 * closeWord is a no-op since each operation opens and closes its own COM instance.
 */
export function closeWord(_filePath: string): void {
  // No-op: each function manages its own Word lifecycle
}

export const _test = {
  psEscape,
  wrapWordScript,
  wrapWordScriptWithSave,
  buildAppendTextScript,
  buildInsertTextScript,
  buildFindReplaceScript,
  buildInsertTableScript,
  buildSaveWordScript,
  buildSaveAsPdfScript,
  buildCreateWordScript,
}
