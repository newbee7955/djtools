import assert from 'node:assert/strict'
import test from 'node:test'

const mod = await import('../src/main/media/whisper-model.ts')
const {
  parseWhisperJson,
  parseTimestamp,
  buildWhisperArgs,
  formatSrt,
  whisperBinaryCandidates,
  whisperBinaryAsset,
  isTranscribeModelId,
  findWhisperModel,
  pickWhisperBinaryName,
  parseWavPcm16,
  isAccessDeniedTranscribeError
} = mod

function makeWav(samples, { channels = 1, sampleRate = 16000, bits = 16 } = {}) {
  const bytesPerFrame = channels * (bits / 8)
  const dataBytes = samples.length * bytesPerFrame
  const buffer = Buffer.alloc(44 + dataBytes)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(36 + dataBytes, 4)
  buffer.write('WAVE', 8, 'ascii')
  buffer.write('fmt ', 12, 'ascii')
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * bytesPerFrame, 28)
  buffer.writeUInt16LE(bytesPerFrame, 32)
  buffer.writeUInt16LE(bits, 34)
  buffer.write('data', 36, 'ascii')
  buffer.writeUInt32LE(dataBytes, 40)
  samples.forEach((value, index) => {
    if (bits === 8) buffer.writeUInt8(value, 44 + index)
    else buffer.writeInt16LE(value, 44 + index * bytesPerFrame)
  })
  return buffer
}

test('解析 PCM16 WAV 为归一化浮点样本', () => {
  const samples = parseWavPcm16(makeWav([0, 16384, -32768, 32767]))
  assert.deepEqual([...samples], [0, 0.5, -1, 32767 / 32768])
})

test('拒绝非法 WAV 与非 16 位音频', () => {
  assert.throws(() => parseWavPcm16(Buffer.from('not a wav file at all........')), /不是有效的 WAV/)
  assert.throws(() => parseWavPcm16(makeWav([0, 1], { bits: 8 })), /16 位/)
})

test('识别系统拒绝加载的转写错误码', () => {
  assert.equal(isAccessDeniedTranscribeError('转写失败 (退出码 3221225506)：无输出'), true)
  assert.equal(isAccessDeniedTranscribeError('转写失败 (退出码 -1073741790)：'), true)
  assert.equal(isAccessDeniedTranscribeError('转写失败 (退出码 1)：unknown argument'), false)
  assert.equal(isAccessDeniedTranscribeError('转写未产出结果文件'), false)
})

test('二进制选择优先 whisper-cli 而非 main shim', () => {
  // zip 目录顺序里 main.exe 出现得更早，旧逻辑会误选 shim（退出码 1、stderr 为空）
  assert.equal(pickWhisperBinaryName(['main.exe', 'whisper-cli.exe']), 'whisper-cli.exe')
  assert.equal(pickWhisperBinaryName(['bench.exe', 'main.exe', 'whisper-cli.exe']), 'whisper-cli.exe')
  assert.equal(pickWhisperBinaryName(['main.exe']), 'main.exe')
  assert.equal(pickWhisperBinaryName(['ggml.dll', 'SDL2.dll']), undefined)
  assert.equal(pickWhisperBinaryName([]), undefined)
})

test('解析 whisper JSON 的毫秒偏移', () => {
  const parsed = parseWhisperJson({
    result: { language: 'zh' },
    transcription: [
      { offsets: { from: 0, to: 5320 }, text: ' 大家好 ' },
      { offsets: { from: 5320, to: 9100 }, text: '今天讲两件事' }
    ]
  })
  assert.equal(parsed.language, 'zh')
  assert.equal(parsed.segments.length, 2)
  assert.equal(parsed.segments[0].start, 0)
  assert.equal(parsed.segments[0].end, 5.32)
  assert.equal(parsed.segments[0].text, '大家好')
  assert.equal(parsed.segments[1].start, 5.32)
})

test('兼容 offset/duration 与时间戳字符串两种输出', () => {
  const legacy = parseWhisperJson({
    transcription: [{ offset: 2000, duration: 1500, text: '旧格式' }]
  })
  assert.equal(legacy.segments[0].start, 2)
  assert.equal(legacy.segments[0].end, 3.5)

  const stamp = parseWhisperJson({
    transcription: [{ timestamps: { from: '00:00:07,500', to: '00:00:09,000' }, text: '时间戳' }]
  })
  assert.equal(stamp.segments[0].start, 7.5)
  assert.equal(stamp.segments[0].end, 9)
})

test('解析时间戳并忽略空文本片段', () => {
  assert.equal(parseTimestamp('01:02:03,250'), 3723.25)
  assert.equal(parseTimestamp('bad'), 0)
  const parsed = parseWhisperJson({ transcription: [{ offsets: { from: 0, to: 1000 }, text: '   ' }] })
  assert.equal(parsed.segments.length, 0)
})

test('构建 whisper 参数并可选启用 VAD', () => {
  const base = buildWhisperArgs({
    modelPath: 'C:/m.bin',
    wavPath: 'C:/a.wav',
    outBase: 'C:/out/transcript',
    language: 'auto'
  })
  assert.deepEqual(base.slice(0, 4), ['-m', 'C:/m.bin', '-f', 'C:/a.wav'])
  assert.ok(base.includes('-oj') && base.includes('-osrt') && base.includes('-of'))
  assert.ok(!base.includes('--vad'))

  const vad = buildWhisperArgs({
    modelPath: 'C:/m.bin',
    wavPath: 'C:/a.wav',
    outBase: 'C:/out/transcript',
    language: 'zh',
    vadModelPath: 'C:/vad.bin'
  })
  assert.ok(vad.includes('--vad') && vad.includes('-vm'))
  assert.ok(vad.includes('--prompt'), '中文模式应附加简体引导提示词')
  assert.ok(!base.includes('--prompt'), '自动语言不附加中文提示词')
})

test('生成合法 SRT', () => {
  const srt = formatSrt([{ start: 0, end: 1.5, text: '第一句' }])
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:01,500\n第一句/)
})

test('二进制候选路径与平台资产', () => {
  const candidates = whisperBinaryCandidates({
    userDataDir: 'C:\\Users\\A\\AppData\\Roaming\\@doujiao\\host',
    appDataDir: 'C:\\Users\\A\\AppData\\Roaming',
    platform: 'win32',
    arch: 'x64'
  })
  assert.ok(candidates.every((item) => item.endsWith('whisper-cli.exe')))
  assert.equal(new Set(candidates).size, candidates.length)
  assert.equal(whisperBinaryAsset('win32', 'x64'), 'whisper-bin-x64.zip')
  assert.equal(whisperBinaryAsset('aix', 'ppc'), null)
})

test('模型枚举与注册表一致', () => {
  assert.equal(isTranscribeModelId('base-q5_1'), true)
  assert.equal(isTranscribeModelId('silero-vad'), false)
  assert.ok(findWhisperModel('large-v3-turbo-q5_0')?.file.endsWith('.bin'))
})
