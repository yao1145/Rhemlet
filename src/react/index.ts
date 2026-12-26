export { LocalDocumentView, LocalReactiveDocument } from './rendering/document/LocalDocumentView';
/** Compatibility name with synchronous, SSR-safe stock views. */
export { LocalReactiveDocumentV2, type LocalReactiveDocumentV2Props } from './rendering/document/LocalReactiveDocumentV2';
/** Client-only rendering option with deferred stock views. */
export { LocalReactiveDocumentV2Lazy } from './rendering/document/LocalReactiveDocumentV2Lazy';
export { LocalStaticDocumentView, type LocalStaticDocumentViewProps, type LocalStaticHostDataResolver } from './rendering/document/LocalStaticDocumentView';
export { LocalPooledDocumentView, type LocalPooledDocumentViewProps } from './rendering/document/LocalPooledDocumentView';
export type {
  LocalDocumentViewProps, LocalReactiveDocumentProps, LocalUrlPolicy, LocalImageResolver,
} from './rendering/document/LocalDocumentView';
export type {
  LocalRenderMode, LocalRenderContext, LocalHostData, LocalHostRenderer,
  LocalHostComponentContext, LocalHostPropValue, LocalSourceTarget,
} from './rendering/render-types';
export type { LocalLocale } from '../local/types';
export type { LocalColorScheme, LocalThemeDefinition } from '../themes/document-theme';
export { LOCAL_STYLE_CONTRACT, LOCAL_STYLE_LAYERS, LOCAL_THEME_STYLE_LAYER, LOCAL_STYLE_LAYER_ORDER } from '../themes/contract';
export {
  defineReactComponentPackage, createReactHost, defineReactPreset, defaultReactPresetPackage,
  type LocalReactComponentPackageInput, type LocalReactComponentPackage, type LocalReactPackage,
  type LocalReactPresetPackage, type LocalReactHostInput, type LocalReactHost, type LocalPackageNotice,
} from './package';

export {
  LocalReactExtensionMissingError, createReactConfig, createDeferredReactConfig,
  defineReactComponent, localReactExtensionRenderer, reportLocalComponentError,
  safeLocalComponentEvent, validateLocalReactExtensions,
  type CreateLocalReactConfigOptions, type CreateDeferredLocalReactConfigOptions,
  type LocalReactComponentResolver, type LocalReactSynchronousComponentResolver, type LocalReactTraceContext,
  type LocalComponentBindingHandle, type LocalComponentContext, type LocalComponentInstance,
  type LocalComponentPropValue, type LocalComponentRender, type LocalComponentSetResult,
  type LocalReactComponent, type LocalReactComponentImplementation, type LocalReactConfig,
  type LocalReactExtensionRenderer, type LocalReactPreset, type LocalReactRenderEnvironment,
} from './sdk';
export type {
  LocalComponentChildrenApi, LocalComponentContent, LocalComponentField, LocalComponentHint,
  LocalComponentLocaleApi, LocalComponentNavigationApi, LocalComponentOption, LocalComponentRuntime,
  LocalComponentServices, LocalComponentSetResult as LocalComponentWriteResult,
  LocalComponentTableCell, LocalComponentTableCellKind, LocalComponentTableProjection,
  LocalComponentUrlApi, LocalComponentValue, LocalRandomService,
} from './component-api';
export type { LocalComponentDefinition, LocalComponentProp, LocalConfig, LocalExtensionRequirements } from '../sdk/types';
export type {
  LocalComponentStateDocument, LocalComponentStateRecord, LocalComponentStateSaveResult,
} from '../runtime-services/component-state';
export type { LocalRuntimeServices } from '../runtime-services/runtime';

export { LatexView } from './rendering/math-view';

/* Public adapter primitives shared by builtin and external components. */
export {
  DEFAULT_LOCAL_DATA_TABLE_ROWS, LatexError, MAX_LOCAL_ARRAY_LENGTH, MAX_LOCAL_DATA_TABLE_COLUMNS,
  MAX_LOCAL_DATA_TABLE_ROWS, MAX_LOCAL_PLOT_CURVES, MAX_LOCAL_PLOT_POINTS, MAX_LOCAL_PLOT_STEPS,
  MAX_LOCAL_STRING_LENGTH, MAX_LOCAL_VALUE_CHARACTERS, MAX_IMPLICIT_GRID, MIN_IMPLICIT_GRID,
  TableSurface, compileExpression, compileLatex, compilePlotFormula, countLocalCodePoints,
  createDiagramLayoutFallback, diagramEdgePath, diagramLayoutKey, formatLocalDiagnostic,
  implicitGridSize, isLocalColor, isLocalEmail, layoutDiagram, plotFormulaKind,
  sampleImplicit, sampleParametric, samplePlot, samplePolar,
  type CompiledPlotFormula, type DiagramLayoutInput, type DiagramLayoutResult, type LatexEvaluationBudget,
  type LocalExpression, type LocalField, type LocalRecord, type LocalScalar, type LocalTable,
  type LocalValue, type PlotFormulaKind, type PlotPoint, type PlotSample,
} from './component-primitives';

/* Generic adapter helpers for component implementations. */
export {
  FieldError, LocalError, PrintValue, StaticValue, ToneProblem, accentStyle, boolAttr, clamp,
  currentValue, dateConstraint, displayValue, formatNumber, formatSeconds, inlinePlainText, itemBool,
  itemText, localColor, numberAttr, numberConstraint, numericRange, optionLabel, rawAttr,
  readBooleanAttr, scalarText, slotNumber, snapToStep, staticText, textAttr, toneAttr,
  useComponentView, useDisabled, useResetToken, useSourceAttributes, useValidationField,
  useValidationHint, useWriter,
  type ConstraintRead, type LocalComponentView,
} from './component-utils';
