import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createLocalCapabilityManifest } from '../authoring/capabilities';
import { importLocalDataset } from '../authoring/dataset-import';
import { expandDocumentExpressionCall } from '../compiler/core/semantics/document-expressions';
import { createLocalExportPlan } from '../export';
import { readDocumentExpressionOption } from '../sdk/document-expressions';
import { compileLocal } from '../local/compilation/compiler';
import { createLocalCompileSession } from '../local/compilation/dispatch';
import { createLocalRuntime } from '../local/runtime/runtime';
import {
  createLocalStateFile,
  localSourceDigest,
  parseLocalState,
} from '../local/runtime/state';
import { analyzeLocalSource } from '../local/source/authoring';
import { localQuickFixForDiagnostic } from '../local/source/author-fixes';
import { localDocumentSymbols } from '../local/source/author-symbols';
import type { LocalDocument, LocalSourcePhase, LocalValue } from '../local/types';
import { checkLocalPdfSupport } from '../pdf';
import { resolveLocalStateBaseline } from '../shareable';
import {
  atomicWriteTextFile,
  checkRelativeImages,
  cloneJsonSafe,
  errorMessage,
  formatAgentDiagnostics,
  readSourceInput,
  resolveCompileContext,
  serializeLocalValue,
  serializeValueRecord,
} from './shared';
import {
  LOCAL_AGENT_TOOLS_FORMAT,
  type LocalAgentApplyEditsInput,
  type LocalAgentApplyEditsResult,
  type LocalAgentCapabilitiesInput,
  type LocalAgentCapabilitiesResult,
  type LocalAgentCheckInput,
  type LocalAgentCheckResult,
  type LocalAgentDiagnostic,
  type LocalAgentEvaluateInput,
  type LocalAgentEvaluateResult,
  type LocalAgentEvaluateStepInput,
  type LocalAgentEvaluateStepResult,
  type LocalAgentExpressionOutcome,
  type LocalAgentImportDatasetInput,
  type LocalAgentImportDatasetResult,
  type LocalAgentPreflightExportInput,
  type LocalAgentPreflightExportResult,
  type LocalAgentProjectOptions,
  type LocalAgentTextEdit,
  type LocalAgentToolkit,
} from './types';

function publicInitialState(document: LocalDocument): Record<string, LocalValue> {
  const out: Record<string, LocalValue> = {};
  const computations = document.computations ?? {};
  for (const [key, value] of Object.entries(document.initialState)) {
    if (key.startsWith('@') || Object.hasOwn(computations, key)) continue;
    out[key] = value;
  }
  return out;
}

function validateEdits(sourceLength: number, edits: readonly LocalAgentTextEdit[]): string | undefined {
  if (!Array.isArray(edits) || edits.length === 0) return 'At least one edit is required.';
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  let previousEnd = 0;
  for (const edit of sorted) {
    if (!edit || typeof edit.text !== 'string') return 'Each edit must provide start, end, and text.';
    if (!Number.isSafeInteger(edit.start) || !Number.isSafeInteger(edit.end)) {
      return 'Edit offsets must be safe integers.';
    }
    if (edit.start < 0 || edit.end < edit.start || edit.end > sourceLength) {
      return `Edit range [${edit.start}, ${edit.end}] is out of bounds for source length ${sourceLength}.`;
    }
    if (edit.start < previousEnd) {
      return `Overlapping edit detected at offset ${edit.start}.`;
    }
    previousEnd = edit.end;
  }
  return undefined;
}

function applyTextEdits(source: string, edits: readonly LocalAgentTextEdit[]): { source: string; applied: LocalAgentTextEdit[] } {
  const descending = [...edits]
    .map((edit) => ({ start: edit.start, end: edit.end, text: edit.text }))
    .sort((a, b) => b.start - a.start || b.end - a.end);
  let next = source;
  for (const edit of descending) {
    next = `${next.slice(0, edit.start)}${edit.text}${next.slice(edit.end)}`;
  }
  const applied = [...descending].reverse();
  return { source: next, applied };
}

/**
 * Create a deterministic programmatic toolkit for Node hosts, MCP servers,
 * and editor integrations.
 */
export function createLocalAgentToolkit(defaults?: LocalAgentProjectOptions): LocalAgentToolkit {
  const capabilities = async (input: LocalAgentCapabilitiesInput = {}): Promise<LocalAgentCapabilitiesResult> => {
    const context = await resolveCompileContext(defaults, input);
    const manifest = createLocalCapabilityManifest({
      compileOptions: context.compileOptions,
      locale: context.locale,
      ...(context.theme !== undefined ? { theme: context.theme } : {}),
      ...(context.preset !== undefined ? { preset: context.preset } : {}),
      includeExamples: input.includeExamples ?? true,
      includeDiagnostics: input.includeDiagnostics ?? true,
    });

    const hasComponentFilter = input.componentName !== undefined || input.category !== undefined;
    const hasFunctionFilter = input.functionName !== undefined;
    const filtered = hasComponentFilter || hasFunctionFilter;
    const summaryOnly = input.summaryOnly === true;

    const summary = {
      format: manifest.format,
      engineVersion: manifest.engineVersion,
      sdkVersion: manifest.sdkVersion,
      syntaxVersion: manifest.syntaxVersion,
      locale: manifest.locale,
      config: manifest.config,
      syntax: manifest.syntax,
      componentNames: manifest.components.map((entry) => entry.name),
      builtinFunctionNames: manifest.functions.builtin.map((entry) => entry.name),
      hostFunctionNames: manifest.functions.host.map((entry) => entry.name),
      componentCount: manifest.components.length,
      functionCount: manifest.functions.builtin.length + manifest.functions.host.length,
    };

    if (summaryOnly && !filtered) {
      return cloneJsonSafe({
        format: LOCAL_AGENT_TOOLS_FORMAT,
        ok: true,
        filtered: false,
        summaryOnly: true,
        summary,
      });
    }

    if (filtered) {
      const targetComponent = input.componentName?.toLowerCase();
      const targetCategory = input.category?.toLowerCase();
      const targetFunction = input.functionName?.toLowerCase();
      const components = manifest.components.filter((entry) => {
        if (targetComponent && entry.name.toLowerCase() !== targetComponent) return false;
        if (targetCategory && entry.category.toLowerCase() !== targetCategory) return false;
        return hasComponentFilter || !hasFunctionFilter;
      });
      const builtin = manifest.functions.builtin.filter((entry) => {
        if (targetFunction) return entry.name.toLowerCase() === targetFunction;
        if (targetCategory) return entry.category.toLowerCase() === targetCategory;
        return !hasComponentFilter;
      });
      const host = manifest.functions.host.filter((entry) => {
        if (targetFunction) return entry.name.toLowerCase() === targetFunction;
        return !hasComponentFilter && !targetCategory;
      });
      return cloneJsonSafe({
        format: LOCAL_AGENT_TOOLS_FORMAT,
        ok: true,
        filtered: true,
        summaryOnly,
        summary,
        components: hasComponentFilter || targetCategory ? components : manifest.components.filter(() => false),
        functions: {
          builtin,
          host,
        },
      });
    }

    return cloneJsonSafe({
      format: LOCAL_AGENT_TOOLS_FORMAT,
      ok: true,
      filtered: false,
      summaryOnly: false,
      manifest,
    });
  };

  const checkDocument = async (input: LocalAgentCheckInput): Promise<LocalAgentCheckResult> => {
    const context = await resolveCompileContext(defaults, input);
    const { source } = await readSourceInput(input, 'checkDocument');
    const sourcePhase: LocalSourcePhase = input.sourcePhase === 'streaming' ? 'streaming' : 'final';
    const strict = input.strict ?? (sourcePhase === 'final');
    const includeQuickFixes = input.includeQuickFixes !== false;
    const includeSymbols = input.includeSymbols === true;
    const sourceDigest = localSourceDigest(source);

    const compileOptions = { ...context.compileOptions, strict };
    let result;
    if (sourcePhase === 'streaming') {
      const session = createLocalCompileSession();
      try {
        result = session.compile(source, compileOptions, 'streaming');
      } finally {
        session.dispose();
      }
    } else {
      result = compileLocal(source, compileOptions);
    }

    const analysisOptions = { ...compileOptions };
    delete (analysisOptions as { sourcePhase?: LocalSourcePhase }).sourcePhase;
    const analysis = includeQuickFixes || includeSymbols
      ? analyzeLocalSource(source, analysisOptions, { diagnostics: false })
      : undefined;

    const diagnostics = formatAgentDiagnostics(
      source,
      result.diagnostics,
      context.locale,
      includeQuickFixes ? analysis : undefined,
    );
    const transientDiagnostics = result.transientDiagnostics?.length
      ? formatAgentDiagnostics(source, result.transientDiagnostics, context.locale)
      : undefined;

    const ok = result.ok && (!strict || !diagnostics.some((item) => item.severity === 'warning' || item.severity === 'error'));
    const document = result.ok ? result.document : undefined;

    return cloneJsonSafe({
      format: LOCAL_AGENT_TOOLS_FORMAT,
      ok,
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
      sourceDigest,
      sourcePhase,
      strict,
      ...(result.status !== undefined ? { status: result.status } : {}),
      requiresRuntime: Boolean(document?.requiresRuntime),
      usedComponents: [...(document?.usedComponents ?? [])],
      diagnostics,
      ...(transientDiagnostics ? { transientDiagnostics } : {}),
      ...(includeSymbols && analysis
        ? {
            symbols: localDocumentSymbols(analysis, document),
            bindings: analysis.bindings,
            macros: analysis.macros ?? [],
          }
        : {}),
    });
  };

  const evaluateDocument = async (input: LocalAgentEvaluateInput): Promise<LocalAgentEvaluateResult> => {
    const context = await resolveCompileContext(defaults, input);
    const { source } = await readSourceInput(input, 'evaluateDocument');
    const sourceDigest = localSourceDigest(source);

    const compiled = compileLocal(source, { ...context.compileOptions, strict: true });
    const compileDiagnostics = formatAgentDiagnostics(source, compiled.diagnostics, context.locale);
    if (!compiled.ok) {
      return cloneJsonSafe({
        format: LOCAL_AGENT_TOOLS_FORMAT,
        ok: false,
        ...(input.revision !== undefined ? { revision: input.revision } : {}),
        sourceDigest,
        diagnostics: compileDiagnostics,
        initialParameters: {},
        steps: [],
      });
    }

    const steps: readonly LocalAgentEvaluateStepInput[] = input.steps !== undefined
      ? input.steps
      : [{
          parameters: input.parameters,
          externalValues: input.externalValues,
          expressions: input.expressions ?? [],
          templates: input.templates,
        }];

    const initialExternals = input.steps !== undefined ? input.externalValues : steps[0]?.externalValues;
    const activeContract = readDocumentExpressionOption(context.compileOptions);
    const lowerExpr = (expression: string): string =>
      activeContract ? (expandDocumentExpressionCall(expression, activeContract) ?? expression) : expression;
    const lowerTemplate = (template: string): string => {
      if (!activeContract) return template;
      return template.replace(/\{\{([\s\S]*?)\}\}/g, (match, inner: string) => {
        const expanded = expandDocumentExpressionCall(inner, activeContract);
        return expanded !== undefined ? `{{ ${expanded} }}` : match;
      });
    };
    const runtime = createLocalRuntime(
      compiled.document,
      initialExternals ? { externalValues: initialExternals } : undefined,
    );

    try {
      const initialParameters = serializeValueRecord(runtime.getParameters());
      const stepResults: LocalAgentEvaluateStepResult[] = [];
      let allOk = compileDiagnostics.length === 0;

      if (input.steps !== undefined && input.parameters) {
        const initDiags = runtime.setParameters(input.parameters);
        if (initDiags.length) allOk = false;
      }

      for (const [index, step] of steps.entries()) {
        const externalDiagnostics = step.externalValues && (index > 0 || input.steps !== undefined)
          ? formatAgentDiagnostics(source, runtime.setExternalValues(step.externalValues), context.locale)
          : [];
        const parameterDiagnostics = step.parameters
          ? formatAgentDiagnostics(source, runtime.setParameters(step.parameters), context.locale)
          : [];
        const validationDiagnostics = formatAgentDiagnostics(source, runtime.validate(), context.locale);

        const values: Record<string, LocalAgentExpressionOutcome> = {};
        for (const expression of step.expressions ?? []) {
          try {
            const evaluated = runtime.evaluate(lowerExpr(expression));
            values[expression] = { ok: true, value: serializeLocalValue(evaluated) };
          } catch (error) {
            values[expression] = { ok: false, error: errorMessage(error) };
            allOk = false;
          }
        }

        let templates: Record<string, string> | undefined;
        if (step.templates?.length) {
          templates = {};
          for (const template of step.templates) {
            templates[template] = runtime.text(lowerTemplate(template));
          }
        }

        if (externalDiagnostics.length || parameterDiagnostics.length || validationDiagnostics.length) {
          allOk = false;
        }

        stepResults.push({
          ...(step.label !== undefined ? { label: step.label } : {}),
          parameters: serializeValueRecord(runtime.getParameters()),
          parameterDiagnostics,
          externalDiagnostics,
          validationDiagnostics,
          values,
          ...(templates ? { templates } : {}),
        });
      }

      return cloneJsonSafe({
        format: LOCAL_AGENT_TOOLS_FORMAT,
        ok: allOk,
        ...(input.revision !== undefined ? { revision: input.revision } : {}),
        sourceDigest,
        diagnostics: compileDiagnostics,
        initialParameters,
        steps: stepResults,
      });
    } finally {
      runtime.dispose();
    }
  };

  const preflightExport = async (input: LocalAgentPreflightExportInput): Promise<LocalAgentPreflightExportResult> => {
    const context = await resolveCompileContext(defaults, input);
    const { source, resolvedPath } = await readSourceInput(input, 'preflightExport');
    const sourceDigest = localSourceDigest(source);

    const compiled = compileLocal(source, { ...context.compileOptions, strict: true });
    const diagnostics: LocalAgentDiagnostic[] = formatAgentDiagnostics(source, compiled.diagnostics, context.locale);
    if (!compiled.ok) {
      return cloneJsonSafe({
        format: LOCAL_AGENT_TOOLS_FORMAT,
        ok: false,
        target: input.target,
        ...(input.revision !== undefined ? { revision: input.revision } : {}),
        sourceDigest,
        requiresRuntime: false,
        usedComponents: [],
        diagnostics,
        resources: [],
      });
    }

    const plan = createLocalExportPlan({
      compileOptions: context.compileOptions,
      document: compiled.document,
      config: context.config,
      target: input.target,
      ...(input.requiredResources ? { requiredResources: input.requiredResources } : {}),
    });
    diagnostics.push(...formatAgentDiagnostics(source, plan.diagnostics, context.locale));

    if (input.stateFile !== undefined) {
      let stateInput: unknown = input.stateFile;
      if (typeof input.stateFile === 'string') {
        const trimmed = input.stateFile.trim();
        if (trimmed.startsWith('{')) {
          stateInput = trimmed;
        } else {
          stateInput = await readFile(path.resolve(input.stateFile), 'utf8');
        }
      }
      const parsed = parseLocalState(stateInput);
      if (!parsed.ok) {
        diagnostics.push(...formatAgentDiagnostics(source, parsed.diagnostics, context.locale));
      } else {
        const baseline = resolveLocalStateBaseline(compiled.document, parsed.file);
        if (!baseline.ok) {
          diagnostics.push(...formatAgentDiagnostics(source, baseline.diagnostics, context.locale));
        }
      }
    } else if (input.parameters !== undefined) {
      try {
        const merged = { ...publicInitialState(compiled.document), ...input.parameters };
        const stateFile = createLocalStateFile(compiled.document, merged);
        const baseline = resolveLocalStateBaseline(compiled.document, stateFile);
        if (!baseline.ok) {
          diagnostics.push(...formatAgentDiagnostics(source, baseline.diagnostics, context.locale));
        }
      } catch (error) {
        diagnostics.push({
          code: 'local.state.invalid',
          severity: 'error',
          message: errorMessage(error),
          range: { start: 0, end: 0 },
          line: 1,
          column: 1,
        });
      }
    }

    let assets;
    if (resolvedPath) {
      const checkedAssets = await checkRelativeImages(compiled.document, resolvedPath, input.assetRoot);
      assets = checkedAssets.checks;
      diagnostics.push(...checkedAssets.diagnostics);
    }

    const pdfSupport = input.checkPdfSupport ? await checkLocalPdfSupport() : undefined;
    const hasErrors = diagnostics.some((item) => item.severity === 'error');

    return cloneJsonSafe({
      format: LOCAL_AGENT_TOOLS_FORMAT,
      ok: plan.ok && !hasErrors,
      target: input.target,
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
      sourceDigest,
      requiresRuntime: Boolean(compiled.document.requiresRuntime),
      usedComponents: [...(compiled.document.usedComponents ?? [])],
      diagnostics,
      extensions: {
        protocol: plan.extensions.protocol,
        components: plan.extensions.components.map((item) => ({
          id: item.id,
          name: item.name,
          version: item.version,
          digest: item.digest,
        })),
      },
      resources: plan.resources.map((resource) => ({
        id: resource.id,
        ...(typeof (resource as { digest?: string }).digest === 'string'
          ? { digest: (resource as { digest?: string }).digest }
          : {}),
      })),
      ...(assets !== undefined ? { assets } : {}),
      ...(pdfSupport !== undefined ? { pdfSupport } : {}),
    });
  };

  const importDataset = async (input: LocalAgentImportDatasetInput): Promise<LocalAgentImportDatasetResult> => {
    const context = await resolveCompileContext(defaults, input);
    if (input.content !== undefined && input.filePath !== undefined) {
      throw new TypeError('Provide either "content" or "filePath" for importDataset, not both.');
    }
    let payload: string | Uint8Array;
    if (input.content !== undefined) {
      payload = input.content;
    } else if (input.filePath !== undefined) {
      payload = await readFile(path.resolve(input.filePath));
    } else {
      throw new TypeError('Either "content" or "filePath" is required for importDataset.');
    }

    const source = importLocalDataset(payload, {
      format: input.format,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.key !== undefined ? { key: input.key } : {}),
      ...(input.types !== undefined ? { types: input.types } : {}),
    });
    const compiled = compileLocal(source, { ...context.compileOptions, strict: true });
    const diagnostics = formatAgentDiagnostics(source, compiled.diagnostics, context.locale);
    return cloneJsonSafe({
      format: LOCAL_AGENT_TOOLS_FORMAT,
      ok: compiled.ok && diagnostics.length === 0,
      source,
      sourceDigest: localSourceDigest(source),
      diagnostics,
    });
  };

  const applyEdits = async (input: LocalAgentApplyEditsInput): Promise<LocalAgentApplyEditsResult> => {
    if (typeof input.expectedSourceDigest !== 'string' || !input.expectedSourceDigest) {
      throw new TypeError('"expectedSourceDigest" is required for applyEdits.');
    }
    const context = await resolveCompileContext(defaults, input);
    const { source: currentSource, resolvedPath } = await readSourceInput(input, 'applyEdits');
    const actualSourceDigest = localSourceDigest(currentSource);

    if (actualSourceDigest !== input.expectedSourceDigest) {
      return cloneJsonSafe({
        format: LOCAL_AGENT_TOOLS_FORMAT,
        ok: false as const,
        reason: 'stale-revision' as const,
        expectedSourceDigest: input.expectedSourceDigest,
        actualSourceDigest,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      });
    }

    let edits: readonly LocalAgentTextEdit[] | undefined = input.edits;
    if (input.applyQuickFix) {
      const compiled = compileLocal(currentSource, { ...context.compileOptions, strict: true });
      const analysis = analyzeLocalSource(currentSource, context.compileOptions, { diagnostics: false });
      const { diagnosticIndex, diagnosticCode } = input.applyQuickFix;
      let fix;
      if (diagnosticIndex !== undefined) {
        const target = compiled.diagnostics[diagnosticIndex];
        if (target) fix = localQuickFixForDiagnostic(currentSource, analysis, target);
      } else {
        for (const diagnostic of compiled.diagnostics) {
          if (diagnosticCode && diagnostic.code !== diagnosticCode) continue;
          const candidate = localQuickFixForDiagnostic(currentSource, analysis, diagnostic);
          if (candidate) {
            fix = candidate;
            break;
          }
        }
      }
      if (!fix) {
        return cloneJsonSafe({
          format: LOCAL_AGENT_TOOLS_FORMAT,
          ok: false as const,
          reason: 'no-quick-fix' as const,
          message: 'No unambiguous quick fix matched the requested diagnostic.',
          previousSourceDigest: actualSourceDigest,
        });
      }
      edits = [{ start: fix.range.start, end: fix.range.end, text: fix.text }];
    }

    const editError = edits ? validateEdits(currentSource.length, edits) : 'Provide either "edits" or "applyQuickFix".';
    if (editError || !edits) {
      return cloneJsonSafe({
        format: LOCAL_AGENT_TOOLS_FORMAT,
        ok: false as const,
        reason: 'invalid-edits' as const,
        message: editError ?? 'No edits supplied.',
        previousSourceDigest: actualSourceDigest,
      });
    }

    const { source: nextSource, applied } = applyTextEdits(currentSource, edits);
    const compiled = compileLocal(nextSource, { ...context.compileOptions, strict: true });
    const diagnostics = formatAgentDiagnostics(nextSource, compiled.diagnostics, context.locale);
    const nextDigest = localSourceDigest(nextSource);

    const shouldWrite = Boolean(resolvedPath && input.write === true);
    if (shouldWrite && resolvedPath) {
      await atomicWriteTextFile(resolvedPath, nextSource);
    }

    return cloneJsonSafe({
      format: LOCAL_AGENT_TOOLS_FORMAT,
      ok: compiled.ok && diagnostics.length === 0,
      appliedEdits: applied,
      previousSourceDigest: actualSourceDigest,
      sourceDigest: nextDigest,
      source: nextSource,
      diagnostics,
      ...(resolvedPath ? { wrote: shouldWrite } : {}),
    });
  };

  return {
    capabilities,
    checkDocument,
    evaluateDocument,
    preflightExport,
    importDataset,
    applyEdits,
  };
}
