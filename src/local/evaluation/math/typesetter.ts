// Register chemistry commands on the same KaTeX instance used for diagnostics
// and display. Keep the runtime-only registration out of public declarations.
import katex from 'katex';
import 'katex/contrib/mhchem';

export default katex;
