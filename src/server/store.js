const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const EMPTY_STATE = () => ({
  schemaVersion: 1,
  settings: { activeProjectId: null },
  projects: [],
  devices: [],
  invites: [],
  stagedFiles: [],
  versions: [],
  comments: [],
  reviews: [],
  deliveries: []
});

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`无法读取 ${file}:`, error);
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(temp, file);
}

class Store {
  constructor(configDir) {
    this.configDir = configDir;
    fs.mkdirSync(configDir, { recursive: true });
    this.bootstrapFile = path.join(configDir, 'bootstrap.json');
    this.bootstrap = readJson(this.bootstrapFile, { workspace: null });
    this.state = this.bootstrap.workspace ? this.loadWorkspaceState(this.bootstrap.workspace) : EMPTY_STATE();
  }

  loadWorkspaceState(workspace) {
    return readJson(path.join(workspace, '.reviewdock', 'state.json'), EMPTY_STATE());
  }

  get workspace() {
    return this.bootstrap.workspace;
  }

  get dataDir() {
    return this.workspace ? path.join(this.workspace, '.reviewdock') : this.configDir;
  }

  setWorkspace(workspace) {
    const resolved = path.resolve(workspace);
    fs.mkdirSync(resolved, { recursive: true });
    fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
    this.bootstrap.workspace = resolved;
    writeJsonAtomic(this.bootstrapFile, this.bootstrap);
    this.state = this.loadWorkspaceState(resolved);
    this.persist();
    return resolved;
  }

  persist() {
    if (!this.workspace) return;
    writeJsonAtomic(path.join(this.dataDir, 'state.json'), this.state);
  }

  mutate(fn) {
    const result = fn(this.state);
    this.persist();
    return result;
  }

  id(prefix) {
    return `${prefix}_${crypto.randomUUID()}`;
  }
}

module.exports = { Store, EMPTY_STATE, writeJsonAtomic };
