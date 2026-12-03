/**
 * The parts of Python's argparse the setup and viewer commands use, with their messages: long
 * options (store_true, one value, append, choices, type=int), unambiguous prefixes of long options,
 * `--opt=value`, optional positionals, `--`, -h/--help, and errors as `usage …` then
 * `<prog>: error: …` on stderr with exit status 2. Help and usage texts are given as argparse
 * printed them at 80 columns (Python wraps them to the terminal's width; the port does not).
 */
import { PyException, SystemExit, ValueError, strRepr } from "./py.ts";

export interface Arg {
  dest: string;
  /** Option strings ("--email"); none for a positional. */
  flags?: string[];
  /** store (one value), true (store_true), append (repeatable value), help. */
  action?: "store" | "true" | "append" | "help";
  choices?: string[];
  /** type=int */
  int?: boolean;
  default?: unknown;
}

export type Namespace = Record<string, any>;

/**
 * Python's int() of a typed string: surrounding whitespace, a sign, digits with single underscores
 * between them. ValueError as Python words it. (Python also reads non-ASCII decimal digits.)
 */
export function pyInt(text: string): number {
  const stripped = text.replace(/^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/gu, "");
  if (/^[+-]?\d+(?:_\d+)*$/.test(stripped)) {
    const value = Number(stripped.replace(/_/g, ""));
    if (Number.isSafeInteger(value)) return value === 0 ? 0 : value;
  }
  throw new ValueError(`invalid literal for int() with base 10: ${strRepr(text)}`);
}

const NEGATIVE = /^-\d+$|^-\d*\.\d+$/;

export class ArgumentParser {
  /**
   * prog as argparse shows it in errors; usage is the "usage: …" text (several lines when it
   * wraps); help the whole -h output.
   */
  constructor(readonly prog: string, readonly usage: string, readonly help: string, readonly args: Arg[]) {}

  /** parser.error(): usage and message on stderr, exit status 2. */
  error(message: string): never {
    process.stderr.write(`${this.usage}\n${this.prog}: error: ${message}\n`);
    throw new SystemExit(2);
  }

  private display(arg: Arg): string {
    return arg.flags ? arg.flags.join("/") : arg.dest;
  }

  /** Whether argparse reads this argument as an option string rather than a value. */
  private optionLike(text: string): boolean {
    if (!text.startsWith("-") || text === "-") return false;
    if (this.resolve(text, false)) return true;
    if (NEGATIVE.test(text)) return false;
    if (text.includes(" ")) return false;
    return true;
  }

  /** The option an argument names (exact, `--opt=value`, or a unique prefix), with its explicit value. */
  private resolve(text: string, report = true): [Arg, string | undefined] | null {
    const options = this.args.filter(a => a.flags);
    const exact = options.find(a => a.flags!.includes(text));
    if (exact) return [exact, undefined];
    if (text.length === 1) return null;
    let name = text, explicit: string | undefined;
    if (text.includes("=")) {
      [name, explicit] = [text.slice(0, text.indexOf("=")), text.slice(text.indexOf("=") + 1)];
      const found = options.find(a => a.flags!.includes(name));
      if (found) return [found, explicit];
    }
    if (!name.startsWith("--")) return null;
    const matches: [Arg, string][] = [];
    for (const option of options) {
      for (const flag of option.flags!) if (flag.startsWith("--") && flag.startsWith(name)) matches.push([option, flag]);
    }
    if (matches.length > 1 && report) {
      this.error(`ambiguous option: ${name} could match ${matches.map(([, flag]) => flag).join(", ")}`);
    }
    return matches.length === 1 ? [matches[0][0], explicit] : null;
  }

  private check(arg: Arg, value: string): unknown {
    let converted: unknown = value;
    if (arg.int) {
      try {
        converted = pyInt(value);
      } catch (error) {
        if (error instanceof PyException) this.error(`argument ${this.display(arg)}: invalid int value: ${strRepr(value)}`);
        throw error;
      }
    }
    if (arg.choices && !arg.choices.includes(value)) {
      this.error(`argument ${this.display(arg)}: invalid choice: ${strRepr(value)} (choose from ${arg.choices.map(c => strRepr(c)).join(", ")})`);
    }
    return converted;
  }

  /** parse_known_args: the namespace and the arguments it did not recognize. */
  parseKnownArgs(argv: string[]): [Namespace, string[]] {
    const ns: Namespace = {};
    for (const arg of this.args) {
      if (arg.action === "help") continue;
      ns[arg.dest] = arg.action === "true" ? false : (arg.default ?? null);
    }
    const positionals = this.args.filter(a => !a.flags);
    let next = 0;
    const extras: string[] = [];
    let literal = false;
    for (let i = 0; i < argv.length; i++) {
      const text = argv[i];
      if (!literal && text === "--") {
        literal = true;
        continue;
      }
      if (literal || !this.optionLike(text)) {
        if (next < positionals.length) {
          const arg = positionals[next++];
          ns[arg.dest] = this.check(arg, text);
          // argparse matches the optional positionals against one run of values at a time: those
          // the run does not reach match empty and keep their defaults; later values are extras.
          const following = argv[i + 1];
          if (!literal && (following === undefined || (following !== "--" && this.optionLike(following)))) next = positionals.length;
        } else {
          extras.push(text);
        }
        continue;
      }
      const found = this.resolve(text);
      if (!found) {
        extras.push(text);
        continue;
      }
      const [arg, explicit] = found;
      if (arg.action === "help") {
        process.stdout.write(this.help);
        throw new SystemExit(0);
      }
      if (arg.action === "true") {
        if (explicit !== undefined) this.error(`argument ${this.display(arg)}: ignored explicit argument ${strRepr(explicit)}`);
        ns[arg.dest] = true;
        continue;
      }
      let value: string;
      if (explicit !== undefined) {
        value = explicit;
      } else if (i + 1 < argv.length && (argv[i + 1] === "--" ? false : !this.optionLike(argv[i + 1]))) {
        value = argv[++i];
      } else {
        this.error(`argument ${this.display(arg)}: expected one argument`);
      }
      const converted = this.check(arg, value);
      if (arg.action === "append") (ns[arg.dest] ??= []).push(converted);
      else ns[arg.dest] = converted;
    }
    return [ns, extras];
  }

  /** parse_args: unrecognized arguments are an error. */
  parseArgs(argv: string[]): Namespace {
    const [ns, extras] = this.parseKnownArgs(argv);
    if (extras.length) this.error(`unrecognized arguments: ${extras.join(" ")}`);
    return ns;
  }
}
