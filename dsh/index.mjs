/**
 * DeepSeek Harness (DSH) Cordis bundle plugin for `@dearcat/research-foundation`.
 *
 * Registers standing principles into `ctx.systemPrompt`, one-time subagent
 * increments on `agent/pre-step`, and the bundled process skills provider on
 * `ctx.skills`, using only Node built-in modules.
 */

import { existsSync, readFileSync } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BUNDLED_SKILL_RANK = 600
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const PRINCIPLES_SECTION_NAME = 'research-foundation:principles'
const PRINCIPLES_SECTION_ORDER = 50
const SUBAGENT_SOURCE_KIND = 'research-foundation:subagent'
const BLOCK_SCALAR_PATTERN = /^([|>])([+-]?)(?:\s+#.*)?$/

const PRINCIPLES_PATH = fileURLToPath(new URL('../principles/foundation.md', import.meta.url))
const SUBAGENT_PRINCIPLES_PATH = fileURLToPath(new URL('../principles/foundation-subagent.md', import.meta.url))
const SKILLS_DIR = fileURLToPath(new URL('../skills', import.meta.url))

export const name = 'research-foundation'
export const inject = ['systemPrompt', 'skills']

function isAbsentPathError(error) {
  return typeof error === 'object' && error !== null
    && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function stripBom(text) {
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

function stripInlineComment(text) {
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === '"') {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") {
        i += 1
        continue
      }
      if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i).trimEnd()
    }
  }
  return text
}

function unquoteYamlString(text) {
  const quote = text[0]
  if (quote === '"') {
    let result = ''
    for (let i = 1; i < text.length; i += 1) {
      const ch = text[i]
      if (ch === '"') {
        const rest = text.slice(i + 1).trim()
        if (rest === '' || rest.startsWith('#')) return result
        throw new Error('unexpected trailing characters after double-quoted YAML string')
      }
      if (ch === '\\') {
        const next = text[i + 1]
        if (next === undefined) throw new Error('unterminated escape in double-quoted YAML string')
        i += 1
        if (next === 'n') result += '\n'
        else if (next === 'r') result += '\r'
        else if (next === 't') result += '\t'
        else if (next === '\\') result += '\\'
        else if (next === '"') result += '"'
        else result += next
      } else {
        result += ch
      }
    }
    throw new Error('unterminated double-quoted YAML string')
  }

  let result = ''
  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === "'") {
      if (text[i + 1] === "'") {
        result += "'"
        i += 1
        continue
      }
      const rest = text.slice(i + 1).trim()
      if (rest === '' || rest.startsWith('#')) return result
      throw new Error('unexpected trailing characters after single-quoted YAML string')
    }
    result += ch
  }
  throw new Error('unterminated single-quoted YAML string')
}

function parseYamlScalar(raw) {
  const cleaned = stripInlineComment(raw.trim())
  if (cleaned === '') return ''
  if (cleaned === '"' || cleaned === "'" || cleaned.startsWith('"') || cleaned.startsWith("'")) {
    return unquoteYamlString(cleaned)
  }
  if (cleaned === 'true') return true
  if (cleaned === 'false') return false
  return cleaned
}

function consumeBlockScalar(lines, startIndex, style, chomp, baseIndent) {
  const rawLines = []
  let contentIndent = null
  let index = startIndex

  while (index < lines.length) {
    const line = lines[index]
    if (line.trim() === '') {
      rawLines.push('')
      index += 1
      continue
    }
    const indent = line.match(/^ */)[0].length
    if (indent <= baseIndent) break
    if (contentIndent === null) contentIndent = indent
    if (indent < contentIndent) break
    rawLines.push(line.slice(contentIndent))
    index += 1
  }

  let trailingNewlines = 0
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
    trailingNewlines += 1
  }

  let body
  if (style === '|') {
    body = rawLines.join('\n')
  } else {
    const paragraphs = []
    let current = []
    for (const item of rawLines) {
      if (item === '') {
        if (current.length > 0) {
          paragraphs.push(current.join(' '))
          current = []
        } else {
          paragraphs.push('')
        }
      } else {
        current.push(item)
      }
    }
    if (current.length > 0) paragraphs.push(current.join(' '))
    body = paragraphs.join('\n')
  }

  if (chomp === '-' || (rawLines.length === 0 && chomp !== '+')) {
    return { value: body, nextIndex: index }
  }
  if (chomp === '+' ) {
    return { value: body + '\n'.repeat(trailingNewlines + 1), nextIndex: index }
  }
  return { value: `${body}\n`, nextIndex: index }
}

function parseYamlMapping(lines, startIndex, minIndent) {
  const map = {}
  let index = startIndex

  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      index += 1
      continue
    }
    const indent = line.match(/^ */)[0].length
    if (indent < minIndent) break

    const colon = line.indexOf(':', indent)
    if (colon <= indent) {
      throw new Error(`invalid YAML mapping entry: ${trimmed}`)
    }
    const key = line.slice(indent, colon).trim()
    const rawRest = line.slice(colon + 1)
    const restTrimmed = rawRest.trim()

    if (restTrimmed === '' || restTrimmed.startsWith('#')) {
      let next = index + 1
      while (next < lines.length && (lines[next].trim() === '' || lines[next].trim().startsWith('#'))) {
        next += 1
      }
      if (next < lines.length) {
        const nextIndent = lines[next].match(/^ */)[0].length
        const nextTrimmed = lines[next].trim()
        if (nextIndent > indent && nextTrimmed.includes(':')) {
          const nested = parseYamlMapping(lines, next, nextIndent)
          map[key] = nested.value
          index = nested.nextIndex
          continue
        }
      }
      map[key] = ''
      index += 1
      continue
    }

    const blockMatch = BLOCK_SCALAR_PATTERN.exec(restTrimmed)
    if (blockMatch !== null) {
      const consumed = consumeBlockScalar(lines, index + 1, blockMatch[1], blockMatch[2], indent)
      map[key] = consumed.value
      index = consumed.nextIndex
      continue
    }

    const parts = [rawRest]
    let next = index + 1
    if (!restTrimmed.startsWith('"') && !restTrimmed.startsWith("'")) {
      while (next < lines.length) {
        const cont = lines[next]
        const contTrimmed = cont.trim()
        if (contTrimmed === '' || contTrimmed.startsWith('#')) break
        const contIndent = cont.match(/^ */)[0].length
        if (contIndent <= indent || /^[A-Za-z0-9_-]+\s*:/.test(contTrimmed)) break
        parts.push(contTrimmed)
        next += 1
      }
    }
    map[key] = parseYamlScalar(parts.join(' '))
    index = next
  }

  return { value: map, nextIndex: index }
}

/**
 * Parse YAML frontmatter and markdown body from a SKILL.md string.
 * @param {string} raw
 * @returns {{ data: Record<string, unknown>, body: string } | undefined}
 */
export function parseFrontmatter(raw) {
  const normalized = stripBom(raw)
  const firstNewline = normalized.indexOf('\n')
  if (firstNewline < 0) return undefined
  const firstLine = normalized.slice(0, firstNewline).replace(/\r$/, '')
  if (firstLine !== '---') return undefined

  let cursor = firstNewline + 1
  while (cursor <= normalized.length) {
    const nextNewline = normalized.indexOf('\n', cursor)
    const lineEnd = nextNewline < 0 ? normalized.length : nextNewline
    const line = normalized.slice(cursor, lineEnd).replace(/\r$/, '')
    if (line === '---' || line === '...') {
      const yamlText = normalized.slice(firstNewline + 1, cursor)
      const yamlLines = yamlText.split(/\r?\n/)
      const { value } = parseYamlMapping(yamlLines, 0, 0)
      const bodyStart = nextNewline < 0 ? normalized.length : nextNewline + 1
      return { data: value, body: normalized.slice(bodyStart).trim() }
    }
    if (nextNewline < 0) return undefined
    cursor = nextNewline + 1
  }
  return undefined
}

function parseFrontmatterBoolean(data, key) {
  if (!Object.hasOwn(data, key)) return undefined
  const value = data[key]
  if (typeof value === 'boolean') return value
  if (value === 1 || value === '1') return true
  if (value === 0 || value === '0') return false
  if (typeof value === 'string') {
    switch (value.toLowerCase()) {
      case 'true':
      case 'yes':
      case 'on':
        return true
      case 'false':
      case 'no':
      case 'off':
        return false
    }
  }
  throw new TypeError(`frontmatter field "${key}" must be a boolean`)
}

function parseInvocationPolicy(data) {
  const disableModel = parseFrontmatterBoolean(data, 'disable-model-invocation')
  const userInvocable = parseFrontmatterBoolean(data, 'user-invocable')
  return {
    modelInvocable: disableModel !== true,
    userInvocable: userInvocable !== false,
  }
}

/**
 * Parse a SKILL.md document into validated skill metadata and body content.
 * @param {string} raw
 * @param {string} filePath
 * @param {string} skillDir
 */
export function parseSkillMarkdown(raw, filePath, skillDir) {
  const parsed = parseFrontmatter(raw)
  if (parsed === undefined) {
    throw new Error(`skill file ${filePath} is missing valid YAML frontmatter`)
  }
  const { data, body } = parsed
  const skillName = typeof data.name === 'string' ? data.name.trim() : ''
  if (!SKILL_NAME_PATTERN.test(skillName)) {
    throw new Error(`skill file ${filePath} has invalid or missing skill name "${skillName}"`)
  }
  const description = typeof data.description === 'string' ? data.description.trim() : ''
  if (description.length === 0) {
    throw new Error(`skill file ${filePath} requires a non-empty description`)
  }
  const whenToUse = typeof data.whenToUse === 'string' && data.whenToUse.trim().length > 0
    ? data.whenToUse.trim()
    : undefined
  const metadata = typeof data.metadata === 'object' && data.metadata !== null && !Array.isArray(data.metadata)
    ? data.metadata
    : undefined
  const invocation = parseInvocationPolicy(data)

  return {
    name: skillName,
    path: filePath,
    description,
    ...(whenToUse === undefined ? {} : { whenToUse }),
    invocation,
    source: 'bundled',
    provider: name,
    resourceBase: { kind: 'directory', path: skillDir },
    ...(metadata === undefined ? {} : { metadata }),
    content: body,
  }
}

function combineSignals(a, b) {
  if (a !== undefined && b !== undefined) return AbortSignal.any([a, b])
  return a ?? b
}

function throwIfAborted(signal) {
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Aborted')
  }
}

async function resolveSkillDirectory(entryPath, entry) {
  if (entry.isDirectory()) return true
  if (!entry.isSymbolicLink()) return false
  try {
    return (await stat(entryPath)).isDirectory()
  } catch (error) {
    if (isAbsentPathError(error)) return false
    throw error
  }
}

/**
 * Discover all bundled skills under `skillsDir`, returning DSH `SkillCandidate` objects.
 * @param {string} [skillsDir]
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function discoverSkills(skillsDir = SKILLS_DIR, options = {}) {
  throwIfAborted(options.signal)
  let entries
  try {
    entries = await readdir(skillsDir, { withFileTypes: true, encoding: 'utf8' })
  } catch (error) {
    if (isAbsentPathError(error)) return []
    throw error
  }

  entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  const candidates = []

  for (const entry of entries) {
    throwIfAborted(options.signal)
    const entryPath = join(skillsDir, entry.name)
    if (!(await resolveSkillDirectory(entryPath, entry))) continue

    const skillFileCandidate = join(entryPath, 'SKILL.md')
    let resolvedFile
    let resolvedDir
    let raw
    try {
      resolvedDir = await realpath(entryPath)
      resolvedFile = await realpath(skillFileCandidate)
      raw = await readFile(resolvedFile, { encoding: 'utf8', signal: options.signal })
    } catch (error) {
      throwIfAborted(options.signal)
      if (isAbsentPathError(error)) continue
      throw error
    }

    const parsed = parseSkillMarkdown(raw, resolvedFile, resolvedDir)
    const { content: _content, ...summary } = parsed
    candidates.push({
      ...summary,
      rank: BUNDLED_SKILL_RANK,
      locator: { filePath: resolvedFile, skillDir: resolvedDir },
    })
  }

  return candidates
}

/**
 * Create a DSH `SkillProvider` backed by `skillsDir`.
 * @param {string} [skillsDir]
 * @param {{ signal?: AbortSignal }} [control]
 */
export function createSkillProvider(skillsDir = SKILLS_DIR, control = {}) {
  return {
    name,
    list(options = {}) {
      const signal = combineSignals(control.signal, options?.signal)
      return discoverSkills(skillsDir, { signal })
    },
    async get(candidate, options = {}) {
      const signal = combineSignals(control.signal, options?.signal)
      throwIfAborted(signal)
      const locator = candidate?.locator
      if (locator === null || typeof locator !== 'object' || typeof locator.filePath !== 'string') {
        return undefined
      }
      let raw
      try {
        raw = await readFile(locator.filePath, { encoding: 'utf8', signal })
      } catch (error) {
        throwIfAborted(signal)
        if (isAbsentPathError(error)) return undefined
        throw error
      }
      return parseSkillMarkdown(raw, locator.filePath, locator.skillDir)
    },
  }
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

/**
 * Build an immutable DSH user-role instructions message for subagent increments.
 * @param {string} text
 */
export function createSubagentMessage(text) {
  return deepFreeze({
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SUBAGENT_SOURCE_KIND, form: 'instructions' },
  })
}

/**
 * Check whether subagent standing increments are already present on the visible
 * session surface or in the current pre-step batch.
 */
export function hasSubagentMessage(agent, decisionMessages) {
  if (Array.isArray(decisionMessages) && decisionMessages.some(msg => msg?.source?.kind === SUBAGENT_SOURCE_KIND)) {
    return true
  }
  const nodes = agent?.session?.surface?.nodes
  const eventAt = agent?.session?.eventAt
  if (!Array.isArray(nodes) || typeof eventAt !== 'function') return false
  for (const seq of nodes) {
    const event = agent.session.eventAt(seq)
    if (event?.type === 'user/message' && event.data?.source?.kind === SUBAGENT_SOURCE_KIND) {
      return true
    }
  }
  return false
}

function readOptionalText(filePath) {
  if (!existsSync(filePath)) return undefined
  const text = readFileSync(filePath, 'utf8').trim()
  return text.length > 0 ? text : undefined
}

/**
 * Cordis plugin entrypoint mounted by `dsh/cordis.patch.yml`.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const principlesText = readOptionalText(PRINCIPLES_PATH)
  if (principlesText !== undefined) {
    ctx.systemPrompt.section({
      name: PRINCIPLES_SECTION_NAME,
      order: PRINCIPLES_SECTION_ORDER,
      text: principlesText,
      interpolate: false,
    })
  }

  const subagentText = readOptionalText(SUBAGENT_PRINCIPLES_PATH)
  if (subagentText !== undefined) {
    ctx.on('agent/pre-step', async ({ agent, step }, next) => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      if (step === 1 && decision.messages.length === 0) return decision
      if (agent?.session?.header?.origin !== 'subagent') return decision
      if (hasSubagentMessage(agent, decision.messages)) return decision

      const message = createSubagentMessage(subagentText)
      const runtimeContextIndex = decision.messages.findIndex(
        entry => entry?.source?.kind === 'runtime-context',
      )
      const messages = runtimeContextIndex >= 0
        ? decision.messages.toSpliced(runtimeContextIndex, 0, message)
        : [...decision.messages, message]
      return { ...decision, messages }
    })
  }

  ctx.skills.registerProvider(control => createSkillProvider(SKILLS_DIR, control))
}
