import { pluginHandler } from '../ipc/plugin-sender.ts'
import { AssistantService } from './service.ts'

let registered = false

export function registerAssistantIpc(): void {
  if (registered) return
  registered = true

  const getRuntime = async (wc: Electron.WebContents) => {
    const svc = AssistantService.getInstance()
    svc.registerListener(wc)
    return await svc.ready()
  }

  pluginHandler('plugin:assistant:get-status', async (event) =>
    (await getRuntime(event.sender)).getStatus()
  )
  pluginHandler('plugin:assistant:probe-tool-calling', async (event) =>
    (await getRuntime(event.sender)).probeToolCallingNow()
  )
  pluginHandler('plugin:assistant:add-authorized-dir', async (event) =>
    (await getRuntime(event.sender)).addAuthorizedDir()
  )
  pluginHandler('plugin:assistant:remove-authorized-dir', async (event, dirPath: string) =>
    (await getRuntime(event.sender)).removeAuthorizedDir(dirPath)
  )
  pluginHandler('plugin:assistant:pick-workspace-dir', async (event) =>
    (await getRuntime(event.sender)).pickWorkspaceDir()
  )

  pluginHandler('plugin:assistant:list-sessions', async (event) =>
    (await getRuntime(event.sender)).listSessions()
  )
  pluginHandler('plugin:assistant:create-session', async (event, input) =>
    (await getRuntime(event.sender)).createSession(input)
  )
  pluginHandler('plugin:assistant:update-session', async (event, input) =>
    (await getRuntime(event.sender)).updateSession(input)
  )
  pluginHandler('plugin:assistant:get-session', async (event, sessionId: string) =>
    (await getRuntime(event.sender)).getSession(sessionId)
  )
  pluginHandler('plugin:assistant:delete-session', async (event, sessionId: string) =>
    (await getRuntime(event.sender)).deleteSession(sessionId)
  )
  pluginHandler('plugin:assistant:send-message', async (event, input) =>
    (await getRuntime(event.sender)).sendMessage(input)
  )
  pluginHandler('plugin:assistant:promote-run-to-session', async (event, runId: string) =>
    (await getRuntime(event.sender)).promoteRunToSession(runId)
  )

  pluginHandler('plugin:assistant:list-scenarios', async (event) =>
    (await getRuntime(event.sender)).listScenarios()
  )
  pluginHandler('plugin:assistant:run-scenario', async (event, input) =>
    (await getRuntime(event.sender)).runScenario(input)
  )
  pluginHandler('plugin:assistant:get-run', async (event, runId: string) =>
    (await getRuntime(event.sender)).getRun(runId)
  )
  pluginHandler('plugin:assistant:list-runs', async (event, filter) =>
    (await getRuntime(event.sender)).listRuns(filter)
  )
  pluginHandler('plugin:assistant:approve-action', async (event, input) =>
    (await getRuntime(event.sender)).approveAction(input)
  )
  pluginHandler('plugin:assistant:cancel-run', async (event, runId: string) =>
    (await getRuntime(event.sender)).cancelRun(runId)
  )
  pluginHandler('plugin:assistant:undo-organize', async (event, batchId: string) =>
    (await getRuntime(event.sender)).undoOrganize(batchId)
  )

  pluginHandler('plugin:assistant:list-tasks', async (event) =>
    (await getRuntime(event.sender)).listTasks()
  )
  pluginHandler('plugin:assistant:save-task', async (event, input) =>
    (await getRuntime(event.sender)).saveTask(input)
  )
  pluginHandler('plugin:assistant:delete-task', async (event, taskId: string) =>
    (await getRuntime(event.sender)).deleteTask(taskId)
  )
  pluginHandler('plugin:assistant:toggle-task', async (event, taskId: string, enabled: boolean) =>
    (await getRuntime(event.sender)).toggleTask(taskId, enabled)
  )
  pluginHandler('plugin:assistant:run-task-now', async (event, taskId: string) =>
    (await getRuntime(event.sender)).runTaskNow(taskId)
  )
  pluginHandler('plugin:assistant:set-scheduler-paused', async (event, paused: boolean) =>
    (await getRuntime(event.sender)).setSchedulerPaused(paused)
  )
  pluginHandler('plugin:assistant:enable-auto-start', async (event) =>
    (await getRuntime(event.sender)).enableAutoStart()
  )
  pluginHandler('plugin:assistant:open-artifact', async (event, input) =>
    (await getRuntime(event.sender)).openArtifact(input)
  )
}
