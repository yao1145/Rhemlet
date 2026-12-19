import { boundedLocalMathLiteral, inspectLocalMathDisplay, renderLocalMathDisplay } from '../local/evaluation/math/display';
import { plotMath } from '../local/evaluation/math/plot-service';

export const math = Object.freeze({
  engine: 'math',
  plotMath,
  inspect: inspectLocalMathDisplay,
  render: renderLocalMathDisplay,
  literal: boundedLocalMathLiteral,
});
export default math;
