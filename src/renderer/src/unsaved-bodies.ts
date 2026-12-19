import { UnsavedBodyStore } from '@shared/file-edit'

const store = new UnsavedBodyStore()
export const replaceUnsavedBodies = store.replace.bind(store)
export const onBodySaved = store.onSaved.bind(store)
export const saveUnsavedBodies = () => store.save(window.agentui.writeWorkspaceFile)
