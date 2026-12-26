import type { Diagnostic } from '../local/types';
import { buildDiagnostic, compareCodeUnits, isRecord } from './diagnostics';
import { sha256, utf8ByteLength } from './digest';

const MAX_NOTICE_ID_LENGTH = 192;
const MAX_NOTICE_FIELD_LENGTH = 2048;
const MAX_NOTICE_TEXT_LENGTH = 1_048_576;
const MAX_NOTICES_TOTAL_BYTES = 1_048_576;
const NOTICE_ID = /^[A-Za-z0-9@][A-Za-z0-9@._/-]*$/;
const NOTICE_URL = /^https?:\/\/[^\s]+$/i;

/** One explicit host notice or license record attached by the package author. */
export interface LocalBuildNoticeInput {
  readonly id: string;
  readonly name?: string;
  readonly version?: string;
  readonly license?: string;
  readonly url?: string;
  readonly text?: string;
}

export interface LocalBuildNotice extends LocalBuildNoticeInput {
  readonly digest: string;
}

export interface LocalBuildNotices {
  readonly text: string;
  readonly digest: string;
  readonly entries: readonly LocalBuildNotice[];
}

function readText(value: unknown, path: string, limit: number, diagnostics: Diagnostic[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    diagnostics.push(buildDiagnostic('local.build.notice-invalid', `${path} must be a string.`));
    return undefined;
  }
  if (value.length > limit) {
    diagnostics.push(buildDiagnostic('local.build.notice-invalid', `${path} exceeds ${limit} characters.`));
    return undefined;
  }
  return value;
}

function readNotice(value: unknown, index: number, diagnostics: Diagnostic[]): LocalBuildNotice | null {
  if (!isRecord(value)) {
    diagnostics.push(buildDiagnostic('local.build.notice-invalid', `notices[${index}] must be an object.`));
    return null;
  }
  const { id } = value;
  if (typeof id !== 'string' || !id || id.length > MAX_NOTICE_ID_LENGTH || !NOTICE_ID.test(id)) {
    diagnostics.push(buildDiagnostic('local.build.notice-invalid', `notices[${index}].id must be a bounded package-like identifier.`));
    return null;
  }
  const prefix = `notices[${index}]`;
  const name = readText(value.name, `${prefix}.name`, MAX_NOTICE_FIELD_LENGTH, diagnostics);
  const version = readText(value.version, `${prefix}.version`, MAX_NOTICE_FIELD_LENGTH, diagnostics);
  const license = readText(value.license, `${prefix}.license`, MAX_NOTICE_FIELD_LENGTH, diagnostics);
  const text = readText(value.text, `${prefix}.text`, MAX_NOTICE_TEXT_LENGTH, diagnostics);
  let url = readText(value.url, `${prefix}.url`, MAX_NOTICE_FIELD_LENGTH, diagnostics);
  if (url !== undefined && !NOTICE_URL.test(url)) {
    diagnostics.push(buildDiagnostic('local.build.notice-invalid', `${prefix}.url must be an http(s) URL.`));
    url = undefined;
  }
  const fields = { name, version, license, url, text };
  const defined = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  return Object.freeze({ id, ...defined, digest: sha256(JSON.stringify(fields)) }) as LocalBuildNotice;
}

function formatNotice(notice: LocalBuildNotice): string {
  const identity = [notice.name, notice.version].filter((part): part is string => Boolean(part)).join(' ');
  return [
    identity ? `${notice.id} (${identity})` : notice.id,
    notice.license ? `License: ${notice.license}` : '',
    notice.url ?? '',
    notice.text ?? '',
  ].filter(Boolean).join('\n');
}

/** Merge explicit notice sources deterministically; conflicting ids diagnose. */
export function collectLocalBuildNotices(sources: readonly unknown[], diagnostics: Diagnostic[]): LocalBuildNotices {
  const strings: string[] = [];
  const byId = new Map<string, LocalBuildNotice>();
  let index = 0;
  for (const source of sources) {
    if (source === undefined || source === null) continue;
    if (typeof source === 'string') {
      if (source.length > MAX_NOTICES_TOTAL_BYTES) {
        diagnostics.push(buildDiagnostic('local.build.notice-budget', 'The notice text exceeds its 1 MiB budget.'));
      } else if (source.trim().length > 0) {
        strings.push(source);
      }
      continue;
    }
    if (!Array.isArray(source)) {
      diagnostics.push(buildDiagnostic('local.build.notice-invalid', 'notices must be an array or a string.'));
      continue;
    }
    for (const entry of source) {
      const notice = readNotice(entry, index++, diagnostics);
      if (!notice) continue;
      const previous = byId.get(notice.id);
      if (previous) {
        if (previous.digest !== notice.digest) {
          diagnostics.push(buildDiagnostic('local.build.notice-conflict', `Notice "${notice.id}" is declared with conflicting contents.`));
        }
        continue;
      }
      byId.set(notice.id, notice);
    }
  }
  const entries = [...byId.values()].sort((left, right) => compareCodeUnits(left.id, right.id));
  const text = [...strings, ...entries.map(formatNotice)].join('\n\n');
  if (utf8ByteLength(text) > MAX_NOTICES_TOTAL_BYTES) {
    diagnostics.push(buildDiagnostic('local.build.notice-budget', 'Collected notices exceed the 1 MiB budget.'));
  }
  return Object.freeze({ text, digest: sha256(text), entries: Object.freeze(entries) });
}
