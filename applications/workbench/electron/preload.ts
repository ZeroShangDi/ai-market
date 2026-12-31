import { contextBridge, ipcRenderer } from 'electron';

const api = {
  chatHistory: () => ipcRenderer.invoke('workbench:chat:history'),
  chatStatus: () => ipcRenderer.invoke('workbench:chat:status'),
  chatSend: (input: unknown) => ipcRenderer.invoke('workbench:chat:send', input),
  chatStopGroup: (receiptId: string) => ipcRenderer.invoke('workbench:chat:stop-group', receiptId),
  chatPrompt: (input: unknown) => ipcRenderer.invoke('workbench:chat:prompt', input),
  chatUpload: (input: unknown) => ipcRenderer.invoke('workbench:chat:upload', input),
  chatFile: (id: string) => ipcRenderer.invoke('workbench:chat:file', id),
  chatSaveFile: (input: unknown) => ipcRenderer.invoke('workbench:chat:save-file', input),
  chatVoice: (agent: string) => ipcRenderer.invoke('workbench:chat:voice', agent),
  manageTrigger: (action:string,input:unknown) => ipcRenderer.invoke('triggers:manage',action,input),
  triggers: () => ipcRenderer.invoke('triggers:list'),
  createTrigger: (input: unknown) => ipcRenderer.invoke('triggers:create', input),
  copyTriggerSecret: (id: string) => ipcRenderer.invoke('triggers:copy', id),
  removeTrigger: (id: string) => ipcRenderer.invoke('triggers:remove', id),
  onInfoChanged: (listener: (state: unknown) => void) => {
    const handler = (_event: unknown, state: unknown) => listener(state);
    ipcRenderer.on('workbench:info-changed', handler);
    return () => ipcRenderer.removeListener('workbench:info-changed', handler);
  },
  startAgentTest: (agentId: string) => ipcRenderer.invoke('workbench:agent:test:start', agentId),
  readAgentTest: (id: string) => ipcRenderer.invoke('workbench:agent:test:read', id),
  phoneStatus: () => ipcRenderer.invoke('workbench:phone-status'),
  onLinkChanged: (listener: (state: unknown) => void) => {
    const handler = (_event: unknown, state: unknown) => listener(state);
    ipcRenderer.on('workbench:link-changed', handler);
    return () => ipcRenderer.removeListener('workbench:link-changed', handler);
  },
  selectDirectory: (current: string) => ipcRenderer.invoke('workbench:select-directory', current),
  refreshAgents: () => ipcRenderer.invoke('workbench:agents:refresh'),
  connectAgent: (id: string) => ipcRenderer.invoke('workbench:agent:connect', id),
  info: () => ipcRenderer.invoke('workbench:info'),
  saveSettings: (value: unknown) => ipcRenderer.invoke('workbench:settings:save', value),
  updateAgent: (id: string, patch: unknown) => ipcRenderer.invoke('workbench:agent:update', id, patch),
  characters: () => ipcRenderer.invoke('workbench:characters'),
  readCharacter: (id: string) => ipcRenderer.invoke('workbench:character:read', id),
  saveCharacter: (id: string, patch: unknown) => ipcRenderer.invoke('workbench:character:save', id, patch),
  characterActions: (id: string) => ipcRenderer.invoke('workbench:character:actions', id),
  refreshPair: () => ipcRenderer.invoke('workbench:pair:refresh'),
  unpair: () => ipcRenderer.invoke('workbench:pair:unpair'),
  diagnose: () => ipcRenderer.invoke('workbench:diagnose'),
  restart: (name: string) => ipcRenderer.invoke('workbench:service:restart', name),
  connectorPrompt: (agentId: string) => ipcRenderer.invoke('workbench:connector:prompt', agentId),
  openPath: (target: string) => ipcRenderer.invoke('workbench:open-path', target),
  openExternal: (url: string) => ipcRenderer.invoke('workbench:open-external', url)
};

contextBridge.exposeInMainWorld('workbench', api);
