import { enroll, pairFor, report, setPaused, type Pair } from '../sync/profile';
import type { UiLanguage } from './language';

export function syncSummary(pair:Pair,language:UiLanguage){
  const t=language.text;
  if(pair.paused) return t('Paused on this device','На паузе на этом устройстве');
  const state=report(pair);
  if(!state) return t('Waiting for the first scheduled check','Ожидает первой проверки по расписанию');
  const last=state.lastSuccess?new Date(state.lastSuccess).toLocaleString(language.ru?'ru':'en'):'';
  if(state.code==='OK') return t('Last synchronized: ','Сверено: ')+last;
  const reason=state.code==='SESSION_BUSY' || state.code==='TRANSFER_BUSY' ?
    t('Waiting for the project to close on both devices','Ожидает закрытия проекта на обоих устройствах'):
    state.code==='SYNC_PAUSED'?t('Paused or memory off','Пауза или память выключена'):
    state.code==='SYNC_INITIAL'?t('First align the two snapshots in Transfer memory','Сначала согласуйте снимки в «Переносе памяти»'):
    /CONFLICT|DIVERGED|CHANGED|MISSING|EXISTS/.test(state.code)?t('Compare both copies before continuing','Сначала сверьте обе копии'):
    t('Check the SSH connection, helper and local permissions','Проверьте SSH, утилиту и разрешения');
  return `${reason} · ${state.code}`+(last?t(' · last success: ',' · последняя сверка: ')+last:'');
}

export async function peerScreen(ctx:any,language:UiLanguage,agentDir:string,ready:()=>boolean){
  const t=language.text,ui=ctx.ui,root=ctx.cwd;
  const warning=t('Includes project messages, Wiki, session stores, complete closed OMP chats, tool results and attachments. These can contain secrets. Personal memory and project files stay local.',
    'Передаются сообщения проекта, Wiki, память сессий, закрытые чаты OMP целиком, результаты инструментов и вложения. В них могут быть секреты. Без личной памяти и рабочих файлов.');
  try {
    const pair=pairFor(root,agentDir);
    if(pair){
      const toggle=pair.paused?t('Resume synchronization','Возобновить синхронизацию'):t('Pause synchronization','Приостановить синхронизацию');
      const address=pair.host?'SSH: '+pair.host:t('Pair code: ','Код пары: ')+pair.id;
      const pick=await ui.select(`${address}\n${syncSummary(pair,language)}`,[
        {label:t('Back','Назад'),description:''},{label:toggle,description:pair.paused?warning:t('Both copies stay intact.','Обе копии сохранятся.')}],language.menu());
      if(pick===toggle && ready() && await language.confirm(ui,toggle+'?',root+'\n'+address+(pair.paused?'\n'+warning:'')) && ready()){
        setPaused(pair,!pair.paused);
        ui.notify(pair.paused?t('Resumes at the next check.','Возобновится при следующей проверке.'):t('Synchronization paused.','Синхронизация приостановлена.'),'info');
      }
      return;
    }
    const receiver=t('Create a pairing code here','Создать код пары здесь'),client=t('Connect using an SSH alias','Подключиться по имени SSH');
    const choice=await ui.select(t('Device sync · requires huimem-sync on both devices and one scheduler','Синхронизация · нужны huimem-sync на обоих устройствах и одно расписание'),[
      {label:receiver,description:t('On the trusted SSH destination.','На доверенной машине, принимающей SSH.')},
      {label:client,description:t('On the machine running the scheduled check.','На машине, где работает планировщик.')},
      {label:t('Back','Назад'),description:''}],language.menu());
    if(!ready() || choice!==receiver && choice!==client) return;
    let remote;
    if(choice===client){
      const host=(await ui.input(t('Trusted SSH alias','Доверенное имя SSH')))?.trim();
      if(!host || !ready()) return;
      const id=(await ui.input(t('Pairing code from this project on that device','Код пары из этого проекта на другой машине')))?.trim();
      if(!id || !ready()) return;
      remote={host,id};
    }
    const sessionDir=ctx.sessionManager?.getSessionDir?.();
    if(!sessionDir) throw new Error('SESSION_UNAVAILABLE');
    if(!await language.confirm(ui,t('Allow automatic two-way synchronization?','Разрешить автоматический обмен в обе стороны?'),
      [root,remote?'SSH: '+remote.host:'',warning,t('The first check requires the same history on both devices. Divergent edits stop synchronization.',
        'Для первой сверки нужна одинаковая история. При расхождении обмен остановится.')].filter(Boolean).join('\n')) || !ready()) return;
    const saved=enroll({root,sessionDir,agentDir},remote);
    ui.notify(remote?t('Paired. The scheduler checks after OMP closes.','Пара сохранена. Планировщик проверит её после закрытия OMP.'):
      t('Enter this code on the other device: ','Введите этот код на второй машине: ')+saved.id,'info');
  } catch(error){
    const code=error instanceof Error && error.message.match(/^[A-Z_]+\b/)?.[0] || 'SYNC_ERROR';
    ui.notify(code+': '+t('Check the pair code, SSH alias and local profile outside the checkout.','Проверьте код пары, имя SSH и расположение профиля вне проекта.'),'error');
  }
}
