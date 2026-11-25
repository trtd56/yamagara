// Share one local-model slot across tree and cumulative summary jobs.
let tail: Promise<unknown> = Promise.resolve();
export function withLocalModel<T>(run: () => Promise<T>): Promise<T> {
  const result = tail.then(run, run);
  tail = result.catch(() => {});
  return result;
}
