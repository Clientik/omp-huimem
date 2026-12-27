import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { hasHistory, historyGap } from '../memory/project-entry';
import { pushGuard, setPushGuard } from '../memory/push-guard';
import { readSettings } from '../memory/settings';
import { protectRuntime } from '../memory/starter';
import { exportTransfer, inspectTransfer, prepareImport, TRANSFER_PATH } from '../memory/transfer';
import { autoPreparation, prepareForGit, recoveryPath, setPreparation } from '../memory/transfer-safety';
import { pairFor } from '../sync/profile';
import { peerScreen, syncSummary } from './peer-screen';
import type { UiLanguage } from './language';
import { sessionScreen, transferAudit } from './session-screen';

// Only this idle, human-operated menu can import or authorize future exports.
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
    const profile=await agentDir();
    if(!ready()) return;
    const rescue=recoveryPath(root,profile),backup=existsSync(rescue),approved=autoPreparation(root,profile);
    const hook=pushGuard(root),local=hasHistory(root),file=existsSync(resolve(root,TRANSFER_PATH));
    const guardOn=hook.state==='on',installable=guardOn || hook.state==='off' || hook.state==='legacy';
    if(!local && !file && !backup && !installable) {
      ui.notify(t(`No local history yet. Save a message before exporting, or bring ${TRANSFER_PATH} from the other device to import it.`,
        `Локальной истории пока нет. Для экспорта нужно первое сохранённое сообщение. Для импорта перенесите ${TRANSFER_PATH} с другого устройства.`),'info');
      return;
    }
    const prepare=t('Prepare snapshot for Git','Подготовить снимок для Git');
    const restore=t('Import Git snapshot','Загрузить снимок из Git');
    const compare=t('Compare local backup','Сравнить с локальной копией');
    const canAuto=!!approved || local && hook.state!=='unavailable' && !hook.tracked;
    const auto=approved?t('Disable automatic preparation','Отключить автоподготовку снимка'):t('Enable automatic preparation','Включить автоподготовку снимка');
    const sessions=t('Check sessions and attachments','Проверить сессии и вложения');
    const devices=t('Device sync via SSH','Синхронизация по SSH');
    let deviceStatus=t('Optional scheduled exchange outside Git. Requires a trusted device.','Обмен по расписанию вне Git. Только с доверенным устройством.');
    if(local) try {
      const pair=pairFor(root,profile);
      if(pair) deviceStatus=syncSummary(pair,language);
    } catch {
      // The manual recovery menu must still work after a checkout was replaced.
      deviceStatus=t('Check the local device pairing.','Проверьте привязку этой рабочей копии.');
    }
    const toggle=hook.state==='legacy'?t('Update push confirmation for sessions','Обновить подтверждение push для сессий'):
      guardOn?t('Disable push confirmation','Отключить подтверждение push'):t('Ask before each push','Спрашивать перед каждым push');
    const warning=hook.tracked ? t(' · Warning: Git tracks the live database!',' · Внимание: рабочая база уже в Git!') : '';
    const pick=await ui.select(t('Transfer memory','Перенос памяти')+warning,[
      ...(local?[{label:prepare,description:t('Include project messages, learning progress and session memory. No commit or push.',
        'Включить сообщения проекта, прогресс обучения и память сессий. Без коммита и отправки.')}]:[]),
      ...(file?[{label:restore,description:t('Compare first. Compatible changes can be combined with your approval.',
        'Сначала сверка. Совместимые изменения можно объединить с вашего согласия.')}]:[]),
      ...(backup?[{label:compare,description:t('Review the last safety copy in your OMP profile before restoring.',
        'Проверить последнюю страховочную копию в профиле OMP перед восстановлением.')}]:[]),
      ...(local?[{label:sessions,description:t('Check this project locally. Optionally transfer a closed OMP session with its files.',
        'Местная проверка проекта. Можно отдельно перенести закрытую сессию OMP с файлами.')}]:[]),
      ...(local && !hook.tracked?[{label:devices,description:deviceStatus}]:[]),
      ...(canAuto?[{label:auto,description:approved?t('Keep the prepared snapshot. Stop updating it on this device.',
        'Сохранить текущий снимок, но больше не обновлять его на этом устройстве.'):t('On this device: on exit and before the first push in OMP. No staging, commit or push.',
        'На этом устройстве при выходе и перед первым push из OMP. Без добавления в Git, коммита и отправки.')}]:[]),
      ...(installable?[{label:toggle,description:t('Local pre-push hook. Confirm or cancel prepared commits; it cannot change their contents.',
        'Локальный хук pre-push. Подтверждает или отменяет отправку, не меняет готовые коммиты.')}]:[]),
      {label:t('Back','Назад'),description:hook.state==='custom'?t('Your custom Git hooks are left untouched.','Пользовательские хуки Git не изменяются.'):''},
    ],language.menu());
    if(!ready()) return;
    if(local && pick===sessions) return await sessionScreen(ctx,language,agentDir,ready);
    if(local && pick===devices) return await peerScreen(ctx,language,profile,ready);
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
    const automatic=canAuto && pick===auto;
    if(automatic && approved) {
      if(await language.confirm(ui,auto+'?',root) && ready()) {
        setPreparation(root,profile);
        ui.notify(t('Automatic preparation disabled.','Автоподготовка снимка отключена.'),'info');
      }
      return;
    }
    const exporting=local && (pick===prepare || automatic),recovery=backup && pick===compare;
    if(!exporting && !recovery && !(pick===restore && file)) return;
    const source=recovery?rescue:resolve(root,TRANSFER_PATH);
    const preview=inspectTransfer(root,source);
    if((recovery || file)!==preview.exists || local!==hasHistory(root) || historyGap(root)==='lfs') throw new Error('TRANSFER_CHANGED');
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
      t('Trust this snapshot from the same project? Replaced history will be backed up. Settings and human documents stay unchanged. Local OMP sessions and attachments will be checked, not copied.',
        'Доверяете снимку этого проекта? Заменяемая история останется в резервной копии. Настройки и ваши документы не изменятся. Локальные сессии и вложения OMP будут проверены, но не скопированы.');
    const consent=automatic?t('Prepare now, on exit and before the first push in OMP. The file may be included by git add -A. No automatic staging, commit or push.',
      'Готовить сейчас, при выходе и перед первым push из OMP. Файл может попасть под git add -A. Автоматического добавления, коммита и отправки нет.'):'';
    const unchanged=()=> {
      if(local!==hasHistory(root) || JSON.stringify(cfg)!==JSON.stringify(readSettings(root)) || approved!==autoPreparation(root,profile))
        throw new Error('TRANSFER_CHANGED: reopen transfer and review the current settings.');
    };
    if(!exporting) closeStores();
    const plan=exporting?undefined:prepareImport(root,preview.hash!,source);
    const merge=plan?.merge;
    const comparison=merge?t(`Only here: ${merge.localOnly} messages · only in snapshot: ${merge.incomingOnly} · local record versions added: ${merge.versions}. Both inputs will be backed up.`,
      `Сообщений только здесь: ${merge.localOnly}, только в снимке: ${merge.incomingOnly}. Добавится локальных версий записей: ${merge.versions}. Сохранятся обе исходные копии.`):'';
    const title=merge?t('Combine histories?','Объединить истории?'):recovery?t('Restore local backup?','Восстановить локальную копию?'):pick+'?';
    if(plan?.changed!==false || (approved && !recovery && approved!==preview.hash)) {
      if(!await language.confirm(ui,title,[source,summary,comparison,caution,detail,consent,automation,
        t('Close all other writers before continuing.','Перед продолжением закройте остальные окна, работающие с базой.')].filter(Boolean).join('\n')) || !ready()) return;
      unchanged();
    }
    if(exporting) {
      const result=automatic || approved?prepareForGit(root,profile,preview.hash,approved):exportTransfer(root,preview.hash);
      ui.notify((automatic?t('Automatic preparation enabled. ','Автоподготовка включена. '):'')+
        t(`Prepared ${TRANSFER_PATH} (${result.episodes} messages, ${result.sessions} session stores). Review it before committing.`,
          `Готов ${TRANSFER_PATH}: сообщений — ${result.episodes}, хранилищ сессий — ${result.sessions}. Проверьте снимок перед коммитом.`),'info');
      return;
    }
    const alternatives=merge?.alternatives??[];
    if(alternatives.length) {
      if(!await language.confirm(ui,t('Keep the snapshot variants?','Выбрать варианты из снимка?'),
        source+'\n'+alternatives.join('\n')+'\n'+t('Same sources, different versions. The snapshot variants will be active; local variants remain in the backup only. Cancel to leave both histories alone.',
        'При одинаковых источниках версии различаются. Рабочими станут варианты снимка, локальные останутся только в резервной копии. Отмена оставит обе истории как есть.')) || !ready()) return;
      unchanged();
    }
    if(!local) protectRuntime(root);
    const result=plan!.apply({acceptAlternatives:alternatives.length>0,backupRoot:dirname(rescue)});
    if(approved && !recovery && approved!==preview.hash) setPreparation(root,profile,preview.hash);
    const message=!plan!.changed?t('History is already up to date.','История уже актуальна.'):merge?
      t('Histories combined and verified.','Истории объединены и проверены.'):t('Memory imported. Continue from the next message.','Память загружена. Продолжайте со следующего сообщения.');
    ui.notify(message+(result.backup?t(' Backup: ',' Резервная копия: ')+result.backup:''),'info');
    if(plan!.changed) await transferAudit(ctx,language,profile,ready);
  }catch(error) {
    const detail=error instanceof Error ? error.message : String(error);
    const code=detail.match(/^([A-Z][A-Z_0-9]+)\b/)?.[1]??'TRANSFER_ERROR';
    const hint=code==='PUSH_GUARD'?'Хук изменён. Проверьте его и заново откройте меню.':
      code==='GIT_TRACKED_DATABASE'?'Git отслеживает рабочую базу или журнал. Не совмещайте их с автоподготовкой.':
      /CONFLICT|DIVERG|OLDER/.test(code)?(detail.includes('RECORDS.md')?'В RECORDS.md есть другие правки. Сохраните их и сравните копии.':
        detail.includes('Wiki')?'Страницы Wiki различаются. Сравните их до переноса.':'Истории несовместимы. Сохраните обе копии и сверьте первоисточники.'):
      /BUSY|ACTIVE|LOCK/.test(code)?'Завершите разбор и закройте другие окна, работающие с базой.':
      /CHANGED/.test(code)?'После просмотра файлы изменились. Откройте перенос заново.':
      'Проверьте доступ, целостность снимка и локальной базы. Сохраните обе копии.';
    ui.notify(language.ru?`${code}: ${hint}`:detail,'error');
  }
}
