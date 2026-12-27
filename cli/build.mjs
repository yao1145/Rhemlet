import path from 'node:path';
import { readExpressionCompileOptions } from './project-options.mjs';
import { collectImageNodes, collectInlineAssets, createAssetPolicy } from './assets.mjs';
import { displayPath, extractDocumentTitle, formatDiagnostic } from './document.mjs';
import { CliError, EXIT, errorText } from './errors.mjs';
import {
  assertDistinctPaths,
  assertOutputDirectory,
  atomicWriteFile,
  readTextFile,
} from './fs-utils.mjs';
import {
  loadCore,
  loadReact,
  loadReactRenderer,
  readArtifactText,
  readNotices,
  readPackageInfo,
} from './package.mjs';

const MAX_PDF_DIAGNOSTIC_LENGTH = 500;
const writeDiagnostics = (stream, file, diagnostics) => {
  for (const d of diagnostics) stream.write(`${formatDiagnostic(file, d)}\n`);
};

/** Print adapter PDF diagnostics as one line each. Exported for CLI regression tests. */
export function reportPdfDiagnostics(stream, file, diagnostics, severity) {
  for (const d of diagnostics) stream.write(`rhemlet: ${severity}: ${file}: ${d.code}: ${d.message}\n`);
}

/** @param {unknown} diagnostic @returns {{code: string, message: string}} */
export function readPdfDiagnostic(diagnostic) {
  const record = diagnostic && typeof diagnostic === 'object' ? diagnostic : {};
  const rawCode = typeof record.code === 'string' ? record.code.trim() : '';
  const code = rawCode === '' ? 'local.pdf.diagnostic' : rawCode.slice(0, 128);
  const rawMessage = typeof record.message === 'string' ? record.message.replace(/\s*\r?\n\s*/g, ' ').trim() : '';
  const message = rawMessage === ''
    ? 'The PDF adapter reported a problem without a message.'
    : rawMessage.length > MAX_PDF_DIAGNOSTIC_LENGTH ? `${rawMessage.slice(0, MAX_PDF_DIAGNOSTIC_LENGTH)}...` : rawMessage;
  return { code, message };
}

function checkResultDiagnostics(stderr, label, ok, diagnostics, strict, fallbackMsg, warningIsNonError = false) {
  const errors = diagnostics.filter((d) => d?.severity === 'error');
  const warnings = diagnostics.filter((d) => (warningIsNonError ? d?.severity !== 'error' : d?.severity === 'warning'));
  if (!ok || errors.length > 0) {
    writeDiagnostics(stderr, label, diagnostics);
    if (diagnostics.length === 0) stderr.write(`rhemlet: error: ${fallbackMsg}\n`);
    throw new CliError('', EXIT.DOCUMENT, { reported: true });
  }
  if (warnings.length > 0) {
    writeDiagnostics(stderr, label, warnings);
    if (strict) {
      stderr.write('rhemlet: error: warnings are treated as errors because --strict is set.\n');
      throw new CliError('', EXIT.DOCUMENT, { reported: true });
    }
  }
}

const wrapDocError = (label, error) => (error instanceof CliError ? error : new CliError(`${label}: ${errorText(error)}`, EXIT.DOCUMENT, { cause: error }));

/** `rhemlet build` */
export async function runBuild(options, { packageRoot, stdout, stderr }) {
  const inputPath = path.resolve(options.input);
  const outputPath = path.resolve(options.output);
  const fileLabel = displayPath(inputPath);
  const source = await readTextFile(inputPath, { label: 'Cannot read input document', exitCode: EXIT.IO });
  await assertDistinctPaths(inputPath, outputPath);
  await assertOutputDirectory(outputPath);

  const generator = { name: 'rhemlet', version: (await readPackageInfo(packageRoot)).version };
  let project;
  if (options.projectRoot !== undefined) {
    try {
      const { loadLocalDirectoryHost } = await import('@rhemlet/engine/vite');
      project = await loadLocalDirectoryHost(options.projectRoot, { defaultPreset: 'minimal', interactive: options.mode === 'interactive' });
    } catch (error) {
      throw wrapDocError('Cannot assemble project plugins (directory export requires the optional Vite peer)', error);
    }
  }

  const core = await loadCore(packageRoot, [
    'compileLocal', 'createLocalRuntime', 'createLocalStateFile',
    'resolveLocalStateBaseline', 'resolveLocalComponentStateExport', 'createShareableHtml', 'inspectShareableExport',
  ]);

  let compileOptions = project?.host.compileOptions;
  if (options.expressionFile !== undefined) {
    const file = path.resolve(options.expressionFile);
    await assertDistinctPaths(file, outputPath);
    try {
      compileOptions = { ...compileOptions, ...await readExpressionCompileOptions(file) };
    } catch (error) {
      throw new CliError('Cannot read document expression contract (expected a UTF-8 JSON file up to 64 KiB).', EXIT.IO, { cause: error });
    }
  }

  let compiled;
  try { compiled = core.compileLocal(source, compileOptions); }
  catch (error) { throw wrapDocError(`The compiler failed on "${fileLabel}"`, error); }
  if (!compiled || typeof compiled !== 'object' || !Array.isArray(compiled.diagnostics)) {
    throw new CliError('The core build returned an invalid compile result. Run "npm run build" again.', EXIT.DOCUMENT);
  }
  checkResultDiagnostics(stderr, fileLabel, compiled.ok === true, compiled.diagnostics, options.strict, `"${fileLabel}" could not be compiled.`);

  /* ------------------------------------------------------------ state baseline */
  let outcome;
  let stateLabel = fileLabel;
  try {
    if (options.stateFile !== undefined) {
      const statePath = path.resolve(options.stateFile);
      stateLabel = displayPath(statePath);
      outcome = core.resolveLocalStateBaseline(compiled.document, await readTextFile(statePath, { label: 'Cannot read state file', exitCode: EXIT.IO }));
    } else {
      outcome = core.resolveLocalStateBaseline(compiled.document, core.createLocalStateFile(compiled.document, compiled.document.initialState, generator));
    }
  } catch (error) {
    throw wrapDocError(`Cannot resolve the exported state for "${fileLabel}"`, error);
  }
  if (!outcome?.ok || !outcome.baseline) {
    const stateDiagnostics = Array.isArray(outcome?.diagnostics) ? outcome.diagnostics : [];
    if (stateDiagnostics.length > 0) {
      for (const d of stateDiagnostics) {
        const target = typeof d?.code === 'string' && d.code.startsWith('local.state.') ? stateLabel : fileLabel;
        stderr.write(`${formatDiagnostic(target, d)}\n`);
      }
    } else {
      stderr.write(`rhemlet: error: the exported state could not be resolved for "${fileLabel}".\n`);
    }
    throw new CliError('', EXIT.DOCUMENT, { reported: true });
  }
  const baseline = outcome.baseline;
  let stateFile;
  try { stateFile = core.createLocalStateFile(baseline.document, baseline.state, generator); }
  catch (error) { throw wrapDocError(`Cannot finalize the exported state for "${fileLabel}"`, error); }

  const configKeyOpt = compiled.document.componentConfigKey === undefined ? {} : { configKey: compiled.document.componentConfigKey };

  /* --------------------------------------------------- component state sidecar */
  let componentState;
  if (options.componentStateFile !== undefined) {
    const componentStatePath = path.resolve(options.componentStateFile);
    const componentStateText = await readTextFile(componentStatePath, { label: 'Cannot read component state file', exitCode: EXIT.IO });
    let componentOutcome;
    try {
      componentOutcome = core.resolveLocalComponentStateExport(baseline.document, componentStateText, { documentId: options.documentId, ...configKeyOpt });
    } catch (error) {
      throw wrapDocError(`Cannot read the component state for "${fileLabel}"`, error);
    }
    checkResultDiagnostics(
      stderr, displayPath(componentStatePath), componentOutcome?.ok === true,
      Array.isArray(componentOutcome?.diagnostics) ? componentOutcome.diagnostics : [],
      options.strict, `the component state could not be resolved for "${fileLabel}".`, true,
    );
    componentState = componentOutcome.componentState;
  }

  /* ------------------------------------------------------------------- assets */
  const imageNodes = collectImageNodes(baseline.document.nodes);
  const imageCount = imageNodes.length;
  let byUrl = new Map();
  if (options.assets === 'omit') {
    if (imageCount > 0) {
      stderr.write(`rhemlet: warning: ${imageCount} image(s) will render as alt text because --assets omit was selected.\n`);
      if (options.strict) {
        throw new CliError(`--strict treats omitted images as an error; ${imageCount} image(s) would not be inlined. Re-run without --assets omit or without --strict.`, EXIT.ASSET);
      }
    }
  } else if (imageCount > 0) {
    byUrl = (await collectInlineAssets({ document: baseline.document, inputPath, assetRoot: options.assetRoot })).byUrl;
  }
  const { urlPolicy, imageResolver } = createAssetPolicy(byUrl);

  /* ------------------------------------------------------------- build inputs */
  const printCss = await readArtifactText(packageRoot, 'printCss');
  const cssWithPrint = async key => `${await readArtifactText(packageRoot, key)}\n${printCss}`;
  const exportPlan = project === undefined ? core.inspectShareableExport({ compiled, source, mode: options.mode, compileOptions }) : undefined;
  const adaptive = exportPlan && !exportPlan.reason;
  const css = await cssWithPrint(project ? 'minimalCss' : adaptive ? 'coreCss' : 'css');
  const simplifyAssets = adaptive ? {
    runtimeScript: exportPlan.assembly === 'basic' ? await readArtifactText(packageRoot, 'simplifyRuntime') : '',
    notices: JSON.parse(await readArtifactText(packageRoot, 'adaptiveNotices')),
    ...(exportPlan.hasMath && options.profile !== 'simplify' ? { mathCss: await readArtifactText(packageRoot, 'offlineMathCss') } : {}),
    css,
  } : undefined;
  const runtimeScript = options.mode === 'interactive' && !adaptive && project === undefined ? await readArtifactText(packageRoot, 'standalone') : undefined;
  const embeddedImages = options.mode === 'interactive' && byUrl.size > 0 ? Object.fromEntries(byUrl) : undefined;
  const { createElement, renderToString } = await loadReact();
  const { LocalDocumentView } = await loadReactRenderer(packageRoot);
  const notices = await readNotices(packageRoot);

  /* -------------------------------------------------------------------- render */
  let runtime;
  try {
    runtime = core.createLocalRuntime(baseline.document, { documentId: options.documentId, randomSeed: options.randomSeed, componentState, ...configKeyOpt });
  } catch (error) {
    throw wrapDocError(`Cannot create the document runtime for "${fileLabel}"`, error);
  }
  let staticMarkup;
  try {
    const props = {
      document: baseline.document, runtime, capabilityGrants: compileOptions,
      mode: options.mode, locale: options.locale, colorScheme: options.colorScheme,
      urlPolicy, imageResolver,
      ...(project === undefined ? {} : { reactConfig: project.host.reactConfig }),
    };
    if (project !== undefined || options.format === 'pdf') {
      const { renderLocalStaticDocument } = await import('@rhemlet/engine/react/server');
      const rendered = renderLocalStaticDocument({ ...props, resources: project?.host.resources });
      writeDiagnostics(stderr, fileLabel, rendered.diagnostics);
      if (!rendered.ok || (options.strict && rendered.diagnostics.length > 0)) throw new CliError('', EXIT.DOCUMENT, { reported: true });
      staticMarkup = rendered.markup;
    } else {
      if (options.mode === 'interactive') props.staticFirst = true;
      staticMarkup = renderToString(createElement(LocalDocumentView, props));
    }
  } catch (error) {
    throw wrapDocError(`HTML rendering failed for "${fileLabel}"`, error);
  } finally {
    try { runtime.dispose(); } catch { /* Best effort. */ }
  }
  if (typeof staticMarkup !== 'string' || staticMarkup.trim() === '') {
    throw new CliError(`The React renderer produced empty markup for "${fileLabel}".`, EXIT.DOCUMENT);
  }

  const title = (options.title !== undefined ? options.title.trim() : '') || extractDocumentTitle(baseline.document, path.basename(inputPath));
  let html;
  try {
    const htmlOptions = {
      title, source: baseline.document.source, compiled, compileOptions, state: stateFile,
      staticMarkup, css, mode: options.mode, locale: options.locale, colorScheme: options.colorScheme,
      profile: options.profile ?? 'full', simplifyAssets, onProfileResolved: selection => {
        if (selection.note) stderr.write(`rhemlet: ${selection.note}\n`);
        if (selection.requiresNetwork) stdout.write('Simplify: this document loads version-pinned styles/fonts from jsDelivr.\n');
        if (options.profile === 'simplify' && selection.reason) stderr.write(`rhemlet: using the full export profile: ${selection.reason}\n`);
      },
      ...(options.runtimeEncoding === undefined ? {} : { runtimeEncoding: options.runtimeEncoding }),
      generator, assets: options.assets, imageCount, notices,
      ...(runtimeScript === undefined ? {} : { runtimeScript }),
      ...(embeddedImages === undefined ? {} : { images: embeddedImages }),
      ...(options.documentId === undefined ? {} : { documentId: options.documentId }),
      ...(options.randomSeed === undefined ? {} : { randomSeed: options.randomSeed }),
      ...(componentState === undefined ? {} : { componentState }),
    };
    if (project === undefined) {
      try { html = core.createShareableHtml(htmlOptions); }
      catch (error) {
        if (!adaptive || error?.code !== 'RHEMLET_FULL_RUNTIME_REQUIRED') throw error;
        html = core.createShareableHtml({ ...htmlOptions, css: await cssWithPrint('css'),
          runtimeScript: await readArtifactText(packageRoot, 'standalone') });
      }
    } else {
      const { createLocalShareableHtml } = await import('@rhemlet/engine/export');
      html = createLocalShareableHtml({
        ...htmlOptions,
        document: baseline.document,
        config: project.host.config,
        resources: project.host.resources,
        bundle: project.bundle,
        notices: [notices, ...project.host.notices.map((n) => n.text ?? n.name ?? n.id)].filter(Boolean).join('\n\n'),
      });
    }
  } catch (error) {
    throw wrapDocError(`Cannot assemble the shareable HTML for "${fileLabel}"`, error);
  }

  let output = html;
  if (options.format === 'pdf') {
    const pdfDiagnostics = [];
    try {
      const { renderLocalPdf } = await import('@rhemlet/engine/pdf');
      output = await renderLocalPdf(html, {
        ...options.pdf,
        strict: options.strict,
        onDiagnostic: (diagnostic) => pdfDiagnostics.push(readPdfDiagnostic(diagnostic)),
      });
    } catch (error) {
      if (pdfDiagnostics.length > 0) reportPdfDiagnostics(stderr, fileLabel, pdfDiagnostics, options.strict ? 'error' : 'warning');
      throw wrapDocError(`PDF export failed for "${fileLabel}"`, error);
    }
    if (pdfDiagnostics.length > 0) {
      reportPdfDiagnostics(stderr, fileLabel, pdfDiagnostics, options.strict ? 'error' : 'warning');
      if (options.strict) {
        stderr.write('rhemlet: error: PDF warnings are treated as errors because --strict is set.\n');
        throw new CliError('', EXIT.DOCUMENT, { reported: true });
      }
    }
  }
  await atomicWriteFile(outputPath, output);
  stdout.write(`Wrote ${options.output}\n`);
  return EXIT.OK;
}
