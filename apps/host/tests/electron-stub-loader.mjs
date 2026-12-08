// Loader stub: resolve bare 'electron' import to a controllable fake.
export async function resolve(specifier, context, next) {
  if (specifier === 'electron') {
    return { url: new URL('./electron-ipc-stub.mjs', import.meta.url).href, shortCircuit: true }
  }
  return next(specifier, context)
}
