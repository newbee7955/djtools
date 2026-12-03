const trial = 'WebRTC-ForcePlayoutDelay'
const group = 'min_ms:0,max_ms:0'
const chromiumSwitch = '--force-fieldtrials'

function trialGroups(value: string): Array<[string, string]> {
  const fields = value.split('/')
  const groups: Array<[string,string]> = []
  for (let index=0; index+1<fields.length; index+=2) {
    if (fields[index] && fields[index+1]) groups.push([fields[index],fields[index+1]])
  }
  return groups
}

export function lowLatencyPlayout(trials: string): boolean {
  return trialGroups(trials).some(([name,value]) => name.replace(/^\*/,'')===trial && value===group)
}

// Chromium initializes this trial in the browser process before Electron creates any windows.
export function playoutLaunchArgs(args: string[], enable: boolean, runningTrials?: string): string[] {
  const preserved: string[] = []
  let trials = ''
  for (let i=0; i<args.length; i++) {
    const arg=args[i]
    if (arg.startsWith(chromiumSwitch+'=')) trials=arg.slice(chromiumSwitch.length+1)
    else if (arg===chromiumSwitch) {
      if (args[i+1] && !args[i+1].startsWith('-')) trials=args[++i]
    } else preserved.push(arg)
  }
  const groups=trialGroups(runningTrials ?? trials).filter(([name]) => name.replace(/^\*/,'')!==trial)
  if (enable) groups.push([trial,group])
  if (groups.length) preserved.push(chromiumSwitch+'='+groups.map(([name,value])=>name+'/'+value+'/').join(''))
  return preserved
}
