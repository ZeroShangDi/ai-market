import fs from 'node:fs';
import path from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';

type Field = { key: string; label: string; private?: boolean };
type Manifest = { id: string; label: string; identity: string; fields: Field[] };
type Vault = { isEncryptionAvailable(): boolean; encryptString(text: string): Buffer; decryptString(data: Buffer): string; getSelectedStorageBackend?(): string };
export type Link = { kind: string; identity: string; config: string };
type Binding = { id: string; secret: string; integration?: Link; enabled?: boolean };
type State = { status: string; worker?: ChildProcess; timer?: NodeJS.Timeout; attempts: number };

export class Integrations {
  private instances = new Map<string, State>();
  private checks = new Set<string>();
  private plugins = new Map<string,{ manifest: Manifest; entry: string }>();
  constructor(private root: string, plugins: string, private vault: Vault) {
    for (const folder of fs.readdirSync(plugins)) {
      const file = path.join(plugins, folder, 'trigger.json');
      if (!fs.existsSync(file)) continue;
      try {
        const manifest: Manifest = JSON.parse(fs.readFileSync(file,'utf8'));
        if (!/^[a-z][a-z0-9-]*$/.test(manifest.id) || manifest.id==='ws' || this.plugins.has(manifest.id)
            || !Array.isArray(manifest.fields) || !manifest.fields.some(f=>f.key===manifest.identity)) continue;
        this.plugins.set(manifest.id, { manifest, entry: path.join(plugins, folder, 'adapter.mjs') });
      } catch { /* One invalid plugin cannot disable the WS endpoint. */ }
    }
  }
  catalog() { return [...this.plugins.values()].map(p => p.manifest); }
  private unlock(link: Link) {
    return JSON.parse(this.vault.decryptString(Buffer.from(link.config,'base64')));
  }
  private plugin(kind: string) {
    const plugin = this.plugins.get(kind);
    if (!plugin) throw Error('集成未安装');
    return plugin;
  }
  private spawn(kind: string) {
    return fork(path.join(__dirname,'integration-worker.js'), [this.plugin(kind).entry], {
      execArgv: [], stdio: ['ignore','ignore','ignore','ipc'],
      env: { ELECTRON_RUN_AS_NODE: '1', PATH: process.env.PATH, HOME: process.env.HOME,
        SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR }
    });
  }
  async prepare(kind: string, values: Record<string,string>, rows: Binding[], current?: Binding): Promise<Link> {
    const { manifest } = this.plugin(kind);
    if (!this.vault.isEncryptionAvailable() || process.platform==='linux' && this.vault.getSelectedStorageBackend?.() === 'basic_text')
      throw Error('系统安全存储不可用，请先解锁钥匙串');
    const prior = current?.integration;
    if (prior && prior.kind !== kind) throw Error('不能切换已绑定渠道');
    const config: Record<string,string> = Object.create(null);
    for (const field of manifest.fields) {
      const value = values?.[field.key]?.trim() || (prior && this.unlock(prior)[field.key]);
      if (!value || value.length > 2048) throw Error('请填写有效的 ' + field.label);
      config[field.key] = value;
    }
    const identity = createHash('sha256').update(JSON.stringify([kind,config[manifest.identity]])).digest('hex');
    if (prior && identity !== prior.identity) throw Error('更换账号请新建触发器，避免共享原会话');
    if (rows.some(row => row.id !== current?.id && row.integration?.identity === identity) || this.checks.has(identity))
      throw Error('该账号已绑定或正在验证');
    this.checks.add(identity);
    try {
      const worker = this.spawn(kind);
      await new Promise<void>((resolve,reject)=>{
        const fail = () => reject(Error('连接验证失败，请检查凭据、网络及插件依赖'));
        const timer = setTimeout(fail, 15000);
        worker.on('error',fail).once('exit',fail).once('message',(m:any)=>m?.ok===true?resolve():fail());
        worker.once('exit',()=>clearTimeout(timer));
        timer.unref();
        worker.send({ check:true, config });
      }).finally(()=>worker.kill());
      return { kind, identity, config:this.vault.encryptString(JSON.stringify(config)).toString('base64') };
    } finally { this.checks.delete(identity); }
  }
  status(row: Binding) {
    if (row.enabled===false) return '已停用';
    return this.instances.get(row.id)?.status || '等待启动';
  }
  stop(id: string) {
    const state=this.instances.get(id);
    this.instances.delete(id);
    clearTimeout(state?.timer);
    state?.worker?.kill();
  }
  private logFile(id: string) { return path.join(this.root,id,'integration.ndjson'); }
  logs(id: string) {
    const file=this.logFile(id);
    return fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').slice(-40):[];
  }
  start(row: Binding, localUrl: string) {
    this.stop(row.id);
    const link=row.integration;
    if (!link || row.enabled===false || !localUrl) return;
    const state: State={status:'连接中',attempts:0};
    this.instances.set(row.id,state);
    const launch=()=>{
      if(this.instances.get(row.id)!==state)return;
      let child: ChildProcess;
      try {
        const config=this.unlock(link);
        child=state.worker=this.spawn(link.kind);
        child.on('error',()=>{state.status='启动失败';});
        child.on('message',(msg:any)=>{
          if(this.instances.get(row.id)!==state||state.worker!==child)return;
          if(msg?.status==='ready'){state.status='已连接';state.attempts=0;}
          if(msg?.status==='offline')state.status='重连中';
          if(msg?.status==='failed')state.status='连接异常';
          if(!/^[a-z_.]{1,48}$/.test(msg?.event||''))return;
          const entry={at:Date.now(),event:msg.event,ref:/^[0-9a-f]{12}$/.test(msg.ref)?msg.ref:undefined,
            code:/^[A-Z0-9_]{1,40}$/.test(String(msg.code??''))?msg.code:undefined};
          try {
            const file=this.logFile(row.id);
            if(fs.existsSync(file)&&fs.statSync(file).size>262144)fs.renameSync(file,file+'.old');
            fs.appendFileSync(file,JSON.stringify(entry)+'\n',{mode:0o600});
          } catch {}
        });
        child.once('exit',()=>{
          if(this.instances.get(row.id)!==state)return;
          state.status='重连中';
          state.timer=setTimeout(launch,Math.min(60000,2000*2**state.attempts++));
        });
        child.send({config,localUrl,trigger:{id:row.id,secret:row.secret},stateDir:path.join(this.root,row.id,'adapter')});
      } catch {state.status='配置不可用';}
    };
    launch();
  }
  close(){for(const id of this.instances.keys())this.stop(id);}
}
