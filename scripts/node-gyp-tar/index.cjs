const { Duplex } = require('node:stream')
const tar = require('tar')

// node-gyp passes tar 7's writable extractor to pipeline() for downloaded headers.
// tar 8 instead consumes an async iterable and resolves after extraction finishes.
exports.extract = function extract(options) {
  if (options.file) return tar.extract(options)
  return Duplex.from((input) => tar.extract({ ...options, input }))
}
