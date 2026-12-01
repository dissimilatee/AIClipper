const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function call(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  // contextBridge теряет свойства у Error, поэтому передаём обычный объект
  if (!r.ok) throw { message: r.error, cancelled: Boolean(r.cancelled) };
  return r.data;
}

const on = (channel) => (cb) => {
  const fn = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
};

contextBridge.exposeInMainWorld('api', {
  checkDeps: () => call('deps:check'),
  installDeps: () => call('deps:install'),
  onDepsLog: on('deps:log'),
  getSettings: () => call('settings:get'),
  setSettings: (patch) => call('settings:set', patch),
  downloadModel: (file) => call('models:download', file),
  openVideoDialog: () => call('dialog:openVideo'),
  chooseFolder: () => call('dialog:chooseFolder'),
  listProjects: () => call('projects:list'),
  createProject: (source) => call('project:create', source),
  processProject: (dir) => call('project:process', dir),
  cancelProject: (dir) => call('project:cancel', dir),
  loadProject: (dir) => call('project:load', dir),
  saveProject: (dir, patch) => call('project:save', dir, patch),
  deleteProject: (dir) => call('project:delete', dir),
  findClips: (dir, opts) => call('ai:findClips', dir, opts),
  clipAction: (dir, clip, action) => call('ai:clipAction', dir, clip, action),
  fixTranscript: (dir, scope, clipId) => call('ai:fixTranscript', dir, scope, clipId),
  cancelAi: (dir) => call('export:cancel', 'ai:' + dir),
  claudeStatus: () => call('claude:status'),
  ensureFaces: (dir, start, end) => call('faces:ensure', dir, start, end),
  connectClaude: () => call('claude:connect'),
  geminiStatus: () => call('gemini:status'),
  connectGemini: () => call('gemini:connect'),
  exportClip: (payload) => call('export:clip', payload),
  clipsDir: (dir, style) => call('export:dir', dir, style),
  writeReport: (dir, style, md) => call('export:report', dir, style, md),
  cancelExport: (key) => call('export:cancel', key),
  showInFolder: (p) => call('shell:show', p),
  openPath: (p) => call('shell:open', p),
  openExternal: (url) => call('shell:openExternal', url),
  // в sandbox-preload нет модуля url, поэтому кодируем путь вручную
  fileUrl: (p) => 'file://' + p.split('/').map(encodeURIComponent).join('/'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  onProgress: on('project:progress'),
  onMenu: on('menu'),
  onOpenProject: on('open-project'),
  onUpdate: on('update-available'),
  publishOpen: (platform, file, opts) => call('publish:open', platform, file, opts),
  publishUpdate: (clipId, patch) => call('publish:update', clipId, patch),
  publishAuto: (platform, file, opts) => call('publish:auto', platform, file, opts),
  stopAutoPublish: () => call('publish:stopAuto'),
  cancelKey: (key) => call('export:cancel', key),
  publishBrowser: (platform, file, text, planned) => call('publish:browser', platform, file, text, planned),
  onPublish: on('publish-event'),
  getProfiles: () => call('profiles:get'),
  setActiveProfile: (id) => call('profiles:setActive', id),
  addProfile: (name) => call('profiles:add', name),
  setProfileVocab: (id, vocab) => call('profiles:setVocab', id, vocab),
  retranscribe: (dir) => call('project:retranscribe', dir),
  removeProfile: (id) => call('profiles:remove', id),
  renameProfile: (id, name) => call('profiles:rename', id, name),
  profileLogin: (id, pf) => call('profiles:login', id, pf),
  profileStudio: (id, pf) => call('profiles:studio', id, pf),
  profileLogout: (id, pf) => call('profiles:logout', id, pf),
  onProfilesChanged: on('profiles-changed'),
  onAiProgress: on('ai:progress'),
  listCampaigns: () => call('campaigns:list'),
  getCampaign: (id) => call('campaigns:get', id),
  createCampaign: (name) => call('campaigns:create', name),
  updateCampaign: (id, patch) => call('campaigns:update', id, patch),
  setActiveCampaign: (id) => call('campaigns:setActive', id),
  deleteCampaign: (id) => call('campaigns:delete', id),
  pickCampaignRules: (id) => call('campaigns:pickRules', id),
  pickCampaignBanner: (id) => call('campaigns:pickBanner', id),
  setCampaignRulesFile: (id, file) => call('campaigns:setRulesFile', id, file),
  setCampaignBannerFile: (id, file) => call('campaigns:setBannerFile', id, file),
  parseCampaign: (id) => call('campaigns:parse', id),
  setBannerOptions: (id, patch) => call('campaigns:bannerOptions', id, patch),
  getStats: (id) => call('stats:get', id),
  refreshStats: (id, pf) => call('stats:refresh', id, pf),
  listJobs: () => call('jobs:list'),
  setExportProgress: (pct) => call('app:exportProgress', pct),
  notify: (payload) => call('app:notify', payload),
  appInfo: () => call('app:info'),
  onExportProgress: on('export:progress'),
  onModelProgress: on('models:progress'),
});
