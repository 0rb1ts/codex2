export function defineWorkflow(definition) {
  if (!definition || typeof definition.run !== "function") {
    throw new Error("defineWorkflow requires a run(ctx, input) function");
  }
  if (definition.persistent !== undefined && typeof definition.persistent !== "boolean") {
    throw new Error("persistent must be a boolean");
  }
  if (definition.handle !== undefined && typeof definition.handle !== "function") {
    throw new Error("handle must be a function");
  }
  return definition;
}

export async function parallel(items, worker, { concurrency = 2, signal } = {}) {
  if (typeof concurrency === "function") concurrency = concurrency();
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error("concurrency must be an integer between 1 and 32");
  }
  const results = new Array(items.length);
  let cursor = 0;
  let failure;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (!failed && cursor < items.length) {
        signal?.throwIfAborted();
        const index = cursor++;
        try {
          results[index] = await worker(items[index], index);
        } catch (error) {
          failure = error;
          failed = true;
        }
      }
    }),
  );
  if (failed) throw failure;
  return results;
}
