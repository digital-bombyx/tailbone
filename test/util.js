import vm from 'node:vm';
// Запуск СВОИХ тестовых образцов (не чужого кода): что они напечатали и вернули.
export function run(code, globals = {}) {
  const logs = [];
  const ctx = vm.createContext({ console: { log: (...a) => logs.push(a.map(String).join(' ')) }, atob, btoa, ...globals });
  try { vm.runInContext(code, ctx, { timeout: 2000 }); } catch (e) { logs.push('throw ' + (e?.message ?? e)); }
  return logs;
}
