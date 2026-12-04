// Ship only the album runtimes and notices. Model weights live in the user cache.
const fs = require('node:fs')
const path = require('node:path')
const dir = path.resolve(__dirname, '../apps/host/release/album-assets')
fs.mkdirSync(dir,{ recursive:true })
function copy(pkg,src,name=path.basename(src)){
  fs.copyFileSync(path.resolve(__dirname,'../node_modules',pkg,src),path.join(dir,name))
}
copy('tesseract.js','dist/worker.min.js','ocr-worker.js')
copy('tesseract.js','LICENSE.md','ocr-license.txt')
copy('tesseract.js-core','LICENSE','ocr-core-license.txt')
copy('tesseract.js-core','tesseract-core-simd-lstm.wasm.js')
const retrieval='@mediapipe/tasks-retrieval'
for (const ext of ['js','wasm']) copy(retrieval,'wasm/retrieval_wasm_internal.'+ext)
for (const file of ['LICENSE','NOTICE']) copy(retrieval,file,'mediapipe-'+file+'.txt')
fs.writeFileSync(path.join(dir,'models.txt'),'EmbeddingGemma 2 Text/Vision 440M, Google, Apache-2.0\nhttps://huggingface.co/litert-community/embeddinggemma-2-text-vision-440m-litert-lm\n')
