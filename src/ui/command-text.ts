// Русские формы счётчиков: «1 запись», «2 записи», «5 записей».
export function pluralRu(n: number, one: string, few: string, many: string): string {
  const m10 = Math.abs(n) % 10, m100 = Math.abs(n) % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

// Only UI labels; never replace words in quoted or stored content.
export const recordLabels:Record<string,string>={
  decision:'решение',fact:'факт',procedure:'процедура',task:'задача',navigation:'навигация',question:'вопрос',
  active:'действует',draft:'черновик',accepted:'принято',rejected:'отклонено',retired:'в архиве',
  todo:'к выполнению',doing:'в работе',done:'выполнено',blocked:'заблокировано',open:'открыт',answered:'есть ответ',dropped:'снят',
};
