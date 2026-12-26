import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { hasHistory, historyGap } from '../memory/project-entry';
import { pushGuard, setPushGuard } from '../memory/push-guard';
import { readSettings } from '../memory/settings';
import { protectRuntime } from '../memory/starter';
import { exportTransfer, importTransfer, inspectTransfer, TRANSFER_PATH } from '../memory/transfer';
import type { UiLanguage } from './language';
import { sessionScreen } from './session-screen';

// Human-only operation. No model tool, automatic export, staging, or network.
export async function transferScreen(ctx:any,language:UiLanguage,busy:()=>boolean,closeStores:()=>void,agentDir:()=>Promise<string>) {
  const t=language.text,root=ctx.cwd,id=ctx.sessionManager?.getSessionId?.(),ui=ctx.ui;
  const ready=()=>{
    if(ctx.cwd!==root || ctx.sessionManager?.getSessionId?.()!==id || busy() || ctx.isIdle?.()===false || ctx.hasPendingMessages?.()
      || !existsSync(resolve(root,'.memory/MEMORY.md')) || !readSettings(root).enabled) {
      ui.notify(t('Open transfer in the same idle main session with memory and saving enabled.',
        'Откройте перенос в той же основной сессии, когда она свободна, а память и запись включены.'),'warning');return false;
    }
    return true;
  };
  if(!ready()) return;
  try {
    const hook=pushGuard(root),local=hasHistory(root),file=existsSync(resolve(root,TRANSFER_PATH));
    const guardOn=hook.state==='on',installable=guardOn || hook.state==='off' || hook.state==='legacy';
    if(!local && !file && !installable) {
      ui.notify(t(`No local history yet. Save a message before exporting, or bring ${TRANSFER_PATH} from the other device to import it.`,
        `Локальной истории пока нет. Для экспорта нужно первое сохранённое сообщение. Для импорта перенесите ${TRANSFER_PATH} с другого устройства.`),'info');
      return;
    }
    const prepare=t('Prepare snapshot for Git','Подготовить снимок для Git');
    const restore=t('Import Git snapshot','Загрузить снимок из Git');
    const sessions=t('Check sessions and attachments','Проверить сессии и вложения');
    const toggle=hook.state==='legacy'?t('Update push confirmation for sessions','Обновить подтверждение push для сессий'):
      guardOn?t('Disable push confirmation','Отключить подтверждение push'):t('Ask before each push','Спрашивать перед каждым push');
    const warning=hook.tracked ? t(' · Warning: Git tracks the live database!',' · Внимание: рабочая база уже в Git!') : '';
    const pick=await ui.select(t('Transfer memory','Перенос памяти')+warning,[
      ...(local?[{label:prepare,description:t('Include project messages, learning progress and session memory. No commit or push.',
        'Включить сообщения проекта, прогресс обучения и память сессий. Без коммита и отправки.')}]:[]),
      ...(file?[{label:restore,description:t('Check the received copy before importing. Diverging histories are not overwritten.',
        'Проверить полученную копию. При расхождении историй замены не будет.')}]:[]),
      ...(local?[{label:sessions,description:t('Check this project locally. Optionally transfer a closed OMP session with its files.',
        'Местная проверка проекта. Можно отдельно перенести закрытую сессию OMP с файлами.')}]:[]),
      ...(installable?[{label:toggle,description:t('Local pre-push hook. Confirm or cancel prepared commits; it cannot change their contents.',
        'Локальный хук pre-push. Подтверждает или отменяет отправку, не меняет готовые коммиты.')}]:[]),
      {label:t('Back','Назад'),description:hook.state==='custom'?t('Your custom Git hooks are left untouched.','Пользовательские хуки Git не изменяются.'):''},
    ],language.menu());
    if(!ready()) return;
    if(local && pick===sessions) return await sessionScreen(ctx,language,agentDir,ready);
    if(installable && pick===toggle) {
      const message=guardOn?t('Remove only huimem confirmation. Keep Git LFS.', 'Убрать только подтверждение huimem. Git LFS сохранится.'):
        t('Every push from this checkout will require a terminal and a positive answer. Unattended pushes will stop. The Git LFS hook is preserved.',
          'Для каждой отправки из этой копии потребуются терминал и ответ «да». Отправки без терминала остановятся. Хук Git LFS сохранится.');
      if(await language.confirm(ui,toggle+'?',root+'\n'+message) && ready()) {
        setPushGuard(root,hook,language.ru);
        ui.notify(guardOn?t('Push confirmation disabled.','Подтверждение отправки отключено.'):t('Push confirmation enabled.','Подтверждение отправки включено.'),'info');
      }
      return;
    }
    const exporting=pick===prepare && local;
    if(!exporting && !(pick===restore && file)) return;
    const preview=inspectTransfer(root);
    if(file!==preview.exists || local!==hasHistory(root) || historyGap(root)==='lfs') throw new Error('TRANSFER_CHANGED');
    const summary=preview.exists ? t(`Snapshot: ${preview.episodes} messages · ${preview.records} records · ${preview.sessions} session stores · ${preview.bytes} bytes.`,
      `Снимок: сообщений — ${preview.episodes}, записей — ${preview.records}, хранилищ сессий — ${preview.sessions}, байт — ${preview.bytes}.`) : '';
    const caution=hook.tracked?t('Git also tracks state.sqlite. Do not mix live database updates with snapshots. Back up the entire runtime before switching.',
      'Git также отслеживает state.sqlite. Не передавайте одновременно рабочую базу и снимок. Перед переходом сохраните весь runtime.') : '';
    const cfg=readSettings(root);
    const automation=exporting?'':t(
      `Project settings: auto learning ${cfg.autoLearnEvery?'ON':'OFF'}, curator ${cfg.curator}.`,
      `Настройки проекта: автообучение ${cfg.autoLearnEvery?'включено':'выключено'}, куратор ${cfg.curator==='off'?'выключен':'включён'}.`)
      +(cfg.autoLearnEvery || cfg.curator!=='off'?t(' These may use additional model calls.',' Возможны дополнительные вызовы модели.'):'');
    const detail=exporting?t('This file is NOT encrypted. It contains project conversations and all huimem session stores, not personal memory or raw OMP logs. Anyone with repository access can read committed history. Only use a trusted private repository. Replace the previous snapshot if present?',
      'Файл НЕ зашифрован. В нём переписка проекта и память всех сессий huimem, без личной памяти и сырых журналов OMP. После коммита историю смогут читать все с доступом к репозиторию. Только для доверенного закрытого репозитория. Заменить предыдущий снимок, если он есть?'):
      t('Trust this snapshot from the same project? Import project and session databases, keeping a local backup of replaced history. Documents and settings stay unchanged.',
        'Доверяете снимку именно этого проекта? Будут загружены базы проекта и сессий. Заменённая история останется в локальной резервной копии. Документы и настройки сохранятся.');
    if(!await language.confirm(ui,pick+'?', [resolve(root,TRANSFER_PATH),summary,caution,detail,automation,
      t('Close all other writers before continuing.','Перед продолжением закройте остальные окна, работающие с базой.')].filter(Boolean).join('\n')) || !ready()) return;
    if(local!==hasHistory(root) || JSON.stringify(cfg)!==JSON.stringify(readSettings(root))) throw new Error('TRANSFER_CHANGED: reopen transfer and review the current settings.');
    closeStores();
    if(exporting) {
      const result=exportTransfer(root,preview.hash);
      ui.notify(t(`Prepared ${TRANSFER_PATH} (${result.episodes} messages, ${result.sessions} session stores). Review it, commit the snapshot and push it yourself.`,
        `Готов ${TRANSFER_PATH}: сообщений — ${result.episodes}, хранилищ сессий — ${result.sessions}. Проверьте снимок, добавьте его в коммит и отправьте через Git.`),'info');
    } else {
      if(!local) protectRuntime(root);
      const result=importTransfer(root,preview.hash!);
      ui.notify(t('Memory imported. Continue from the next message.','Память загружена. Продолжайте со следующего сообщения.')
        +(result.backup?t(' Backup: ',' Резервная копия: ')+result.backup:''),'info');
    }
  }catch(error) {
    const detail=error instanceof Error ? error.message : String(error);
    const code=detail.match(/^([A-Z][A-Z_0-9]+)\b/)?.[1]??'TRANSFER_ERROR';
    const hint=code==='PUSH_GUARD'?'Хук изменён. Проверьте его и заново откройте меню.':
      /CONFLICT|DIVERG|OLDER/.test(code)?'Истории расходятся. Сохраните обе копии и сравните их. Автоматического слияния нет.':
      /BUSY|ACTIVE|LOCK/.test(code)?'Завершите разбор и закройте другие окна, работающие с базой.':
      /CHANGED/.test(code)?'После просмотра файлы изменились. Откройте перенос заново.':
      'Проверьте доступ, целостность снимка и локальной базы. Сохраните обе копии.';
    ui.notify(language.ru?`${code}: ${hint}`:detail,'error');
  }
}
