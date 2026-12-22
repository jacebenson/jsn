import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { validateRemoteTarget } from './midserver-remote.js';
import { validateMidInstallDirectory } from './midserver-setup.js';
import { buildMidZipUrl } from './midserver-direct.js';

const FILE = '.jsn-mid-linux-remote.json';
const PHASES = new Set(['initialization', 'account', 'validate', 'reserve-directory', 'download', 'inspect-archive', 'extract', 'vendor-contract', 'configure', 'verify-ownership', 'start-process', 'stop-process', 'remove-files', 'read-logs']);
// Static program only in argv; all deployment data and credentials travel on stdin.
// A failure prints its phase and any HTTP status to stderr, never the exception text, which could hold a path or a value.
const PROGRAM = String.raw`
import os,sys,json,stat,platform,shutil,subprocess,time,zipfile,urllib.request,urllib.error,hashlib,re,xml.etree.ElementTree as ET
phase='initialization'
def failed(kind,error,trace): sys.stderr.write('JSN_PHASE_FAILED:'+phase+(':'+str(error.code) if isinstance(error,urllib.error.HTTPError) else '')+'\n')
sys.excepthook=failed
p=json.load(sys.stdin)
def fail(): raise RuntimeError('Remote native MID safety check failed')
def result(v): print('JSN_RESULT:'+json.dumps(v))
def private(d):
 s=os.lstat(d)
 if not stat.S_ISDIR(s.st_mode) or s.st_uid!=os.getuid() or s.st_mode&0o077: fail()
def ancestors(d):
 while d!='/':
  s=os.lstat(d)
  if not stat.S_ISDIR(s.st_mode) or (s.st_mode&0o022 and not s.st_mode&stat.S_ISVTX): fail()
  d=os.path.dirname(d)
def owned():
 private(p['remoteDirectory']); ancestors(p['remoteDirectory'])
 f=os.path.join(p['remoteDirectory'],'.jsn-owner.json'); s=os.lstat(f)
 if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.getuid() or s.st_mode&0o077: fail()
 m=json.load(open(f))
 if any(m.get(k)!=p.get(k) for k in ['owner','instanceURL','name','remoteDirectory']): fail()
def processes():
 found=[]; agent=os.path.join(p['remoteDirectory'],'agent')
 for entry in os.listdir('/proc'):
  if not entry.isdigit(): continue
  try:
   proc='/proc/'+entry
   if os.stat(proc).st_uid!=os.getuid(): continue
   exe=os.readlink(proc+'/exe'); cwd=os.readlink(proc+'/cwd')
   if exe in [agent+'/bin/wrapper-linux-x86-64',agent+'/jre/bin/java'] and cwd==agent: found.append(int(entry))
  except (FileNotFoundError,PermissionError,ProcessLookupError): continue
 return found
def safe_tree():
 for root,dirs,files in os.walk(p['remoteDirectory'],followlinks=False):
  for name in dirs+files:
   s=os.lstat(os.path.join(root,name))
   if not (stat.S_ISREG(s.st_mode) or stat.S_ISDIR(s.st_mode)) or s.st_uid!=os.getuid(): fail()
def launcher(action):
 owned(); safe_tree()
 if action=='stop':
  pidfile=os.path.join(p['remoteDirectory'],'agent','work','jsn_mid_'+p['owner'].replace('-','')+'.pid')
  s=os.lstat(pidfile)
  if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.getuid() or s.st_size>64: fail()
  value=open(pidfile).read().strip()
  if not re.fullmatch('[1-9][0-9]*',value) or int(value) not in processes(): fail()
 subprocess.run(['sh','bin/mid.sh',action],cwd=os.path.join(p['remoteDirectory'],'agent'),stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True,timeout=90,start_new_session=True)
phase='account'
if platform.system()!='Linux' or platform.machine() not in ['x86_64','amd64'] or os.getuid()==0: fail()
action=p['action']; d=p.get('remoteDirectory'); phase='validate'
if action=='prepare':
 home=os.path.expanduser('~'); ancestors(home)
 if os.lstat(home).st_uid!=os.getuid(): fail()
 d=p.get('remoteDirectory') or os.path.join(home,'.servicenow','mids',p['instance'],p['name'])
 if not os.path.isabs(d) or os.path.normpath(d)!=d or d=='/' or os.path.lexists(d): fail()
 ancestor=os.path.dirname(d)
 while not os.path.lexists(ancestor): ancestor=os.path.dirname(ancestor)
 ancestors(ancestor)
 if os.lstat(ancestor).st_uid!=os.getuid(): fail()
 if os.path.exists(os.path.dirname(d)): private(os.path.dirname(d))
 result(dict(remoteDirectory=d,platform='linux-x64',elevated=False,requiresElevation=False,runtime='user-background',freeBytes=shutil.disk_usage(ancestor).free,python=platform.python_version()))
elif action=='install':
 if os.path.lexists(d): fail()
 parent=os.path.dirname(d)
 nearest=parent
 while not os.path.exists(nearest): nearest=os.path.dirname(nearest)
 ancestors(nearest)
 if os.lstat(nearest).st_uid!=os.getuid(): fail()
 if shutil.disk_usage(nearest).free<3*1024**3: fail()
 phase='reserve-directory'; os.umask(0o077)
 if not os.path.exists(parent): os.makedirs(parent,mode=0o700)
 private(parent); ancestors(parent)
 if shutil.disk_usage(parent).free<3*1024**3: fail()
 os.mkdir(d,0o700); os.umask(0o077)
 marker={k:p[k] for k in ['owner','instanceURL','name','remoteDirectory']}
 with open(os.path.join(d,'.jsn-owner.json'),'x') as f: json.dump(marker,f)
 archive=os.path.join(d,'.download.zip')
 class NoRedirect(urllib.request.HTTPRedirectHandler):
  def redirect_request(self,*args): fail()
 opener=urllib.request.build_opener(NoRedirect)
 total=0; digest=hashlib.sha256(); phase='download'
 with opener.open(p['archiveURL'],timeout=600) as source,open(archive,'xb') as dest:
  while True:
   chunk=source.read(1024*1024)
   if not chunk: break
   total+=len(chunk)
   if total>1024**3: fail()
   digest.update(chunk); dest.write(chunk)
 phase='inspect-archive'
 with zipfile.ZipFile(archive) as z:
  entries=z.infolist(); seen=set(); expanded=0
  if len(entries)>20000: fail()
  for e in entries:
   n=e.filename; parts=n.rstrip('/').split('/'); mode=e.external_attr>>16; kind=stat.S_IFMT(mode)
   if not parts or parts[0] not in ['agent','META-INF'] or '\\' in n or any(x in ['','.','..'] or any(ord(c)<32 for c in x) for x in parts) or kind not in [0,stat.S_IFDIR,stat.S_IFREG]: fail()
   if n.rstrip('/') in seen: fail()
   seen.add(n.rstrip('/')); expanded+=e.file_size
   if expanded>2*1024**3: fail()
  phase='extract'
  for e in entries:
   dest=os.path.join(d,e.filename)
   if e.is_dir(): os.makedirs(dest,mode=0o700,exist_ok=True); continue
   os.makedirs(os.path.dirname(dest),mode=0o700,exist_ok=True)
   with z.open(e) as source,open(dest,'xb') as target: shutil.copyfileobj(source,target,1024*1024)
   os.chmod(dest,0o700 if (e.external_attr>>16)&0o111 else 0o600)
 agent=os.path.join(d,'agent'); phase='vendor-contract'
 for name in ['config.xml','conf/wrapper.conf','conf/wrapper-override.conf','bin/mid.sh','bin/wrapper-linux-x86-64','jre/bin/java']:
  if not os.path.isfile(os.path.join(agent,name)): fail()
 wrapper=open(os.path.join(agent,'conf/wrapper.conf')).read()
 script=open(os.path.join(agent,'bin/mid.sh')).read()
 if 'wrapper.java.command=jre/bin/java' not in wrapper or 'wrapper-override.conf' not in wrapper or 'SERVICE_MANAGEMENT_TOOL' not in script: fail()
 phase='configure'; config=os.path.join(agent,'config.xml'); tree=ET.parse(config,parser=ET.XMLParser(target=ET.TreeBuilder(insert_comments=True))); root=tree.getroot()
 if root.tag!='parameters': fail()
 for key,value in {'url':p['instanceURL']+'/','name':p['name'],'mid.instance.username':p['username'],'mid.instance.password':p['password']}.items():
  nodes=[e for e in root.findall('parameter') if e.get('name')==key]
  if len(nodes)>1: fail()
  e=nodes[0] if nodes else ET.SubElement(root,'parameter',{'name':key}); e.set('value',value)
  if key=='mid.instance.password': e.set('secure','true')
 tree.write(config,encoding='utf-8',xml_declaration=True)
 token='jsn_mid_'+p['owner'].replace('-','')
 with open(os.path.join(agent,'conf/wrapper-override.conf'),'a') as f: f.write('\nwrapper.name='+token+'\nwrapper.displayname=ServiceNow MID '+token+'\n')
 with open(os.path.join(agent,'bin/mid.shconf_override'),'a') as f: f.write('\nAPP_NAME="'+token+'"\nAPP_LONG_NAME="ServiceNow MID '+token+'"\nSERVICE_MANAGEMENT_TOOL=initd\n')
 os.unlink(archive); result(dict(installed=True,archiveSha256=digest.hexdigest(),status='stopped'))
else:
 phase='verify-ownership'; owned()
 if action=='start':
  phase='start-process'
  if processes(): fail()
  launcher('start'); time.sleep(2)
  if not processes(): fail()
 elif action=='stop':
  phase='stop-process'
  if processes(): launcher('stop')
  for attempt in range(60):
   if not processes(): break
   time.sleep(1)
  if processes(): fail()
 elif action=='remove':
  phase='remove-files'
  if processes(): fail()
  safe_tree(); shutil.rmtree(d); result(dict(removed=True)); sys.exit(0)
 elif action=='logs':
  phase='read-logs'; safe_tree()
  directory=os.path.join(d,'agent','logs'); candidates=[]
  if os.path.isdir(directory):
   for n in os.listdir(directory):
    if re.fullmatch(r'agent0\.log(?:\.[0-9]+)?',n) or n=='wrapper.log':
     f=os.path.join(directory,n); s=os.lstat(f)
     if stat.S_ISREG(s.st_mode) and s.st_uid==os.getuid(): candidates.append((n!='wrapper.log',s.st_mtime,f))
  text=''
  if candidates:
   with open(max(candidates)[2],'rb') as f:
    f.seek(max(0,os.fstat(f.fileno()).st_size-1024*1024)); text=f.read().decode('utf-8','replace')
  result(dict(logs='\n'.join(text.splitlines()[-p['tail']:]))); sys.exit(0)
 elif action!='inspect': fail()
 ids=processes(); result(dict(status='running' if ids else 'stopped',pids=ids,runtime='user-background',requiresElevation=False))
`;

function remote(target, payload, { run = execFileSync, timeout = 30000 } = {}) {
  validateRemoteTarget(target);
  const encoded = Buffer.from(PROGRAM).toString('base64');
  const command = `python3 -c 'import base64;exec(base64.b64decode("${encoded}"))'`;
  let output;
  try { output = String(run('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'RemoteCommand=none', '-o', 'RequestTTY=no', '--', target, command], { input: JSON.stringify(payload), timeout, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] })); }
  catch (error) {
    const [, phase, status] = String(error.stderr || '').split(/\r?\n/).map(line => /^JSN_PHASE_FAILED:([a-z-]+)(?::(\d{3}))?$/.exec(line)).findLast(Boolean) || [];
    const known = PHASES.has(phase);
    const failure = new Error(`Remote Linux MID operation failed${known ? ` during ${phase}${status ? ` (HTTP ${status})` : ''}` : ''}${!known || phase === 'account' ? '; Python 3 and a non-root Linux x64 account are required' : ''}. Inspect owned installation before retrying.`);
    if (known) failure.phase = phase;
    throw failure;
  }
  const line = output.split(/\r?\n/).findLast(value => value.startsWith('JSN_RESULT:'));
  try { if (!line) throw new Error(); return JSON.parse(line.slice(11)); }
  catch { throw new Error('Remote Linux MID returned no verified result'); }
}
function save(directory, m) { fs.writeFileSync(path.join(directory, FILE), JSON.stringify(m, null, 2), { mode: 0o600 }); fs.chmodSync(path.join(directory, FILE), 0o600); }
function load(directory) {
  const dir = fs.lstatSync(directory), file = fs.lstatSync(path.join(directory, FILE));
  if (!dir.isDirectory() || dir.isSymbolicLink() || !file.isFile() || file.isSymbolicLink() || (dir.mode & 0o077) || (file.mode & 0o077)) throw new Error('Linux MID metadata must be private');
  const m = JSON.parse(fs.readFileSync(path.join(directory, FILE), 'utf8')); validateRemoteTarget(m.target);
  if (m.version !== 1 || !/^[a-f0-9-]{36}$/.test(m.owner) || !m.remoteDirectory?.startsWith('/') || m.remoteDirectory !== path.posix.normalize(m.remoteDirectory) || m.remoteDirectory === '/') throw new Error('Invalid Linux MID ownership metadata');
  return m;
}
export function prepareLinuxRemoteMidServer({ target, instanceURL, name, directory, remoteDirectory, dryRun = false, platform = process.platform, ...options }) {
  if (platform === 'win32') throw new Error('A POSIX controller is required for private local metadata');
  validateRemoteTarget(target);
  validateMidInstallDirectory(directory);
  const url = new URL(instanceURL);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name || '')) throw new Error('Valid HTTPS origin and MID name required');
  if (fs.existsSync(directory)) throw new Error('Local deployment directory exists; no adoption');
  const owner = randomUUID();
  if (remoteDirectory && (!path.posix.isAbsolute(remoteDirectory) || path.posix.normalize(remoteDirectory) !== remoteDirectory || remoteDirectory === '/' || [...remoteDirectory].some(char => char.codePointAt(0) < 32))) throw new Error('Use an absolute normalized Linux target directory');
  const instance = url.hostname.replace(/\.service-now\.com$|\.servicenowservices\.com$/i, '').replace(/[^A-Za-z0-9._-]/g, '_');
  const report = remote(target, { action: 'prepare', owner, instance, name, remoteDirectory }, options);
  if (report.platform !== 'linux-x64' || report.requiresElevation !== false || report.freeBytes < 3 * 1024 ** 3 || !path.posix.isAbsolute(report.remoteDirectory || '') || (remoteDirectory && report.remoteDirectory !== remoteDirectory)) throw new Error('Linux preflight failed');
  const m = { version: 1, target, owner, instanceURL: url.origin, name, ...report, state: 'prepared' };
  if (dryRun) return m;
  fs.mkdirSync(path.dirname(directory), { recursive: true, mode: 0o700 });
  fs.mkdirSync(directory, { mode: 0o700 }); fs.chmodSync(directory, 0o700); save(directory, m); return m;
}
export function installLinuxRemoteMidServer({ directory, releaseName, username, password, ...options }) {
  const m = load(directory);
  if (m.state !== 'prepared' || !username || !password || [...String(username) + String(password)].some(char => char.codePointAt(0) < 32 && !['\t', '\n', '\r'].includes(char))) throw new Error('Fresh deployment and valid credentials required');
  const archiveURL = buildMidZipUrl(releaseName, 'linux');
  m.state = 'installing'; save(directory, m);
  try {
    const result = remote(m.target, { ...m, action: 'install', archiveURL, username, password }, { ...options, timeout: 1200000 });
    if (!result.installed || !/^[a-f0-9]{64}$/i.test(result.archiveSha256 || '')) throw new Error('Installation unverified');
    Object.assign(m, { state: 'installed', releaseName, archiveSha256: result.archiveSha256 }); save(directory, m); return m;
  } catch (error) { m.state = 'uncertain'; if (error.phase) m.failedPhase = error.phase; save(directory, m); throw error; }
}
function operation(action, { directory, ...options }) {
  const m = load(directory);
  try {
    const result = remote(m.target, { ...m, action }, { ...options, timeout: action === 'start' || action === 'stop' ? 180000 : 30000 });
    if ((action === 'start' && result.status !== 'running') || (action === 'stop' && result.status !== 'stopped')) throw new Error('Runtime state unverified');
    if (action === 'remove' && result.removed !== true) throw new Error('Removal unverified');
    m.state = action === 'remove' ? 'removed' : result.status; save(directory, m); return { ...m, ...result };
  } catch (error) { m.state = 'uncertain'; if (error.phase) m.failedPhase = error.phase; save(directory, m); throw error; }
}
export const inspectLinuxRemoteMidServer = options => operation('inspect', options);
export const startLinuxRemoteMidServer = options => operation('start', options);
export const stopLinuxRemoteMidServer = options => operation('stop', options);
export function removeLinuxRemoteMidServer(options) {
  stopLinuxRemoteMidServer(options);
  return operation('remove', options);
}
export function logsLinuxRemoteMidServer({ directory, tail = 100, ...options }) {
  if (!Number.isInteger(tail) || tail < 1 || tail > 10000) throw new Error('Log tail must be 1–10000');
  const m = load(directory); return remote(m.target, { ...m, action: 'logs', tail }, options).logs;
}
