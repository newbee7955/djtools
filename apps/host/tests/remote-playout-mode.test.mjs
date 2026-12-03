import {test} from 'node:test'
import assert from 'node:assert/strict'
import * as mode from '../src/main/services/remote-assist/playout-mode.ts'

test('low-latency relaunch preserves unrelated field trials, profile and application arguments', () => {
  assert.equal(typeof mode.playoutLaunchArgs,'function')
  const original=['app-path','--profile=alpha','--force-fieldtrials=Example/Enabled/Another/Control/']
  const on=mode.playoutLaunchArgs(original,true)
  assert.ok(on.includes('app-path') && on.includes('--profile=alpha'))
  const value=on.find(arg=>arg.startsWith('--force-fieldtrials=')).split('=').slice(1).join('=')
  assert.equal(value,'Example/Enabled/Another/Control/WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:0/')
  assert.equal(mode.lowLatencyPlayout(value),true)
  assert.deepEqual(mode.playoutLaunchArgs(on,true),on)
  assert.deepEqual(mode.playoutLaunchArgs(on,false),original)
})

test('adaptive playback is the normal launch mode and removal leaves no empty Chromium switch', () => {
  assert.equal(typeof mode.lowLatencyPlayout,'function')
  assert.equal(mode.lowLatencyPlayout(''),false)
  assert.equal(mode.lowLatencyPlayout('WebRTC-ForcePlayoutDelay/min_ms:30,max_ms:100/'),false)
  const enabled=mode.playoutLaunchArgs(['--hidden'],true)
  assert.deepEqual(mode.playoutLaunchArgs(enabled,false),['--hidden'])
  const splitArgs=['--profile=z','--force-fieldtrials','Test/On/','app-path']
  assert.ok(mode.playoutLaunchArgs(splitArgs,true).includes('--force-fieldtrials=Test/On/WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:0/'))
})
