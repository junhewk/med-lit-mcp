/**
 * Capture what code under test prints to stdout and stderr. Under `node --test` the runner sends
 * its own reports through the same process.stdout as binary chunks: those still go out, or a
 * test that prints while another finishes would swallow that test's result.
 */
type Write = typeof process.stdout.write;

export async function capture<T>(fn: () => T | Promise<T>): Promise<{ value: T; out: string; err: string }> {
  const text = { out: "", err: "" };
  const original = { out: process.stdout.write, err: process.stderr.write };
  const replace = (stream: NodeJS.WriteStream, key: "out" | "err"): Write => ((chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk === "string") {
      text[key] += chunk;
      const callback = rest.find(arg => typeof arg === "function") as (() => void) | undefined;
      callback?.();
      return true;
    }
    return (original[key] as (...args: unknown[]) => boolean).call(stream, chunk, ...rest);
  }) as Write;
  process.stdout.write = replace(process.stdout, "out");
  process.stderr.write = replace(process.stderr, "err");
  try {
    const value = await fn();
    return { value, ...text };
  } finally {
    process.stdout.write = original.out;
    process.stderr.write = original.err;
  }
}
