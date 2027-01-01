import { galleryChanged } from './backupFolders'
import { syncBackup } from './backup'
import * as BackgroundTask from 'expo-background-task'
import * as Notifications from 'expo-notifications'
import * as TaskManager from 'expo-task-manager'
import { Platform } from 'react-native'
import { syncInbox } from './inbox'

export const BACKGROUND_SYNC_TASK = 'cais-inbox-sync'
export const BACKGROUND_NOTIFICATION_TASK = 'cais-background-notification'

if (Platform.OS !== 'web') {
  TaskManager.defineTask(BACKGROUND_SYNC_TASK, async () => {
    try {
      if(galleryChanged()) await syncBackup(undefined,false,true)
      else await Promise.all([syncInbox({ notify: true }), syncBackup()])
      return BackgroundTask.BackgroundTaskResult.Success
    } catch {
      return BackgroundTask.BackgroundTaskResult.Failed
    }
  })

  TaskManager.defineTask<Notifications.NotificationTaskPayload>(
    BACKGROUND_NOTIFICATION_TASK,
    async ({ data }) => {
      try {
        let payload = 'data' in data ? data.data : data.notification.request.content.data
        if (typeof payload?.dataString === 'string') {
          try {
            payload = JSON.parse(payload.dataString) as Record<string, unknown>
          } catch {
            // A sincronização autenticada ainda pode recuperar o evento.
          }
        }
        const arrival =
          payload?.type === 'cais_transfer' && typeof payload.transfer_id === 'string'
            ? payload.transfer_id
            : undefined
        await syncInbox({ notify: true, arrival })
        return Notifications.BackgroundNotificationTaskResult.NewData
      } catch {
        return Notifications.BackgroundNotificationTaskResult.Failed
      }
    },
  )
}

let available = false
const observers = new Set<() => void>()
export const scheduled = () => available
export function observeSchedule(fn: () => void) {
  observers.add(fn)
  return () => {
    observers.delete(fn)
  }
}
export async function registerBackgroundTasks(): Promise<void> {
  if (Platform.OS === 'web') return
  try {
    await Notifications.registerTaskAsync(BACKGROUND_NOTIFICATION_TASK)
  } catch {
    // Push silencioso indisponível sem credenciais FCM/APNs.
  }
  try {
    const registered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_SYNC_TASK)
    if (!registered) {
      await BackgroundTask.registerTaskAsync(BACKGROUND_SYNC_TASK, { minimumInterval: 15 })
    }
    available =
      (await BackgroundTask.getStatusAsync()) === BackgroundTask.BackgroundTaskStatus.Available &&
      (await TaskManager.isTaskRegisteredAsync(BACKGROUND_SYNC_TASK))
  } catch {
    available = false
  } finally {
    observers.forEach((fn) => fn())
  }
}
