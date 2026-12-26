# A quote in four hosts

[English guide](../../docs/integration/p4-consumers-en.md) · [中文指南](../../docs/integration/p4-consumers-ch.md)

Copy this folder outside the checkout and use Node.js 22.12+. If you copied the example from the npm package, replace the first command with `npm install --strict-peer-deps` to generate a lockfile.

```sh
npm ci --strict-peer-deps
npm run build
npx playwright install chromium firefox webkit
npm test
npm run preview
```

Visit `/guides/quote/` on the printed local URL. A 200 quote at 15% off costs 170. At 20% it costs 160. Check the same source in the module Worker, React editor, hydrated page and downloaded HTML. See `dist/consumer-check.json` for the test results.
