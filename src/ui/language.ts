import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { guardScopePath, privateScopeDirectory } from '../memory/scopes';

// A checkout can suggest project settings, never a UI preference or profile permission.
export class UiLanguage {
  private value?:'en'|'ru';
  private loaded=false;
  private asked=false;
  private selection?:Promise<boolean>;
  constructor(private readonly profile:()=>Promise<string>,private readonly changed?:(ctx:any)=>void) {}
  get needsChoice() {return !this.value && !this.asked;}
  get ru() {return this.value==='ru';}
  readonly text=(en:string,ru:string)=>this.ru ? ru : en;
  menu(initialIndex=0) {
    return {initialIndex,helpText:this.ru?'↑/↓ — перемещение · Enter — выбрать · Esc — отменить':undefined};
  }
  // OMP's native confirm stays local to the operator. A select with translated
  // labels could also be answered by a guest in a shared session.
  confirm(ui:any,title:string,message:string):Promise<boolean> {
    return ui.confirm(title,message,{initialIndex:1,helpText:this.ru?'Yes — да · No — нет · Enter — выбрать · Esc — отменить':undefined});
  }
  pause(reason:string) {
    if(!this.ru) return reason;
    switch(reason) {
      case 'usage unavailable':return 'нет данных о расходе';
      case 'context unavailable':return 'неизвестен объём контекста';
      case 'insufficient budget':return 'недостаточно бюджета';
      case 'budget reached':return 'бюджет исчерпан';
      default:return reason;
    }
  }
  private async path() {return guardScopePath(join(await this.profile(),'huimem','language'));}
  async load() {
    if(this.loaded) return;
    const path=await this.path();
    if(existsSync(path)) {
      const saved=readFileSync(path,'utf8').trim();
      if(saved==='ru'||saved==='en') this.value=saved;
    }
    this.loaded=true;
  }
  async ensure(ctx:any, startup=false) {
    await this.load();
    if(this.value) return true;
    if(startup && this.asked) return false;
    return this.choose(ctx);
  }
  choose(ctx:any) {
    if(!this.selection) this.selection=this.prompt(ctx).finally(()=>{this.selection=undefined;});
    return this.selection;
  }
  private async prompt(ctx:any) {
    this.asked=true;
    const root=ctx.cwd,id=ctx.sessionManager?.getSessionId?.();
    const choice=await ctx.ui.select('huimem · Язык интерфейса / Interface language',[
      {label:'Русский',description:'Меню, подсказки и уведомления на русском языке.'},
      {label:'English',description:'Use English for menus, tips and notifications.'},
    ],{initialIndex:this.value==='en'?1:0,helpText:'Enter — выбрать / select · Esc — пропустить / skip'});
    if(choice!=='Русский' && choice!=='English') return false;
    const value=choice==='Русский'?'ru':'en';
    const path=await this.path();
    if(root!==ctx.cwd || id!==ctx.sessionManager?.getSessionId?.()) return false;
    if(value!==this.value) {
      const dir=privateScopeDirectory(dirname(path));
      const tmp=join(dir,`.language-${randomUUID()}.tmp`);
      try {
        writeFileSync(tmp,value+'\n',{flag:'wx',mode:0o600});
        renameSync(tmp,path);
      } finally {if(existsSync(tmp)) unlinkSync(tmp);}
      this.value=value;
      this.changed?.(ctx);
    }
    return true;
  }
}
