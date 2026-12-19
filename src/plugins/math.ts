import { boundedLocalMathLiteral, inspectLocalMathDisplay, renderLocalMathDisplay } from '../local/evaluation/math/display';

export const math = Object.freeze({
  engine: 'math',
  inspect: inspectLocalMathDisplay,
  render: renderLocalMathDisplay,
  literal: boundedLocalMathLiteral,
});
export default math;
