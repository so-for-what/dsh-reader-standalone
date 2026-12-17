/**
 * Configuration for the standalone reader server.
 *
 * One JSON file (`~/.dsh-reader/config.json` by default) is the whole contract:
 * which roots the reader may browse, which models it may call, where its state
 * lives, and where it listens. Everything has a working default except `roots`
 * — and an empty root list is a *closed* reader, not an open one, because the
 * gate denies every path when it has no roots to allow.
 *
 * @module dsh-reader/server/config
 */

import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { OpenAiChannelModel } from '../host/openai-channel.ts'
import { defaultReaderStorageDir } from '../host/storage-dir.ts'
import { DEFAULT_MODELS } from './default-models.ts'

/** Interface the server binds by default (loopback only). */
export const DEFAULT_HOST = '127.0.0.1'

/** Port the server binds by default. */
export const DEFAULT_PORT = 3847

/** The reader's resolved configuration. */
export interface ReaderConfig {
  /** Interface to bind. */
  host: string
  /** Port to bind. */
  port: number
  /** Roots the reader may browse; a library is `<root>/library`. */
  roots: readonly string[]
  /** Directory holding the reader's state (progress, glossary, chat, index). */
  storageDir: string
  /** Model routes the AI features may call. */
  models: readonly OpenAiChannelModel[]
}

/** Raised for a config file that exists but cannot be used. */
export class ReaderConfigError extends Error {}

/** Where the config file lives unless `DSH_READER_CONFIG` says otherwise. */
export function defaultConfigPath(): string {
  const override = process.env.DSH_READER_CONFIG
  if (override !== undefined && override !== '') return override
  return path.join(os.homedir(), '.dsh-reader', 'config.json')
}

/** Expand a leading `~` so a config file can name a home-relative path. */
function expandHome(value: string): string {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2))
  return value
}

/** Read a non-empty string field. */
function strField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new ReaderConfigError(`"${key}" must be a string`)
  return value === '' ? undefined : value
}

/** Read a positive integer field. */
function intField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > 65535) {
    throw new ReaderConfigError(`"${key}" must be an integer between 1 and 65535`)
  }
  return value
}

/** Read an array of non-empty strings. */
function strListField(record: Record<string, unknown>, key: string): string[] | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new ReaderConfigError(`"${key}" must be an array of strings`)
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new ReaderConfigError(`"${key}[${index}]" must be a non-empty string`)
    }
    return expandHome(entry.trim())
  })
}

/** Read and validate one model route. */
function modelField(value: unknown, index: number): OpenAiChannelModel {
  const where = `models[${index}]`
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ReaderConfigError(`${where} must be an object`)
  }
  const record = value as Record<string, unknown>
  const provider = record.provider
  const id = record.id
  const baseURL = record.baseURL
  if (typeof provider !== 'string' || provider === '') throw new ReaderConfigError(`${where}.provider must be a non-empty string`)
  if (typeof id !== 'string' || id === '') throw new ReaderConfigError(`${where}.id must be a non-empty string`)
  if (typeof baseURL !== 'string' || baseURL === '') throw new ReaderConfigError(`${where}.baseURL must be a non-empty string`)
  const out: OpenAiChannelModel = { provider, id, baseURL }
  const providerLabel = strField(record, 'providerLabel')
  if (providerLabel !== undefined) out.providerLabel = providerLabel
  const label = strField(record, 'label')
  if (label !== undefined) out.label = label
  const apiKey = strField(record, 'apiKey')
  if (apiKey !== undefined) out.apiKey = apiKey
  const apiKeyEnv = strField(record, 'apiKeyEnv')
  if (apiKeyEnv !== undefined) out.apiKeyEnv = apiKeyEnv
  const contextWindow = intField(record, 'contextWindow')
  if (contextWindow !== undefined) out.contextWindow = contextWindow
  const reasoning = record.reasoning
  if (reasoning !== undefined) {
    if (typeof reasoning !== 'object' || reasoning === null || Array.isArray(reasoning)) {
      throw new ReaderConfigError(`${where}.reasoning must be an object`)
    }
    const reasoningRecord = reasoning as Record<string, unknown>
    const efforts = reasoningRecord.efforts
    if (!Array.isArray(efforts)) throw new ReaderConfigError(`${where}.reasoning.efforts must be an array`)
    out.reasoning = {
      efforts: efforts.map((effort, effortIndex) => {
        const at = `${where}.reasoning.efforts[${effortIndex}]`
        if (typeof effort !== 'object' || effort === null || Array.isArray(effort)) {
          throw new ReaderConfigError(`${at} must be an object`)
        }
        const effortRecord = effort as Record<string, unknown>
        const effortId = effortRecord.id
        if (typeof effortId !== 'string' || effortId === '') throw new ReaderConfigError(`${at}.id must be a non-empty string`)
        const name = typeof effortRecord.name === 'string' && effortRecord.name !== '' ? effortRecord.name : effortId
        return {
          id: effortId,
          name,
          ...(typeof effortRecord.description === 'string' ? { description: effortRecord.description } : {}),
        }
      }),
      ...(typeof reasoningRecord.defaultEffort === 'string' && reasoningRecord.defaultEffort !== ''
        ? { defaultEffort: reasoningRecord.defaultEffort }
        : {}),
    }
  }
  return out
}

/** Build the config used when no file exists: loopback, no roots, default models. */
function defaults(): ReaderConfig {
  return {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    // No roots means the gate denies everything. Opening a reader is a decision
    // the operator makes in the file, never a default this code picks.
    roots: [],
    storageDir: defaultReaderStorageDir(),
    models: DEFAULT_MODELS,
  }
}

/**
 * Load the reader's configuration.
 * @param explicitPath - config file to read; defaults to `DSH_READER_CONFIG` or
 *   `~/.dsh-reader/config.json`.
 * @returns the resolved config. A missing file yields the defaults; a file that
 *   exists but is malformed throws rather than silently running misconfigured.
 */
export function loadReaderConfig(explicitPath?: string): ReaderConfig {
  const file = explicitPath ?? defaultConfigPath()
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaults()
    throw new ReaderConfigError(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new ReaderConfigError(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ReaderConfigError(`${file} must contain a JSON object`)
  }
  const record = parsed as Record<string, unknown>
  const base = defaults()
  const modelsValue = record.models
  let models: readonly OpenAiChannelModel[] = base.models
  if (modelsValue !== undefined) {
    if (!Array.isArray(modelsValue)) throw new ReaderConfigError('"models" must be an array')
    models = modelsValue.map(modelField)
  }
  return {
    host: strField(record, 'host') ?? base.host,
    port: intField(record, 'port') ?? base.port,
    roots: (strListField(record, 'roots') ?? [...base.roots]).map((root) => path.resolve(root)),
    storageDir: (() => {
      const dir = strField(record, 'storageDir')
      return dir === undefined ? base.storageDir : path.resolve(dir)
    })(),
    models,
  }
}

/**
 * Render a starter config file (roots left empty on purpose).
 * @returns pretty-printed JSON ending in a newline.
 */
export function renderConfigTemplate(): string {
  return `${JSON.stringify({
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    roots: ['/home/you/dsh-work'],
    storageDir: defaultReaderStorageDir(),
    models: DEFAULT_MODELS,
  }, null, 2)}\n`
}
