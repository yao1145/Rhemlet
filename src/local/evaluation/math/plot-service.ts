import { compilePlotFormula, implicitGridSize, plotFormulaKind } from './latex';

export interface PlotMath {
  readonly kind: typeof plotFormulaKind;
  readonly gridSize: typeof implicitGridSize;
  readonly compile: typeof compilePlotFormula;
}

export const plotMath: PlotMath = Object.freeze({
  kind: plotFormulaKind,
  gridSize: implicitGridSize,
  compile: compilePlotFormula,
});
