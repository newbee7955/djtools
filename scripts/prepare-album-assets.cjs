// Reproducible offline resources for the Windows host. Keep models outside the plugin archive.
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const dir = path.resolve(__dirname, '../apps/host/release/album-assets')
fs.mkdirSync(dir,{ recursive:true })
function fetchAsset(name,url,sha) {
  const file = path.join(dir,name)
  const matches = f => fs.existsSync(f) && createHash('sha256').update(fs.readFileSync(f)).digest('hex') === sha
  if(matches(file)) return
  execFileSync('curl',['-fsSL','--retry','3','--max-time','900',url,'-o',file+'.tmp'],{windowsHide:true})
  if(!matches(file+'.tmp')) throw Error('Asset digest mismatch '+name)
  fs.renameSync(file+'.tmp',file)
}
function copy(pkg,src,name=path.basename(src)){
  fs.copyFileSync(path.resolve(__dirname,'../node_modules',pkg,src),path.join(dir,name))
}
copy('tesseract.js','dist/worker.min.js','ocr-worker.js')
copy('tesseract.js','LICENSE.md','ocr-license.txt')
copy('tesseract.js-core','LICENSE','ocr-core-license.txt')
copy('tesseract.js-core','tesseract-core-simd-lstm.wasm.js')
for(const lang of ['chi_sim','eng']) copy('@tesseract.js-data/'+lang,'4.0.0_best_int/'+lang+'.traineddata.gz')
const retrieval='@mediapipe/tasks-retrieval'
for (const ext of ['js','wasm']) copy(retrieval,'wasm/retrieval_wasm_internal.'+ext)
for (const file of ['LICENSE','NOTICE']) copy(retrieval,file,'mediapipe-'+file+'.txt')
fetchAsset('visual.litertlm','https://huggingface.co/litert-community/embeddinggemma-2-text-vision-440m-litert-lm/resolve/main/embeddinggemma-2-text-vision-440m.litertlm','92dcbea108899e5d6e30d919b0744f90d9967e80c67a4ab5503ac16d54f62eb0')
fs.writeFileSync(path.join(dir,'models.txt'),'EmbeddingGemma 2 Text/Vision 440M, Google, Apache-2.0\nhttps://huggingface.co/litert-community/embeddinggemma-2-text-vision-440m-litert-lm\n')
