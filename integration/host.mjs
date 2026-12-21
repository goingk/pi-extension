import { registerHooks } from 'node:module'

// Load all test factories against the same Pi instance, even if their local dev dependencies exist.
const parentURL = import.meta.url
const core = new URL('./core/', import.meta.resolve('@earendil-works/pi-coding-agent'))
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith('pi-test/')) return next(new URL(spec.slice(8), core).href, ctx)
    if (spec.startsWith('@earendil-works/') || spec === 'typebox' || spec.startsWith('typebox/'))
      return next(spec, { ...ctx, parentURL })
    return next(spec, ctx)
  },
})
